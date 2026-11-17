import { ConfigError } from './db.js';
import { parseLevel, type Level } from './log.js';

export interface Config {
  /** Base address of the provider. Messages go to `${providerUrl}/messages`. */
  providerUrl: string;
  /** How many messages this process sends at the same time. */
  concurrency: number;
  /** A row claimed longer ago than this is taken to belong to a dead worker and is claimed again. */
  visibilityTimeoutSeconds: number;
  /** A row whose send has failed this many times is marked failed. */
  maxAttempts: number;
  metricsPort: number;
  logLevel: Level;

  // The rest has no environment variable. Tests change these; production uses the defaults.

  /** How long to wait for the provider to answer one request. Always shorter than the visibility timeout. */
  providerTimeoutMs: number;
  /** How often to look for work when the queue was empty. */
  pollIntervalMs: number;
  /** Delay before the second attempt. It doubles for each attempt after that, up to backoffMaxMs. */
  backoffBaseMs: number;
  backoffMaxMs: number;
  heartbeatFile: string;
  heartbeatIntervalMs: number;
  /** After SIGTERM: how long sends in flight may take to finish before their rows are released. */
  drainMs: number;
}

function integer(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new ConfigError(`${name} must be a whole number from ${min} to ${max}, got "${raw}"`);
  }
  return n;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const rawUrl = env.PROVIDER_URL;
  if (rawUrl === undefined || rawUrl.trim() === '') {
    throw new ConfigError('PROVIDER_URL is required, for example http://mock-provider:8082');
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ConfigError(`PROVIDER_URL is not a valid URL: "${rawUrl}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ConfigError(`PROVIDER_URL must start with http:// or https://, got "${rawUrl}"`);
  }

  const visibilityTimeoutSeconds = integer(env, 'VISIBILITY_TIMEOUT_SECONDS', 30, 1, 3600);
  return {
    providerUrl: rawUrl.replace(/\/+$/, ''),
    concurrency: integer(env, 'WORKER_CONCURRENCY', 5, 1, 100),
    visibilityTimeoutSeconds,
    maxAttempts: integer(env, 'MAX_ATTEMPTS', 5, 1, 100),
    metricsPort: integer(env, 'METRICS_PORT', 9100, 0, 65535),
    logLevel: parseLevel(env.LOG_LEVEL),
    // A send must be over, one way or the other, well before another worker may take the row.
    providerTimeoutMs: Math.min(5_000, Math.floor((visibilityTimeoutSeconds * 1000) / 3)),
    pollIntervalMs: 1_000,
    backoffBaseMs: 2_000,
    backoffMaxMs: 60_000,
    heartbeatFile: '/tmp/worker-alive',
    heartbeatIntervalMs: 10_000,
    drainMs: 7_000,
  };
}
