import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Config } from './config.js';
import type { Logger } from './log.js';

const REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const MAX_BODY_BYTES = 64 * 1024;
const KEPT_MESSAGES = 100;

export interface RecordedMessage {
  received_at: string;
  to: string;
  message: string;
  idempotency_key: string;
  duplicate: boolean;
}

export interface Stats {
  /** Every request that was accepted (answered 202), duplicates included. */
  received_total: number;
  /** Distinct idempotency keys among the accepted requests. */
  unique_total: number;
  /** received_total minus unique_total: messages the provider was given more than once. */
  duplicates_total: number;
  /** Requests refused with 503 because of FAIL_RATE. They are not in received_total. */
  failed_total: number;
}

export interface App {
  server: http.Server;
  stats(): Stats;
  reset(): void;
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
        // Keep reading (and discarding) so the client can receive the 413.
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

interface MessageBody {
  to: string;
  message: string;
  idempotency_key: string;
}

export function parseMessage(raw: Buffer): MessageBody {
  let body: unknown;
  try {
    body = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new HttpError(400, 'bad_request', 'the body is not valid JSON');
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new HttpError(400, 'bad_request', 'the body must be a JSON object');
  }
  const { to, message, idempotency_key: key } = body as Record<string, unknown>;
  if (typeof to !== 'string' || to.trim() === '') {
    throw new HttpError(400, 'bad_request', '"to" must be a non-empty string');
  }
  if (typeof message !== 'string' || message.trim() === '') {
    throw new HttpError(400, 'bad_request', '"message" must be a non-empty string');
  }
  if (!(typeof key === 'string' && key !== '') && !(typeof key === 'number' && Number.isFinite(key))) {
    throw new HttpError(400, 'bad_request', '"idempotency_key" must be a non-empty string');
  }
  return { to, message, idempotency_key: String(key) };
}

/**
 * Builds the HTTP server. `random` decides which requests FAIL_RATE refuses; tests replace it.
 */
export function createApp(config: Config, log: Logger, random: () => number = Math.random): App {
  const keys = new Set<string>();
  const recent: RecordedMessage[] = [];
  let received = 0;
  let failed = 0;

  const stats = (): Stats => ({
    received_total: received,
    unique_total: keys.size,
    duplicates_total: received - keys.size,
    failed_total: failed,
  });

  const reset = (): void => {
    keys.clear();
    recent.length = 0;
    received = 0;
    failed = 0;
  };

  const sendJson = (res: http.ServerResponse, status: number, body: unknown): void => {
    const payload = JSON.stringify(body);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(payload),
    });
    res.end(payload);
  };

  const postMessage = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const msg = parseMessage(await readBody(req));
    if (config.latencyMs > 0) await sleep(config.latencyMs);
    if (config.failRate > 0 && random() < config.failRate) {
      failed += 1;
      throw new HttpError(503, 'provider_unavailable', 'refused on purpose (FAIL_RATE)');
    }
    const duplicate = keys.has(msg.idempotency_key);
    keys.add(msg.idempotency_key);
    received += 1;
    recent.push({ received_at: new Date().toISOString(), ...msg, duplicate });
    if (recent.length > KEPT_MESSAGES) recent.shift();
    log.info('message accepted', { to: msg.to, idempotency_key: msg.idempotency_key, duplicate });
    sendJson(res, 202, { status: 'accepted', duplicate });
  };

  const route = async (req: http.IncomingMessage, res: http.ServerResponse, path: string, url: URL): Promise<void> => {
    const method = req.method ?? 'GET';
    if (path === '/healthz' && method === 'GET') return sendJson(res, 200, { status: 'ok' });
    if (path === '/stats' && method === 'GET') return sendJson(res, 200, stats());
    if (path === '/messages' && method === 'POST') return postMessage(req, res);
    if (path === '/messages' && method === 'GET') {
      const asked = Number(url.searchParams.get('limit') ?? 20);
      const limit = Number.isInteger(asked) && asked > 0 ? Math.min(asked, KEPT_MESSAGES) : 20;
      return sendJson(res, 200, recent.slice(-limit).reverse());
    }
    if (path === '/reset' && method === 'POST') {
      reset();
      log.info('counters reset');
      res.writeHead(204).end();
      return;
    }
    if (['/healthz', '/stats', '/messages', '/reset'].includes(path)) {
      throw new HttpError(405, 'method_not_allowed');
    }
    throw new HttpError(404, 'not_found');
  };

  const server = http.createServer((req, res) => {
    const started = process.hrtime.bigint();
    // The caller's id is kept when it looks like one; anything else gets a new id.
    const incoming = req.headers['x-request-id'];
    const requestId = typeof incoming === 'string' && REQUEST_ID.test(incoming) ? incoming : randomUUID();
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname;
    res.setHeader('x-request-id', requestId);

    res.on('finish', () => {
      const fields = {
        request_id: requestId,
        method: req.method,
        route: path,
        status: res.statusCode,
        duration_ms: Number((process.hrtime.bigint() - started) / 1_000_000n),
      };
      // Probes and people polling /stats would drown the messages, so those lines are debug.
      if (path === '/healthz' || path === '/stats') log.debug('request', fields);
      else log.info('request', fields);
    });

    route(req, res, path, url).catch((err: unknown) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (err instanceof HttpError) {
        sendJson(res, err.status, err.detail ? { error: err.code, detail: err.detail } : { error: err.code });
        return;
      }
      log.error('request failed', { request_id: requestId, error: err instanceof Error ? err.message : String(err) });
      sendJson(res, 500, { error: 'internal_error' });
    });
  });

  return { server, stats, reset };
}
