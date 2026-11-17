import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp, type AppOptions } from '../../src/app.js';
import { createLogger, type Level } from '../../src/log.js';
import { createMetrics, type Metrics } from '../../src/metrics.js';

export interface LogLine {
  ts: string;
  level: Level;
  msg: string;
  [field: string]: unknown;
}

export interface Running {
  url: string;
  logs: LogLine[];
  metrics: Metrics;
  close(): Promise<void>;
}

// The app on a free port, with its log lines kept in memory.
export async function startApp(options: Partial<AppOptions> = {}, level: Level = 'debug'): Promise<Running> {
  const logs: LogLine[] = [];
  const log = createLogger(level, (line) => logs.push(JSON.parse(line) as LogLine));
  const metrics = options.metrics ?? createMetrics(() => options.store?.up() ?? 0);
  const app = createApp({
    store: null,
    notifier: null,
    faultErrorRate: 0,
    faultLatencyMs: 0,
    internalRoutes: true,
    ...options,
    log: options.log ?? log,
    metrics,
  });
  const server: Server = createServer((req, res) => app.handle(req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    logs,
    metrics,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

// A stand-in for another service: records what it is sent and answers as told.
export interface FakeService {
  url: string;
  requests: { method: string; path: string; headers: Record<string, string | string[] | undefined>; body: unknown }[];
  close(): Promise<void>;
}

export async function startFake(answer: { status: number; body?: unknown; delayMs?: number } = { status: 202, body: { id: 1 } }): Promise<FakeService> {
  const requests: FakeService['requests'] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      let body: unknown = text;
      try {
        body = JSON.parse(text);
      } catch {
        // keep the text
      }
      requests.push({ method: req.method ?? '', path: req.url ?? '', headers: req.headers, body });
      setTimeout(() => {
        res.writeHead(answer.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(answer.body ?? {}));
      }, answer.delayMs ?? 0);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
