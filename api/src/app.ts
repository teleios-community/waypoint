import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { errorMessage, type Logger } from './log.js';
import { METRICS_CONTENT_TYPE, type Metrics } from './metrics.js';
import type { Notifier } from './notify.js';
import { STATUSES, StoreUnavailable, type StatusChange, type Store, type TripStatus } from './store.js';

export interface AppOptions {
  // null when no database is configured: /healthz still answers, /api answers 503.
  store: Store | null;
  log: Logger;
  metrics: Metrics;
  notifier: Notifier | null;
  // Fraction of /api/* requests answered with a 500, from FAULT_ERROR_RATE.
  faultErrorRate: number;
  // Delay added to every /api/* request, from FAULT_LATENCY_MS.
  faultLatencyMs: number;
  // False in DEMO_MODE: the /internal routes don't exist there.
  internalRoutes: boolean;
  random?: () => number;
}

export interface App {
  handle(req: IncomingMessage, res: ServerResponse): void;
  // From now on every response asks the client to close its connection.
  beginShutdown(): void;
}

// Health checks and scrapes are not passenger traffic. They are left out of the request
// metrics, so that probes don't water down the error ratio, and logged only at debug.
const UNCOUNTED = new Set(['/healthz', '/readyz', '/metrics']);

const KNOWN_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const REQUEST_ID = /^[A-Za-z0-9._:/=+-]{1,128}$/;
const TRIP_STATUS_PATH = /^\/internal\/trips\/([0-9]{1,15})\/status$/;
const MAX_BODY_BYTES = 16 * 1024;
const MAX_DELAY_MINUTES = 300;

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly body: Record<string, unknown>,
    readonly headers: Record<string, string> = {},
  ) {
    super(String(body.error ?? status));
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(payload);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, { error: 'body_too_large' });
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, { error: 'invalid_json', message: 'The body must be JSON, for example {"status":"boarding"}' });
  }
}

function parseStatusChange(body: unknown): StatusChange {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new HttpError(400, { error: 'invalid_body', message: 'The body must be a JSON object' });
  }
  const { status, delay_minutes: delay, bay } = body as Record<string, unknown>;
  if (typeof status !== 'string' || !(STATUSES as readonly string[]).includes(status)) {
    throw new HttpError(400, { error: 'invalid_status', allowed: STATUSES });
  }
  const change: StatusChange = { status: status as TripStatus };
  if (delay !== undefined) {
    if (typeof delay !== 'number' || !Number.isInteger(delay) || delay < 0 || delay > MAX_DELAY_MINUTES) {
      throw new HttpError(400, { error: 'invalid_delay_minutes', message: `delay_minutes must be a whole number from 0 to ${MAX_DELAY_MINUTES}` });
    }
    change.delay_minutes = delay;
  }
  if (bay !== undefined) {
    if (typeof bay !== 'string' || bay.trim() === '' || bay.length > 8) {
      throw new HttpError(400, { error: 'invalid_bay', message: 'bay must be a short piece of text, for example "6"' });
    }
    change.bay = bay.trim();
  }
  return change;
}

export function createApp(options: AppOptions): App {
  const { store, log, metrics, notifier } = options;
  const random = options.random ?? Math.random;
  let shuttingDown = false;

  function requireStore(): Store {
    if (!store) throw new StoreUnavailable('no database configured');
    return store;
  }

  // The name a request is logged and counted under. A fixed, short list: never the raw path.
  function routeName(path: string): string {
    if (UNCOUNTED.has(path) || path === '/api/terminals' || path === '/api/departures') return path;
    if (options.internalRoutes && path === '/internal/trips') return path;
    if (options.internalRoutes && TRIP_STATUS_PATH.test(path)) return '/internal/trips/:id/status';
    return 'unmatched';
  }

  async function route(req: IncomingMessage, res: ServerResponse, url: URL, requestId: string, note: (fields: Record<string, unknown>) => void): Promise<void> {
    const method = req.method === 'HEAD' ? 'GET' : (req.method ?? 'GET');
    const path = url.pathname;
    const only = (allowed: string): void => {
      if (method !== allowed) throw new HttpError(405, { error: 'method_not_allowed' }, { allow: allowed });
    };

    if (path === '/healthz') {
      only('GET');
      // Deliberately knows nothing about the database: the process is alive and serving.
      return sendJson(res, 200, { status: 'ok' });
    }

    if (path === '/readyz') {
      only('GET');
      const ready = store ? await store.ready() : false;
      return sendJson(res, ready ? 200 : 503, { status: ready ? 'ready' : 'unavailable' });
    }

    if (path === '/metrics') {
      only('GET');
      const text = metrics.render();
      res.writeHead(200, { 'content-type': METRICS_CONTENT_TYPE, 'content-length': Buffer.byteLength(text) });
      res.end(text);
      return;
    }

    if (path.startsWith('/api/')) {
      // The fault switches. They apply here and nowhere else.
      if (options.faultLatencyMs > 0) await sleep(options.faultLatencyMs);
      if (options.faultErrorRate > 0 && random() < options.faultErrorRate) {
        note({ fault: 'FAULT_ERROR_RATE' });
        return sendJson(res, 500, { error: 'internal_error' });
      }
    }

    if (path === '/api/terminals') {
      only('GET');
      return sendJson(res, 200, await requireStore().terminals());
    }

    if (path === '/api/departures') {
      only('GET');
      const terminal = url.searchParams.get('terminal');
      if (terminal === null || terminal === '') {
        throw new HttpError(400, { error: 'missing_parameter', message: 'Say which terminal, for example /api/departures?terminal=LOS-JIB' });
      }
      const departures = await requireStore().departures(terminal);
      if (departures === null) throw new HttpError(404, { error: 'unknown_terminal' });
      return sendJson(res, 200, departures);
    }

    if (options.internalRoutes && path === '/internal/trips') {
      only('GET');
      const raw = url.searchParams.get('limit');
      const limit = raw === null ? 50 : Number(raw);
      if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
        throw new HttpError(400, { error: 'invalid_limit', message: 'limit must be a whole number from 1 to 1000' });
      }
      return sendJson(res, 200, await requireStore().upcomingTrips(limit));
    }

    const tripStatus = options.internalRoutes ? TRIP_STATUS_PATH.exec(path) : null;
    if (tripStatus) {
      only('POST');
      const change = parseStatusChange(await readJson(req));
      const result = await requireStore().setTripStatus(Number(tripStatus[1]), change);
      if (!result) throw new HttpError(404, { error: 'unknown_trip' });
      // The change is saved. Telling passengers is best effort and doesn't hold up the answer.
      notifier?.dispatch(result.trip, result.bookings, change.status, requestId);
      return sendJson(res, 200, result.trip);
    }

    throw new HttpError(404, { error: 'not_found' });
  }

  function handle(req: IncomingMessage, res: ServerResponse): void {
    const started = process.hrtime.bigint();
    const incoming = req.headers['x-request-id'];
    const requestId = typeof incoming === 'string' && REQUEST_ID.test(incoming) ? incoming : randomUUID();
    res.setHeader('x-request-id', requestId);
    if (shuttingDown) res.setHeader('connection', 'close');

    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://waypoint.internal');
    } catch {
      url = new URL('http://waypoint.internal/invalid');
    }
    const method = KNOWN_METHODS.has(req.method ?? '') ? (req.method as string) : 'OTHER';
    const name = routeName(url.pathname);
    const counted = !UNCOUNTED.has(name);
    const extra: Record<string, unknown> = {};
    log.debug('request received', { request_id: requestId, method, path: url.pathname });

    res.on('close', () => {
      const seconds = Number(process.hrtime.bigint() - started) / 1e9;
      const fields = { request_id: requestId, method, route: name, status: res.statusCode, duration_ms: Math.round(seconds * 10_000) / 10, ...extra };
      if (!res.writableFinished) {
        log.debug('client went away before the response was sent', fields);
        return;
      }
      if (counted) {
        const labels = { method, route: name, status: String(res.statusCode) };
        metrics.requests.inc(labels);
        metrics.duration.observe(labels, seconds);
      }
      log.log(!counted ? 'debug' : res.statusCode >= 500 ? 'error' : 'info', 'request', fields);
    });

    route(req, res, url, requestId, (fields) => Object.assign(extra, fields)).catch((err: unknown) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (err instanceof HttpError) {
        sendJson(res, err.status, err.body, err.headers);
      } else if (err instanceof StoreUnavailable) {
        extra.error = err.message;
        sendJson(res, 503, { error: 'database_unavailable' }, { 'retry-after': '5' });
      } else {
        extra.error = errorMessage(err);
        log.error('unexpected error', { request_id: requestId, error: errorMessage(err), stack: err instanceof Error ? err.stack : undefined });
        sendJson(res, 500, { error: 'internal_error' });
      }
    });
  }

  return {
    handle,
    beginShutdown: () => {
      shuttingDown = true;
    },
  };
}
