import { readFileSync } from 'node:fs';
import type { ConnectionOptions } from 'node:tls';
import pg from 'pg';
import type { DbSettings } from './config.js';
import { errorMessage, type Logger } from './log.js';
import { MIGRATIONS } from './schema.js';
import { StoreUnavailable, type Departure, type StatusChange, type Store, type TripDetail, type TripSummary } from './store.js';
import { TERMINALS, bookingsForTrip, buildTimetable, lagosDate, type Booking, type Terminal } from './timetable.js';

// Any 64-bit number will do, as long as every copy of the API uses the same one.
const MIGRATION_LOCK = 7_239_482_001;

const POOL_SIZE = 5;

// sslmode means what it means to psql: `require` encrypts without checking the server's
// certificate, `verify-ca` checks the certificate chain, `verify-full` also checks the host name.
function tlsOptions(db: DbSettings): false | ConnectionOptions {
  if (db.sslMode === 'disable') return false;
  if (db.sslMode === 'require') return { rejectUnauthorized: false };
  const ca = db.sslRootCert ? readFileSync(db.sslRootCert, 'utf8') : undefined;
  if (db.sslMode === 'verify-ca') return { rejectUnauthorized: true, ca, checkServerIdentity: () => undefined };
  return { rejectUnauthorized: true, ca };
}

export function poolConfig(db: DbSettings): pg.PoolConfig {
  return {
    host: db.host,
    port: db.port,
    user: db.user,
    password: db.password,
    database: db.database,
    ssl: tlsOptions(db),
    options: db.options,
    application_name: 'waypoint-api',
    max: POOL_SIZE,
    connectionTimeoutMillis: 3_000,
    idleTimeoutMillis: 30_000,
    statement_timeout: 5_000,
    query_timeout: 6_000,
    keepAlive: true,
  };
}

type Queryable = Pick<pg.PoolClient, 'query'>;

const SCHEDULED_AT = `to_char(t.scheduled_at AT TIME ZONE 'Africa/Lagos', 'YYYY-MM-DD"T"HH24:MI:SS"+01:00"')`;

// A delayed coach stays on the board until its new time has passed. Delays are capped at five
// hours when they are set, which is what lets the first condition use the index.
const DEPARTURES_SQL = `
  SELECT t.id, tt.destination, tt.operator, t.bay, ${SCHEDULED_AT} AS scheduled_at, t.status, t.delay_minutes
  FROM trips t
  JOIN timetable tt ON tt.id = t.timetable_id
  WHERE tt.terminal_code = $1
    AND t.scheduled_at >= now() - interval '5 hours'
    AND t.scheduled_at + make_interval(mins => t.delay_minutes) >= now()
  ORDER BY t.scheduled_at, t.id
  LIMIT 10`;

export interface SeedSummary {
  migrations_applied: number;
  terminals_added: number;
  timetable_added: number;
  trips_added: number;
  bookings_added: number;
}

async function applyMigrations(client: Queryable): Promise<number> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version    integer PRIMARY KEY,
      name       text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
  const done = new Set((await client.query<{ version: number }>('SELECT version FROM schema_migrations')).rows.map((r) => r.version));
  let applied = 0;
  for (const migration of MIGRATIONS) {
    if (done.has(migration.version)) continue;
    await client.query(migration.sql);
    await client.query('INSERT INTO schema_migrations (version, name) VALUES ($1, $2)', [migration.version, migration.name]);
    applied += 1;
  }
  return applied;
}

// Loads the terminals and the timetable. With `always` unset it does so only into an empty
// database, which is what the API does at start-up. `npm run seed` passes `always`, and also
// puts back a terminal someone deleted.
async function loadReferenceData(client: Queryable, always: boolean): Promise<{ terminals: number; timetable: number }> {
  const existing = Number((await client.query<{ n: string }>('SELECT count(*) AS n FROM terminals')).rows[0]?.n ?? 0);
  if (existing > 0 && !always) return { terminals: 0, timetable: 0 };

  const added = await client.query(
    `INSERT INTO terminals (code, name, city)
     SELECT * FROM unnest($1::text[], $2::text[], $3::text[])
     ON CONFLICT (code) DO NOTHING`,
    [TERMINALS.map((t) => t.code), TERMINALS.map((t) => t.name), TERMINALS.map((t) => t.city)],
  );

  const entries = Number((await client.query<{ n: string }>('SELECT count(*) AS n FROM timetable')).rows[0]?.n ?? 0);
  if (entries > 0) return { terminals: added.rowCount ?? 0, timetable: 0 };

  const timetable = buildTimetable();
  const inserted = await client.query(
    `INSERT INTO timetable (terminal_code, destination, operator, bay, departs_at)
     SELECT e.terminal_code, e.destination, e.operator, e.bay, e.departs_at::time
     FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[])
          WITH ORDINALITY AS e(terminal_code, destination, operator, bay, departs_at, position)
     ORDER BY e.position`,
    [
      timetable.map((e) => e.terminal_code),
      timetable.map((e) => e.destination),
      timetable.map((e) => e.operator),
      timetable.map((e) => e.bay),
      timetable.map((e) => e.departs_at),
    ],
  );
  return { terminals: added.rowCount ?? 0, timetable: inserted.rowCount ?? 0 };
}

// Creates the trips for `today` and the day after from the timetable, with two bookings each.
// Safe to run from several places at once: a trip that exists is left alone.
async function ensureTrips(client: Queryable, today: string): Promise<{ trips: number; bookings: number }> {
  const created = await client.query<{ id: string }>(
    `WITH days AS (SELECT $1::date AS d UNION ALL SELECT $1::date + 1),
     new_trips AS (
       INSERT INTO trips (timetable_id, service_date, scheduled_at, bay)
       SELECT tt.id, days.d, (days.d + tt.departs_at) AT TIME ZONE 'Africa/Lagos', tt.bay
       FROM timetable tt CROSS JOIN days
       WHERE NOT EXISTS (SELECT 1 FROM trips t WHERE t.timetable_id = tt.id AND t.service_date = days.d)
       ORDER BY days.d, tt.departs_at, tt.id
       ON CONFLICT (timetable_id, service_date) DO NOTHING
       RETURNING id
     )
     SELECT id FROM new_trips ORDER BY id`,
    [today],
  );
  if (created.rows.length === 0) return { trips: 0, bookings: 0 };

  const tripIds: number[] = [];
  const refs: string[] = [];
  const passengers: string[] = [];
  const phones: string[] = [];
  for (const row of created.rows) {
    const tripId = Number(row.id);
    for (const booking of bookingsForTrip(tripId)) {
      tripIds.push(tripId);
      refs.push(booking.booking_ref);
      passengers.push(booking.passenger);
      phones.push(booking.phone);
    }
  }
  const bookings = await client.query(
    `INSERT INTO bookings (trip_id, booking_ref, passenger, phone)
     SELECT * FROM unnest($1::bigint[], $2::text[], $3::text[], $4::text[])`,
    [tripIds, refs, passengers, phones],
  );
  return { trips: created.rows.length, bookings: bookings.rowCount ?? 0 };
}

// Schema, reference data and the trips for today and tomorrow, in one transaction.
export async function prepareDatabase(pool: pg.Pool, options: { alwaysSeed?: boolean; now?: Date } = {}): Promise<SeedSummary> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Another copy of the API may hold the lock while it migrates: wait for it instead of timing out.
    await client.query("SET LOCAL statement_timeout = '60s'");
    await client.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK]);
    const migrations = await applyMigrations(client);
    const reference = await loadReferenceData(client, options.alwaysSeed ?? false);
    const trips = await ensureTrips(client, lagosDate(options.now ?? new Date()));
    await client.query('COMMIT');
    return {
      migrations_applied: migrations,
      terminals_added: reference.terminals,
      timetable_added: reference.timetable,
      trips_added: trips.trips,
      bookings_added: trips.bookings,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms).unref());
}

type State = 'connecting' | 'ready' | 'unavailable';

// The database behind the API. It connects in the background and keeps trying, so the API
// starts, and stays up, whether or not PostgreSQL is there.
export class PgStore implements Store {
  readonly pool: pg.Pool;
  private state: State = 'connecting';
  private stopped = false;
  private terminalCodes = new Set<string>();
  private ensuredFor = '';
  private ensuring: Promise<void> | null = null;
  private wake: (() => void) | null = null;
  private loopDone: Promise<void> | null = null;

  constructor(
    settings: DbSettings,
    private readonly log: Logger,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.pool = new pg.Pool(poolConfig(settings));
    // An idle connection dropping (a database restart, a failover) must not take the process down.
    this.pool.on('error', (err) => this.markUnavailable(err, 'idle connection lost'));
  }

  start(): void {
    this.loopDone = this.loop();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.wake?.();
    await this.loopDone;
    await this.pool.end();
  }

  up(): number {
    return this.state === 'ready' ? 1 : 0;
  }

  // Resolves once the database has been prepared. Tests and `npm run seed` wait on it.
  async waitUntilReady(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (this.state !== 'ready' && Date.now() < deadline && !this.stopped) await sleep(50);
    return this.state === 'ready';
  }

  private async loop(): Promise<void> {
    let attempt = 0;
    while (!this.stopped) {
      if (this.state !== 'ready') {
        try {
          const summary = await prepareDatabase(this.pool, { now: this.now() });
          this.ensuredFor = lagosDate(this.now());
          await this.loadTerminals();
          this.state = 'ready';
          attempt = 0;
          this.log.info('database ready', { ...summary });
        } catch (err) {
          attempt += 1;
          // Say so at once, then about every half minute: a missing database is normal in some set-ups.
          if (attempt <= 3 || attempt % 10 === 0) {
            this.log.warn('database not reachable, will keep trying', { attempt, error: errorMessage(err), code: pgCode(err) });
          }
          await this.pause(Math.min(500 * 2 ** (attempt - 1), 3_000));
          continue;
        }
      }
      await this.pause(15_000);
      if (this.stopped || this.state !== 'ready') continue;
      try {
        await this.pool.query('SELECT 1');
        await this.ensureToday();
      } catch (err) {
        this.markUnavailable(err, 'database check failed');
      }
    }
  }

  // Waits, but returns early when something calls wake(): a failed query, or stop().
  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        this.wake = null;
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.wake = done;
    });
  }

  private markUnavailable(err: unknown, what: string): void {
    if (this.stopped) return;
    if (this.state === 'ready') {
      this.log.error(what, { error: errorMessage(err), code: pgCode(err) });
      this.state = 'unavailable';
    }
    this.wake?.();
  }

  private async loadTerminals(): Promise<void> {
    const rows = (await this.pool.query<{ code: string }>('SELECT code FROM terminals')).rows;
    this.terminalCodes = new Set(rows.map((r) => r.code));
  }

  // Trips are created a day ahead, so this only has work to do when the date changes.
  private async ensureToday(): Promise<void> {
    const today = lagosDate(this.now());
    if (today === this.ensuredFor) return;
    this.ensuring ??= (async () => {
      try {
        const client = await this.pool.connect();
        try {
          await client.query('BEGIN');
          const added = await ensureTrips(client, today);
          await client.query('COMMIT');
          this.ensuredFor = today;
          if (added.trips > 0) this.log.info('trips created for a new day', { date: today, ...added });
        } catch (err) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw err;
        } finally {
          client.release();
        }
      } finally {
        this.ensuring = null;
      }
    })();
    await this.ensuring;
  }

  // Every read and write goes through here, so a lost database is noticed in one place.
  private async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.state !== 'ready') throw new StoreUnavailable();
    try {
      await this.ensureToday();
      return await work();
    } catch (err) {
      this.markUnavailable(err, 'database query failed');
      throw new StoreUnavailable(errorMessage(err));
    }
  }

  async ready(): Promise<boolean> {
    if (this.state !== 'ready') return false;
    try {
      await this.pool.query('SELECT 1');
      return true;
    } catch (err) {
      this.markUnavailable(err, 'database check failed');
      return false;
    }
  }

  terminals(): Promise<Terminal[]> {
    return this.run(async () => (await this.pool.query<Terminal>('SELECT code, name, city FROM terminals ORDER BY code')).rows);
  }

  departures(terminal: string): Promise<Departure[] | null> {
    return this.run(async () => {
      if (!this.terminalCodes.has(terminal)) {
        // Not one we knew at start-up. Ask the database before saying no: it may have been added since.
        const found = await this.pool.query('SELECT 1 FROM terminals WHERE code = $1', [terminal]);
        if (found.rowCount === 0) return null;
        this.terminalCodes.add(terminal);
      }
      const result = await this.pool.query<Departure & { id: string }>({ name: 'departures', text: DEPARTURES_SQL, values: [terminal] });
      return result.rows.map((row) => ({ ...row, id: Number(row.id) }));
    });
  }

  upcomingTrips(limit: number): Promise<TripSummary[]> {
    return this.run(async () => {
      const result = await this.pool.query<{ id: string; terminal: string; status: string }>(
        `SELECT t.id, tt.terminal_code AS terminal, t.status
         FROM trips t JOIN timetable tt ON tt.id = t.timetable_id
         WHERE t.scheduled_at >= now()
         ORDER BY t.scheduled_at, t.id
         LIMIT $1`,
        [limit],
      );
      return result.rows.map((row) => ({ ...row, id: Number(row.id) }));
    });
  }

  setTripStatus(id: number, change: StatusChange): Promise<{ trip: TripDetail; bookings: Booking[] } | null> {
    return this.run(async () => {
      const updated = await this.pool.query<TripDetail & { id: string }>(
        `UPDATE trips t
         SET status = $2, delay_minutes = COALESCE($3, t.delay_minutes), bay = COALESCE($4, t.bay)
         FROM timetable tt, terminals tm
         WHERE t.id = $1 AND tt.id = t.timetable_id AND tm.code = tt.terminal_code
         RETURNING t.id, tt.terminal_code AS terminal, tm.name AS terminal_name, tt.destination, tt.operator, t.bay,
                   ${SCHEDULED_AT} AS scheduled_at, t.status, t.delay_minutes`,
        [id, change.status, change.delay_minutes ?? null, change.bay ?? null],
      );
      const row = updated.rows[0];
      if (!row) return null;
      const bookings = await this.pool.query<Booking>('SELECT booking_ref, passenger, phone FROM bookings WHERE trip_id = $1 ORDER BY id', [id]);
      return { trip: { ...row, id: Number(row.id) }, bookings: bookings.rows };
    });
  }
}

function pgCode(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
}
