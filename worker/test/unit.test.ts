import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { describe, test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { ConfigError } from '../src/db.js';
import { backoffMs } from '../src/loop.js';
import { createMetrics, createMetricsServer, DELIVERY_BUCKETS } from '../src/metrics.js';

describe('configuration', () => {
  const env = { PROVIDER_URL: 'http://mock-provider:8082' };

  test('defaults: concurrency 5, visibility timeout 30 s, 5 attempts, metrics on 9100', () => {
    const config = loadConfig(env);
    assert.equal(config.providerUrl, 'http://mock-provider:8082');
    assert.equal(config.concurrency, 5);
    assert.equal(config.visibilityTimeoutSeconds, 30);
    assert.equal(config.maxAttempts, 5);
    assert.equal(config.metricsPort, 9100);
    assert.equal(config.logLevel, 'info');
    assert.equal(config.heartbeatFile, '/tmp/worker-alive');
    assert.equal(config.heartbeatIntervalMs, 10_000);
  });

  test('reads every variable', () => {
    const config = loadConfig({
      PROVIDER_URL: 'https://sms.example/v1/',
      WORKER_CONCURRENCY: '12',
      VISIBILITY_TIMEOUT_SECONDS: '45',
      MAX_ATTEMPTS: '3',
      METRICS_PORT: '9200',
      LOG_LEVEL: 'debug',
    });
    assert.equal(config.providerUrl, 'https://sms.example/v1', 'a trailing slash is dropped');
    assert.equal(config.concurrency, 12);
    assert.equal(config.visibilityTimeoutSeconds, 45);
    assert.equal(config.maxAttempts, 3);
    assert.equal(config.metricsPort, 9200);
    assert.equal(config.logLevel, 'debug');
  });

  test('PROVIDER_URL is required and must be an http(s) URL', () => {
    assert.throws(() => loadConfig({}), /PROVIDER_URL is required/);
    assert.throws(() => loadConfig({ PROVIDER_URL: 'mock-provider:8082' }), ConfigError);
    assert.throws(() => loadConfig({ PROVIDER_URL: 'not a url' }), ConfigError);
  });

  test('rejects values that make no sense', () => {
    assert.throws(() => loadConfig({ ...env, WORKER_CONCURRENCY: '0' }), ConfigError);
    assert.throws(() => loadConfig({ ...env, WORKER_CONCURRENCY: 'many' }), ConfigError);
    assert.throws(() => loadConfig({ ...env, WORKER_CONCURRENCY: '2.5' }), ConfigError);
    assert.throws(() => loadConfig({ ...env, VISIBILITY_TIMEOUT_SECONDS: '0' }), ConfigError);
    assert.throws(() => loadConfig({ ...env, MAX_ATTEMPTS: '0' }), ConfigError);
    assert.throws(() => loadConfig({ ...env, METRICS_PORT: '-1' }), ConfigError);
  });

  test('the provider timeout is always well inside the visibility timeout', () => {
    for (const seconds of [1, 2, 5, 10, 30, 120]) {
      const config = loadConfig({ ...env, VISIBILITY_TIMEOUT_SECONDS: String(seconds) });
      assert.ok(config.providerTimeoutMs <= (seconds * 1000) / 3, `${seconds} s`);
      assert.ok(config.providerTimeoutMs <= 5_000);
    }
  });
});

describe('backoff', () => {
  const middle = () => 0.5; // no jitter

  test('doubles with each attempt: 2 s, 4 s, 8 s, 16 s', () => {
    assert.deepEqual(
      [1, 2, 3, 4].map((attempt) => backoffMs(attempt, 2_000, 60_000, middle)),
      [2_000, 4_000, 8_000, 16_000],
    );
  });

  test('stops growing at the maximum', () => {
    assert.equal(backoffMs(10, 2_000, 60_000, middle), 60_000);
  });

  test('varies by at most 10% either way', () => {
    assert.equal(backoffMs(1, 2_000, 60_000, () => 0), 1_800);
    assert.equal(backoffMs(1, 2_000, 60_000, () => 1), 2_200);
  });

  test('with the defaults, a message is given up on about 30 seconds after its first attempt', () => {
    const total = [1, 2, 3, 4].reduce((sum, attempt) => sum + backoffMs(attempt, 2_000, 60_000, middle), 0);
    assert.equal(total, 30_000);
  });
});

describe('metrics', () => {
  test('notification_delivery_seconds has a bucket boundary at exactly 60', async () => {
    assert.ok(DELIVERY_BUCKETS.includes(60));
    const metrics = createMetrics({ defaults: false });
    metrics.delivery.observe(59.9);
    metrics.delivery.observe(60.1);
    const text = await metrics.registry.metrics();
    assert.match(text, /^# TYPE notification_delivery_seconds histogram$/m);
    assert.match(text, /^notification_delivery_seconds_bucket\{le="60"\} 1$/m);
    assert.match(text, /^notification_delivery_seconds_bucket\{le="120"\} 2$/m);
    assert.match(text, /^notification_delivery_seconds_bucket\{le="\+Inf"\} 2$/m);
    assert.match(text, /^notification_delivery_seconds_count 2$/m);
  });

  test('notifications_sent_total has result="ok" and result="failed", both present from the start', async () => {
    const metrics = createMetrics({ defaults: false });
    const text = await metrics.registry.metrics();
    assert.match(text, /^# TYPE notifications_sent_total counter$/m);
    assert.match(text, /^notifications_sent_total\{result="ok"\} 0$/m);
    assert.match(text, /^notifications_sent_total\{result="failed"\} 0$/m);
    const results = [...text.matchAll(/^notifications_sent_total\{result="([^"]+)"\}/gm)].map((m) => m[1]);
    assert.deepEqual(results.sort(), ['failed', 'ok']);
  });

  test('the metrics server answers GET /metrics and nothing else', async () => {
    const metrics = createMetrics({ defaults: true });
    const server = createMetricsServer(metrics);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const res = await fetch(`${url}/metrics`);
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') ?? '', /^text\/plain/);
      const text = await res.text();
      assert.match(text, /^notifications_sent_total\{result="ok"\} 0$/m);
      assert.match(text, /^process_cpu_seconds_total /m);
      assert.equal((await fetch(`${url}/`)).status, 404);
      assert.equal((await fetch(`${url}/healthz`)).status, 404);
      assert.equal((await fetch(`${url}/metrics`, { method: 'POST' })).status, 404);
    } finally {
      metrics.registry.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    }
  });
});
