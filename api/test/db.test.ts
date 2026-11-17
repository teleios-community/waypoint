import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { PgStore, prepareDatabase } from '../src/db.js';
import { createLogger } from '../src/log.js';
import { createMetrics } from '../src/metrics.js';
import { Notifier } from '../src/notify.js';
import { startApp, startFake, type Running } from './helpers/app.js';
import { SKIP_REASON, databaseSettings, scratchSchema, type Scratch } from './helpers/database.js';

const CODES = ['ABJ-UTK', 'ENU-HOL', 'IBA-CHL', 'KAN-SBG', 'LOS-JIB', 'LOS-OSH', 'PHC-WTL'];
const DEPARTURE_KEYS = ['id', 'destination', 'operator', 'bay', 'scheduled_at', 'status', 'delay_minutes'];
const skip = databaseSettings ? false : SKIP_REASON;
const quiet = createLogger('error', () => undefined);

async function count(scratch: Scratch, table: string): Promise<number> {
  return Number((await scratch.pool.query<{ n: string }>(`SELECT count(*) AS n FROM ${table}`)).rows[0]?.n);
}

describe('schema and sample data', { skip }, () => {
  let scratch: Scratch;
  before(async () => {
    scratch = await scratchSchema('schema');
  });
  after(async () => {
    await scratch?.drop();
  });

  test('four copies of the API starting at once on an empty database agree on one schema and one set of data', async () => {
    const summaries = await Promise.all([1, 2, 3, 4].map(() => prepareDatabase(scratch.pool)));
    assert.equal(summaries.filter((s) => s.migrations_applied === 3).length, 1, 'one copy applied the migrations');
    assert.equal(summaries.filter((s) => s.terminals_added === 7).length, 1, 'one copy loaded the terminals');
    assert.equal(summaries.reduce((sum, s) => sum + s.trips_added, 0), await count(scratch, 'trips'));
    assert.equal(await count(scratch, 'terminals'), 7);
    assert.equal(await count(scratch, 'schema_migrations'), 3);
  });

  test('every table the three services use exists', async () => {
    const tables = await scratch.pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() ORDER BY table_name`,
    );
    assert.deepEqual(
      tables.rows.map((r) => r.table_name),
      ['bookings', 'notification_queue', 'schema_migrations', 'terminals', 'timetable', 'trips'],
    );
    const queue = await scratch.pool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'notification_queue' ORDER BY ordinal_position`,
    );
    assert.deepEqual(
      queue.rows.map((r) => r.column_name),
      ['id', 'trip_id', 'booking_ref', 'recipient', 'kind', 'message', 'status', 'attempts', 'enqueued_at', 'claimed_at', 'next_attempt_at', 'sent_at', 'last_error'],
    );
  });

  test('the seven terminals are loaded, and XXX-000 is not', async () => {
    const codes = (await scratch.pool.query<{ code: string }>('SELECT code FROM terminals ORDER BY code')).rows.map((r) => r.code);
    assert.deepEqual(codes, CODES);
  });

  test('there is a trip for every timetable entry, today and tomorrow, each with exactly two bookings', async () => {
    const timetable = await count(scratch, 'timetable');
    assert.ok(timetable > 100);
    assert.equal(await count(scratch, 'trips'), timetable * 2);
    assert.equal(await count(scratch, 'bookings'), timetable * 4);
    const uneven = await scratch.pool.query(
      `SELECT t.id FROM trips t LEFT JOIN bookings b ON b.trip_id = t.id GROUP BY t.id HAVING count(b.id) <> 2`,
    );
    assert.equal(uneven.rowCount, 0);
    const phones = await scratch.pool.query(`SELECT 1 FROM bookings WHERE phone !~ '^\\+23480100[0-9]{5}$' OR booking_ref !~ '^TRC-[0-9A-Z]{6}$'`);
    assert.equal(phones.rowCount, 0);
  });

  test('running it again changes nothing, and so does npm run seed', async () => {
    const before = { trips: await count(scratch, 'trips'), bookings: await count(scratch, 'bookings'), timetable: await count(scratch, 'timetable') };
    const again = await prepareDatabase(scratch.pool);
    const seed = await prepareDatabase(scratch.pool, { alwaysSeed: true });
    for (const summary of [again, seed]) {
      assert.deepEqual(summary, { migrations_applied: 0, terminals_added: 0, timetable_added: 0, trips_added: 0, bookings_added: 0 });
    }
    assert.deepEqual({ trips: await count(scratch, 'trips'), bookings: await count(scratch, 'bookings'), timetable: await count(scratch, 'timetable') }, before);
  });

  test('a new day gets its trips, and the old ones stay', async () => {
    const before = await count(scratch, 'trips');
    const timetable = await count(scratch, 'timetable');
    const tomorrow = new Date(Date.now() + 86_400_000);
    const summary = await prepareDatabase(scratch.pool, { now: tomorrow });
    assert.equal(summary.trips_added, timetable, 'only the day after tomorrow is new');
    assert.equal(summary.bookings_added, timetable * 2);
    assert.equal(await count(scratch, 'trips'), before + timetable);
  });

  test('every terminal has a next departure at every hour of the day', async () => {
    const gaps = await scratch.pool.query(
      `SELECT tm.code, h AS hour
       FROM terminals tm
       CROSS JOIN generate_series(0, 23) AS h
       WHERE NOT EXISTS (
         SELECT 1 FROM trips t JOIN timetable tt ON tt.id = t.timetable_id
         WHERE tt.terminal_code = tm.code
           AND t.scheduled_at >= ((now() AT TIME ZONE 'Africa/Lagos')::date + make_interval(hours => h)) AT TIME ZONE 'Africa/Lagos'
       )`,
    );
    assert.deepEqual(gaps.rows, []);
  });
});

describe('the API on PostgreSQL', { skip }, () => {
  let scratch: Scratch;
  let store: PgStore;
  let app: Running;

  before(async () => {
    scratch = await scratchSchema('api');
    store = new PgStore(scratch.settings, quiet);
    store.start();
    assert.ok(await store.waitUntilReady(20_000), 'the database was prepared');
    app = await startApp({ store });
  });
  after(async () => {
    await app?.close();
    await store?.stop();
    await scratch?.drop();
  });

  test('/readyz is 200', async () => {
    assert.equal((await fetch(`${app.url}/readyz`)).status, 200);
  });

  test('/api/terminals lists the seven terminals', async () => {
    const terminals = (await (await fetch(`${app.url}/api/terminals`)).json()) as { code: string; name: string; city: string }[];
    assert.deepEqual(terminals.map((t) => t.code), CODES);
    assert.deepEqual(terminals.find((t) => t.code === 'LOS-JIB'), { code: 'LOS-JIB', name: 'Jibowu', city: 'Lagos' });
  });

  test('/api/departures returns the next ten departures for every terminal, soonest first', async () => {
    for (const code of CODES) {
      const response = await fetch(`${app.url}/api/departures?terminal=${code}`);
      assert.equal(response.status, 200);
      const departures = (await response.json()) as Record<string, unknown>[];
      assert.ok(Array.isArray(departures));
      assert.equal(departures.length, 10, code);
      for (const departure of departures) {
        assert.deepEqual(Object.keys(departure), DEPARTURE_KEYS);
        assert.equal(typeof departure.id, 'number');
        assert.equal(typeof departure.delay_minutes, 'number');
        assert.equal(departure.status, 'scheduled');
        assert.match(departure.scheduled_at as string, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\+01:00$/);
        assert.ok(Date.parse(departure.scheduled_at as string) >= Date.now() - 1_000);
      }
      const times = departures.map((d) => Date.parse(d.scheduled_at as string));
      assert.deepEqual(times, [...times].sort((a, b) => a - b));
    }
  });

  test('an unknown terminal is a 404 and a missing one is a 400', async () => {
    const unknown = await fetch(`${app.url}/api/departures?terminal=XXX-000`);
    assert.equal(unknown.status, 404);
    assert.deepEqual(await unknown.json(), { error: 'unknown_terminal' });
    assert.equal((await fetch(`${app.url}/api/departures`)).status, 400);
  });

  test('GET /internal/trips lists upcoming trips', async () => {
    const trips = (await (await fetch(`${app.url}/internal/trips?limit=25`)).json()) as { id: number; terminal: string; status: string }[];
    assert.equal(trips.length, 25);
    for (const trip of trips) {
      assert.deepEqual(Object.keys(trip), ['id', 'terminal', 'status']);
      assert.equal(typeof trip.id, 'number');
      assert.ok(CODES.includes(trip.terminal));
    }
    assert.equal((await fetch(`${app.url}/internal/trips?limit=0`)).status, 400);
  });

  test('POST /internal/trips/<id>/status changes what the board shows', async () => {
    const [first] = (await (await fetch(`${app.url}/api/departures?terminal=ABJ-UTK`)).json()) as { id: number; bay: string }[];
    assert.ok(first);
    const change = await fetch(`${app.url}/internal/trips/${first.id}/status`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'delayed', delay_minutes: 25 }),
    });
    assert.equal(change.status, 200);
    const updated = (await change.json()) as Record<string, unknown>;
    assert.equal(updated.id, first.id);
    assert.equal(updated.status, 'delayed');
    assert.equal(updated.delay_minutes, 25);
    assert.equal(updated.terminal, 'ABJ-UTK');

    const moved = await fetch(`${app.url}/internal/trips/${first.id}/status`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'bay_changed', bay: '11' }),
    });
    assert.equal(moved.status, 200);

    const board = (await (await fetch(`${app.url}/api/departures?terminal=ABJ-UTK`)).json()) as { id: number; status: string; bay: string; delay_minutes: number }[];
    const row = board.find((d) => d.id === first.id);
    assert.ok(row);
    assert.equal(row.status, 'bay_changed');
    assert.equal(row.bay, '11');
    assert.equal(row.delay_minutes, 25, 'a later change keeps the delay unless it sets one');
  });

  test('the status route answers 404 for an unknown trip and 400 for a bad body', async () => {
    const post = (path: string, body: string): Promise<Response> => fetch(`${app.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    assert.equal((await post('/internal/trips/999999999/status', '{"status":"boarding"}')).status, 404);
    assert.equal((await post('/internal/trips/1/status', '{"status":"scheduled"}')).status, 400);
    assert.equal((await post('/internal/trips/1/status', '{"status":"cancelled"}')).status, 400);
    assert.equal((await post('/internal/trips/1/status', 'not json')).status, 400);
    assert.equal((await post('/internal/trips/1/status', '{"status":"delayed","delay_minutes":"soon"}')).status, 400);
    assert.equal((await fetch(`${app.url}/internal/trips/1/status`)).status, 405);
  });
});

describe('telling the notifications service', { skip }, () => {
  let scratch: Scratch;
  let store: PgStore;

  before(async () => {
    scratch = await scratchSchema('notify');
    store = new PgStore(scratch.settings, quiet);
    store.start();
    assert.ok(await store.waitUntilReady(20_000));
  });
  after(async () => {
    await store?.stop();
    await scratch?.drop();
  });

  async function someTrip(app: Running): Promise<number> {
    const trips = (await (await fetch(`${app.url}/internal/trips?limit=1`)).json()) as { id: number }[];
    return (trips[0] as { id: number }).id;
  }

  const boarding = { method: 'POST', headers: { 'content-type': 'application/json', 'x-request-id': 'evt-1' }, body: '{"status":"boarding"}' };

  test('a status change sends one POST /notify per booking, which is two', async () => {
    const fake = await startFake({ status: 202, body: { id: 7 } });
    const metrics = createMetrics();
    const notifier = new Notifier(fake.url, quiet, metrics.dispatchFailures);
    const app = await startApp({ store, notifier, metrics });
    try {
      const tripId = await someTrip(app);
      const response = await fetch(`${app.url}/internal/trips/${tripId}/status`, boarding);
      assert.equal(response.status, 200);
      const trip = (await response.json()) as { destination: string; bay: string; terminal_name: string };
      await notifier.settle();

      assert.equal(fake.requests.length, 2);
      const bookings = (await scratch.pool.query<{ booking_ref: string; phone: string }>('SELECT booking_ref, phone FROM bookings WHERE trip_id = $1 ORDER BY id', [tripId])).rows;
      assert.equal(bookings.length, 2);
      fake.requests.sort((a, b) => bookings.findIndex((x) => x.booking_ref === (a.body as { booking_ref: string }).booking_ref) - bookings.findIndex((x) => x.booking_ref === (b.body as { booking_ref: string }).booking_ref));
      fake.requests.forEach((request, i) => {
        assert.equal(request.method, 'POST');
        assert.equal(request.path, '/notify');
        assert.equal(request.headers['x-request-id'], 'evt-1');
        assert.deepEqual(request.body, {
          trip_id: tripId,
          booking_ref: bookings[i]?.booking_ref,
          to: bookings[i]?.phone,
          kind: 'boarding',
          message: `Your coach to ${trip.destination} is boarding at bay ${trip.bay}, ${trip.terminal_name}.`,
        });
      });

      // The same status again is allowed, and sends again.
      assert.equal((await fetch(`${app.url}/internal/trips/${tripId}/status`, boarding)).status, 200);
      await notifier.settle();
      assert.equal(fake.requests.length, 4);
      assert.equal(metrics.dispatchFailures.value(), 0);
    } finally {
      await app.close();
      await fake.close();
    }
  });

  test('with notifications down, the status change still succeeds and the failures are logged and counted', async () => {
    const fake = await startFake();
    const deadUrl = fake.url;
    await fake.close();
    const metrics = createMetrics();
    const warnings: Record<string, unknown>[] = [];
    const log = createLogger('warn', (line) => warnings.push(JSON.parse(line) as Record<string, unknown>));
    const notifier = new Notifier(deadUrl, log, metrics.dispatchFailures);
    const app = await startApp({ store, notifier, metrics, log });
    try {
      const tripId = await someTrip(app);
      const response = await fetch(`${app.url}/internal/trips/${tripId}/status`, { ...boarding, body: '{"status":"departed"}' });
      assert.equal(response.status, 200);
      assert.equal(((await response.json()) as { status: string }).status, 'departed');
      await notifier.settle();
      assert.equal(metrics.dispatchFailures.value(), 2);
      const lines = warnings.filter((l) => l.msg === 'notification not sent');
      assert.equal(lines.length, 2);
      assert.equal(lines[0]?.level, 'warn');
      assert.equal(lines[0]?.request_id, 'evt-1');
      assert.match(await (await fetch(`${app.url}/metrics`)).text(), /^notifications_dispatch_failures_total 2$/m);
    } finally {
      await app.close();
    }
  });

  test('a notifications service that answers with an error counts as a failure too', async () => {
    const fake = await startFake({ status: 500, body: { error: 'boom' } });
    const metrics = createMetrics();
    const notifier = new Notifier(fake.url, quiet, metrics.dispatchFailures);
    const app = await startApp({ store, notifier, metrics });
    try {
      const tripId = await someTrip(app);
      assert.equal((await fetch(`${app.url}/internal/trips/${tripId}/status`, boarding)).status, 200);
      await notifier.settle();
      assert.equal(fake.requests.length, 2);
      assert.equal(metrics.dispatchFailures.value(), 2);
    } finally {
      await app.close();
      await fake.close();
    }
  });

  test('a slow notifications service does not hold up the status change', async () => {
    const fake = await startFake({ status: 202, delayMs: 700 });
    const metrics = createMetrics();
    const notifier = new Notifier(fake.url, quiet, metrics.dispatchFailures);
    const app = await startApp({ store, notifier, metrics });
    try {
      const tripId = await someTrip(app);
      const started = Date.now();
      assert.equal((await fetch(`${app.url}/internal/trips/${tripId}/status`, boarding)).status, 200);
      assert.ok(Date.now() - started < 500, 'answered before notifications did');
      await notifier.settle();
      assert.equal(metrics.dispatchFailures.value(), 0);
    } finally {
      await app.close();
      await fake.close();
    }
  });

  test('without NOTIFICATIONS_URL nothing is sent', async () => {
    const app = await startApp({ store, notifier: null });
    try {
      const tripId = await someTrip(app);
      assert.equal((await fetch(`${app.url}/internal/trips/${tripId}/status`, boarding)).status, 200);
    } finally {
      await app.close();
    }
  });
});

describe('losing the database', { skip }, () => {
  test('a query that fails turns into a 503, and the API recovers by itself once the tables are back', async () => {
    const scratch = await scratchSchema('recover');
    const store = new PgStore(scratch.settings, quiet);
    store.start();
    assert.ok(await store.waitUntilReady(20_000));
    const app = await startApp({ store });
    try {
      assert.equal((await fetch(`${app.url}/api/departures?terminal=LOS-JIB`)).status, 200);
      // Someone replaces the database with an empty one.
      await scratch.pool.query('DROP TABLE bookings, trips, timetable, terminals, notification_queue, schema_migrations CASCADE');
      assert.equal((await fetch(`${app.url}/api/departures?terminal=LOS-JIB`)).status, 503);
      assert.equal((await fetch(`${app.url}/healthz`)).status, 200);
      // The API notices, creates its schema again and reseeds.
      assert.ok(await store.waitUntilReady(20_000));
      const again = await fetch(`${app.url}/api/departures?terminal=LOS-JIB`);
      assert.equal(again.status, 200);
      assert.equal(((await again.json()) as unknown[]).length, 10);
    } finally {
      await app.close();
      await store.stop();
      await scratch.drop();
    }
  });
});
