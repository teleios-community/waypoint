import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from './app.js';
import { loadConfig, type Config } from './config.js';
import { PgStore } from './db.js';
import { DemoStore } from './demo.js';
import { createLogger, errorMessage, parseLevel } from './log.js';
import { createMetrics } from './metrics.js';
import { Notifier } from './notify.js';
import type { Store } from './store.js';

// Docker and Kubernetes send SIGKILL ten seconds after SIGTERM unless told otherwise. Leave a margin.
const DRAIN_MS = 8_000;

let config: Config;
try {
  config = loadConfig();
} catch (err) {
  createLogger(parseLevel(process.env.LOG_LEVEL)).error('invalid configuration', { error: errorMessage(err) });
  process.exit(1);
}

const log = createLogger(config.logLevel);
for (const warning of config.warnings) log.warn(warning);

let store: Store | null = null;
let database: PgStore | null = null;
if (config.demoMode) {
  store = new DemoStore();
  log.info('demo mode: in-memory timetable, read-only, no database, /internal off, fault switches ignored');
} else if (config.db) {
  try {
    database = new PgStore(config.db, log);
    store = database;
  } catch (err) {
    log.error('database configuration could not be used, /api will answer 503', { error: errorMessage(err) });
  }
} else if (config.dbProblem) {
  log.error('database configuration could not be read, /api will answer 503', { error: config.dbProblem });
} else {
  log.warn('no database configured (DATABASE_URL and PGHOST are unset): /healthz works, /api will answer 503');
}

if (config.faultErrorRate > 0 || config.faultLatencyMs > 0) {
  log.warn('fault switches are on', { FAULT_ERROR_RATE: config.faultErrorRate, FAULT_LATENCY_MS: config.faultLatencyMs });
}

const metrics = createMetrics(() => store?.up() ?? 0);
const notifier = config.notificationsUrl ? new Notifier(config.notificationsUrl, log, metrics.dispatchFailures) : null;
const app = createApp({
  store,
  log,
  metrics,
  notifier,
  faultErrorRate: config.faultErrorRate,
  faultLatencyMs: config.faultLatencyMs,
  internalRoutes: !config.demoMode,
});

const server = createServer((req, res) => app.handle(req, res));
// A proxy in front (NGINX, Envoy) reuses idle connections for about a minute. Keep ours open
// longer than that, or the proxy sends a request down a connection we have just closed.
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;

server.on('error', (err) => {
  log.error('cannot listen', { port: config.port, error: err.message });
  process.exit(1);
});

// Listen first. The database is connected in the background, and the API works without it.
server.listen(config.port, () => {
  log.info('waypoint api listening', {
    port: (server.address() as AddressInfo).port,
    database: config.demoMode ? 'demo' : config.db ? `${config.db.host}:${config.db.port}/${config.db.database}` : 'none',
    sslmode: config.db?.sslMode,
    notifications: notifier ? 'on' : 'off',
    node: process.version,
  });
  database?.start();
});

let stopping = false;
function shutdown(signal: string): void {
  if (stopping) return;
  stopping = true;
  log.info('shutting down', { signal });
  app.beginShutdown();
  // Stop accepting, let requests in flight finish, and close keep-alive connections as they fall idle.
  const idle = setInterval(() => server.closeIdleConnections(), 100);
  const force = setTimeout(() => {
    log.warn('drain timed out, closing the remaining connections');
    server.closeAllConnections();
  }, DRAIN_MS);
  server.close(() => {
    clearInterval(idle);
    clearTimeout(force);
    void (async () => {
      await notifier?.settle();
      await database?.stop().catch((err: unknown) => log.warn('closing the database pool failed', { error: errorMessage(err) }));
      log.info('stopped');
      process.exit(0);
    })();
  });
  server.closeIdleConnections();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
