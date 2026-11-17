import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ConnectionOptions } from 'node:tls';
import type { Logger } from './log.js';
import { forward } from './proxy.js';
import type { StaticFile } from './static.js';

export interface AppOptions {
  files: Map<string, StaticFile>;
  apiBaseUrl: URL;
  log: Logger;
  // Extra TLS settings for an HTTPS API, such as a private certificate authority. The tests use it.
  tls?: ConnectionOptions;
}

export interface App {
  handle(req: IncomingMessage, res: ServerResponse): void;
  // From now on every response asks the client to close its connection.
  beginShutdown(): void;
}

const REQUEST_ID = /^[A-Za-z0-9._:/=+-]{1,128}$/;

// What a forwarded path may look like: /api, then plain segments. No "%" (so no encoded dot or slash),
// no backslash, no empty segment. Dot segments are refused separately.
const PLAIN_API_PATH = /^\/api(\/[A-Za-z0-9._~-]+)*\/?$/;

// The page loads nothing from anywhere else, and this header makes the browser hold it to that.
const SECURITY_HEADERS = {
  'content-security-policy': "default-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

export function createApp(options: AppOptions): App {
  const { files, apiBaseUrl, log } = options;
  let shuttingDown = false;

  function handle(req: IncomingMessage, res: ServerResponse): void {
    const started = process.hrtime.bigint();
    const incoming = req.headers['x-request-id'];
    const requestId = typeof incoming === 'string' && REQUEST_ID.test(incoming) ? incoming : randomUUID();
    if (shuttingDown) res.setHeader('connection', 'close');

    const path = (req.url ?? '/').split('?')[0] ?? '/';
    const method = req.method ?? 'GET';
    const elapsed = (): number => Math.round(Number(process.hrtime.bigint() - started) / 1e5) / 10;

    // Only /api is forwarded. Nothing else on the API, /internal least of all, is reachable from here.
    if (path === '/api' || path.startsWith('/api/')) {
      // The API resolves "/api/../internal/…" to "/internal/…". A path that could mean anything
      // but itself is refused here and never forwarded.
      if (!PLAIN_API_PATH.test(path) || path.includes('..')) {
        res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8', 'x-request-id': requestId });
        res.end('Bad request\n');
        log.warn('request', { request_id: requestId, method, route: '/api/*', status: 400, duration_ms: elapsed(), refused: 'path' });
        return;
      }
      void forward(req, res, apiBaseUrl, requestId, options.tls).then((result) => {
        const fields = { request_id: requestId, method, route: '/api/*', status: result.status, duration_ms: elapsed() };
        if (result.error) log.error('request', { ...fields, error: result.error, upstream: apiBaseUrl.origin });
        else log.log(result.status >= 500 ? 'error' : 'info', 'request', fields);
      });
      return;
    }

    res.setHeader('x-request-id', requestId);
    const done = (status: number, route: string): void => {
      // Pages and assets are logged at debug: on a cluster most of these are health checks.
      log.debug('request', { request_id: requestId, method, route, status, duration_ms: elapsed() });
    };

    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { allow: 'GET, HEAD', 'content-type': 'text/plain; charset=utf-8' });
      res.end('Method not allowed\n');
      return done(405, 'static');
    }

    const file = files.get(path);
    if (!file) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS });
      res.end('Not found\n');
      return done(404, 'static');
    }

    // no-cache means "check with me before using your copy". The ETag makes that check cheap.
    const headers = { 'content-type': file.contentType, etag: file.etag, 'cache-control': 'no-cache', ...SECURITY_HEADERS };
    if (req.headers['if-none-match'] === file.etag) {
      res.writeHead(304, headers);
      res.end();
      return done(304, path === '/' ? '/' : 'static');
    }
    res.writeHead(200, { ...headers, 'content-length': file.body.length });
    res.end(method === 'HEAD' ? undefined : file.body);
    done(200, path === '/' ? '/' : 'static');
  }

  return {
    handle,
    beginShutdown: () => {
      shuttingDown = true;
    },
  };
}
