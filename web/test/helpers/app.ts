import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import type { ConnectionOptions } from 'node:tls';
import { fileURLToPath } from 'node:url';
import { createApp } from '../../src/app.js';
import { createLogger, type Level } from '../../src/log.js';
import { loadStaticFiles } from '../../src/static.js';

// The built site: npm test compiles the browser code and copies public/ here first.
export const PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'public');

export interface LogLine {
  ts: string;
  level: Level;
  msg: string;
  [field: string]: unknown;
}

export interface Running {
  url: string;
  logs: LogLine[];
  close(): Promise<void>;
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
}

function closer(server: Server): () => Promise<void> {
  return () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
}

export async function startWeb(apiBaseUrl: string, tls?: ConnectionOptions): Promise<Running> {
  const logs: LogLine[] = [];
  const log = createLogger('debug', (line) => logs.push(JSON.parse(line) as LogLine));
  const app = createApp({ files: loadStaticFiles(PUBLIC_DIR), apiBaseUrl: new URL(apiBaseUrl), log, tls });
  const server = createServer((req, res) => app.handle(req, res));
  const port = await listen(server);
  return { url: `http://127.0.0.1:${port}`, logs, close: closer(server) };
}

export interface Seen {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
}

export interface FakeApi {
  url: string;
  port: number;
  seen: Seen[];
  close(): Promise<void>;
}

// A stand-in for the API: remembers what it was asked and answers a little like the real one.
export function fakeApiHandler(seen: Seen[]): Parameters<typeof createServer>[1] {
  return (req, res) => {
    seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers });
    const url = new URL(req.url ?? '/', 'http://api');
    const send = (status: number, body: unknown): void => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    if (url.pathname !== '/api/departures') return send(404, { error: 'not_found' });
    if (url.searchParams.get('terminal') !== 'LOS-JIB') return send(404, { error: 'unknown_terminal' });
    send(200, [{ id: 1, destination: 'Abuja', operator: 'Sahel Line', bay: '4', scheduled_at: '2026-12-24T06:30:00+01:00', status: 'scheduled', delay_minutes: 0 }]);
  };
}

export async function startFakeApi(): Promise<FakeApi> {
  const seen: Seen[] = [];
  const server = createServer(fakeApiHandler(seen));
  const port = await listen(server);
  return { url: `http://127.0.0.1:${port}`, port, seen, close: closer(server) };
}

// An address nothing is listening on.
export async function deadAddress(): Promise<string> {
  const server = createServer();
  const port = await listen(server);
  await closer(server)();
  return `http://127.0.0.1:${port}`;
}
