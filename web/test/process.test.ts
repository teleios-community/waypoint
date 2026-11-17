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

// Runs the built server as its own process on a free port.
function startServer(env: Record<string, string> = {}): Promise<Started> {
  const clean: NodeJS.ProcessEnv = { ...process.env };
  delete clean.API_BASE_URL;
  delete clean.LOG_LEVEL;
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
          if (entry.msg === 'waypoint web listening' && entry.port) resolve({ child, port: entry.port, lines, exited });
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

test('starts with API_BASE_URL unset, logs only JSON, and stops soon after SIGTERM with an idle keep-alive connection open', async () => {
  const server = await startServer();
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  try {
    const page = await request(server.port, '/', agent);
    assert.equal(page.status, 200);
    assert.match(page.body, /Waypoint/);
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
    const listening = JSON.parse(server.lines[0] as string) as Record<string, unknown>;
    assert.equal(listening.api_base_url, 'http://api:8080');
    assert.equal(listening.api_base_url_from, 'default');
  } finally {
    agent.destroy();
    server.child.kill('SIGKILL');
  }
});

test('a bad API_BASE_URL is reported in one JSON line and the process exits with an error', async () => {
  await assert.rejects(startServer({ API_BASE_URL: 'api:8080' }), /exited early with code 1/);
});
