import type { AddressInfo } from 'node:net';
import { createApp } from './app.js';
import { loadConfig, type Config } from './config.js';
import { createPool, errorMessage, poolConfig } from './db.js';
import { createLogger, parseLevel } from './log.js';
import { createMetrics } from './metrics.js';
import { createDepthReader, watchQueueTable } from './queue.js';
import type pg from 'pg';

// Kubernetes and Docker wait 10 seconds by default before SIGKILL. Leave a margin.
const DRAIN_MS = 8_000;

let config: Config;
let dbConfig: pg.PoolConfig;
try {
  config = loadConfig();
  dbConfig = poolConfig(process.env, { applicationName: 'waypoint-notifications', max: 5 });
} catch (err) {
  createLogger(parseLevel(process.env.LOG_LEVEL)).error('invalid configuration', { error: errorMessage(err) });
  process.exit(1);
}

const log = createLogger(config.logLevel);
const pool = createPool(dbConfig, (err) => log.warn('idle database connection lost', { error: err.message }));
const metrics = createMetrics();
const depth = createDepthReader(pool, metrics, log);
const server = createApp({ pool, log, metrics, depth });
const watcher = watchQueueTable(pool, log);

server.on('error', (err) => {
  log.error('cannot listen', { port: config.port, error: err.message });
  process.exit(1);
});

// The service listens whether or not the database is there: POST /notify answers 503 until it is.
server.listen(config.port, () => {
  log.info('notifications listening', { port: (server.address() as AddressInfo).port });
});

let stopping = false;
function shutdown(signal: string): void {
  if (stopping) return;
  stopping = true;
  log.info('shutting down', { signal });
  watcher.stop();
  // Stop accepting, let requests in flight finish, and drop idle keep-alive connections as they appear.
  const idle = setInterval(() => server.closeIdleConnections(), 100);
  const force = setTimeout(() => {
    log.warn('drain timed out, closing the remaining connections');
    server.closeAllConnections();
  }, DRAIN_MS);
  server.close(() => {
    clearInterval(idle);
    clearTimeout(force);
    pool
      .end()
      .catch((err: unknown) => log.warn('closing the database pool failed', { error: errorMessage(err) }))
      .finally(() => {
        log.info('stopped');
        process.exit(0);
      });
  });
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
