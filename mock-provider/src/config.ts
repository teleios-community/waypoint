import { parseLevel, type Level } from './log.js';

export interface Config {
  port: number;
  /** Fraction of POST /messages requests answered with 503, from 0 to 1. */
  failRate: number;
  /** Delay added to every POST /messages request, in milliseconds. */
  latencyMs: number;
  logLevel: Level;
}

export class ConfigError extends Error {}

function number(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new ConfigError(`${name} must be a number, got "${raw}"`);
  return n;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const port = number(env, 'PORT', 8082);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new ConfigError(`PORT must be a whole number from 0 to 65535, got "${env.PORT}"`);
  }
  const failRate = number(env, 'FAIL_RATE', 0);
  if (failRate < 0 || failRate > 1) {
    throw new ConfigError(`FAIL_RATE must be from 0 to 1, got "${env.FAIL_RATE}"`);
  }
  const latencyMs = number(env, 'LATENCY_MS', 0);
  if (latencyMs < 0) throw new ConfigError(`LATENCY_MS must not be negative, got "${env.LATENCY_MS}"`);
  return { port, failRate, latencyMs, logLevel: parseLevel(env.LOG_LEVEL) };
}
