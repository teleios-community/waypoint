import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { Agent, get } from 'node:http';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SERVER = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'server.js');

interface Started {
  child: ChildProcess;
  port: number;
  lines: string[];
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

// Runs the built server as its own process, with no database, on a free port.
function startServer(env: Record<string, string> = {}): Promise<Started> {
  const clean: NodeJS.ProcessEnv = { ...process.env };
  for (const name of Object.keys(clean)) {
    if (name.startsWith('PG') || name.startsWith('FAULT_') || ['DATABASE_URL', 'NOTIFICATIONS_URL', 'DEMO_MODE', 'LOG_LEVEL'].includes(name)) delete clean[name];
  }
  const child = spawn(process.execPath, [SERVER], { env: { ...clean, PORT: '0', ...env }, stdio: ['ignore', 'pipe', 'inherit'] });
  const lines: string[] = [];
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
  return new Promise((resolve, reject) => {
    let buffer = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        lines.push(line);
        try {
          const entry = JSON.parse(line) as { msg?: string; port?: number };
          if (entry.msg === 'waypoint api listening' && entry.port) resolve({ child, port: entry.port, lines, exited });
        } catch {
          // The test below reports a line that isn't JSON.
        }
        newline = buffer.indexOf('\n');
      }
    });
    child.on('error', reject);
    void exited.then(({ code }) => reject(new Error(`server exited early with code ${code}`)));
  });
}

function request(port: number, path: string, agent: Agent): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    get({ host: '127.0.0.1', port, path, agent }, (res) => {
      let body = '';
      res.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    }).on('error', reject);
  });
}

test('starts with no database, logs only JSON, and stops soon after SIGTERM with an idle keep-alive connection open', async () => {
  const server = await startServer();
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  try {
    const health = await request(server.port, '/healthz', agent);
    assert.equal(health.status, 200);
    const departures = await request(server.port, '/api/departures?terminal=LOS-JIB', agent);
    assert.equal(departures.status, 503, 'no database, so no departures, but the process is up');
    // The agent now holds one idle connection to the server, as a proxy would.
    assert.equal(Object.values(agent.freeSockets).flat().length, 1);

    const sent = Date.now();
    server.child.kill('SIGTERM');
    const { code, signal } = await server.exited;
    const took = Date.now() - sent;
    assert.equal(signal, null);
    assert.equal(code, 0);
    assert.ok(took < 5_000, `exited ${took} ms after SIGTERM`);

    assert.ok(server.lines.length >= 3);
    for (const line of server.lines) {
      const entry = JSON.parse(line) as Record<string, unknown>;
      assert.ok(typeof entry.ts === 'string' && typeof entry.level === 'string' && typeof entry.msg === 'string', line);
    }
  } finally {
    agent.destroy();
    server.child.kill('SIGKILL');
  }
});

test('a request in flight when SIGTERM arrives is still answered', async () => {
  // The latency switch holds the request open for long enough to send the signal in the middle of it.
  const server = await startServer({ FAULT_LATENCY_MS: '500' });
  const agent = new Agent({ keepAlive: true });
  try {
    const slow = request(server.port, '/api/terminals', agent);
    await new Promise((resolve) => setTimeout(resolve, 150));
    server.child.kill('SIGTERM');
    const answer = await slow;
    assert.equal(answer.status, 503, 'answered (there is no database), not cut off');
    const { code } = await server.exited;
    assert.equal(code, 0);
  } finally {
    agent.destroy();
    server.child.kill('SIGKILL');
  }
});

test('DEMO_MODE serves departures with no database and has no /internal routes', async () => {
  const server = await startServer({ DEMO_MODE: 'true', FAULT_ERROR_RATE: '1' });
  const agent = new Agent();
  try {
    const departures = await request(server.port, '/api/departures?terminal=ABJ-UTK', agent);
    assert.equal(departures.status, 200, 'the fault switch is ignored in demo mode');
    assert.ok((JSON.parse(departures.body) as unknown[]).length >= 1);
    assert.equal((await request(server.port, '/api/departures?terminal=XXX-000', agent)).status, 404);
    assert.equal((await request(server.port, '/internal/trips', agent)).status, 404);
  } finally {
    agent.destroy();
    server.child.kill('SIGTERM');
    await server.exited;
  }
});
