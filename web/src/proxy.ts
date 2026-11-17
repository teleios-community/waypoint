import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import https from 'node:https';
import type { ConnectionOptions } from 'node:tls';

// Headers that describe one connection, not the request. They are never passed on.
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'host']);

const UPSTREAM_TIMEOUT_MS = 10_000;

export interface ProxyResult {
  status: number;
  // Set when the API could not be reached, with the reason.
  error?: string;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload), 'cache-control': 'no-store' });
  res.end(payload);
}

// Forwards one request to the API and streams the answer back.
// The upstream sees its own host name, in the Host header and in the TLS handshake: an HTTPS
// upstream that routes by name (Azure Container Apps, for one) answers nothing else.
export function forward(req: IncomingMessage, res: ServerResponse, target: URL, requestId: string, tls: ConnectionOptions = {}): Promise<ProxyResult> {
  return new Promise((resolve) => {
    const headers: Record<string, string | string[]> = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (value !== undefined && !HOP_BY_HOP.has(name)) headers[name] = value;
    }
    headers.host = target.host;
    headers['x-request-id'] = requestId;
    const client = req.socket.remoteAddress ?? '';
    const before = req.headers['x-forwarded-for'];
    headers['x-forwarded-for'] = before ? `${Array.isArray(before) ? before.join(', ') : before}, ${client}` : client;
    headers['x-forwarded-host'] = req.headers['x-forwarded-host'] ?? req.headers.host ?? '';
    headers['x-forwarded-proto'] = req.headers['x-forwarded-proto'] ?? 'http';

    const secure = target.protocol === 'https:';
    const prefix = target.pathname.replace(/\/+$/, '');
    let settled = false;
    const finish = (result: ProxyResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const upstream = (secure ? https : http).request(
      {
        protocol: target.protocol,
        hostname: target.hostname.replace(/^\[|\]$/g, ''),
        port: target.port || (secure ? 443 : 80),
        method: req.method,
        path: `${prefix}${req.url ?? '/'}`,
        headers,
        // A fresh connection for each request: nothing idle for the API to close under us.
        agent: false,
        timeout: UPSTREAM_TIMEOUT_MS,
        ...(secure ? tls : {}),
      },
      (answer) => {
        const out: Record<string, string | string[]> = {};
        for (const [name, value] of Object.entries(answer.headers)) {
          if (value !== undefined && !HOP_BY_HOP.has(name)) out[name] = value;
        }
        out['x-request-id'] = requestId;
        res.writeHead(answer.statusCode ?? 502, out);
        answer.pipe(res);
        answer.on('end', () => finish({ status: answer.statusCode ?? 502 }));
        answer.on('error', (err) => {
          res.destroy();
          finish({ status: answer.statusCode ?? 502, error: err.message });
        });
      },
    );

    upstream.on('timeout', () => {
      upstream.destroy(new Error(`no answer from the API within ${UPSTREAM_TIMEOUT_MS} ms`));
    });
    upstream.on('error', (err: NodeJS.ErrnoException) => {
      if (res.headersSent) {
        res.destroy();
        finish({ status: res.statusCode, error: err.message });
        return;
      }
      const timedOut = err.message.startsWith('no answer from the API');
      sendJson(res, timedOut ? 504 : 502, { error: timedOut ? 'api_timeout' : 'api_unreachable' });
      finish({ status: timedOut ? 504 : 502, error: err.message || err.code || 'connection failed' });
    });
    // If the browser gives up, stop asking the API.
    res.on('close', () => {
      if (!res.writableFinished) upstream.destroy();
    });
    req.pipe(upstream);
  });
}
