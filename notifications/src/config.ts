import { ConfigError } from './db.js';
import { parseLevel, type Level } from './log.js';

export interface Config {
  port: number;
  logLevel: Level;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const raw = env.PORT;
  const port = raw === undefined || raw.trim() === '' ? 8081 : Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new ConfigError(`PORT must be a whole number from 0 to 65535, got "${raw}"`);
  }
  return { port, logLevel: parseLevel(env.LOG_LEVEL) };
}
