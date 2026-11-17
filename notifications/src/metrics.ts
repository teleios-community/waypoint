import client from 'prom-client';

export interface Metrics {
  registry: client.Registry;
  /** notifications_enqueued_total: rows this process has written to the queue. */
  enqueued: client.Counter;
  /** notifications_queue_depth: rows waiting to be sent, read from the database. */
  queueDepth: client.Gauge;
}

export function createMetrics(options: { defaults: boolean } = { defaults: true }): Metrics {
  const registry = new client.Registry();
  if (options.defaults) client.collectDefaultMetrics({ register: registry });

  const enqueued = new client.Counter({
    name: 'notifications_enqueued_total',
    help: 'Notifications this process has written to the queue.',
    registers: [registry],
  });
  const queueDepth = new client.Gauge({
    name: 'notifications_queue_depth',
    help: 'Rows in notification_queue that are not finished: status queued or sending.',
    registers: [registry],
  });

  return { registry, enqueued, queueDepth };
}
