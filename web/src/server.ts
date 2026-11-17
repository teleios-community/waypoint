import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { loadConfig, type Config } from './config.js';
import { createLogger, errorMessage, parseLevel } from './log.js';
import { loadStaticFiles, type StaticFile } from './static.js';

// Docker and Kubernetes send SIGKILL ten seconds after SIGTERM unless told otherwise. Leave a margin.
const DRAIN_MS = 8_000;

let config: Config;
let files: Map<string, StaticFile>;
try {
  config = loadConfig();
  // The built site sits beside this file: dist/public.
  files = loadStaticFiles(join(dirname(fileURLToPath(import.meta.url)), 'public'));
} catch (err) {
  createLogger(parseLevel(process.env.LOG_LEVEL)).error('cannot start', { error: errorMessage(err) });
  process.exit(1);
}

const log = createLogger(config.logLevel);
for (const warning of config.warnings) log.warn(warning);

const app = createApp({ files, apiBaseUrl: config.apiBaseUrl, log });
const server = createServer((req, res) => app.handle(req, res));
// A proxy in front (NGINX, Envoy) reuses idle connections for about a minute. Keep ours open
// longer than that, or the proxy sends a request down a connection we have just closed.
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;

server.on('error', (err) => {
  log.error('cannot listen', { port: config.port, error: err.message });
  process.exit(1);
});

server.listen(config.port, () => {
  log.info('waypoint web listening', {
    port: (server.address() as AddressInfo).port,
    api_base_url: config.apiBaseUrl.origin + config.apiBaseUrl.pathname.replace(/\/+$/, ''),
    api_base_url_from: process.env.API_BASE_URL?.trim() ? 'API_BASE_URL' : 'default',
    node: process.version,
  });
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
    log.info('stopped');
    process.exit(0);
  });
  server.closeIdleConnections();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
