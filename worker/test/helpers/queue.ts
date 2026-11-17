import type pg from 'pg';
import type { Config } from '../../src/config.js';

/** Puts `count` rows on the queue the way the notifications service does, and returns their ids. */
export async function enqueue(pool: pg.Pool, count: number): Promise<string[]> {
  const result = await pool.query<{ id: string }>(
    `INSERT INTO notification_queue (trip_id, booking_ref, recipient, kind, message)
     SELECT 1000 + n, 'TRC-' || lpad(n::text, 6, '0'), '+23480300' || lpad(n::text, 5, '0'), 'boarding',
            'Your coach to Abuja is boarding at bay 4, Jibowu.'
       FROM generate_series(1, $1) AS n
     RETURNING id`,
    [count],
  );
  return result.rows.map((row) => row.id);
}

export async function statuses(pool: pg.Pool): Promise<Record<string, number>> {
  const result = await pool.query<{ status: string; n: number }>(
    'SELECT status, count(*)::int AS n FROM notification_queue GROUP BY status',
  );
  return Object.fromEntries(result.rows.map((row) => [row.status, row.n]));
}

/** Waits until `check` returns true, or fails after `timeoutMs`. */
export async function until(check: () => boolean | Promise<boolean>, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** Settings for a worker inside a test: the production defaults, with every wait made short. */
export function testConfig(providerUrl: string, heartbeatFile: string, overrides: Partial<Config> = {}): Config {
  return {
    providerUrl,
    concurrency: 5,
    visibilityTimeoutSeconds: 30,
    maxAttempts: 5,
    metricsPort: 0,
    logLevel: 'debug',
    providerTimeoutMs: 2_000,
    pollIntervalMs: 50,
    backoffBaseMs: 100,
    backoffMaxMs: 1_000,
    heartbeatFile,
    heartbeatIntervalMs: 200,
    drainMs: 5_000,
    ...overrides,
  };
}
