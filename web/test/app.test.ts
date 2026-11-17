import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { request } from 'node:http';
import { test } from 'node:test';
import { PUBLIC_DIR, deadAddress, startFakeApi, startWeb } from './helpers/app.js';

test('GET / is the page, with a 200, whether or not the API can be reached', async () => {
  const web = await startWeb(await deadAddress());
  try {
    const response = await fetch(`${web.url}/`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /^text\/html/);
    assert.match(await response.text(), /<title>Departures · Waypoint<\/title>/);
    assert.equal((await fetch(`${web.url}/?terminal=LOS-JIB`)).status, 200);
    assert.equal((await fetch(`${web.url}/?terminal=XXX-000`)).status, 200, 'the page decides what to say about an unknown terminal');
  } finally {
    await web.close();
  }
});

test('styles, scripts and images are served with the right types', async () => {
  const web = await startWeb(await deadAddress());
  try {
    const expected: Record<string, RegExp> = {
      '/styles.css': /^text\/css/,
      '/main.js': /^text\/javascript/,
      '/board.js': /^text\/javascript/,
      '/terminals.js': /^text\/javascript/,
      '/logo.svg': /^image\/svg\+xml/,
      '/favicon.svg': /^image\/svg\+xml/,
    };
    for (const [path, type] of Object.entries(expected)) {
      const response = await fetch(`${web.url}${path}`);
      assert.equal(response.status, 200, path);
      assert.match(response.headers.get('content-type') ?? '', type, path);
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
      assert.ok((await response.arrayBuffer()).byteLength > 0);
    }
  } finally {
    await web.close();
  }
});

test('a file that has not changed is answered with 304', async () => {
  const web = await startWeb(await deadAddress());
  try {
    const first = await fetch(`${web.url}/styles.css`);
    const etag = first.headers.get('etag');
    assert.ok(etag);
    assert.equal(first.headers.get('cache-control'), 'no-cache');
    const second = await fetch(`${web.url}/styles.css`, { headers: { 'if-none-match': etag } });
    assert.equal(second.status, 304);
  } finally {
    await web.close();
  }
});

test('unknown paths are 404, and only GET and HEAD are allowed on pages', async () => {
  const web = await startWeb(await deadAddress());
  try {
    assert.equal((await fetch(`${web.url}/nope`)).status, 404);
    assert.equal((await fetch(`${web.url}/../package.json`)).status, 404);
    assert.equal((await fetch(`${web.url}/`, { method: 'POST' })).status, 405);
    const head = await fetch(`${web.url}/`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');
  } finally {
    await web.close();
  }
});

test('/api is forwarded to the API with its path, query string and request id', async () => {
  const api = await startFakeApi();
  const web = await startWeb(api.url);
  try {
    const response = await fetch(`${web.url}/api/departures?terminal=LOS-JIB`, { headers: { 'x-request-id': 'page-load-1' } });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /application\/json/);
    assert.equal(response.headers.get('x-request-id'), 'page-load-1');
    const departures = (await response.json()) as { destination: string }[];
    assert.equal(departures[0]?.destination, 'Abuja');

    assert.equal(api.seen.length, 1);
    const seen = api.seen[0];
    assert.ok(seen);
    assert.equal(seen.method, 'GET');
    assert.equal(seen.url, '/api/departures?terminal=LOS-JIB');
    assert.equal(seen.headers.host, `127.0.0.1:${api.port}`, 'the API sees its own host name, not ours');
    assert.equal(seen.headers['x-request-id'], 'page-load-1');
    assert.equal(seen.headers['x-forwarded-host'], new URL(web.url).host);
    assert.ok(seen.headers['x-forwarded-for']);

    const line = web.logs.find((l) => l.msg === 'request' && l.route === '/api/*');
    assert.ok(line);
    assert.equal(line.level, 'info');
    assert.equal(line.request_id, 'page-load-1');
    assert.equal(line.status, 200);
    assert.equal(typeof line.duration_ms, 'number');
  } finally {
    await web.close();
    await api.close();
  }
});

test('the API answer is passed on as it is: an unknown terminal stays a 404', async () => {
  const api = await startFakeApi();
  const web = await startWeb(api.url);
  try {
    const response = await fetch(`${web.url}/api/departures?terminal=XXX-000`);
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { error: 'unknown_terminal' });
    assert.ok(response.headers.get('x-request-id'));
  } finally {
    await web.close();
    await api.close();
  }
});

test('an API base URL with a path keeps that path in front', async () => {
  const api = await startFakeApi();
  const web = await startWeb(`${api.url}/waypoint/`);
  try {
    await fetch(`${web.url}/api/departures?terminal=LOS-JIB`);
    assert.equal(api.seen[0]?.url, '/waypoint/api/departures?terminal=LOS-JIB');
  } finally {
    await web.close();
    await api.close();
  }
});

test('when the API is down, /api answers 502 with JSON and the page still loads', async () => {
  const web = await startWeb(await deadAddress());
  try {
    const response = await fetch(`${web.url}/api/departures?terminal=LOS-JIB`);
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { error: 'api_unreachable' });
    assert.equal((await fetch(`${web.url}/`)).status, 200);
    const line = web.logs.find((l) => l.msg === 'request' && l.route === '/api/*');
    assert.ok(line);
    assert.equal(line.level, 'error');
    assert.equal(line.status, 502);
  } finally {
    await web.close();
  }
});

test('only /api is forwarded: /internal, /metrics and /healthz never reach the API', async () => {
  const api = await startFakeApi();
  const web = await startWeb(api.url);
  try {
    for (const path of ['/internal/trips', '/internal/trips/1/status', '/metrics', '/healthz', '/apiary']) {
      assert.equal((await fetch(`${web.url}${path}`)).status, 404, path);
    }
    assert.equal((await fetch(`${web.url}/internal/trips/1/status`, { method: 'POST', body: '{"status":"boarding"}' })).status, 405);
    assert.equal(api.seen.length, 0);
  } finally {
    await web.close();
    await api.close();
  }
});

test('the page loads nothing from another origin', () => {
  const html = readFileSync(join(PUBLIC_DIR, 'index.html'), 'utf8');
  const references = [...html.matchAll(/(?:src|href|action)="([^"]+)"/g)].map((m) => m[1] as string);
  assert.ok(references.length >= 4);
  for (const reference of references) {
    assert.ok(reference.startsWith('/') && !reference.startsWith('//'), `${reference} is a path on this site`);
  }
  for (const name of readdirSync(PUBLIC_DIR)) {
    if (!/\.(html|css|js)$/.test(name)) continue;
    const text = readFileSync(join(PUBLIC_DIR, name), 'utf8');
    assert.ok(!/https?:\/\//.test(text), `${name} names no other site`);
    assert.ok(!/@import|url\(/.test(text), `${name} pulls in no other file`);
  }
});

test('the page sends a content security policy that allows only this site', async () => {
  const web = await startWeb(await deadAddress());
  try {
    const policy = (await fetch(`${web.url}/`)).headers.get('content-security-policy') ?? '';
    assert.match(policy, /default-src 'self'/);
  } finally {
    await web.close();
  }
});

// fetch() tidies a path before sending it, so these go out through node:http exactly as written.
function rawStatus(base: string, method: string, path: string): Promise<number> {
  const url = new URL(base);
  return new Promise((resolve, reject) => {
    const req = request({ host: url.hostname, port: url.port, method, path }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    });
    req.on('error', reject);
    req.end(method === 'POST' ? '{"status":"boarding"}' : undefined);
  });
}

test('a path that climbs out of /api is refused and never reaches the API', async () => {
  const api = await startFakeApi();
  const web = await startWeb(api.url);
  try {
    const paths = [
      '/api/../internal/trips/1/status',
      '/api/%2e%2e/internal/trips/1/status',
      '/api/%2E%2E/internal/trips/1/status',
      '/api/..%2finternal/trips/1/status',
      '/api/..\\internal/trips/1/status',
      '/api/.%2e/metrics',
      '/api/../metrics',
      '/api//internal/trips',
      '/api/departures/../../internal/trips',
      '/api/..',
    ];
    for (const path of paths) {
      assert.equal(await rawStatus(web.url, 'POST', path), 400, `POST ${path}`);
      assert.equal(await rawStatus(web.url, 'GET', path), 400, `GET ${path}`);
    }
    assert.equal(api.seen.length, 0, 'nothing was forwarded');
    assert.notEqual(await rawStatus(web.url, 'GET', '/api/departures?terminal=LOS-JIB'), 400);
    assert.notEqual(await rawStatus(web.url, 'GET', '/api/terminals'), 400);
    assert.equal(api.seen.length, 2, 'ordinary API paths are still forwarded');
  } finally {
    await web.close();
    await api.close();
  }
});
