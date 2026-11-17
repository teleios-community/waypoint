import { randomUUID } from 'node:crypto';
import http from 'node:http';
import type pg from 'pg';
import { errorMessage, isMissingTable } from './db.js';
import type { Logger } from './log.js';
import type { Metrics } from './metrics.js';
import { enqueue, queueReady, type DepthReader } from './queue.js';
import { validateNotify } from './validate.js';

const REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const MAX_BODY_BYTES = 16 * 1024;

export interface AppDeps {
  pool: pg.Pool;
  log: Logger;
  metrics: Metrics;
  depth: DepthReader;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly detail?: string,
  ) {
    super(detail ?? code);
  }
}

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        // Keep reading (and discarding) so the caller can receive the 413.
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) reject(new HttpError(413, 'body_too_large'));
      else resolve(Buffer.concat(chunks));
    });
    req.on('error', reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

export function createApp({ pool, log, metrics, depth }: AppDeps): http.Server {
  const notify = async (req: http.IncomingMessage, res: http.ServerResponse, extra: Record<string, unknown>): Promise<void> => {
    let body: unknown;
    try {
      body = JSON.parse((await readBody(req)).toString('utf8'));
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(400, 'bad_request', 'the body is not valid JSON');
    }
    const checked = validateNotify(body);
    if (!checked.ok) throw new HttpError(400, 'bad_request', checked.detail);

    let id: number;
    try {
      id = await enqueue(pool, checked.value);
    } catch (err) {
      // Nothing was queued. The caller (the API) doesn't retry: see the README.
      extra.error = isMissingTable(err) ? 'notification_queue does not exist yet' : errorMessage(err);
      throw new HttpError(503, isMissingTable(err) ? 'queue_not_ready' : 'database_unavailable');
    }
    metrics.enqueued.inc();
    extra.queue_id = id;
    extra.kind = checked.value.kind;
    sendJson(res, 202, { id });
  };

  const route = async (req: http.IncomingMessage, res: http.ServerResponse, path: string, extra: Record<string, unknown>): Promise<void> => {
    const method = req.method ?? 'GET';

    // Liveness. Never touches the database: a database outage must not restart this service.
    if (path === '/healthz' && method === 'GET') return sendJson(res, 200, { status: 'ok' });

    // Readiness. 200 only when a notification could be queued right now.
    if (path === '/readyz' && method === 'GET') {
      try {
        await queueReady(pool);
      } catch (err) {
        return sendJson(res, 503, {
          status: 'unavailable',
          reason: isMissingTable(err) ? 'queue_not_ready' : 'database_unavailable',
        });
      }
      return sendJson(res, 200, { status: 'ready' });
    }

    if (path === '/metrics' && method === 'GET') {
      await depth.refresh();
      const text = await metrics.registry.metrics();
      res.writeHead(200, { 'content-type': metrics.registry.contentType });
      res.end(text);
      return;
    }

    if (path === '/notify' && method === 'POST') return notify(req, res, extra);

    if (['/healthz', '/readyz', '/metrics', '/notify'].includes(path)) throw new HttpError(405, 'method_not_allowed');
    throw new HttpError(404, 'not_found');
  };

  return http.createServer((req, res) => {
    const started = process.hrtime.bigint();
    // The caller's id is kept when it looks like one; anything else gets a new id.
    const incoming = req.headers['x-request-id'];
    const requestId = typeof incoming === 'string' && REQUEST_ID.test(incoming) ? incoming : randomUUID();
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    const extra: Record<string, unknown> = {};
    res.setHeader('x-request-id', requestId);

    res.on('finish', () => {
      const fields = {
        request_id: requestId,
        method: req.method,
        route: path,
        status: res.statusCode,
        duration_ms: Number((process.hrtime.bigint() - started) / 1_000_000n),
        ...extra,
      };
      // Probes and scrapes arrive every few seconds; keep them out of the log unless asked.
      if (path === '/healthz' || path === '/readyz' || path === '/metrics') log.debug('request', fields);
      else if (res.statusCode >= 500) log.error('request', fields);
      else log.info('request', fields);
    });

    route(req, res, path, extra).catch((err: unknown) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (err instanceof HttpError) {
        sendJson(res, err.status, err.detail ? { error: err.code, detail: err.detail } : { error: err.code });
        return;
      }
      extra.error = errorMessage(err);
      sendJson(res, 500, { error: 'internal_error' });
    });
  });
}
