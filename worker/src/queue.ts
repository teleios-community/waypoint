import type pg from 'pg';

/** A row this worker has claimed. `attempts` already counts this claim. */
export interface Claimed {
  id: string;
  recipient: string;
  message: string;
  kind: string;
  attempts: number;
}

/**
 * Claims up to `limit` rows for this worker.
 *
 * A row can be claimed when it is `queued` and its `next_attempt_at` has passed,
 * or when it is `sending` but was claimed longer ago than the visibility timeout:
 * the worker that had it is taken to be dead.
 *
 * FOR UPDATE SKIP LOCKED is what lets several workers run this at once: a row
 * another worker is claiming right now is skipped, not waited for, so no two
 * workers get the same row.
 *
 * The WHERE clause and the ORDER BY match the partial index
 * notification_queue_claimable, so the query reads a handful of rows from the
 * front of that index however many finished rows the table holds.
 */
export async function claim(pool: pg.Pool, limit: number, visibilityTimeoutSeconds: number): Promise<Claimed[]> {
  const result = await pool.query<Claimed>(
    `WITH claimable AS (
       SELECT id
         FROM notification_queue
        WHERE status IN ('queued', 'sending')
          AND next_attempt_at <= now()
          AND (status = 'queued' OR claimed_at < now() - make_interval(secs => $2))
        ORDER BY next_attempt_at
        LIMIT $1
          FOR UPDATE SKIP LOCKED
     )
     UPDATE notification_queue q
        SET status = 'sending', claimed_at = now(), attempts = q.attempts + 1
       FROM claimable
      WHERE q.id = claimable.id
     RETURNING q.id, q.recipient, q.message, q.kind, q.attempts`,
    [limit, visibilityTimeoutSeconds],
  );
  return result.rows;
}

// Every statement that finishes a row checks that the row is still this worker's:
// still `sending`, with the same attempt number. If the visibility timeout passed
// and another worker took the row, the statement changes nothing and returns false.

/** Marks the row sent. Returns the seconds from enqueued to sent, or null if the claim was lost. */
export async function markSent(pool: pg.Pool, row: Claimed): Promise<number | null> {
  const result = await pool.query<{ seconds: number }>(
    `UPDATE notification_queue
        SET status = 'sent', sent_at = now(), last_error = NULL
      WHERE id = $1 AND status = 'sending' AND attempts = $2
     RETURNING extract(epoch FROM (sent_at - enqueued_at))::float8 AS seconds`,
    [row.id, row.attempts],
  );
  return result.rows[0]?.seconds ?? null;
}

/** Puts the row back on the queue, to be tried again after `delayMs`. */
export async function retryLater(pool: pg.Pool, row: Claimed, delayMs: number, error: string): Promise<boolean> {
  const result = await pool.query(
    `UPDATE notification_queue
        SET status = 'queued', claimed_at = NULL, last_error = $3,
            next_attempt_at = now() + make_interval(secs => $4)
      WHERE id = $1 AND status = 'sending' AND attempts = $2`,
    [row.id, row.attempts, error, delayMs / 1000],
  );
  return result.rowCount === 1;
}

/** Gives up on the row. */
export async function markFailed(pool: pg.Pool, row: Claimed, error: string): Promise<boolean> {
  const result = await pool.query(
    `UPDATE notification_queue
        SET status = 'failed', last_error = $3
      WHERE id = $1 AND status = 'sending' AND attempts = $2`,
    [row.id, row.attempts, error],
  );
  return result.rowCount === 1;
}

/**
 * Hands a claimed row back untouched, for another worker to take straight away.
 * Used at shutdown for a send that could not finish in time. The attempt is not counted.
 */
export async function release(pool: pg.Pool, row: Claimed): Promise<boolean> {
  const result = await pool.query(
    `UPDATE notification_queue
        SET status = 'queued', claimed_at = NULL, attempts = attempts - 1
      WHERE id = $1 AND status = 'sending' AND attempts = $2`,
    [row.id, row.attempts],
  );
  return result.rowCount === 1;
}
