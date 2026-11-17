import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLogger, errorMessage } from '../src/log.js';

test('every line is one JSON object with ts, level and msg first', () => {
  const lines: string[] = [];
  const log = createLogger('info', (line) => lines.push(line));
  log.info('request', { request_id: 'abc', route: '/api/departures', status: 200, duration_ms: 3.2 });
  assert.equal(lines.length, 1);
  const line = lines[0] as string;
  assert.ok(line.endsWith('\n'));
  assert.equal(line.trim().split('\n').length, 1);
  const entry = JSON.parse(line) as Record<string, unknown>;
  assert.deepEqual(Object.keys(entry), ['ts', 'level', 'msg', 'request_id', 'route', 'status', 'duration_ms']);
  assert.equal(entry.level, 'info');
  assert.equal(entry.msg, 'request');
  assert.ok(!Number.isNaN(Date.parse(entry.ts as string)));
});

test('lines below the level are dropped', () => {
  const lines: string[] = [];
  const log = createLogger('warn', (line) => lines.push(line));
  log.debug('a');
  log.info('b');
  log.warn('c');
  log.error('d');
  assert.deepEqual(lines.map((l) => (JSON.parse(l) as { msg: string }).msg), ['c', 'd']);
});

test('a field cannot replace ts, level or msg', () => {
  const lines: string[] = [];
  createLogger('info', (line) => lines.push(line)).info('real', { msg: 'fake', level: 'debug' });
  const entry = JSON.parse(lines[0] as string) as { msg: string; level: string };
  assert.equal(entry.msg, 'real');
  assert.equal(entry.level, 'info');
});

test('a message with a newline still makes one line', () => {
  const lines: string[] = [];
  createLogger('info', (line) => lines.push(line)).error('first\nsecond');
  assert.equal((lines[0] as string).trim().split('\n').length, 1);
});

test('errorMessage unpacks the errors Node groups together when a connection is refused', () => {
  const grouped = new AggregateError([new Error('connect ECONNREFUSED ::1:5432'), new Error('connect ECONNREFUSED 127.0.0.1:5432')], '');
  assert.equal(errorMessage(grouped), 'connect ECONNREFUSED ::1:5432; connect ECONNREFUSED 127.0.0.1:5432');
  assert.equal(errorMessage('plain'), 'plain');
});
