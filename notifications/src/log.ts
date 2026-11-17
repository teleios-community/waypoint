// One JSON object per line on stdout, the same shape as every other Waypoint service.

export type Level = 'debug' | 'info' | 'warn' | 'error';

const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export type Fields = Record<string, unknown>;

export interface Logger {
  debug(msg: string, fields?: Fields): void;
  info(msg: string, fields?: Fields): void;
  warn(msg: string, fields?: Fields): void;
  error(msg: string, fields?: Fields): void;
}

/** LOG_LEVEL: debug, info, warn or error. Anything else means info. */
export function parseLevel(value: string | undefined): Level {
  const v = (value ?? '').trim().toLowerCase();
  if (v === 'debug' || v === 'info' || v === 'warn' || v === 'error') return v;
  if (v === 'warning') return 'warn';
  return 'info';
}

export function createLogger(
  level: Level,
  write: (line: string) => void = (line) => {
    process.stdout.write(line);
  },
): Logger {
  const emit = (lvl: Level, msg: string, fields?: Fields): void => {
    if (ORDER[lvl] < ORDER[level]) return;
    // ts, level and msg come first and can't be overwritten by a field of the same name.
    const base = { ts: new Date().toISOString(), level: lvl, msg };
    write(`${JSON.stringify({ ...base, ...fields, ...base })}\n`);
  };
  return {
    debug: (msg, fields) => emit('debug', msg, fields),
    info: (msg, fields) => emit('info', msg, fields),
    warn: (msg, fields) => emit('warn', msg, fields),
    error: (msg, fields) => emit('error', msg, fields),
  };
}
