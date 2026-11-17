import type { AddressInfo } from 'node:net';
import type pg from 'pg';
import { loadConfig, type Config } from './config.js';
import { createPool, errorMessage, poolConfig } from './db.js';
import { createLogger, parseLevel } from './log.js';
import { Worker } from './loop.js';
import { createMetrics, createMetricsServer } from './metrics.js';

// Kubernetes and Docker wait 10 seconds by default before SIGKILL.
const EXIT_DEADLINE_MS = 9_500;

let config: Config;
let dbConfig: pg.PoolConfig;
try {
  config = loadConfig();
  // One connection per send in flight, and two to spare for claiming.
  dbConfig = poolConfig(process.env, { applicationName: 'waypoint-worker', max: config.concurrency + 2 });
} catch (err) {
  createLogger(parseLevel(process.env.LOG_LEVEL)).error('invalid configuration', { error: errorMessage(err) });
  process.exit(1);
}

const log = createLogger(config.logLevel);
const pool = createPool(dbConfig, (err) => log.warn('idle database connection lost', { error: err.message }));
const metrics = createMetrics();
const metricsServer = createMetricsServer(metrics);
// A worker whose loop has died does nothing. Exit, and let whatever runs it start a new one.
const worker = new Worker(pool, config, metrics, log, () => process.exit(1));

metricsServer.on('error', (err) => {
  log.error('cannot listen for metrics', { port: config.metricsPort, error: err.message });
  process.exit(1);
});

metricsServer.listen(config.metricsPort, () => {
  log.info('worker started', {
    metrics_port: (metricsServer.address() as AddressInfo).port,
    provider_url: config.providerUrl,
    concurrency: config.concurrency,
    visibility_timeout_seconds: config.visibilityTimeoutSeconds,
    max_attempts: config.maxAttempts,
    heartbeat_file: config.heartbeatFile,
  });
  // The worker starts whether or not the database is there, and keeps trying until it is.
  worker.start();
});

let stopping = false;
function shutdown(signal: string): void {
  if (stopping) return;
  stopping = true;
  log.info('shutting down', { signal });
  setTimeout(() => {
    log.error('shutdown took too long, exiting anyway');
    process.exit(1);
  }, EXIT_DEADLINE_MS).unref();

  worker
    .stop()
    .then(() => {
      metricsServer.close();
      metricsServer.closeAllConnections();
      return pool.end();
    })
    .catch((err: unknown) => log.warn('error while shutting down', { error: errorMessage(err) }))
    .finally(() => {
      log.info('stopped');
      process.exit(0);
    });
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
