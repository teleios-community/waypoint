// The tables this service uses, for the tests only.
//
// In the product the API owns every migration and creates these tables when it
// starts. This service never creates or alters a table. The tests can't count on
// an API having run, so they create the same tables in a schema of their own
// and drop it afterwards. Keep this text in step with the API's migrations.

import { randomBytes } from 'node:crypto';
import pg from 'pg';

export const TABLES_SQL = `
CREATE TABLE terminals (
  code text PRIMARY KEY,
  name text NOT NULL,
  city text NOT NULL
);

CREATE TABLE timetable (
  id            bigserial PRIMARY KEY,
  terminal_code text NOT NULL REFERENCES terminals(code),
  destination   text NOT NULL,
  operator      text NOT NULL,
  bay           text NOT NULL,
  departs_at    time NOT NULL
);

CREATE TABLE trips (
  id            bigserial PRIMARY KEY,
  timetable_id  bigint NOT NULL REFERENCES timetable(id),
  service_date  date NOT NULL,
  scheduled_at  timestamptz NOT NULL,
  bay           text NOT NULL,
  status        text NOT NULL DEFAULT 'scheduled'
                CHECK (status IN ('scheduled','boarding','delayed','bay_changed','departed')),
  delay_minutes integer NOT NULL DEFAULT 0,
  UNIQUE (timetable_id, service_date)
);

CREATE TABLE bookings (
  id          bigserial PRIMARY KEY,
  trip_id     bigint NOT NULL REFERENCES trips(id),
  booking_ref text NOT NULL UNIQUE,
  passenger   text NOT NULL,
  phone       text NOT NULL
);

CREATE TABLE notification_queue (
  id          bigserial PRIMARY KEY,
  trip_id     bigint NOT NULL,
  booking_ref text NOT NULL,
  recipient   text NOT NULL,
  kind        text NOT NULL,
  message     text NOT NULL,
  status      text NOT NULL DEFAULT 'queued'
              CHECK (status IN ('queued','sending','sent','failed')),
  attempts    integer NOT NULL DEFAULT 0,
  enqueued_at timestamptz NOT NULL DEFAULT now(),
  claimed_at  timestamptz,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  sent_at     timestamptz,
  last_error  text
);
CREATE INDEX notification_queue_claimable ON notification_queue (next_attempt_at) WHERE status IN ('queued','sending');
`;

const DATABASE_URL = process.env.DATABASE_URL;

/** Pass as `{ skip }` to tests that need PostgreSQL. False when DATABASE_URL is set. */
export const skipWithoutDatabase: string | false =
  DATABASE_URL === undefined || DATABASE_URL === ''
    ? 'DATABASE_URL is not set, so the tests that need PostgreSQL did not run'
    : false;

export interface TestSchema {
  name: string;
  /** DATABASE_URL for a process that should see only this schema. */
  url: string;
  /** A pool whose connections see only this schema. */
  pool: pg.Pool;
  createTables(): Promise<void>;
  drop(): Promise<void>;
}

/** Creates an empty schema with a random name, so test files can run side by side on one database. */
export async function createTestSchema(options: { tables?: boolean } = {}): Promise<TestSchema> {
  if (!DATABASE_URL) throw new Error('DATABASE_URL is not set');
  const name = `wp_test_${randomBytes(6).toString('hex')}`;

  const admin = new pg.Pool({ connectionString: DATABASE_URL, max: 1 });
  await admin.query(`CREATE SCHEMA ${name}`);

  const scoped = new URL(DATABASE_URL);
  scoped.searchParams.set('options', `-c search_path=${name}`);
  const url = scoped.toString();
  const pool = new pg.Pool({ connectionString: url, max: 5 });

  const schema: TestSchema = {
    name,
    url,
    pool,
    async createTables(): Promise<void> {
      await pool.query(TABLES_SQL);
    },
    async drop(): Promise<void> {
      await pool.end();
      await admin.query(`DROP SCHEMA IF EXISTS ${name} CASCADE`);
      await admin.end();
    },
  };
  if (options.tables !== false) await schema.createTables();
  return schema;
}
