// The API owns every table, including the two the notifications service and the worker use.
// Migrations run at start-up, in order, inside one transaction and under an advisory lock,
// so several copies of the API starting together don't trip over each other.

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'terminals, timetable and trips',
    sql: `
      CREATE TABLE terminals (
        code text PRIMARY KEY,
        name text NOT NULL,
        city text NOT NULL
      );

      -- The repeating daily timetable. Departures are computed from it, so there is always a next one.
      CREATE TABLE timetable (
        id            bigserial PRIMARY KEY,
        terminal_code text NOT NULL REFERENCES terminals(code),
        destination   text NOT NULL,
        operator      text NOT NULL,
        bay           text NOT NULL,
        departs_at    time NOT NULL
      );
      CREATE INDEX timetable_terminal ON timetable (terminal_code);

      -- One row per timetable entry per day, created on demand for today and tomorrow (Africa/Lagos).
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
      CREATE INDEX trips_scheduled_at ON trips (scheduled_at);
    `,
  },
  {
    version: 2,
    name: 'bookings',
    sql: `
      -- Exactly two bookings per trip, created with the trip.
      CREATE TABLE bookings (
        id          bigserial PRIMARY KEY,
        trip_id     bigint NOT NULL REFERENCES trips(id),
        booking_ref text NOT NULL UNIQUE,
        passenger   text NOT NULL,
        phone       text NOT NULL
      );
      CREATE INDEX bookings_trip ON bookings (trip_id);
    `,
  },
  {
    version: 3,
    name: 'notification queue',
    sql: `
      -- The queue. Written by notifications, claimed and finished by worker.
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
    `,
  },
];
