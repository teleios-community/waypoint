import { parseLevel, type Level } from './log.js';

export type SslMode = 'disable' | 'require' | 'verify-ca' | 'verify-full';

// Where the database is and how to reach it. Built from DATABASE_URL, or from the PG* variables when that is unset.
export interface DbSettings {
  source: 'DATABASE_URL' | 'PGHOST';
  host: string;
  port: number;
  user: string;
  password: string | undefined;
  database: string;
  sslMode: SslMode;
  sslRootCert: string | undefined;
  options: string | undefined;
}

export interface Config {
  port: number;
  logLevel: Level;
  // null when no database is configured, or when the configuration can't be read (see dbProblem).
  db: DbSettings | null;
  dbProblem: string | null;
  notificationsUrl: string | null;
  faultErrorRate: number;
  faultLatencyMs: number;
  demoMode: boolean;
  // Things worth saying once at start-up, such as a value that was ignored.
  warnings: string[];
}

export class ConfigError extends Error {}

type Env = Record<string, string | undefined>;

function isSet(value: string | undefined): value is string {
  return value !== undefined && value.trim() !== '';
}

// A credential typed straight into a URL can hold a bare % sign. Keep it as written when it doesn't decode.
function decode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function parseSslMode(value: string | undefined, warnings: string[]): SslMode {
  const v = (value ?? '').trim().toLowerCase();
  if (v === '' || v === 'disable') return 'disable';
  if (v === 'require' || v === 'verify-ca' || v === 'verify-full') return v;
  if (v === 'allow' || v === 'prefer') {
    warnings.push(`sslmode=${v} is treated as disable: use require to encrypt the connection`);
    return 'disable';
  }
  throw new ConfigError(`sslmode "${v}" is not one of disable, require, verify-ca, verify-full`);
}

function parsePort(value: string | undefined, fallback: number, name: string, lowest = 1): number {
  if (!isSet(value)) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < lowest || n > 65535) throw new ConfigError(`${name} must be a port number between 1 and 65535`);
  return n;
}

export function parseDatabaseUrl(raw: string, env: Env, warnings: string[]): DbSettings {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    // Never echo the value: it holds a credential.
    throw new ConfigError(
      'DATABASE_URL is not a valid URL. If the credential has characters such as @ / ? or #, percent-encode them, or use PGHOST, PGUSER and the other PG variables instead',
    );
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new ConfigError('DATABASE_URL must start with postgres:// or postgresql://');
  }
  const database = decode(url.pathname.replace(/^\//, ''));
  if (url.hostname === '' || database === '') throw new ConfigError('DATABASE_URL needs a host and a database name');
  const secret = url.password === '' ? env.PGPASSWORD : decode(url.password);
  return {
    source: 'DATABASE_URL',
    host: url.hostname.replace(/^\[|\]$/g, ''),
    port: parsePort(url.port || undefined, 5432, 'The port in DATABASE_URL'),
    user: url.username === '' ? (env.PGUSER ?? 'postgres') : decode(url.username),
    password: secret,
    database,
    sslMode: parseSslMode(url.searchParams.get('sslmode') ?? env.PGSSLMODE, warnings),
    sslRootCert: url.searchParams.get('sslrootcert') ?? (isSet(env.PGSSLROOTCERT) ? env.PGSSLROOTCERT : undefined),
    options: url.searchParams.get('options') ?? (isSet(env.PGOPTIONS) ? env.PGOPTIONS : undefined),
  };
}

function discreteDatabase(env: Env, warnings: string[]): DbSettings {
  const user = env.PGUSER ?? 'postgres';
  return {
    source: 'PGHOST',
    host: (env.PGHOST as string).trim(),
    port: parsePort(env.PGPORT, 5432, 'PGPORT'),
    user,
    password: env.PGPASSWORD,
    database: isSet(env.PGDATABASE) ? env.PGDATABASE : user,
    sslMode: parseSslMode(env.PGSSLMODE, warnings),
    sslRootCert: isSet(env.PGSSLROOTCERT) ? env.PGSSLROOTCERT : undefined,
    options: isSet(env.PGOPTIONS) ? env.PGOPTIONS : undefined,
  };
}

function parseFlag(value: string | undefined): boolean {
  return ['1', 'true', 'yes', 'on'].includes((value ?? '').trim().toLowerCase());
}

function parseRate(value: string | undefined, warnings: string[]): number {
  if (!isSet(value)) return 0;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 1) {
    warnings.push('FAULT_ERROR_RATE must be a number from 0 to 1: ignored');
    return 0;
  }
  return n;
}

function parseMillis(value: string | undefined, warnings: string[]): number {
  if (!isSet(value)) return 0;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 60_000) {
    warnings.push('FAULT_LATENCY_MS must be a number of milliseconds from 0 to 60000: ignored');
    return 0;
  }
  return Math.round(n);
}

function parseNotificationsUrl(value: string | undefined, warnings: string[]): string | null {
  if (!isSet(value)) return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('not http');
    return url.toString().replace(/\/+$/, '');
  } catch {
    warnings.push('NOTIFICATIONS_URL is not an http or https URL: notifications are off');
    return null;
  }
}

// Throws ConfigError only for a value the process can't start with (PORT). A database setting
// that can't be read is reported in dbProblem instead: the API still starts and answers /healthz.
export function loadConfig(env: Env = process.env): Config {
  const warnings: string[] = [];
  const demoMode = parseFlag(env.DEMO_MODE);

  let db: DbSettings | null = null;
  let dbProblem: string | null = null;
  if (!demoMode) {
    try {
      if (isSet(env.DATABASE_URL)) db = parseDatabaseUrl(env.DATABASE_URL, env, warnings);
      else if (isSet(env.PGHOST)) db = discreteDatabase(env, warnings);
    } catch (err) {
      if (!(err instanceof ConfigError)) throw err;
      dbProblem = err.message;
    }
  }

  const faultErrorRate = parseRate(env.FAULT_ERROR_RATE, warnings);
  const faultLatencyMs = parseMillis(env.FAULT_LATENCY_MS, warnings);
  if (demoMode && (faultErrorRate > 0 || faultLatencyMs > 0)) warnings.push('DEMO_MODE is on: the fault switches are ignored');
  if (isSet(env.LOG_LEVEL) && parseLevel(env.LOG_LEVEL) !== env.LOG_LEVEL.trim().toLowerCase() && env.LOG_LEVEL.trim().toLowerCase() !== 'warning') {
    warnings.push('LOG_LEVEL must be one of debug, info, warn, error: using info');
  }

  return {
    // 0 asks the system for any free port. The tests use it.
    port: parsePort(env.PORT, 8080, 'PORT', 0),
    logLevel: parseLevel(env.LOG_LEVEL),
    db,
    dbProblem,
    notificationsUrl: demoMode ? null : parseNotificationsUrl(env.NOTIFICATIONS_URL, warnings),
    faultErrorRate: demoMode ? 0 : faultErrorRate,
    faultLatencyMs: demoMode ? 0 : faultLatencyMs,
    demoMode,
    warnings,
  };
}
