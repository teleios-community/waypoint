// The mock as a real process: configuration errors, and how SIGTERM ends it.

import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { run, type Running } from './helpers/process.js';

async function listening(p: Running): Promise<string> {
  const deadline = Date.now() + 5_000;
  while (p.line('mock-provider listening') === undefined) {
    if (Date.now() > deadline) throw new Error(`the service did not start: ${p.stderr.join('')}`);
    await sleep(25);
  }
  return `http://127.0.0.1:${Number(p.line('mock-provider listening')?.port)}`;
}

const message = (key: string): string =>
  JSON.stringify({ to: '+2348030000001', message: 'Your coach is boarding at bay 4.', idempotency_key: key });

describe('mock-provider as a process', () => {
  test('SIGTERM: a slow request in flight is answered, idle connections are dropped, exit 0 within 10 seconds', async () => {
    const p = run('server.js', { PORT: '0', LATENCY_MS: '1000' });
    const agent = new http.Agent({ keepAlive: true });
    try {
      const url = await listening(p);
      // Leave an idle keep-alive connection open, as the worker does between messages.
      await new Promise<void>((resolve, reject) => {
        http.get(`${url}/healthz`, { agent }, (res) => res.resume().on('end', resolve)).on('error', reject);
      });

      const pending = fetch(`${url}/messages`, { method: 'POST', body: message('1'), headers: { 'content-type': 'application/json' } });
      await sleep(200);
      const began = Date.now();
      p.child.kill('SIGTERM');
      const res = await pending;
      assert.equal(res.status, 202, 'the request in flight was answered');
      const code = await p.exited;
      const took = Date.now() - began;
      assert.equal(code, 0);
      assert.ok(took < 10_000, `exit took ${took} ms`);
      assert.ok(p.line('stopped'));
      console.log(`# mock-provider SIGTERM with a request in flight: exit code ${code} after ${took} ms`);
    } finally {
      agent.destroy();
      if (p.child.exitCode === null) p.child.kill('SIGKILL');
    }
    assert.deepEqual(p.notJson, [], 'every line on stdout must be a JSON object');
  });

  test('a FAIL_RATE outside 0 to 1 is a configuration error: exit 1 with the reason', async () => {
    const p = run('server.js', { PORT: '0', FAIL_RATE: '30' });
    assert.equal(await p.exited, 1);
    const line = p.line('invalid configuration');
    assert.ok(line);
    assert.match(String(line.error), /FAIL_RATE must be from 0 to 1/);
    assert.deepEqual(p.notJson, []);
  });

  test('logs its settings at start, as JSON', async () => {
    const p = run('server.js', { PORT: '0', FAIL_RATE: '0.2', LATENCY_MS: '50' });
    try {
      await listening(p);
      const line = p.line('mock-provider listening');
      assert.ok(line);
      assert.equal(line.fail_rate, 0.2);
      assert.equal(line.latency_ms, 50);
      assert.equal(line.level, 'info');
    } finally {
      p.child.kill('SIGTERM');
      assert.equal(await p.exited, 0);
    }
  });
});
