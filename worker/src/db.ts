import { readFileSync } from 'node:fs';
import pg from 'pg';

export class ConfigError extends Error {}

/** PostgreSQL's code for "relation does not exist". */
const UNDEFINED_TABLE = '42P01';

/**
 * True when the database answered but the table isn't there yet.
 * The API creates every table when it starts; this service never does.
 */
export function isMissingTable(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === UNDEFINED_TABLE;
}

export function errorMessage(err: unknown): string {
  if (err instanceof AggregateError && err.errors.length > 0) {
    return err.errors.map((e) => errorMessage(e)).join('; ');
  }
  if (err instanceof Error) return err.message || err.name;
  return String(err);
}

/**
 * TLS settings for an sslmode, with the meaning it has in psql and in the API:
 * `require` encrypts without checking the server's certificate, `verify-ca` checks
 * who signed it, `verify-full` also checks the host name. `rootCert` is the path
 * of a CA certificate to trust (sslrootcert); without it the system's CAs are used.
 */
export function sslFor(mode: string | undefined, rootCert?: string): pg.PoolConfig['ssl'] {
  const readCa = (): string | undefined => {
    if (rootCert === undefined || rootCert.trim() === '') return undefined;
    try {
      return readFileSync(rootCert, 'utf8');
    } catch {
      throw new ConfigError(`cannot read the CA certificate at "${rootCert}" (sslrootcert)`);
    }
  };
  switch ((mode ?? '').trim().toLowerCase()) {
    case '':
    case 'disable':
    case 'allow':
    case 'prefer':
      return false;
    case 'require':
      return { rejectUnauthorized: false };
    case 'verify-ca':
      return { rejectUnauthorized: true, ca: readCa(), checkServerIdentity: () => undefined };
    case 'verify-full':
      return { rejectUnauthorized: true, ca: readCa() };
    default:
      throw new ConfigError(`sslmode "${mode}" is not one of disable, require, verify-ca, verify-full`);
  }
}

export interface PoolOptions {
  applicationName: string;
  max: number;
}

/**
 * Builds the connection settings from DATABASE_URL or, when it is unset, from
 * PGHOST, PGPORT, PGUSER, PGPASSWORD and PGDATABASE (which `pg` reads by itself).
 * The TLS mode comes from `?sslmode=` in the URL, or from PGSSLMODE.
 */
export function poolConfig(env: NodeJS.ProcessEnv, options: PoolOptions): pg.PoolConfig {
  const base: pg.PoolConfig = {
    application_name: options.applicationName,
    max: options.max,
    connectionTimeoutMillis: 3_000,
    idleTimeoutMillis: 30_000,
    // Never wait on a database that has stopped answering.
    query_timeout: 5_000,
    statement_timeout: 5_000,
  };
  const url = env.DATABASE_URL;
  if (url === undefined || url.trim() === '') {
    return { ...base, ssl: sslFor(env.PGSSLMODE, env.PGSSLROOTCERT) };
  }
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    // Never echo the value: it holds a credential.
    throw new ConfigError(
      'DATABASE_URL is not a valid URL. If the credential has characters such as @ / ? or #, percent-encode them, or use PGHOST, PGUSER and the other PG variables instead',
    );
  }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new ConfigError('DATABASE_URL must start with postgres:// or postgresql://');
  }
  const mode = parsed.searchParams.get('sslmode') ?? env.PGSSLMODE;
  const rootCert = parsed.searchParams.get('sslrootcert') ?? env.PGSSLROOTCERT;
  // TLS is set up here, once, so the driver must not see these and decide for itself.
  parsed.searchParams.delete('sslmode');
  parsed.searchParams.delete('sslrootcert');
  return { ...base, connectionString: parsed.toString(), ssl: sslFor(mode, rootCert) };
}

export function createPool(config: pg.PoolConfig, onError: (err: Error) => void): pg.Pool {
  const pool = new pg.Pool(config);
  // An idle connection that breaks (the database restarted) must not crash the process.
  pool.on('error', onError);
  return pool;
}
