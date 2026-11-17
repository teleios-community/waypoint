// npm run seed: creates the tables if they are missing, loads the terminals and the timetable,
// and creates the trips for today and tomorrow. Safe to run as often as you like.
// The API does the same at start-up when it finds an empty database.
import pg from 'pg';
import { loadConfig } from './config.js';
import { poolConfig, prepareDatabase } from './db.js';
import { createLogger, errorMessage } from './log.js';

const WAIT_MS = 30_000;

const config = loadConfig();
const log = createLogger(config.logLevel);

if (!config.db) {
  log.error(config.dbProblem ?? 'no database configured: set DATABASE_URL, or PGHOST and the other PG variables');
  process.exit(1);
}

const pool = new pg.Pool(poolConfig(config.db));
pool.on('error', () => undefined);

const deadline = Date.now() + WAIT_MS;
let exitCode = 1;
for (;;) {
  try {
    const summary = await prepareDatabase(pool, { alwaysSeed: true });
    const counts = await pool.query<{ terminals: string; timetable: string; trips: string; bookings: string }>(
      `SELECT (SELECT count(*) FROM terminals) AS terminals, (SELECT count(*) FROM timetable) AS timetable,
              (SELECT count(*) FROM trips) AS trips, (SELECT count(*) FROM bookings) AS bookings`,
    );
    const row = counts.rows[0];
    log.info('seed complete', {
      ...summary,
      terminals: Number(row?.terminals),
      timetable: Number(row?.timetable),
      trips: Number(row?.trips),
      bookings: Number(row?.bookings),
    });
    exitCode = 0;
    break;
  } catch (err) {
    if (Date.now() >= deadline) {
      log.error('seed failed', { error: errorMessage(err) });
      break;
    }
    log.warn('database not reachable yet, trying again', { error: errorMessage(err) });
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
}

await pool.end().catch(() => undefined);
process.exit(exitCode);
