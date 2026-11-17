import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DURATION_BUCKETS, createMetrics } from '../src/metrics.js';

test('the duration histogram has a bucket boundary at exactly 0.5 seconds', () => {
  assert.ok((DURATION_BUCKETS as readonly number[]).includes(0.5));
  const metrics = createMetrics();
  metrics.duration.observe({ method: 'GET', route: '/api/departures', status: '200' }, 0.2);
  assert.match(metrics.render(), /http_request_duration_seconds_bucket\{method="GET",route="\/api\/departures",status="200",le="0\.5"\} 1\n/);
});

test('the duration histogram has a bucket boundary at exactly 2 seconds', () => {
  assert.ok((DURATION_BUCKETS as readonly number[]).includes(2));
  const metrics = createMetrics();
  const labels = { method: 'GET', route: '/api/departures', status: '200' };
  for (const seconds of [1.5, 2, 2.2]) metrics.duration.observe(labels, seconds);
  const text = metrics.render();
  assert.match(text, /http_request_duration_seconds_bucket\{method="GET",route="\/api\/departures",status="200",le="1"\} 0\n/);
  assert.match(text, /http_request_duration_seconds_bucket\{method="GET",route="\/api\/departures",status="200",le="2"\} 2\n/, 'an observation of exactly 2 belongs in the 2 bucket');
  assert.match(text, /http_request_duration_seconds_bucket\{method="GET",route="\/api\/departures",status="200",le="2\.5"\} 3\n/);
});

test('the bucket boundaries, in the order they are exposed', () => {
  const metrics = createMetrics();
  metrics.duration.observe({ method: 'GET', route: '/api/departures', status: '200' }, 0.1);
  const boundaries = [...metrics.render().matchAll(/http_request_duration_seconds_bucket\{[^}]*le="([^"]+)"\}/g)].map((m) => m[1]);
  assert.deepEqual(boundaries, ['0.005', '0.01', '0.025', '0.05', '0.1', '0.25', '0.5', '1', '2', '2.5', '5', '10', '+Inf']);
});

test('histogram buckets are cumulative and end with +Inf, _sum and _count', () => {
  const metrics = createMetrics();
  const labels = { method: 'GET', route: '/api/departures', status: '200' };
  for (const seconds of [0.003, 0.3, 0.5, 0.7, 20]) metrics.duration.observe(labels, seconds);
  const text = metrics.render();
  const bucket = (le: string): number => {
    const match = new RegExp(`http_request_duration_seconds_bucket\\{[^}]*le="${le.replace('+', '\\+')}"\\} (\\d+)`).exec(text);
    assert.ok(match, `bucket ${le}`);
    return Number(match[1]);
  };
  assert.equal(bucket('0.005'), 1);
  assert.equal(bucket('0.25'), 1);
  assert.equal(bucket('0.5'), 3, 'an observation of exactly 0.5 belongs in the 0.5 bucket');
  assert.equal(bucket('1'), 4);
  assert.equal(bucket('2'), 4);
  assert.equal(bucket('2.5'), 4);
  assert.equal(bucket('10'), 4);
  assert.equal(bucket('+Inf'), 5);
  assert.match(text, /http_request_duration_seconds_count\{[^}]*\} 5\n/);
  assert.match(text, /http_request_duration_seconds_sum\{[^}]*\} 21\.503\n/);
});

test('the request counter is labelled by method, route and status', () => {
  const metrics = createMetrics();
  metrics.requests.inc({ method: 'GET', route: '/api/departures', status: '200' });
  metrics.requests.inc({ method: 'GET', route: '/api/departures', status: '200' });
  metrics.requests.inc({ method: 'GET', route: '/api/departures', status: '500' });
  const text = metrics.render();
  assert.match(text, /# TYPE http_requests_total counter\n/);
  assert.match(text, /http_requests_total\{method="GET",route="\/api\/departures",status="200"\} 2\n/);
  assert.match(text, /http_requests_total\{method="GET",route="\/api\/departures",status="500"\} 1\n/);
});

test('the exposition names every metric type, and the failure counter starts at zero', () => {
  const text = createMetrics(() => 1).render();
  assert.match(text, /# TYPE http_request_duration_seconds histogram\n/);
  assert.match(text, /# TYPE notifications_dispatch_failures_total counter\nnotifications_dispatch_failures_total 0\n/);
  assert.match(text, /# TYPE waypoint_database_up gauge\nwaypoint_database_up 1\n/);
  assert.match(text, /# TYPE process_cpu_seconds_total counter\n/);
  assert.ok(text.endsWith('\n'));
});

test('label values are escaped', () => {
  const metrics = createMetrics();
  metrics.requests.inc({ method: 'GET', route: 'a"b\\c\nd', status: '200' });
  assert.match(metrics.render(), /route="a\\"b\\\\c\\nd"/);
});
