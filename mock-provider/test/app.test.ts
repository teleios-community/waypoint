import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, test } from 'node:test';
import { createApp, type App } from '../src/app.js';
import { ConfigError, loadConfig, type Config } from '../src/config.js';
import { createLogger } from '../src/log.js';

const lines: string[] = [];
const log = createLogger('debug', (line) => lines.push(line));

async function start(config: Partial<Config>, random?: () => number): Promise<{ app: App; url: string }> {
  const app = createApp({ port: 0, failRate: 0, latencyMs: 0, logLevel: 'debug', ...config }, log, random);
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address() as AddressInfo;
  return { app, url: `http://127.0.0.1:${port}` };
}

function stop(app: App): Promise<void> {
  return new Promise((resolve) => {
    app.server.close(() => resolve());
    app.server.closeAllConnections();
  });
}

function post(url: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${url}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

const message = (key: string) => ({ to: '+2348030000001', message: 'Your coach is boarding at bay 4.', idempotency_key: key });

describe('mock-provider', () => {
  let app: App;
  let url: string;

  before(async () => {
    ({ app, url } = await start({}));
  });
  after(() => stop(app));
  beforeEach(() => {
    app.reset();
    lines.length = 0;
  });

  test('GET /healthz answers 200', async () => {
    const res = await fetch(`${url}/healthz`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: 'ok' });
  });

  test('POST /messages answers 202 and counts the message', async () => {
    const res = await post(url, message('1'));
    assert.equal(res.status, 202);
    assert.deepEqual(await res.json(), { status: 'accepted', duplicate: false });
    const stats = await (await fetch(`${url}/stats`)).json();
    assert.deepEqual(stats, { received_total: 1, unique_total: 1, duplicates_total: 0, failed_total: 0 });
  });

  test('a repeated idempotency_key raises received_total but not unique_total', async () => {
    await post(url, message('7'));
    await post(url, message('8'));
    const again = await post(url, message('7'));
    assert.equal(again.status, 202);
    assert.equal(((await again.json()) as { duplicate: boolean }).duplicate, true);
    assert.deepEqual(app.stats(), { received_total: 3, unique_total: 2, duplicates_total: 1, failed_total: 0 });
  });

  test('a numeric idempotency_key is the same key as its string form', async () => {
    await post(url, { ...message('x'), idempotency_key: 42 });
    await post(url, message('42'));
    assert.equal(app.stats().unique_total, 1);
    assert.equal(app.stats().received_total, 2);
  });

  test('bad bodies answer 400 and are not counted', async () => {
    const bad: unknown[] = [
      'not json',
      '[]',
      { message: 'm', idempotency_key: '1' },
      { to: '', message: 'm', idempotency_key: '1' },
      { to: '+234', idempotency_key: '1' },
      { to: '+234', message: 'm' },
      { to: '+234', message: 'm', idempotency_key: '' },
      { to: 5, message: 'm', idempotency_key: '1' },
    ];
    for (const body of bad) {
      const res = await post(url, body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(((await res.json()) as { error: string }).error, 'bad_request');
    }
    assert.equal(app.stats().received_total, 0);
  });

  test('a body over 64 KiB answers 413', async () => {
    const res = await post(url, { ...message('1'), message: 'x'.repeat(70 * 1024) });
    assert.equal(res.status, 413);
    assert.equal(app.stats().received_total, 0);
  });

  test('GET /messages returns the most recent messages first', async () => {
    await post(url, message('1'));
    await post(url, message('2'));
    await post(url, message('3'));
    const list = (await (await fetch(`${url}/messages?limit=2`)).json()) as { idempotency_key: string }[];
    assert.deepEqual(
      list.map((m) => m.idempotency_key),
      ['3', '2'],
    );
  });

  test('only the last 100 messages are kept, the counters keep counting', async () => {
    for (let i = 0; i < 105; i += 1) await post(url, message(String(i)));
    const list = (await (await fetch(`${url}/messages?limit=500`)).json()) as unknown[];
    assert.equal(list.length, 100);
    assert.equal(app.stats().unique_total, 105);
  });

  test('POST /reset clears the counters', async () => {
    await post(url, message('1'));
    const res = await fetch(`${url}/reset`, { method: 'POST' });
    assert.equal(res.status, 204);
    assert.deepEqual(app.stats(), { received_total: 0, unique_total: 0, duplicates_total: 0, failed_total: 0 });
  });

  test('unknown paths answer 404 and wrong methods 405', async () => {
    assert.equal((await fetch(`${url}/nope`)).status, 404);
    assert.equal((await fetch(`${url}/stats`, { method: 'POST' })).status, 405);
    assert.equal((await fetch(`${url}/messages`, { method: 'DELETE' })).status, 405);
  });

  test('every line logged is one JSON object, and request lines carry the agreed fields', async () => {
    await post(url, message('1'), { 'x-request-id': 'req-123' });
    assert.ok(lines.length >= 2);
    const parsed = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    for (const entry of parsed) {
      assert.ok(typeof entry.ts === 'string' && !Number.isNaN(Date.parse(entry.ts)));
      assert.ok(typeof entry.level === 'string');
      assert.ok(typeof entry.msg === 'string');
    }
    const request = parsed.find((entry) => entry.msg === 'request');
    assert.ok(request);
    assert.equal(request.request_id, 'req-123');
    assert.equal(request.route, '/messages');
    assert.equal(request.status, 202);
    assert.equal(typeof request.duration_ms, 'number');
  });

  test('the response carries the request id, the caller\'s when there is one', async () => {
    const res = await post(url, message('1'), { 'x-request-id': 'abc' });
    assert.equal(res.headers.get('x-request-id'), 'abc');
    const other = await fetch(`${url}/healthz`);
    assert.match(other.headers.get('x-request-id') ?? '', /^[0-9a-f-]{36}$/);
  });
});

describe('failure switches', () => {
  test('FAIL_RATE=1 refuses every message with 503 and records nothing', async () => {
    const { app, url } = await start({ failRate: 1 });
    try {
      for (let i = 0; i < 5; i += 1) {
        const res = await post(url, message(String(i)));
        assert.equal(res.status, 503);
        assert.equal(((await res.json()) as { error: string }).error, 'provider_unavailable');
      }
      assert.deepEqual(app.stats(), { received_total: 0, unique_total: 0, duplicates_total: 0, failed_total: 5 });
    } finally {
      await stop(app);
    }
  });

  test('FAIL_RATE refuses that fraction of the requests', async () => {
    // A fixed sequence instead of Math.random: 3 of every 10 draws are below 0.3.
    let n = 0;
    const random = () => (n++ % 10) / 10;
    const { app, url } = await start({ failRate: 0.3 }, random);
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 20; i += 1) statuses.push((await post(url, message(String(i)))).status);
      assert.equal(statuses.filter((s) => s === 503).length, 6);
      assert.equal(statuses.filter((s) => s === 202).length, 14);
      assert.equal(app.stats().failed_total, 6);
      assert.equal(app.stats().received_total, 14);
    } finally {
      await stop(app);
    }
  });

  test('FAIL_RATE does not touch /healthz or /stats', async () => {
    const { app, url } = await start({ failRate: 1 });
    try {
      assert.equal((await fetch(`${url}/healthz`)).status, 200);
      assert.equal((await fetch(`${url}/stats`)).status, 200);
    } finally {
      await stop(app);
    }
  });

  test('LATENCY_MS delays the answer', async () => {
    const { app, url } = await start({ latencyMs: 150 });
    try {
      const started = Date.now();
      const res = await post(url, message('1'));
      assert.equal(res.status, 202);
      assert.ok(Date.now() - started >= 140, `answered after ${Date.now() - started} ms`);
    } finally {
      await stop(app);
    }
  });
});

describe('configuration', () => {
  test('defaults', () => {
    assert.deepEqual(loadConfig({}), { port: 8082, failRate: 0, latencyMs: 0, logLevel: 'info' });
  });

  test('reads PORT, FAIL_RATE, LATENCY_MS and LOG_LEVEL', () => {
    assert.deepEqual(loadConfig({ PORT: '9000', FAIL_RATE: '0.25', LATENCY_MS: '200', LOG_LEVEL: 'debug' }), {
      port: 9000,
      failRate: 0.25,
      latencyMs: 200,
      logLevel: 'debug',
    });
  });

  test('rejects values that make no sense', () => {
    assert.throws(() => loadConfig({ FAIL_RATE: '1.5' }), ConfigError);
    assert.throws(() => loadConfig({ FAIL_RATE: '-0.1' }), ConfigError);
    assert.throws(() => loadConfig({ FAIL_RATE: 'half' }), ConfigError);
    assert.throws(() => loadConfig({ LATENCY_MS: '-5' }), ConfigError);
    assert.throws(() => loadConfig({ PORT: '80.5' }), ConfigError);
    assert.throws(() => loadConfig({ PORT: '70000' }), ConfigError);
  });
});
