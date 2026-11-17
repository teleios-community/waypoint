// One JSON object per line on stdout. Nothing else is ever written to stdout.

export type Level = 'debug' | 'info' | 'warn' | 'error';

const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export type Fields = Record<string, unknown>;

export interface Logger {
  level: Level;
  debug(msg: string, fields?: Fields): void;
  info(msg: string, fields?: Fields): void;
  warn(msg: string, fields?: Fields): void;
  error(msg: string, fields?: Fields): void;
  log(level: Level, msg: string, fields?: Fields): void;
}

export function parseLevel(value: string | undefined): Level {
  const v = (value ?? '').trim().toLowerCase();
  if (v === 'debug' || v === 'info' || v === 'warn' || v === 'error') return v;
  if (v === 'warning') return 'warn';
  return 'info';
}

export function createLogger(level: Level, write: (line: string) => void = (line) => process.stdout.write(line)): Logger {
  function log(lvl: Level, msg: string, fields?: Fields): void {
    if (ORDER[lvl] < ORDER[level]) return;
    // ts, level and msg always come first and can't be overwritten by a field of the same name.
    const base = { ts: new Date().toISOString(), level: lvl, msg };
    let line: string;
    try {
      line = JSON.stringify({ ...base, ...fields, ...base });
    } catch {
      line = JSON.stringify({ ...base, log_error: 'fields could not be serialised' });
    }
    write(line + '\n');
  }
  return {
    level,
    log,
    debug: (msg, fields) => log('debug', msg, fields),
    info: (msg, fields) => log('info', msg, fields),
    warn: (msg, fields) => log('warn', msg, fields),
    error: (msg, fields) => log('error', msg, fields),
  };
}

export function errorMessage(err: unknown): string {
  if (err instanceof AggregateError && err.errors.length > 0) {
    // Node reports a refused connection to a name with several addresses this way, with an empty message.
    return err.errors.map((e) => errorMessage(e)).join('; ');
  }
  if (err instanceof Error) return err.message || err.name;
  return String(err);
}
