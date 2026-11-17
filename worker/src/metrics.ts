import http from 'node:http';
import client from 'prom-client';

export interface Metrics {
  registry: client.Registry;
  /** notifications_sent_total{result="ok"|"failed"}: rows finished, by how they ended. */
  sent: client.Counter<'result'>;
  /** notification_delivery_seconds: from enqueued to sent, for rows that were sent. */
  delivery: client.Histogram;
  /** notifications_send_retries_total: sends that failed and were put back for another attempt. */
  retries: client.Counter;
}

// 60 is there on purpose: the delivery objective is "within 60 seconds", and a
// histogram can only answer for a threshold that is one of its bucket boundaries.
export const DELIVERY_BUCKETS = [0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300, 600];

export function createMetrics(options: { defaults: boolean } = { defaults: true }): Metrics {
  const registry = new client.Registry();
  if (options.defaults) client.collectDefaultMetrics({ register: registry });

  const sent = new client.Counter({
    name: 'notifications_sent_total',
    help: 'Notifications finished by this process: ok is accepted by the provider, failed is given up after the last attempt.',
    labelNames: ['result'] as const,
    registers: [registry],
  });
  // Both series exist from the start, at zero, so a rate() over them never has a gap.
  sent.inc({ result: 'ok' }, 0);
  sent.inc({ result: 'failed' }, 0);

  const delivery = new client.Histogram({
    name: 'notification_delivery_seconds',
    help: 'Seconds from a notification being enqueued to the provider accepting it.',
    buckets: DELIVERY_BUCKETS,
    registers: [registry],
  });

  const retries = new client.Counter({
    name: 'notifications_send_retries_total',
    help: 'Sends that failed and were put back on the queue for another attempt.',
    registers: [registry],
  });

  return { registry, sent, delivery, retries };
}

/** The worker serves no traffic. This server exists only so that Prometheus can scrape it. */
export function createMetricsServer(metrics: Metrics): http.Server {
  return http.createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (path !== '/metrics' || req.method !== 'GET') {
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
      res.end('{"error":"not_found"}');
      return;
    }
    metrics.registry
      .metrics()
      .then((text) => {
        res.writeHead(200, { 'content-type': metrics.registry.contentType });
        res.end(text);
      })
      .catch(() => {
        res.writeHead(500).end();
      });
  });
}
