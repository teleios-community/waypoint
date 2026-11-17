import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, test } from 'node:test';
import pg from 'pg';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/log.js';
import { createMetrics, type Metrics } from '../src/metrics.js';
import { createDepthReader } from '../src/queue.js';
import { createTestSchema, skipWithoutDatabase, type TestSchema } from './helpers/schema.js';

const lines: string[] = [];
const log = createLogger('debug', (line) => lines.push(line));
const logged = (): Record<string, unknown>[] => lines.map((line) => JSON.parse(line) as Record<string, unknown>);

interface Running {
  server: http.Server;
  url: string;
  metrics: Metrics;
}

async function start(pool: pg.Pool): Promise<Running> {
  const metrics = createMetrics({ defaults: false });
  // minIntervalMs 0: every scrape in a test reads the database again.
  const depth = createDepthReader(pool, metrics, log, { minIntervalMs: 0, waitMs: 2_000 });
  const server = createApp({ pool, log, metrics, depth });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, metrics };
}

function stop(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

const body = {
  trip_id: 1234,
  booking_ref: 'TRC-7F3K9Q',
  to: '+2348030000001',
  kind: 'boarding',
  message: 'Your coach to Abuja is boarding at bay 4, Jibowu.',
};

function notify(url: string, payload: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${url}/notify`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof payload === 'string' ? payload : JSON.stringify(payload),
  });
}

/** The value of an unlabelled metric in Prometheus text format. */
async function metric(url: string, name: string): Promise<number> {
  const text = await (await fetch(`${url}/metrics`)).text();
  const line = text.split('\n').find((l) => l.startsWith(`${name} `));
  assert.ok(line, `${name} is not in /metrics:\n${text}`);
  return Number(line.split(' ')[1]);
}

describe('notifications with PostgreSQL', { skip: skipWithoutDatabase }, () => {
  let schema: TestSchema;
  let app: Running;

  before(async () => {
    schema = await createTestSchema();
    app = await start(schema.pool);
  });
  after(async () => {
    await stop(app.server);
    await schema.drop();
  });
  beforeEach(async () => {
    await schema.pool.query('TRUNCATE notification_queue RESTART IDENTITY');
    lines.length = 0;
  });

  test('POST /notify writes one row to notification_queue and answers 202 with its id', async () => {
    const res = await notify(app.url, body);
    assert.equal(res.status, 202);
    const { id } = (await res.json()) as { id: number };
    assert.equal(typeof id, 'number');

    const { rows } = await schema.pool.query('SELECT * FROM notification_queue');
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.equal(Number(row.id), id);
    assert.equal(Number(row.trip_id), 1234);
    assert.equal(row.booking_ref, 'TRC-7F3K9Q');
    assert.equal(row.recipient, '+2348030000001');
    assert.equal(row.kind, 'boarding');
    assert.equal(row.message, body.message);
    assert.equal(row.status, 'queued');
    assert.equal(row.attempts, 0);
    assert.equal(row.claimed_at, null);
    assert.equal(row.sent_at, null);
    assert.ok(row.next_attempt_at <= new Date(), 'the row can be claimed straight away');
  });

  test('each request gets its own row and its own id', async () => {
    const ids = new Set<number>();
    for (let i = 0; i < 5; i += 1) {
      const res = await notify(app.url, { ...body, booking_ref: `TRC-00000${i}` });
      ids.add(((await res.json()) as { id: number }).id);
    }
    assert.equal(ids.size, 5);
    const { rows } = await schema.pool.query('SELECT count(*)::int AS n FROM notification_queue');
    assert.equal(rows[0].n, 5);
  });

  test('a bad body answers 400 and writes nothing', async () => {
    for (const payload of ['{not json', '[]', { ...body, kind: 'cancelled' }, { ...body, to: '' }, { ...body, trip_id: 'x' }]) {
      const res = await notify(app.url, payload);
      assert.equal(res.status, 400, JSON.stringify(payload));
      const json = (await res.json()) as { error: string; detail: string };
      assert.equal(json.error, 'bad_request');
      assert.ok(json.detail.length > 0);
    }
    const { rows } = await schema.pool.query('SELECT count(*)::int AS n FROM notification_queue');
    assert.equal(rows[0].n, 0);
  });

  test('a body over 16 KiB answers 413', async () => {
    const res = await notify(app.url, { ...body, message: 'x'.repeat(20 * 1024) });
    assert.equal(res.status, 413);
  });

  test('notifications_enqueued_total counts accepted requests only', async () => {
    const before = await metric(app.url, 'notifications_enqueued_total');
    await notify(app.url, body);
    await notify(app.url, body);
    await notify(app.url, { ...body, kind: 'nope' });
    assert.equal(await metric(app.url, 'notifications_enqueued_total'), before + 2);
  });

  test('notifications_queue_depth counts queued and sending rows, not sent or failed', async () => {
    assert.equal(await metric(app.url, 'notifications_queue_depth'), 0);
    for (let i = 0; i < 4; i += 1) await notify(app.url, body);
    assert.equal(await metric(app.url, 'notifications_queue_depth'), 4);

    await schema.pool.query(`UPDATE notification_queue SET status = 'sending', claimed_at = now() WHERE id = 1`);
    assert.equal(await metric(app.url, 'notifications_queue_depth'), 4, 'a row being sent is still in the queue');

    await schema.pool.query(`UPDATE notification_queue SET status = 'sent', sent_at = now() WHERE id = 1`);
    await schema.pool.query(`UPDATE notification_queue SET status = 'failed' WHERE id = 2`);
    assert.equal(await metric(app.url, 'notifications_queue_depth'), 2);
  });

  test('notifications_queue_depth rises while nothing takes rows off the queue', async () => {
    const seen: number[] = [];
    for (let round = 0; round < 3; round += 1) {
      for (let i = 0; i < 10; i += 1) await notify(app.url, body);
      seen.push(await metric(app.url, 'notifications_queue_depth'));
    }
    assert.deepEqual(seen, [10, 20, 30]);
  });

  test('/metrics is Prometheus text with the two metrics and their types', async () => {
    const res = await fetch(`${app.url}/metrics`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /^text\/plain/);
    const text = await res.text();
    assert.match(text, /^# TYPE notifications_enqueued_total counter$/m);
    assert.match(text, /^# TYPE notifications_queue_depth gauge$/m);
    assert.match(text, /^notifications_enqueued_total \d+$/m);
    assert.match(text, /^notifications_queue_depth \d+$/m);
  });

  test('GET /healthz answers 200', async () => {
    const res = await fetch(`${app.url}/healthz`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: 'ok' });
  });

  test('GET /readyz answers 200 when the queue table is there', async () => {
    const res = await fetch(`${app.url}/readyz`);
    assert.equal(res.status, 200);
  });

  test('request lines are JSON with request_id, route, status and duration_ms', async () => {
    await notify(app.url, body, { 'x-request-id': 'trip-change-42' });
    const line = logged().find((entry) => entry.msg === 'request' && entry.route === '/notify');
    assert.ok(line);
    assert.equal(line.request_id, 'trip-change-42');
    assert.equal(line.status, 202);
    assert.equal(line.level, 'info');
    assert.equal(typeof line.duration_ms, 'number');
    assert.equal(typeof line.queue_id, 'number');
    assert.ok(!Number.isNaN(Date.parse(String(line.ts))));
  });

  test('the response carries X-Request-Id, the caller\'s when there is one', async () => {
    const mine = await notify(app.url, body, { 'x-request-id': 'abc-1' });
    assert.equal(mine.headers.get('x-request-id'), 'abc-1');
    const generated = await notify(app.url, body);
    assert.match(generated.headers.get('x-request-id') ?? '', /^[0-9a-f-]{36}$/);
  });

  test('unknown paths answer 404, wrong methods 405', async () => {
    assert.equal((await fetch(`${app.url}/`)).status, 404);
    assert.equal((await fetch(`${app.url}/notify`)).status, 405);
    assert.equal((await fetch(`${app.url}/metrics`, { method: 'POST' })).status, 405);
  });
});

describe('before the API has created the tables', { skip: skipWithoutDatabase }, () => {
  let schema: TestSchema;
  let app: Running;

  before(async () => {
    schema = await createTestSchema({ tables: false });
    app = await start(schema.pool);
  });
  after(async () => {
    await stop(app.server);
    await schema.drop();
  });

  test('the service is up, refuses with 503, and creates nothing', async () => {
    assert.equal((await fetch(`${app.url}/healthz`)).status, 200);

    const res = await notify(app.url, body);
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { error: 'queue_not_ready' });

    const ready = await fetch(`${app.url}/readyz`);
    assert.equal(ready.status, 503);
    assert.deepEqual(await ready.json(), { status: 'unavailable', reason: 'queue_not_ready' });

    assert.equal(await metric(app.url, 'notifications_queue_depth'), 0);
    assert.equal(await metric(app.url, 'notifications_enqueued_total'), 0);

    const { rows } = await schema.pool.query(
      `SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = $1`,
      [schema.name],
    );
    assert.equal(rows[0].n, 0, 'the service must never create a table');
  });

  test('it starts working as soon as the tables exist, with no restart', async () => {
    await schema.createTables();
    const res = await notify(app.url, body);
    assert.equal(res.status, 202);
    assert.equal((await fetch(`${app.url}/readyz`)).status, 200);
    assert.equal(await metric(app.url, 'notifications_queue_depth'), 1);
  });

  test('if the table goes away the gauge keeps its last value instead of vanishing', async () => {
    await notify(app.url, body);
    assert.equal(await metric(app.url, 'notifications_queue_depth'), 2);
    await schema.pool.query('ALTER TABLE notification_queue RENAME TO notification_queue_gone');
    try {
      assert.equal(await metric(app.url, 'notifications_queue_depth'), 2);
      assert.ok(logged().some((entry) => entry.msg === 'cannot read the queue depth, keeping the last value'));
    } finally {
      await schema.pool.query('ALTER TABLE notification_queue_gone RENAME TO notification_queue');
    }
  });
});

describe('with no database at all', () => {
  let pool: pg.Pool;
  let app: Running;

  before(async () => {
    // Nothing listens on port 9 of the loopback address.
    pool = new pg.Pool({ host: '127.0.0.1', port: 9, user: 'nobody', database: 'nothing', connectionTimeoutMillis: 500 });
    pool.on('error', () => undefined);
    app = await start(pool);
  });
  after(async () => {
    await stop(app.server);
    await pool.end();
  });

  test('GET /healthz still answers 200: it never touches the database', async () => {
    const res = await fetch(`${app.url}/healthz`);
    assert.equal(res.status, 200);
  });

  test('POST /notify answers 503', async () => {
    lines.length = 0;
    const res = await notify(app.url, body);
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { error: 'database_unavailable' });
    const line = logged().find((entry) => entry.msg === 'request' && entry.route === '/notify');
    assert.ok(line);
    assert.equal(line.level, 'error');
    assert.equal(line.status, 503);
    assert.ok(String(line.error).length > 0);
  });

  test('GET /readyz answers 503', async () => {
    const res = await fetch(`${app.url}/readyz`);
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { status: 'unavailable', reason: 'database_unavailable' });
  });

  test('GET /metrics still answers, with the gauge present', async () => {
    const res = await fetch(`${app.url}/metrics`);
    assert.equal(res.status, 200);
    assert.match(await res.text(), /^notifications_queue_depth 0$/m);
  });
});
