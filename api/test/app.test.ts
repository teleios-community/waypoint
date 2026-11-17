import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DemoStore } from '../src/demo.js';
import { StoreUnavailable, type Store } from '../src/store.js';
import { startApp } from './helpers/app.js';

const DEPARTURE_KEYS = ['id', 'destination', 'operator', 'bay', 'scheduled_at', 'status', 'delay_minutes'];

// A store whose database has gone away.
const broken: Store = {
  ready: async () => false,
  up: () => 0,
  terminals: async () => {
    throw new StoreUnavailable();
  },
  departures: async () => {
    throw new StoreUnavailable();
  },
  upcomingTrips: async () => {
    throw new StoreUnavailable();
  },
  setTripStatus: async () => {
    throw new StoreUnavailable();
  },
};

test('/healthz is 200 with a small JSON body when no database is configured', async () => {
  const app = await startApp({ store: null });
  try {
    const response = await fetch(`${app.url}/healthz`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /application\/json/);
    assert.deepEqual(await response.json(), { status: 'ok' });
  } finally {
    await app.close();
  }
});

test('/healthz never touches the database: it is 200 while every database call fails', async () => {
  const app = await startApp({ store: broken });
  try {
    assert.equal((await fetch(`${app.url}/healthz`)).status, 200);
    assert.equal((await fetch(`${app.url}/readyz`)).status, 503);
  } finally {
    await app.close();
  }
});

test('with the database unreachable, /api answers 503', async () => {
  for (const store of [null, broken]) {
    const app = await startApp({ store });
    try {
      const terminals = await fetch(`${app.url}/api/terminals`);
      assert.equal(terminals.status, 503);
      assert.deepEqual(await terminals.json(), { error: 'database_unavailable' });
      assert.equal((await fetch(`${app.url}/api/departures?terminal=LOS-JIB`)).status, 503);
    } finally {
      await app.close();
    }
  }
});

test('/readyz is 200 when the data can be read', async () => {
  const app = await startApp({ store: new DemoStore() });
  try {
    const response = await fetch(`${app.url}/readyz`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: 'ready' });
  } finally {
    await app.close();
  }
});

test('/api/terminals is a JSON array of code, name and city', async () => {
  const app = await startApp({ store: new DemoStore() });
  try {
    const response = await fetch(`${app.url}/api/terminals`);
    assert.equal(response.status, 200);
    const terminals = (await response.json()) as Record<string, string>[];
    assert.equal(terminals.length, 7);
    for (const terminal of terminals) assert.deepEqual(Object.keys(terminal), ['code', 'name', 'city']);
    assert.ok(terminals.some((t) => t.code === 'LOS-JIB' && t.name === 'Jibowu' && t.city === 'Lagos'));
  } finally {
    await app.close();
  }
});

test('/api/departures is a top-level JSON array of at most ten departures', async () => {
  const app = await startApp({ store: new DemoStore() });
  try {
    const response = await fetch(`${app.url}/api/departures?terminal=LOS-JIB`);
    assert.equal(response.status, 200);
    const departures = (await response.json()) as Record<string, unknown>[];
    assert.ok(Array.isArray(departures));
    assert.ok(departures.length >= 1 && departures.length <= 10);
    for (const departure of departures) {
      assert.deepEqual(Object.keys(departure), DEPARTURE_KEYS);
      assert.equal(typeof departure.id, 'number');
      assert.equal(typeof departure.bay, 'string');
      assert.equal(typeof departure.delay_minutes, 'number');
    }
  } finally {
    await app.close();
  }
});

test('an unknown terminal is a 404, a missing terminal is a 400', async () => {
  const app = await startApp({ store: new DemoStore() });
  try {
    const unknown = await fetch(`${app.url}/api/departures?terminal=XXX-000`);
    assert.equal(unknown.status, 404);
    assert.deepEqual(await unknown.json(), { error: 'unknown_terminal' });
    const missing = await fetch(`${app.url}/api/departures`);
    assert.equal(missing.status, 400);
    assert.equal(((await missing.json()) as { error: string }).error, 'missing_parameter');
    assert.equal((await fetch(`${app.url}/api/departures?terminal=`)).status, 400);
  } finally {
    await app.close();
  }
});

test('unknown paths are 404 and the wrong method is 405', async () => {
  const app = await startApp({ store: new DemoStore() });
  try {
    assert.equal((await fetch(`${app.url}/nope`)).status, 404);
    assert.equal((await fetch(`${app.url}/api/nope`)).status, 404);
    const wrong = await fetch(`${app.url}/api/terminals`, { method: 'POST' });
    assert.equal(wrong.status, 405);
    assert.equal(wrong.headers.get('allow'), 'GET');
  } finally {
    await app.close();
  }
});

test('FAULT_ERROR_RATE=1 fails every /api request and nothing else', async () => {
  const app = await startApp({ store: new DemoStore(), faultErrorRate: 1 });
  try {
    for (const path of ['/api/terminals', '/api/departures?terminal=LOS-JIB', '/api/departures?terminal=XXX-000', '/api/anything']) {
      const response = await fetch(`${app.url}${path}`);
      assert.equal(response.status, 500, path);
      assert.deepEqual(await response.json(), { error: 'internal_error' });
    }
    assert.equal((await fetch(`${app.url}/healthz`)).status, 200);
    assert.equal((await fetch(`${app.url}/readyz`)).status, 200);
    assert.equal((await fetch(`${app.url}/metrics`)).status, 200);
    assert.equal((await fetch(`${app.url}/internal/trips`)).status, 200);
    assert.equal(app.logs.filter((l) => l.fault === 'FAULT_ERROR_RATE').length, 4);
  } finally {
    await app.close();
  }
});

test('FAULT_ERROR_RATE is a fraction: 0.2 fails the requests whose draw is under 0.2', async () => {
  const draws = [0.1, 0.5, 0.19, 0.2, 0.99];
  let i = 0;
  const app = await startApp({ store: new DemoStore(), faultErrorRate: 0.2, random: () => draws[i++ % draws.length] as number });
  try {
    const statuses: number[] = [];
    for (let n = 0; n < draws.length; n++) statuses.push((await fetch(`${app.url}/api/terminals`)).status);
    assert.deepEqual(statuses, [500, 200, 500, 200, 200]);
  } finally {
    await app.close();
  }
});

test('FAULT_LATENCY_MS slows /api requests and leaves /healthz alone', async () => {
  const app = await startApp({ store: new DemoStore(), faultLatencyMs: 300 });
  try {
    let started = Date.now();
    assert.equal((await fetch(`${app.url}/healthz`)).status, 200);
    assert.equal((await fetch(`${app.url}/readyz`)).status, 200);
    assert.equal((await fetch(`${app.url}/metrics`)).status, 200);
    assert.ok(Date.now() - started < 250, 'health and metrics are not delayed');
    started = Date.now();
    assert.equal((await fetch(`${app.url}/api/terminals`)).status, 200);
    assert.ok(Date.now() - started >= 290, '/api is delayed');
  } finally {
    await app.close();
  }
});

test('/healthz, /readyz and /metrics are left out of the request metrics', async () => {
  const app = await startApp({ store: new DemoStore() });
  try {
    for (let n = 0; n < 5; n++) {
      await fetch(`${app.url}/healthz`);
      await fetch(`${app.url}/readyz`);
      await fetch(`${app.url}/metrics`);
    }
    await fetch(`${app.url}/api/departures?terminal=LOS-JIB`);
    await fetch(`${app.url}/api/departures?terminal=XXX-000`);
    await fetch(`${app.url}/some/scanner/path`);
    const text = await (await fetch(`${app.url}/metrics`)).text();
    const requestLines = text.split('\n').filter((line) => line.startsWith('http_requests_total{'));
    assert.deepEqual(requestLines.sort(), [
      'http_requests_total{method="GET",route="/api/departures",status="200"} 1',
      'http_requests_total{method="GET",route="/api/departures",status="404"} 1',
      'http_requests_total{method="GET",route="unmatched",status="404"} 1',
    ]);
    assert.ok(!/route="\/(healthz|readyz|metrics)"/.test(text));
    assert.match(text, /http_request_duration_seconds_bucket\{method="GET",route="\/api\/departures",status="200",le="0\.5"\} 1/);
    assert.match(text, /http_request_duration_seconds_count\{method="GET",route="\/api\/departures",status="200"\} 1/);
  } finally {
    await app.close();
  }
});

test('/metrics is Prometheus text', async () => {
  const app = await startApp({ store: new DemoStore() });
  try {
    const response = await fetch(`${app.url}/metrics`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /^text\/plain; version=0\.0\.4/);
    const text = await response.text();
    assert.match(text, /^# TYPE http_requests_total counter$/m);
    assert.match(text, /^# TYPE http_request_duration_seconds histogram$/m);
  } finally {
    await app.close();
  }
});

test('request lines carry request_id, route, status and duration_ms; health checks are debug only', async () => {
  const app = await startApp({ store: new DemoStore() }, 'info');
  try {
    await fetch(`${app.url}/healthz`);
    await fetch(`${app.url}/metrics`);
    const response = await fetch(`${app.url}/api/departures?terminal=LOS-JIB`, { headers: { 'x-request-id': 'lab-9-request' } });
    assert.equal(response.headers.get('x-request-id'), 'lab-9-request');
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(app.logs.length, 1, 'only the /api request is logged at info');
    const line = app.logs[0];
    assert.ok(line);
    assert.equal(line.msg, 'request');
    assert.equal(line.level, 'info');
    assert.equal(line.request_id, 'lab-9-request');
    assert.equal(line.route, '/api/departures');
    assert.equal(line.status, 200);
    assert.equal(typeof line.duration_ms, 'number');
  } finally {
    await app.close();
  }
});

test('a request without X-Request-Id gets one, and an unsafe one is replaced', async () => {
  const app = await startApp({ store: new DemoStore() });
  try {
    const generated = (await fetch(`${app.url}/healthz`)).headers.get('x-request-id') ?? '';
    assert.match(generated, /^[0-9a-f-]{36}$/);
    const replaced = (await fetch(`${app.url}/healthz`, { headers: { 'x-request-id': 'has spaces "and quotes"' } })).headers.get('x-request-id') ?? '';
    assert.match(replaced, /^[0-9a-f-]{36}$/);
  } finally {
    await app.close();
  }
});

test('a failed request is logged at error', async () => {
  const app = await startApp({ store: broken }, 'info');
  try {
    await fetch(`${app.url}/api/terminals`);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const line = app.logs.find((l) => l.msg === 'request');
    assert.ok(line);
    assert.equal(line.level, 'error');
    assert.equal(line.status, 503);
  } finally {
    await app.close();
  }
});

test('demo mode has no /internal routes', async () => {
  const app = await startApp({ store: new DemoStore(), internalRoutes: false });
  try {
    assert.equal((await fetch(`${app.url}/internal/trips`)).status, 404);
    const change = await fetch(`${app.url}/internal/trips/1/status`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"status":"boarding"}' });
    assert.equal(change.status, 404);
    const text = await (await fetch(`${app.url}/metrics`)).text();
    assert.ok(!text.includes('/internal/'), 'and they are counted as unmatched');
  } finally {
    await app.close();
  }
});

test('after shutdown begins, responses ask the client to close the connection', async () => {
  const { createServer } = await import('node:http');
  const { createApp } = await import('../src/app.js');
  const { createLogger } = await import('../src/log.js');
  const { createMetrics } = await import('../src/metrics.js');
  const app = createApp({ store: null, log: createLogger('error', () => undefined), metrics: createMetrics(), notifier: null, faultErrorRate: 0, faultLatencyMs: 0, internalRoutes: true });
  const server = createServer((req, res) => app.handle(req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  try {
    assert.notEqual((await fetch(`http://127.0.0.1:${port}/healthz`)).headers.get('connection'), 'close');
    app.beginShutdown();
    assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).headers.get('connection'), 'close');
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
