import type { AddressInfo } from 'node:net';
import { createApp } from './app.js';
import { ConfigError, loadConfig, type Config } from './config.js';
import { createLogger, parseLevel } from './log.js';

// Kubernetes and Docker wait 10 seconds by default before SIGKILL. Leave a margin.
const DRAIN_MS = 8_000;

let config: Config;
try {
  config = loadConfig();
} catch (err) {
  const log = createLogger(parseLevel(process.env.LOG_LEVEL));
  log.error('invalid configuration', { error: err instanceof ConfigError ? err.message : String(err) });
  process.exit(1);
}

const log = createLogger(config.logLevel);
const { server, stats } = createApp(config, log);

server.on('error', (err) => {
  log.error('cannot listen', { port: config.port, error: err.message });
  process.exit(1);
});

server.listen(config.port, () => {
  log.info('mock-provider listening', {
    port: (server.address() as AddressInfo).port,
    fail_rate: config.failRate,
    latency_ms: config.latencyMs,
  });
});

let stopping = false;
function shutdown(signal: string): void {
  if (stopping) return;
  stopping = true;
  log.info('shutting down', { signal, ...stats() });
  // Stop accepting, let requests in flight finish, and drop idle keep-alive connections as they appear.
  const idle = setInterval(() => server.closeIdleConnections(), 100);
  const force = setTimeout(() => {
    log.warn('drain timed out, closing the remaining connections');
    server.closeAllConnections();
  }, DRAIN_MS);
  server.close(() => {
    clearInterval(idle);
    clearTimeout(force);
    log.info('stopped');
    process.exit(0);
  });
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
