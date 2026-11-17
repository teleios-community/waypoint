import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import type { Config } from '../src/config.js';
import { createLogger } from '../src/log.js';
import { Worker } from '../src/loop.js';
import { createMetrics, type Metrics } from '../src/metrics.js';
import { startProvider, type Behaviour, type FakeProvider } from './helpers/provider.js';
import { enqueue, statuses, testConfig, until } from './helpers/queue.js';
import { createTestSchema, skipWithoutDatabase, type TestSchema } from './helpers/schema.js';

interface Started {
  worker: Worker;
  metrics: Metrics;
  pool: pg.Pool;
  lines: Record<string, unknown>[];
  heartbeatFile: string;
  stop(): Promise<void>;
}

async function counter(metrics: Metrics, result: 'ok' | 'failed'): Promise<number> {
  const values = (await metrics.sent.get()).values;
  return values.find((v) => v.labels.result === result)?.value ?? 0;
}

async function deliveryCount(metrics: Metrics): Promise<number> {
  const values = (await metrics.delivery.get()).values;
  return values.find((v) => v.metricName === 'notification_delivery_seconds_count')?.value ?? 0;
}

describe('worker', { skip: skipWithoutDatabase }, () => {
  let schema: TestSchema;
  let provider: FakeProvider | undefined;
  const started: Started[] = [];

  /** Starts a worker in this process, with its own database connections, as a second replica would have. */
  function startWorker(providerUrl: string, overrides: Partial<Config> = {}, databaseUrl = schema.url): Started {
    const lines: Record<string, unknown>[] = [];
    const log = createLogger('debug', (line) => lines.push(JSON.parse(line) as Record<string, unknown>));
    const pool = new pg.Pool({ connectionString: databaseUrl, max: 8, connectionTimeoutMillis: 500 });
    pool.on('error', () => undefined);
    const metrics = createMetrics({ defaults: false });
    const heartbeatFile = join(tmpdir(), `worker-alive-test-${randomBytes(6).toString('hex')}`);
    const worker = new Worker(pool, testConfig(providerUrl, heartbeatFile, overrides), metrics, log);
    let stopped = false;
    const s: Started = {
      worker,
      metrics,
      pool,
      lines,
      heartbeatFile,
      async stop(): Promise<void> {
        if (stopped) return;
        stopped = true;
        await worker.stop();
        await pool.end();
        rmSync(heartbeatFile, { force: true });
      },
    };
    worker.start();
    started.push(s);
    return s;
  }

  async function useProvider(behaviour: Behaviour = {}): Promise<FakeProvider> {
    provider = await startProvider(behaviour);
    return provider;
  }

  const allFinished = async (): Promise<boolean> => {
    const s = await statuses(schema.pool);
    return (s.queued ?? 0) === 0 && (s.sending ?? 0) === 0;
  };

  before(async () => {
    schema = await createTestSchema();
  });
  after(async () => {
    await schema.drop();
  });
  beforeEach(async () => {
    await schema.pool.query('TRUNCATE notification_queue RESTART IDENTITY');
  });
  afterEach(async () => {
    for (const s of started.splice(0)) await s.stop();
    await provider?.close();
    provider = undefined;
  });

  test('sends every queued row to the provider once and marks it sent', async () => {
    const p = await useProvider();
    const ids = await enqueue(schema.pool, 40);
    const w = startWorker(p.url);
    await until(allFinished, 10_000, 'the queue to drain');

    assert.deepEqual(await statuses(schema.pool), { sent: 40 });
    assert.deepEqual(p.stats(), { received_total: 40, unique_total: 40 });
    for (const id of ids) assert.equal(p.accepted(id), 1, `row ${id}`);

    const first = p.requests.find((r) => r.idempotency_key === ids[0]);
    assert.ok(first);
    assert.equal(first.to, '+2348030000001');
    assert.equal(first.message, 'Your coach to Abuja is boarding at bay 4, Jibowu.');

    const { rows } = await schema.pool.query(
      `SELECT count(*)::int AS n FROM notification_queue WHERE sent_at IS NOT NULL AND attempts = 1 AND last_error IS NULL`,
    );
    assert.equal(rows[0].n, 40);

    assert.equal(await counter(w.metrics, 'ok'), 40);
    assert.equal(await counter(w.metrics, 'failed'), 0);
    assert.equal(await deliveryCount(w.metrics), 40);
    assert.equal(w.lines.filter((l) => l.msg === 'notification sent').length, 40);
  });

  test('picks up rows that arrive while it is running', async () => {
    const p = await useProvider();
    startWorker(p.url);
    await sleep(150);
    await enqueue(schema.pool, 3);
    await until(async () => (await statuses(schema.pool)).sent === 3, 5_000, 'three rows sent');
    await enqueue(schema.pool, 2);
    await until(async () => (await statuses(schema.pool)).sent === 5, 5_000, 'five rows sent');
    assert.equal(p.stats().received_total, 5);
  });

  test('WORKER_CONCURRENCY is the number of sends in flight at once', async () => {
    let inFlight = 0;
    let most = 0;
    const p = await useProvider({
      latencyMs: 60,
      respond: () => {
        inFlight += 1;
        most = Math.max(most, inFlight);
        setTimeout(() => (inFlight -= 1), 60);
        return 202;
      },
    });
    await enqueue(schema.pool, 30);
    startWorker(p.url, { concurrency: 3 });
    await until(allFinished, 10_000, 'the queue to drain');
    assert.equal(most, 3);
    assert.deepEqual(p.stats(), { received_total: 30, unique_total: 30 });
  });

  test('two workers share one queue and no row is sent twice', async () => {
    const p = await useProvider({ latencyMs: 5 });
    await enqueue(schema.pool, 400);
    const a = startWorker(p.url);
    const b = startWorker(p.url);
    await until(allFinished, 20_000, 'the queue to drain');

    assert.deepEqual(await statuses(schema.pool), { sent: 400 });
    assert.deepEqual(p.stats(), { received_total: 400, unique_total: 400 });
    const byA = await counter(a.metrics, 'ok');
    const byB = await counter(b.metrics, 'ok');
    assert.equal(byA + byB, 400);
    assert.ok(byA > 0 && byB > 0, `both workers took rows (${byA} and ${byB})`);
    const { rows } = await schema.pool.query('SELECT max(attempts)::int AS most FROM notification_queue');
    assert.equal(rows[0].most, 1);
  });

  test('a failed send is retried with a growing delay, then the row is marked failed after MAX_ATTEMPTS', async () => {
    const p = await useProvider({ respond: () => 503 });
    const [id] = await enqueue(schema.pool, 1);
    const w = startWorker(p.url, { maxAttempts: 4, backoffBaseMs: 200, backoffMaxMs: 10_000 });
    await until(async () => (await statuses(schema.pool)).failed === 1, 10_000, 'the row to fail');

    assert.equal(p.requests.length, 4, 'one request per attempt, and no more after giving up');
    const gaps = p.requests.slice(1).map((r, i) => r.at - (p.requests[i]?.at ?? 0));
    // 200, 400, 800 ms, each give or take 10%, plus up to one poll interval before the row is seen.
    assert.ok(gaps[0] !== undefined && gaps[0] >= 180 && gaps[0] < 1_000, `first gap ${gaps[0]} ms`);
    assert.ok(gaps[1] !== undefined && gaps[1] >= 360 && gaps[1] < 1_600, `second gap ${gaps[1]} ms`);
    assert.ok(gaps[2] !== undefined && gaps[2] >= 720 && gaps[2] < 2_500, `third gap ${gaps[2]} ms`);
    // Lower bounds are the behaviour (each wait at least the backoff); the upper bounds are loose so a busy CI runner doesn't fail it.
    assert.ok((gaps[1] ?? 0) > (gaps[0] ?? 0) && (gaps[2] ?? 0) > (gaps[1] ?? 0), `gaps grow: ${gaps.join(', ')}`);

    const { rows } = await schema.pool.query('SELECT * FROM notification_queue WHERE id = $1', [id]);
    assert.equal(rows[0].status, 'failed');
    assert.equal(rows[0].attempts, 4);
    assert.equal(rows[0].last_error, 'the provider answered 503');
    assert.equal(rows[0].sent_at, null);

    assert.equal(await counter(w.metrics, 'failed'), 1);
    assert.equal(await counter(w.metrics, 'ok'), 0);
    assert.equal((await w.metrics.retries.get()).values[0]?.value, 3);
    assert.equal(await deliveryCount(w.metrics), 0, 'a failed row is not a delivery');
    assert.equal(w.lines.filter((l) => l.msg === 'send failed, will retry').length, 3);
    assert.equal(w.lines.filter((l) => l.msg === 'notification failed, giving up').length, 1);

    await sleep(300);
    assert.equal(p.requests.length, 4, 'a failed row is never sent again');
  });

  test('a send that fails and then succeeds ends up sent, counted once', async () => {
    const p = await useProvider({ respond: (_key, nth) => (nth <= 2 ? 503 : 202) });
    const [id] = await enqueue(schema.pool, 1);
    const w = startWorker(p.url);
    await until(async () => (await statuses(schema.pool)).sent === 1, 10_000, 'the row to be sent');

    assert.ok(id);
    assert.equal(p.requests.length, 3);
    assert.equal(p.accepted(id), 1);
    const { rows } = await schema.pool.query('SELECT attempts, last_error FROM notification_queue');
    assert.equal(rows[0].attempts, 3);
    assert.equal(rows[0].last_error, null);
    assert.equal(await counter(w.metrics, 'ok'), 1);
    assert.equal(await counter(w.metrics, 'failed'), 0);
  });

  test('a provider that does not answer counts as a failed attempt', async () => {
    const p = await useProvider({ respond: () => 'hang' });
    await enqueue(schema.pool, 1);
    startWorker(p.url, { providerTimeoutMs: 150, maxAttempts: 2 });
    await until(async () => (await statuses(schema.pool)).failed === 1, 10_000, 'the row to fail');
    const { rows } = await schema.pool.query('SELECT attempts, last_error FROM notification_queue');
    assert.equal(rows[0].attempts, 2);
    assert.equal(rows[0].last_error, 'no answer from the provider within 150 ms');
  });

  test('a provider that cannot be reached counts as a failed attempt', async () => {
    await enqueue(schema.pool, 1);
    // Nothing listens on port 9 of the loopback address.
    startWorker('http://127.0.0.1:9', { maxAttempts: 2 });
    await until(async () => (await statuses(schema.pool)).failed === 1, 10_000, 'the row to fail');
    const { rows } = await schema.pool.query('SELECT last_error FROM notification_queue');
    assert.match(rows[0].last_error, /^cannot reach the provider: /);
  });

  test('a row left in "sending" by a dead worker is sent after the visibility timeout', async () => {
    const p = await useProvider();
    const [id] = await enqueue(schema.pool, 1);
    assert.ok(id);
    // What a worker killed mid-send leaves behind.
    await schema.pool.query(`UPDATE notification_queue SET status = 'sending', claimed_at = now(), attempts = 1`);

    startWorker(p.url, { visibilityTimeoutSeconds: 1 });
    await sleep(500);
    assert.equal(p.requests.length, 0, 'not before the visibility timeout');
    await until(async () => (await statuses(schema.pool)).sent === 1, 5_000, 'the row to be sent');
    assert.equal(p.accepted(id), 1);
    const { rows } = await schema.pool.query('SELECT attempts FROM notification_queue');
    assert.equal(rows[0].attempts, 2);
  });

  test('a send slower than the visibility timeout is taken over, and only the new owner finishes the row', async () => {
    // Not possible with the real settings (the provider timeout is a third of the
    // visibility timeout at most), so the test forces it: 1 s against a 1.5 s send.
    const p = await useProvider({ latencyMs: 1_500 });
    const [id] = await enqueue(schema.pool, 1);
    assert.ok(id);
    const slow = { visibilityTimeoutSeconds: 1, providerTimeoutMs: 4_000, concurrency: 1 };
    const a = startWorker(p.url, slow);
    await until(() => p.requests.length === 1, 3_000, 'the first worker to start sending');
    const b = startWorker(p.url, slow);
    // The first worker finishes the send it has and takes no more work; otherwise
    // the two would keep taking the row from each other, each send outliving its claim.
    await a.stop();
    await until(async () => (await statuses(schema.pool)).sent === 1, 8_000, 'the row to be sent');

    assert.equal(p.accepted(id), 2, 'the provider was given the message twice');
    assert.equal(await counter(a.metrics, 'ok'), 0, 'the worker that lost the claim does not count it');
    assert.equal(await counter(b.metrics, 'ok'), 1);
    assert.ok(a.lines.some((l) => l.msg === 'could not mark sent: the row was claimed by another worker'));
    const { rows } = await schema.pool.query('SELECT attempts FROM notification_queue');
    assert.equal(rows[0].attempts, 2);
  });

  test('stop() lets sends in flight finish and claims nothing new', async () => {
    const p = await useProvider({ latencyMs: 300 });
    await enqueue(schema.pool, 20);
    const w = startWorker(p.url, { concurrency: 4 });
    await until(() => p.requests.length >= 4, 3_000, 'four sends in flight');

    const began = Date.now();
    await w.stop();
    const took = Date.now() - began;

    const now = await statuses(schema.pool);
    assert.equal(now.sending ?? 0, 0, 'nothing is left claimed');
    assert.equal(now.sent, p.stats().unique_total, 'every request the provider accepted is marked sent');
    assert.equal((now.sent ?? 0) + (now.queued ?? 0), 20);
    assert.ok((now.sent ?? 0) >= 4 && (now.sent ?? 0) <= 8, `sent ${now.sent}`);
    assert.equal(p.stats().received_total, p.stats().unique_total);
    assert.ok(took < 2_000, `stop took ${took} ms`);

    const requests = p.requests.length;
    await sleep(300);
    assert.equal(p.requests.length, requests, 'no sends after stop');
  });

  test('stop() releases rows whose send cannot finish within the drain time', async () => {
    const p = await useProvider({ respond: () => 'hang' });
    await enqueue(schema.pool, 3);
    const w = startWorker(p.url, { providerTimeoutMs: 30_000, drainMs: 300, concurrency: 3 });
    await until(() => p.requests.length === 3, 3_000, 'three sends in flight');
    assert.deepEqual(await statuses(schema.pool), { sending: 3 });

    const began = Date.now();
    await w.stop();
    const took = Date.now() - began;
    assert.ok(took >= 280 && took < 2_000, `stop took ${took} ms`);

    const { rows } = await schema.pool.query('SELECT status, attempts, claimed_at FROM notification_queue');
    for (const row of rows) {
      assert.equal(row.status, 'queued', 'released rows can be claimed by another worker at once');
      assert.equal(row.attempts, 0, 'an attempt cut short by shutdown is not counted');
      assert.equal(row.claimed_at, null);
    }
    assert.equal(w.lines.filter((l) => l.msg === 'send interrupted by shutdown, row released').length, 3);
  });

  test('every line it logs is JSON with ts, level and msg', async () => {
    const p = await useProvider({ respond: (_key, nth) => (nth === 1 ? 500 : 202) });
    await enqueue(schema.pool, 2);
    const w = startWorker(p.url);
    await until(allFinished, 5_000, 'the queue to drain');
    assert.ok(w.lines.length >= 4);
    for (const line of w.lines) {
      assert.ok(!Number.isNaN(Date.parse(String(line.ts))));
      assert.ok(['debug', 'info', 'warn', 'error'].includes(String(line.level)));
      assert.equal(typeof line.msg, 'string');
    }
    const sent = w.lines.find((l) => l.msg === 'notification sent');
    assert.ok(sent);
    assert.equal(typeof sent.queue_id, 'number');
    assert.equal(typeof sent.delivery_seconds, 'number');
  });

  describe('heartbeat file', () => {
    test('is touched at every interval while the loop runs and the database answers', async () => {
      const p = await useProvider();
      const w = startWorker(p.url, { heartbeatIntervalMs: 200 });
      await until(() => existsSync(w.heartbeatFile), 2_000, 'the heartbeat file to appear');
      assert.ok(!Number.isNaN(Date.parse(readFileSync(w.heartbeatFile, 'utf8').trim())), 'it holds the time it was written');

      const seen = new Set<number>();
      for (let i = 0; i < 12; i += 1) {
        seen.add(statSync(w.heartbeatFile).mtimeMs);
        await sleep(100);
      }
      assert.ok(seen.size >= 4, `the file changed ${seen.size} times in 1.2 s`);
      assert.ok(Date.now() - statSync(w.heartbeatFile).mtimeMs < 500);
    });

    test('goes stale when the database stops answering, and is touched again when it is back', async () => {
      const p = await useProvider();
      const w = startWorker(p.url, { heartbeatIntervalMs: 200 });
      await until(() => existsSync(w.heartbeatFile), 2_000, 'the heartbeat file to appear');

      // Stand in for a database that has gone: every query on this worker's pool now fails.
      // (The system tests stop a real PostgreSQL container to show the same thing.)
      const realQuery = w.pool.query.bind(w.pool);
      (w.pool as { query: unknown }).query = () => Promise.reject(new Error('connect ECONNREFUSED'));
      await sleep(450);
      const stale = statSync(w.heartbeatFile).mtimeMs;
      await sleep(900);
      assert.equal(statSync(w.heartbeatFile).mtimeMs, stale, 'the file must not be touched while the database is away');
      assert.ok(Date.now() - stale > 800);
      assert.equal(w.worker.healthy(), false);
      assert.ok(w.lines.some((l) => l.msg === 'database not reachable, will keep trying' && l.level === 'error'));

      (w.pool as { query: unknown }).query = realQuery;
      await until(() => statSync(w.heartbeatFile).mtimeMs > stale, 8_000, 'the heartbeat to resume');
      assert.equal(w.worker.healthy(), true);
      assert.ok(w.lines.some((l) => l.msg === 'database is back'));
    });

    test('is never written when the database has never answered', async () => {
      const w = startWorker('http://127.0.0.1:9', { heartbeatIntervalMs: 100 }, 'postgres://nobody@127.0.0.1:9/nothing');
      await sleep(700);
      assert.equal(existsSync(w.heartbeatFile), false);
      assert.equal(w.worker.healthy(), false);
    });

    test('stops being touched once the worker is stopping', async () => {
      const p = await useProvider();
      const w = startWorker(p.url, { heartbeatIntervalMs: 100 });
      await until(() => existsSync(w.heartbeatFile), 2_000, 'the heartbeat file to appear');
      const file = w.heartbeatFile;
      await w.worker.stop();
      const at = statSync(file).mtimeMs;
      await sleep(350);
      assert.equal(statSync(file).mtimeMs, at);
    });
  });
});

describe('before the API has created the tables', { skip: skipWithoutDatabase }, () => {
  test('the worker waits, creates nothing, and starts sending once the table exists', async () => {
    const schema = await createTestSchema({ tables: false });
    const provider = await startProvider();
    const lines: Record<string, unknown>[] = [];
    const log = createLogger('debug', (line) => lines.push(JSON.parse(line) as Record<string, unknown>));
    const pool = new pg.Pool({ connectionString: schema.url, max: 5 });
    const metrics = createMetrics({ defaults: false });
    const heartbeatFile = join(tmpdir(), `worker-alive-test-${randomBytes(6).toString('hex')}`);
    const worker = new Worker(pool, testConfig(provider.url, heartbeatFile, { heartbeatIntervalMs: 100 }), metrics, log);
    try {
      worker.start();
      await until(() => lines.some((l) => l.msg === 'waiting for the API to create notification_queue'), 3_000, 'the wait to be logged');
      // The database answers, so the worker is alive: restarting it would not create the table.
      await until(() => existsSync(heartbeatFile), 2_000, 'the heartbeat file to appear');
      const { rows } = await schema.pool.query(
        `SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = $1`,
        [schema.name],
      );
      assert.equal(rows[0].n, 0, 'the worker must never create a table');

      await schema.createTables();
      await enqueue(schema.pool, 3);
      await until(async () => (await statuses(schema.pool)).sent === 3, 8_000, 'the rows to be sent');
      assert.ok(lines.some((l) => l.msg === 'queue table found, looking for work'));
      assert.equal(provider.stats().unique_total, 3);
    } finally {
      await worker.stop();
      await pool.end();
      await provider.close();
      rmSync(heartbeatFile, { force: true });
      await schema.drop();
    }
  });
});
