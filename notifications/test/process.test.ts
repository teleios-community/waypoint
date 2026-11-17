// The service as a real process: how it starts with no database, and how SIGTERM ends it.

import assert from 'node:assert/strict';
import http from 'node:http';
import { after, afterEach, before, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { run, type Running } from './helpers/process.js';
import { createTestSchema, skipWithoutDatabase, type TestSchema } from './helpers/schema.js';

async function listening(p: Running): Promise<string> {
  const deadline = Date.now() + 5_000;
  while (p.line('notifications listening') === undefined) {
    if (Date.now() > deadline) throw new Error(`the service did not start: ${p.stderr.join('')}`);
    await sleep(25);
  }
  return `http://127.0.0.1:${Number(p.line('notifications listening')?.port)}`;
}

const body = JSON.stringify({
  trip_id: 7,
  booking_ref: 'TRC-7F3K9Q',
  to: '+2348030000001',
  kind: 'bay_changed',
  message: 'Your coach to Abuja now leaves from bay 6, Jibowu.',
});

/** POST /notify on a connection that is kept open afterwards, as a client that reuses connections does. */
function notifyKeepAlive(url: string, agent: http.Agent): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request(`${url}/notify`, { method: 'POST', agent, headers: { 'content-type': 'application/json' } }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    });
    req.on('error', reject);
    req.end(body);
  });
}

describe('notifications as a process', { skip: skipWithoutDatabase }, () => {
  let schema: TestSchema;
  const processes: Running[] = [];

  before(async () => {
    schema = await createTestSchema();
  });
  after(async () => {
    await schema.drop();
  });
  afterEach(async () => {
    for (const p of processes.splice(0)) {
      if (p.child.exitCode === null && p.child.signalCode === null) p.child.kill('SIGKILL');
      await p.exited;
      assert.deepEqual(p.notJson, [], 'every line on stdout must be a JSON object');
    }
  });

  test('SIGTERM: exits 0 within 10 seconds, even with idle keep-alive connections open', async () => {
    const p = run('server.js', { DATABASE_URL: schema.url, PORT: '0' });
    processes.push(p);
    const url = await listening(p);

    const agent = new http.Agent({ keepAlive: true, maxSockets: 4 });
    try {
      const codes = await Promise.all([1, 2, 3, 4].map(() => notifyKeepAlive(url, agent)));
      assert.deepEqual(codes, [202, 202, 202, 202]);
      assert.ok(Object.values(agent.freeSockets).flat().length >= 1, 'the client is holding idle connections open');

      const began = Date.now();
      p.child.kill('SIGTERM');
      const code = await p.exited;
      const took = Date.now() - began;
      assert.equal(code, 0);
      assert.ok(took < 10_000, `exit took ${took} ms`);
      assert.ok(p.line('shutting down'));
      assert.ok(p.line('stopped'));
      console.log(`# notifications SIGTERM with idle keep-alive connections: exit code ${code} after ${took} ms`);
    } finally {
      agent.destroy();
    }
    const { rows } = await schema.pool.query('SELECT count(*)::int AS n FROM notification_queue');
    assert.equal(rows[0].n, 4);
  });

  test('SIGTERM: a request in flight is answered before the process exits', async () => {
    const p = run('server.js', { DATABASE_URL: schema.url, PORT: '0' });
    processes.push(p);
    const url = await listening(p);
    await schema.pool.query('TRUNCATE notification_queue RESTART IDENTITY');

    // Hold a lock that makes the INSERT wait, so the request is still in flight when SIGTERM arrives.
    const blocker = await schema.pool.connect();
    await blocker.query('BEGIN');
    await blocker.query('LOCK TABLE notification_queue IN ACCESS EXCLUSIVE MODE');
    const pending = fetch(`${url}/notify`, { method: 'POST', body, headers: { 'content-type': 'application/json' } });
    await sleep(300);
    p.child.kill('SIGTERM');
    await sleep(300);
    assert.equal(p.child.exitCode, null, 'the process waits for the request in flight');
    await blocker.query('COMMIT');
    blocker.release();

    const res = await pending;
    assert.equal(res.status, 202);
    assert.equal(await p.exited, 0);
    const { rows } = await schema.pool.query('SELECT count(*)::int AS n FROM notification_queue');
    assert.equal(rows[0].n, 1);
  });
});

describe('notifications with no database', () => {
  test('starts, answers /healthz, refuses /notify with 503, and stops cleanly', async () => {
    const p = run('server.js', { DATABASE_URL: 'postgres://nobody@127.0.0.1:9/nothing', PORT: '0' });
    try {
      const url = await listening(p);
      assert.equal((await fetch(`${url}/healthz`)).status, 200);
      const res = await fetch(`${url}/notify`, { method: 'POST', body, headers: { 'content-type': 'application/json' } });
      assert.equal(res.status, 503);
      const metrics = await fetch(`${url}/metrics`);
      assert.equal(metrics.status, 200);
      assert.match(await metrics.text(), /^notifications_queue_depth 0$/m);
      await sleep(300);
      assert.ok(p.line('database not reachable, will keep trying'));
      assert.equal(p.child.exitCode, null);
    } finally {
      p.child.kill('SIGTERM');
      assert.equal(await p.exited, 0);
    }
    assert.deepEqual(p.notJson, []);
  });

  test('a DATABASE_URL that is not a URL is a configuration error: exit 1 with the reason', async () => {
    const p = run('server.js', { DATABASE_URL: 'db:5432', PORT: '0' });
    assert.equal(await p.exited, 1);
    const line = p.line('invalid configuration');
    assert.ok(line);
    assert.equal(line.level, 'error');
    assert.deepEqual(p.notJson, []);
  });
});
