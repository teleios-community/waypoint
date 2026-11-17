// A stand-in for the provider that lives inside the test process, so that each
// test can decide how it answers. It counts the way mock-provider does:
// received_total is every accepted request, unique_total is distinct idempotency keys.

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';

export interface Request {
  at: number;
  to: string;
  message: string;
  idempotency_key: string;
  status: number | 'hang';
}

export interface FakeProvider {
  url: string;
  /** Every request, accepted or not, in the order it arrived. */
  requests: Request[];
  stats(): { received_total: number; unique_total: number };
  /** How many requests carried this key and were accepted. */
  accepted(key: string): number;
  close(): Promise<void>;
}

export interface Behaviour {
  latencyMs?: number;
  /**
   * Decides the answer to one request: a status code, or 'hang' to never answer.
   * `nth` is 1 for the first request with this idempotency key, 2 for the second, and so on.
   */
  respond?: (key: string, nth: number) => number | 'hang';
}

export async function startProvider(behaviour: Behaviour = {}): Promise<FakeProvider> {
  const requests: Request[] = [];
  const seen = new Map<string, number>();
  const acceptedByKey = new Map<string, number>();
  let received = 0;

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      void (async () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Omit<Request, 'at' | 'status'>;
        const nth = (seen.get(body.idempotency_key) ?? 0) + 1;
        seen.set(body.idempotency_key, nth);
        const status = behaviour.respond?.(body.idempotency_key, nth) ?? 202;
        requests.push({ at: Date.now(), ...body, status });
        if (status === 'hang') return;
        if (behaviour.latencyMs) await sleep(behaviour.latencyMs);
        if (status >= 200 && status < 300) {
          received += 1;
          acceptedByKey.set(body.idempotency_key, (acceptedByKey.get(body.idempotency_key) ?? 0) + 1);
        }
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end('{}');
      })();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    stats: () => ({ received_total: received, unique_total: acceptedByKey.size }),
    accepted: (key) => acceptedByKey.get(key) ?? 0,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
