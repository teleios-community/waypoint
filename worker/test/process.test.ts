// These tests run the worker as a real process, because what they check only a
// process can show: what a SIGKILL leaves behind, and how SIGTERM ends.

import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { run, type Running } from './helpers/process.js';
import { startProvider, type FakeProvider } from './helpers/provider.js';
import { enqueue, statuses, until } from './helpers/queue.js';
import { createTestSchema, skipWithoutDatabase, type TestSchema } from './helpers/schema.js';

describe('the worker as a process', { skip: skipWithoutDatabase }, () => {
  let schema: TestSchema;
  let provider: FakeProvider | undefined;
  const processes: Running[] = [];

  function startWorker(providerUrl: string, env: Record<string, string> = {}): Running {
    const p = run('worker.js', {
      DATABASE_URL: schema.url,
      PROVIDER_URL: providerUrl,
      METRICS_PORT: '0',
      ...env,
    });
    processes.push(p);
    return p;
  }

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
    for (const p of processes.splice(0)) {
      if (p.child.exitCode === null && p.child.signalCode === null) p.child.kill('SIGKILL');
      await p.exited;
      assert.deepEqual(p.notJson, [], 'every line on stdout must be a JSON object');
    }
    await provider?.close();
    provider = undefined;
  });

  test('SIGKILL in the middle of sending loses nothing: every row reaches the provider, a few of them twice', async () => {
    const TOTAL = 400;
    provider = await startProvider({ latencyMs: 30 });
    const ids = await enqueue(schema.pool, TOTAL);

    // Its own application name, so that its database sessions can be told apart from everything else's.
    const firstName = `crash-test-${process.pid}`;
    const firstUrl = new URL(schema.url);
    firstUrl.searchParams.set('application_name', firstName);
    const first = startWorker(provider.url, { VISIBILITY_TIMEOUT_SECONDS: '2', DATABASE_URL: firstUrl.toString() });
    await until(() => (provider?.stats().received_total ?? 0) >= 150, 20_000, 'the first worker to be well into the queue');
    const sessions = async (): Promise<number> => {
      const r = await schema.pool.query<{ n: string }>('SELECT count(*) AS n FROM pg_stat_activity WHERE application_name = $1', [firstName]);
      return Number(r.rows[0]?.n);
    };
    assert.ok((await sessions()) >= 1, 'the first worker connects under its own application name');
    first.child.kill('SIGKILL');
    assert.equal(await first.exited, 'SIGKILL');

    // PostgreSQL finishes a statement it has already received before it notices the client has gone,
    // so a claim or a "sent" from the dead worker can still commit after the kill. Wait until its
    // sessions have ended: only then is the table everything it left behind.
    await until(async () => (await sessions()) === 0, 10_000, "the killed worker's database sessions to end");

    // What the dead worker left behind: rows it had claimed and never finished.
    const stuck = await schema.pool.query<{ id: string }>(`SELECT id FROM notification_queue WHERE status = 'sending'`);
    const stuckIds = new Set(stuck.rows.map((r) => r.id));
    const atKill = await statuses(schema.pool);
    assert.ok(stuckIds.size >= 1 && stuckIds.size <= 5, `${stuckIds.size} rows were in flight at the kill`);
    assert.ok((atKill.queued ?? 0) > 0, 'the kill happened under load, with rows still queued');

    const second = startWorker(provider.url, { VISIBILITY_TIMEOUT_SECONDS: '2' });
    await until(async () => (await statuses(schema.pool)).sent === TOTAL, 30_000, 'every row to be sent');

    const stats = provider.stats();
    assert.equal(stats.unique_total, TOTAL, 'nothing was lost');
    for (const id of ids) assert.ok(provider.accepted(id) >= 1, `row ${id} never reached the provider`);

    // Duplicates: only rows that were in flight when the worker died, and each at most twice.
    const duplicated = ids.filter((id) => provider !== undefined && provider.accepted(id) > 1);
    assert.equal(stats.received_total - stats.unique_total, duplicated.length);
    for (const id of duplicated) {
      assert.ok(stuckIds.has(id), `row ${id} was sent twice but was not in flight at the kill`);
      assert.equal(provider.accepted(id), 2);
    }
    assert.ok(duplicated.length <= stuckIds.size);

    // The rows the dead worker held were claimed a second time; nothing else was.
    const retried = await schema.pool.query<{ id: string }>('SELECT id FROM notification_queue WHERE attempts > 1');
    assert.deepEqual(new Set(retried.rows.map((r) => r.id)), stuckIds);

    console.log(
      `# crash test: enqueued ${TOTAL}, in flight at SIGKILL ${stuckIds.size}, ` +
        `received_total ${stats.received_total}, unique_total ${stats.unique_total}, duplicates ${duplicated.length}`,
    );
    second.child.kill('SIGTERM');
    assert.equal(await second.exited, 0);
  });

  test('SIGTERM: sends in flight finish, nothing stays claimed, and the process exits 0 well within 10 seconds', async () => {
    provider = await startProvider({ latencyMs: 400 });
    await enqueue(schema.pool, 60);
    const worker = startWorker(provider.url);
    await until(() => (provider?.requests.length ?? 0) >= 5, 10_000, 'five sends in flight');

    const began = Date.now();
    worker.child.kill('SIGTERM');
    const code = await worker.exited;
    const took = Date.now() - began;

    assert.equal(code, 0);
    assert.ok(took < 10_000, `exit took ${took} ms`);
    const now = await statuses(schema.pool);
    assert.equal(now.sending ?? 0, 0, 'no row is left claimed');
    assert.equal(now.sent, provider.stats().unique_total, 'what the provider accepted is marked sent');
    assert.equal(provider.stats().received_total, provider.stats().unique_total, 'and nothing was sent twice');
    assert.equal((now.sent ?? 0) + (now.queued ?? 0), 60);
    assert.ok(worker.line('shutting down'));
    assert.ok(worker.line('stopped'));
    console.log(`# SIGTERM with 5 sends in flight: exit code ${code} after ${took} ms, ${now.sent} sent, ${now.queued} left queued, 0 sending`);
  });

  test('two worker processes on one queue: every row is sent exactly once', async () => {
    const TOTAL = 500;
    provider = await startProvider({ latencyMs: 10 });
    await enqueue(schema.pool, TOTAL);
    const a = startWorker(provider.url);
    const b = startWorker(provider.url);
    await until(async () => (await statuses(schema.pool)).sent === TOTAL, 30_000, 'every row to be sent');

    assert.deepEqual(provider.stats(), { received_total: TOTAL, unique_total: TOTAL });
    const sentBy = (p: Running): number => p.lines.filter((l) => l.msg === 'notification sent').length;
    assert.equal(sentBy(a) + sentBy(b), TOTAL);
    assert.ok(sentBy(a) > 0 && sentBy(b) > 0);
    const { rows } = await schema.pool.query('SELECT max(attempts)::int AS most FROM notification_queue');
    assert.equal(rows[0].most, 1);
    console.log(`# two workers: ${TOTAL} rows, worker A sent ${sentBy(a)}, worker B sent ${sentBy(b)}, received_total ${TOTAL}, unique_total ${TOTAL}`);
  });

  test('serves /metrics on METRICS_PORT with the agreed names', async () => {
    provider = await startProvider();
    await enqueue(schema.pool, 3);
    const worker = startWorker(provider.url);
    await until(() => worker.line('worker started') !== undefined, 5_000, 'the worker to start');
    await until(async () => (await statuses(schema.pool)).sent === 3, 10_000, 'three rows sent');
    const port = Number(worker.line('worker started')?.metrics_port);
    const text = await (await fetch(`http://127.0.0.1:${port}/metrics`)).text();
    assert.match(text, /^notifications_sent_total\{result="ok"\} 3$/m);
    assert.match(text, /^notifications_sent_total\{result="failed"\} 0$/m);
    assert.match(text, /^notification_delivery_seconds_bucket\{le="60"\} 3$/m);
    assert.match(text, /^notification_delivery_seconds_count 3$/m);
  });
});

describe('the worker with a bad or missing configuration', () => {
  test('without PROVIDER_URL it says why and exits 1', async () => {
    const worker = run('worker.js', { DATABASE_URL: 'postgres://nobody@127.0.0.1:9/nothing', METRICS_PORT: '0' });
    assert.equal(await worker.exited, 1);
    const line = worker.line('invalid configuration');
    assert.ok(line);
    assert.equal(line.level, 'error');
    assert.match(String(line.error), /PROVIDER_URL is required/);
    assert.deepEqual(worker.notJson, []);
  });

  test('with no database it stays up, keeps trying, and still stops cleanly on SIGTERM', async () => {
    const worker = run('worker.js', {
      DATABASE_URL: 'postgres://nobody@127.0.0.1:9/nothing',
      PROVIDER_URL: 'http://127.0.0.1:9',
      METRICS_PORT: '0',
    });
    try {
      await until(() => worker.line('database not reachable, will keep trying') !== undefined, 5_000, 'the failure to be logged');
      await sleep(1_500);
      assert.equal(worker.child.exitCode, null, 'the worker must not exit because the database is away');
      const port = Number(worker.line('worker started')?.metrics_port);
      assert.equal((await fetch(`http://127.0.0.1:${port}/metrics`)).status, 200);
    } finally {
      const began = Date.now();
      worker.child.kill('SIGTERM');
      assert.equal(await worker.exited, 0);
      assert.ok(Date.now() - began < 10_000);
    }
    assert.deepEqual(worker.notJson, []);
  });
});
