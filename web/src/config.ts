import { parseLevel, type Level } from './log.js';

export interface Config {
  port: number;
  logLevel: Level;
  // Where /api/* is forwarded.
  apiBaseUrl: URL;
  warnings: string[];
}

export class ConfigError extends Error {}

// The name and port the API has next to us in Docker Compose and in Kubernetes.
export const DEFAULT_API_BASE_URL = 'http://api:8080';

type Env = Record<string, string | undefined>;

export function loadConfig(env: Env = process.env): Config {
  const warnings: string[] = [];

  let port = 3000;
  if (env.PORT !== undefined && env.PORT.trim() !== '') {
    port = Number(env.PORT);
    // 0 asks the system for any free port. The tests use it.
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new ConfigError('PORT must be a port number between 1 and 65535');
  }

  let apiBaseUrl = new URL(DEFAULT_API_BASE_URL);
  const raw = env.API_BASE_URL?.trim();
  if (raw) {
    try {
      const url = new URL(raw);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('not http');
      apiBaseUrl = url;
    } catch {
      throw new ConfigError('API_BASE_URL must be an http or https URL, for example http://api:8080');
    }
  }

  const level = env.LOG_LEVEL?.trim().toLowerCase();
  if (level && !['debug', 'info', 'warn', 'warning', 'error'].includes(level)) {
    warnings.push('LOG_LEVEL must be one of debug, info, warn, error: using info');
  }

  return { port, logLevel: parseLevel(env.LOG_LEVEL), apiBaseUrl, warnings };
}
