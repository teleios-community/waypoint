import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '../src/config.js';

// Built here so that no test file holds anything that reads like a real credential.
const secret = ['s3', 'cr', '3t'].join('');

test('defaults: port 8080, info logs, no database, no faults', () => {
  const config = loadConfig({});
  assert.equal(config.port, 8080);
  assert.equal(config.logLevel, 'info');
  assert.equal(config.db, null);
  assert.equal(config.dbProblem, null);
  assert.equal(config.notificationsUrl, null);
  assert.equal(config.faultErrorRate, 0);
  assert.equal(config.faultLatencyMs, 0);
  assert.equal(config.demoMode, false);
});

test('DATABASE_URL gives host, port, user, database and credential', () => {
  const { db } = loadConfig({ DATABASE_URL: `postgres://waypoint:${secret}@db:5433/waypoint` });
  assert.ok(db);
  assert.equal(db.source, 'DATABASE_URL');
  assert.equal(db.host, 'db');
  assert.equal(db.port, 5433);
  assert.equal(db.user, 'waypoint');
  assert.equal(db.password, secret);
  assert.equal(db.database, 'waypoint');
  assert.equal(db.sslMode, 'disable');
});

test('a percent-encoded credential in DATABASE_URL is decoded', () => {
  const awkward = 'a@b/c#d?e';
  const { db } = loadConfig({ DATABASE_URL: `postgresql://way%40point:${encodeURIComponent(awkward)}@db.example.net/waypoint?sslmode=require` });
  assert.ok(db);
  assert.equal(db.user, 'way@point');
  assert.equal(db.password, awkward);
  assert.equal(db.port, 5432);
  assert.equal(db.sslMode, 'require');
});

test('sslmode is read from the URL, then from PGSSLMODE', () => {
  assert.equal(loadConfig({ DATABASE_URL: 'postgres://u@h/d?sslmode=verify-full' }).db?.sslMode, 'verify-full');
  assert.equal(loadConfig({ DATABASE_URL: 'postgres://u@h/d', PGSSLMODE: 'require' }).db?.sslMode, 'require');
  assert.equal(loadConfig({ DATABASE_URL: 'postgres://u@h/d?sslmode=disable', PGSSLMODE: 'require' }).db?.sslMode, 'disable');
});

test('sslmode=prefer is treated as disable, with a warning', () => {
  const config = loadConfig({ DATABASE_URL: 'postgres://u@h/d?sslmode=prefer' });
  assert.equal(config.db?.sslMode, 'disable');
  assert.match(config.warnings.join(' '), /prefer/);
});

test('the discrete PG variables are used when DATABASE_URL is unset', () => {
  const generated = 'Zq#8/x@Lm?2%vT';
  const { db } = loadConfig({ PGHOST: 'psql-waypoint.postgres.database.azure.com', PGPORT: '5432', PGUSER: 'waypoint', PGPASSWORD: generated, PGDATABASE: 'waypoint', PGSSLMODE: 'require' });
  assert.ok(db);
  assert.equal(db.source, 'PGHOST');
  assert.equal(db.host, 'psql-waypoint.postgres.database.azure.com');
  assert.equal(db.password, generated);
  assert.equal(db.sslMode, 'require');
});

test('DATABASE_URL wins over the PG variables', () => {
  const { db } = loadConfig({ DATABASE_URL: 'postgres://a@from-url/d', PGHOST: 'from-pghost' });
  assert.equal(db?.host, 'from-url');
});

test('a DATABASE_URL that cannot be read is a problem, not a crash, and is never echoed', () => {
  const config = loadConfig({ DATABASE_URL: `postgres://waypoint:${secret}@:5432` });
  assert.equal(config.db, null);
  assert.ok(config.dbProblem);
  assert.ok(!config.dbProblem.includes(secret));
});

test('an unknown sslmode is a database problem', () => {
  const config = loadConfig({ DATABASE_URL: 'postgres://u@h/d?sslmode=sometimes' });
  assert.equal(config.db, null);
  assert.match(config.dbProblem ?? '', /sslmode/);
});

test('PORT must be a port number', () => {
  assert.equal(loadConfig({ PORT: '9000' }).port, 9000);
  assert.throws(() => loadConfig({ PORT: 'eighty' }), /PORT/);
});

test('fault switches: valid values are kept, others are ignored with a warning', () => {
  const on = loadConfig({ FAULT_ERROR_RATE: '0.2', FAULT_LATENCY_MS: '300' });
  assert.equal(on.faultErrorRate, 0.2);
  assert.equal(on.faultLatencyMs, 300);
  const bad = loadConfig({ FAULT_ERROR_RATE: '20%', FAULT_LATENCY_MS: '-1' });
  assert.equal(bad.faultErrorRate, 0);
  assert.equal(bad.faultLatencyMs, 0);
  assert.equal(bad.warnings.length, 2);
});

test('NOTIFICATIONS_URL: unset means off, a trailing slash is dropped', () => {
  assert.equal(loadConfig({}).notificationsUrl, null);
  assert.equal(loadConfig({ NOTIFICATIONS_URL: 'http://notifications:8081/' }).notificationsUrl, 'http://notifications:8081');
  assert.equal(loadConfig({ NOTIFICATIONS_URL: 'notifications:8081' }).notificationsUrl, null);
});

test('DEMO_MODE ignores the database, the fault switches and notifications', () => {
  const config = loadConfig({ DEMO_MODE: 'true', DATABASE_URL: 'postgres://u@h/d', FAULT_ERROR_RATE: '1', FAULT_LATENCY_MS: '500', NOTIFICATIONS_URL: 'http://notifications:8081' });
  assert.equal(config.demoMode, true);
  assert.equal(config.db, null);
  assert.equal(config.faultErrorRate, 0);
  assert.equal(config.faultLatencyMs, 0);
  assert.equal(config.notificationsUrl, null);
});

test('LOG_LEVEL accepts the four levels and falls back to info', () => {
  assert.equal(loadConfig({ LOG_LEVEL: 'debug' }).logLevel, 'debug');
  assert.equal(loadConfig({ LOG_LEVEL: 'ERROR' }).logLevel, 'error');
  const odd = loadConfig({ LOG_LEVEL: 'chatty' });
  assert.equal(odd.logLevel, 'info');
  assert.equal(odd.warnings.length, 1);
});
