import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { ConfigError, poolConfig, sslFor } from '../src/db.js';
import { createLogger } from '../src/log.js';
import { validateNotify } from '../src/validate.js';

const good = {
  trip_id: 1234,
  booking_ref: 'TRC-7F3K9Q',
  to: '+2348030000001',
  kind: 'boarding',
  message: 'Your coach to Abuja is boarding at bay 4, Jibowu.',
};

describe('POST /notify body', () => {
  test('accepts the body the API sends', () => {
    assert.deepEqual(validateNotify(good), { ok: true, value: good });
  });

  test('accepts every kind', () => {
    for (const kind of ['boarding', 'delayed', 'bay_changed', 'departed']) {
      assert.equal(validateNotify({ ...good, kind }).ok, true, kind);
    }
  });

  test('accepts trip_id as a string of digits', () => {
    const result = validateNotify({ ...good, trip_id: '1234' });
    assert.ok(result.ok);
    assert.equal(result.value.trip_id, 1234);
  });

  test('ignores fields it does not know', () => {
    const result = validateNotify({ ...good, extra: true });
    assert.deepEqual(result, { ok: true, value: good });
  });

  const bad: [string, unknown][] = [
    ['not an object', 'text'],
    ['an array', [good]],
    ['null', null],
    ['no trip_id', { ...good, trip_id: undefined }],
    ['trip_id zero', { ...good, trip_id: 0 }],
    ['trip_id negative', { ...good, trip_id: -4 }],
    ['trip_id fractional', { ...good, trip_id: 1.5 }],
    ['trip_id not a number', { ...good, trip_id: 'abc' }],
    ['no booking_ref', { ...good, booking_ref: undefined }],
    ['empty booking_ref', { ...good, booking_ref: ' ' }],
    ['no to', { ...good, to: undefined }],
    ['to is a number', { ...good, to: 2348030000001 }],
    ['to too long', { ...good, to: '+'.padEnd(65, '1') }],
    ['unknown kind', { ...good, kind: 'cancelled' }],
    ['scheduled is not a kind', { ...good, kind: 'scheduled' }],
    ['no kind', { ...good, kind: undefined }],
    ['no message', { ...good, message: undefined }],
    ['empty message', { ...good, message: '' }],
    ['message too long', { ...good, message: 'x'.repeat(1001) }],
  ];
  for (const [name, body] of bad) {
    test(`rejects: ${name}`, () => {
      const result = validateNotify(body);
      assert.equal(result.ok, false);
      assert.ok(!result.ok && result.detail.length > 0);
    });
  }
});

describe('configuration', () => {
  test('PORT defaults to 8081', () => {
    assert.deepEqual(loadConfig({}), { port: 8081, logLevel: 'info' });
  });

  test('reads PORT and LOG_LEVEL', () => {
    assert.deepEqual(loadConfig({ PORT: '9081', LOG_LEVEL: 'warn' }), { port: 9081, logLevel: 'warn' });
  });

  test('rejects a PORT that is not a port', () => {
    assert.throws(() => loadConfig({ PORT: 'http' }), ConfigError);
    assert.throws(() => loadConfig({ PORT: '99999' }), ConfigError);
  });

  test('an unknown LOG_LEVEL falls back to info', () => {
    assert.equal(loadConfig({ LOG_LEVEL: 'loud' }).logLevel, 'info');
  });
});

describe('database settings', () => {
  const options = { applicationName: 'test', max: 3 };

  test('DATABASE_URL is used when set, without TLS by default', () => {
    const config = poolConfig({ DATABASE_URL: 'postgres://waypoint@db:5432/waypoint' }, options);
    assert.equal(config.connectionString, 'postgres://waypoint@db:5432/waypoint');
    assert.equal(config.ssl, false);
    assert.equal(config.max, 3);
  });

  test('sslmode=require in the URL turns TLS on and is taken out of the URL', () => {
    const config = poolConfig({ DATABASE_URL: 'postgres://waypoint@db.example:5432/waypoint?sslmode=require' }, options);
    assert.equal(config.connectionString, 'postgres://waypoint@db.example:5432/waypoint');
    assert.deepEqual(config.ssl, { rejectUnauthorized: false });
  });

  test('sslmode=verify-full checks the certificate', () => {
    const config = poolConfig({ DATABASE_URL: 'postgres://u@h/d?sslmode=verify-full' }, options);
    assert.deepEqual(config.ssl, { rejectUnauthorized: true, ca: undefined });
  });

  test('without DATABASE_URL the PG* variables are left to pg, and PGSSLMODE sets TLS', () => {
    const plain = poolConfig({ PGHOST: 'db' }, options);
    assert.equal(plain.connectionString, undefined);
    assert.equal(plain.ssl, false);
    const tls = poolConfig({ PGHOST: 'db', PGSSLMODE: 'require' }, options);
    assert.deepEqual(tls.ssl, { rejectUnauthorized: false });
  });

  test('PGSSLMODE applies to a DATABASE_URL that has no sslmode', () => {
    const config = poolConfig({ DATABASE_URL: 'postgres://u@h/d', PGSSLMODE: 'require' }, options);
    assert.deepEqual(config.ssl, { rejectUnauthorized: false });
  });

  test('other query parameters stay in the URL', () => {
    const config = poolConfig({ DATABASE_URL: 'postgres://u@h/d?sslmode=disable&application_name=x' }, options);
    assert.equal(config.connectionString, 'postgres://u@h/d?application_name=x');
  });

  test('verify-ca and verify-full trust the CA named by sslrootcert or PGSSLROOTCERT', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wp-ca-'));
    const ca = join(dir, 'ca.pem');
    writeFileSync(ca, 'not really a certificate');
    try {
      const fromUrl = poolConfig({ DATABASE_URL: `postgres://u@h/d?sslmode=verify-full&sslrootcert=${encodeURIComponent(ca)}` }, options);
      assert.deepEqual(fromUrl.ssl, { rejectUnauthorized: true, ca: 'not really a certificate' });
      assert.equal(fromUrl.connectionString, 'postgres://u@h/d');
      const fromEnv = poolConfig({ PGHOST: 'h', PGSSLMODE: 'verify-full', PGSSLROOTCERT: ca }, options);
      assert.deepEqual(fromEnv.ssl, { rejectUnauthorized: true, ca: 'not really a certificate' });
      assert.throws(() => sslFor('verify-full', join(dir, 'missing.pem')), ConfigError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a DATABASE_URL that cannot be read is reported without repeating it', () => {
    assert.throws(
      () => poolConfig({ DATABASE_URL: 'postgres://waypoint:s3cr#t@db:5432/waypoint' }, options),
      (err: Error) => err instanceof ConfigError && !err.message.includes('s3cr'),
    );
  });

  test('bad settings are configuration errors', () => {
    assert.throws(() => poolConfig({ DATABASE_URL: 'not a url' }, options), ConfigError);
    assert.throws(() => poolConfig({ DATABASE_URL: 'mysql://u@h/d' }, options), ConfigError);
    assert.throws(() => sslFor('sometimes'), ConfigError);
  });
});

describe('logger', () => {
  test('writes one JSON object per line with ts, level and msg', () => {
    const lines: string[] = [];
    const log = createLogger('info', (line) => lines.push(line));
    log.debug('hidden');
    log.info('shown', { port: 8081 });
    log.error('also shown');
    assert.equal(lines.length, 2);
    for (const line of lines) assert.ok(line.endsWith('\n') && !line.slice(0, -1).includes('\n'));
    const first = JSON.parse(lines[0] ?? '') as Record<string, unknown>;
    assert.equal(first.level, 'info');
    assert.equal(first.msg, 'shown');
    assert.equal(first.port, 8081);
    assert.ok(!Number.isNaN(Date.parse(String(first.ts))));
  });
});
