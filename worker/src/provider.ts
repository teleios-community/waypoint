import { errorMessage } from './db.js';
import type { Claimed } from './queue.js';

export class ProviderError extends Error {}

function describe(err: unknown, timeoutMs: number): string {
  if (err instanceof Error && err.name === 'TimeoutError') return `no answer from the provider within ${timeoutMs} ms`;
  // fetch wraps the network error: the useful part (ECONNREFUSED, ENOTFOUND) is in `cause`.
  const cause = err instanceof Error ? err.cause : undefined;
  if (cause !== undefined) {
    const code = (cause as { code?: unknown }).code;
    return `cannot reach the provider: ${typeof code === 'string' ? `${code} ` : ''}${errorMessage(cause)}`.trim();
  }
  return `cannot reach the provider: ${errorMessage(err)}`;
}

/**
 * Sends one message. Resolves when the provider accepts it (any 2xx), throws ProviderError otherwise.
 *
 * The queue id goes along as `idempotency_key`. Delivery is at least once, so a
 * provider can be given the same message twice; the key is how it can tell.
 */
export async function send(
  providerUrl: string,
  row: Claimed,
  timeoutMs: number,
  shutdown: AbortSignal,
): Promise<void> {
  const timeout = AbortSignal.timeout(timeoutMs);
  let response: Response;
  try {
    response = await fetch(`${providerUrl}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ to: row.recipient, message: row.message, idempotency_key: row.id }),
      signal: AbortSignal.any([timeout, shutdown]),
    });
  } catch (err) {
    if (shutdown.aborted && !timeout.aborted) throw err;
    throw new ProviderError(describe(err, timeoutMs));
  }
  // The body is of no use, but an unread body keeps the connection from being reused.
  await response.arrayBuffer().catch(() => undefined);
  if (!response.ok) throw new ProviderError(`the provider answered ${response.status}`);
}
