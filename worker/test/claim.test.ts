import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import pg from 'pg';
import { claim, markFailed, markSent, release, retryLater } from '../src/queue.js';
import { enqueue, statuses } from './helpers/queue.js';
import { createTestSchema, skipWithoutDatabase, type TestSchema } from './helpers/schema.js';

describe('claiming and finishing rows', { skip: skipWithoutDatabase }, () => {
  let schema: TestSchema;
  let pool: pg.Pool;

  before(async () => {
    schema = await createTestSchema();
    pool = new pg.Pool({ connectionString: schema.url, max: 12 });
  });
  after(async () => {
    await pool.end();
    await schema.drop();
  });
  beforeEach(async () => {
    await pool.query('TRUNCATE notification_queue RESTART IDENTITY');
  });

  const row = async (id: string | number) => (await pool.query('SELECT * FROM notification_queue WHERE id = $1', [id])).rows[0];

  test('claims queued rows oldest first, marks them sending and counts the attempt', async () => {
    await enqueue(pool, 5);
    // Row 5 has waited longest, row 1 least.
    await pool.query(`UPDATE notification_queue SET next_attempt_at = now() - make_interval(secs => id::int)`);
    const claimed = await claim(pool, 3, 30);
    assert.deepEqual(claimed.map((r) => r.id).sort(), ['3', '4', '5']);
    for (const c of claimed) {
      assert.equal(c.attempts, 1);
      assert.equal(c.kind, 'boarding');
      assert.ok(c.recipient.startsWith('+234'));
      const stored = await row(c.id);
      assert.equal(stored.status, 'sending');
      assert.equal(stored.attempts, 1);
      assert.ok(stored.claimed_at instanceof Date);
    }
    assert.deepEqual(await statuses(pool), { sending: 3, queued: 2 });
  });

  test('returns nothing when the queue is empty', async () => {
    assert.deepEqual(await claim(pool, 5, 30), []);
  });

  test('leaves a row alone until its next_attempt_at has passed', async () => {
    await enqueue(pool, 2);
    await pool.query(`UPDATE notification_queue SET next_attempt_at = now() + interval '1 hour' WHERE id = 1`);
    const claimed = await claim(pool, 5, 30);
    assert.deepEqual(claimed.map((r) => r.id), ['2']);
  });

  test('never claims rows that are sent or failed', async () => {
    await enqueue(pool, 3);
    await pool.query(`UPDATE notification_queue SET status = 'sent', sent_at = now() WHERE id = 1`);
    await pool.query(`UPDATE notification_queue SET status = 'failed' WHERE id = 2`);
    const claimed = await claim(pool, 5, 30);
    assert.deepEqual(claimed.map((r) => r.id), ['3']);
  });

  test('leaves a row that another worker claimed within the visibility timeout', async () => {
    await enqueue(pool, 1);
    assert.equal((await claim(pool, 5, 30)).length, 1);
    assert.equal((await claim(pool, 5, 30)).length, 0);
    await pool.query(`UPDATE notification_queue SET claimed_at = now() - interval '29 seconds'`);
    assert.equal((await claim(pool, 5, 30)).length, 0);
  });

  test('claims a sending row again once the visibility timeout has passed', async () => {
    await enqueue(pool, 1);
    await claim(pool, 5, 30);
    await pool.query(`UPDATE notification_queue SET claimed_at = now() - interval '31 seconds'`);
    const again = await claim(pool, 5, 30);
    assert.equal(again.length, 1);
    assert.equal(again[0]?.attempts, 2, 'the interrupted attempt is counted');
    assert.equal((await row(1)).status, 'sending');
  });

  test('skips rows another transaction has locked instead of waiting for them', async () => {
    await enqueue(pool, 5);
    const other = await pool.connect();
    try {
      await other.query('BEGIN');
      await other.query('SELECT id FROM notification_queue WHERE id IN (1, 2) FOR UPDATE');
      const started = Date.now();
      const claimed = await claim(pool, 10, 30);
      assert.ok(Date.now() - started < 1_000, 'the claim must not wait for the lock');
      assert.deepEqual(claimed.map((r) => r.id).sort(), ['3', '4', '5']);
    } finally {
      await other.query('ROLLBACK');
      other.release();
    }
  });

  test('claims racing each other never return the same row', async () => {
    await enqueue(pool, 300);
    const seen: string[] = [];
    const claimer = async (): Promise<void> => {
      for (;;) {
        const rows = await claim(pool, 7, 30);
        if (rows.length === 0) return;
        seen.push(...rows.map((r) => r.id));
      }
    };
    await Promise.all(Array.from({ length: 10 }, claimer));
    assert.equal(seen.length, 300);
    assert.equal(new Set(seen).size, 300, 'a row was claimed twice');
    assert.deepEqual(await statuses(pool), { sending: 300 });
    const { rows } = await pool.query('SELECT max(attempts)::int AS most FROM notification_queue');
    assert.equal(rows[0].most, 1);
  });

  test('markSent records sent_at and returns the seconds from enqueued to sent', async () => {
    await enqueue(pool, 1);
    await pool.query(`UPDATE notification_queue SET enqueued_at = now() - interval '42 seconds'`);
    const [claimed] = await claim(pool, 1, 30);
    assert.ok(claimed);
    const seconds = await markSent(pool, claimed);
    assert.ok(seconds !== null && seconds >= 42 && seconds < 44, `got ${seconds}`);
    const stored = await row(1);
    assert.equal(stored.status, 'sent');
    assert.ok(stored.sent_at instanceof Date);
    assert.equal(stored.last_error, null);
  });

  test('retryLater puts the row back with the error and a later next_attempt_at', async () => {
    await enqueue(pool, 1);
    const [claimed] = await claim(pool, 1, 30);
    assert.ok(claimed);
    assert.equal(await retryLater(pool, claimed, 4_000, 'the provider answered 503'), true);
    const stored = await row(1);
    assert.equal(stored.status, 'queued');
    assert.equal(stored.attempts, 1);
    assert.equal(stored.claimed_at, null);
    assert.equal(stored.last_error, 'the provider answered 503');
    const wait = stored.next_attempt_at.getTime() - Date.now();
    assert.ok(wait > 3_000 && wait <= 4_000, `next attempt in ${wait} ms`);
    assert.equal((await claim(pool, 1, 30)).length, 0, 'not claimable during the backoff');
  });

  test('markFailed ends the row with the error', async () => {
    await enqueue(pool, 1);
    const [claimed] = await claim(pool, 1, 30);
    assert.ok(claimed);
    assert.equal(await markFailed(pool, claimed, 'the provider answered 503'), true);
    const stored = await row(1);
    assert.equal(stored.status, 'failed');
    assert.equal(stored.last_error, 'the provider answered 503');
    assert.equal(stored.sent_at, null);
  });

  test('release hands the row back at once and does not count the attempt', async () => {
    await enqueue(pool, 1);
    const [claimed] = await claim(pool, 1, 30);
    assert.ok(claimed);
    assert.equal(await release(pool, claimed), true);
    const stored = await row(1);
    assert.equal(stored.status, 'queued');
    assert.equal(stored.attempts, 0);
    assert.equal(stored.claimed_at, null);
    assert.equal((await claim(pool, 1, 30)).length, 1);
  });

  test('a worker that lost its claim cannot finish the row', async () => {
    await enqueue(pool, 1);
    const [first] = await claim(pool, 1, 30);
    assert.ok(first);
    // The visibility timeout passes and a second worker claims the same row.
    await pool.query(`UPDATE notification_queue SET claimed_at = now() - interval '31 seconds'`);
    const [second] = await claim(pool, 1, 30);
    assert.ok(second);
    assert.equal(second.attempts, 2);

    assert.equal(await markSent(pool, first), null);
    assert.equal(await retryLater(pool, first, 1_000, 'late'), false);
    assert.equal(await markFailed(pool, first, 'late'), false);
    assert.equal(await release(pool, first), false);
    const stored = await row(1);
    assert.equal(stored.status, 'sending', 'the row still belongs to the second worker');
    assert.equal(stored.attempts, 2);

    assert.ok((await markSent(pool, second)) !== null);
    assert.equal((await row(1)).status, 'sent');
  });
});
