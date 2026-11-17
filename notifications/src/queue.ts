import type pg from 'pg';
import { errorMessage, isMissingTable } from './db.js';
import type { Logger } from './log.js';
import type { Metrics } from './metrics.js';
import type { NotifyRequest } from './validate.js';

/** Writes one row to the queue and returns its id. */
export async function enqueue(pool: pg.Pool, n: NotifyRequest): Promise<number> {
  const result = await pool.query<{ id: string }>(
    `INSERT INTO notification_queue (trip_id, booking_ref, recipient, kind, message)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id`,
    [n.trip_id, n.booking_ref, n.to, n.kind, n.message],
  );
  return Number(result.rows[0]?.id);
}

/** Rows that still have to be sent. The partial index notification_queue_claimable covers it. */
export async function queueDepth(pool: pg.Pool, timeoutMs: number): Promise<number> {
  const result = await pool.query<{ depth: number }>({
    text: `SELECT count(*)::int AS depth FROM notification_queue WHERE status IN ('queued', 'sending')`,
    query_timeout: timeoutMs,
  } as pg.QueryConfig);
  return result.rows[0]?.depth ?? 0;
}

/** True when the database answers and the queue table exists. */
export async function queueReady(pool: pg.Pool): Promise<void> {
  await pool.query('SELECT 1 FROM notification_queue LIMIT 0');
}

export interface DepthReader {
  /** Brings the gauge up to date. Never throws and never takes longer than `waitMs`. */
  refresh(): Promise<void>;
}

/**
 * Keeps the gauge notifications_queue_depth in step with the database.
 * It is read when Prometheus scrapes /metrics (at most once a second). If the
 * database doesn't answer, the gauge keeps its last value, so the series never disappears.
 */
export function createDepthReader(
  pool: pg.Pool,
  metrics: Metrics,
  log: Logger,
  options: { minIntervalMs?: number; waitMs?: number } = {},
): DepthReader {
  const minIntervalMs = options.minIntervalMs ?? 1_000;
  const waitMs = options.waitMs ?? 2_000;
  let lastAt = 0;
  let running: Promise<void> | null = null;
  let failing = false;

  const read = async (): Promise<void> => {
    try {
      metrics.queueDepth.set(await queueDepth(pool, waitMs));
      lastAt = Date.now();
      if (failing) {
        failing = false;
        log.info('queue depth can be read again');
      }
    } catch (err) {
      if (!failing) {
        failing = true;
        log.warn('cannot read the queue depth, keeping the last value', {
          reason: isMissingTable(err) ? 'notification_queue does not exist yet' : errorMessage(err),
        });
      }
    }
  };

  return {
    async refresh(): Promise<void> {
      if (running === null) {
        if (Date.now() - lastAt < minIntervalMs) return;
        running = read().finally(() => {
          running = null;
        });
      }
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, waitMs);
      });
      await Promise.race([running, timeout]);
      clearTimeout(timer);
    },
  };
}

export interface TableWatcher {
  stop(): void;
}

/**
 * Says in the log whether the queue table is there. Nothing depends on it:
 * every request tries the database for itself. It exists so that a person
 * reading the log after start-up can tell "waiting for the API" from "broken".
 */
export function watchQueueTable(pool: pg.Pool, log: Logger, intervalMs = 2_000): TableWatcher {
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  let lastState = '';

  const check = async (): Promise<void> => {
    let state: string;
    let reason: string | undefined;
    try {
      await queueReady(pool);
      state = 'ready';
    } catch (err) {
      state = isMissingTable(err) ? 'no_table' : 'no_database';
      reason = errorMessage(err);
    }
    if (stopped) return;
    if (state !== lastState) {
      lastState = state;
      if (state === 'ready') log.info('queue table found, ready to accept notifications');
      else if (state === 'no_table') log.warn('waiting for the API to create notification_queue');
      else log.warn('database not reachable, will keep trying', { error: reason });
    }
    timer = setTimeout(() => void check(), state === 'ready' ? intervalMs * 5 : intervalMs);
    timer.unref();
  };

  void check();
  return {
    stop(): void {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
