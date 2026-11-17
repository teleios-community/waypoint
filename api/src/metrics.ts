// A small Prometheus registry: counters, gauges read at scrape time, and histograms.
// Written by hand so the API has one runtime dependency (pg).

type Labels = Record<string, string>;

function escapeLabel(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

function formatLabels(names: readonly string[], values: readonly string[], extra?: [string, string]): string {
  const parts = names.map((name, i) => `${name}="${escapeLabel(values[i] ?? '')}"`);
  if (extra) parts.push(`${extra[0]}="${extra[1]}"`);
  return parts.length > 0 ? `{${parts.join(',')}}` : '';
}

function formatNumber(n: number): string {
  if (n === Infinity) return '+Inf';
  return String(n);
}

interface Metric {
  render(): string;
}

export class Counter implements Metric {
  private readonly series = new Map<string, { values: string[]; count: number }>();

  constructor(
    readonly name: string,
    readonly help: string,
    readonly labelNames: readonly string[] = [],
  ) {
    if (labelNames.length === 0) this.series.set('', { values: [], count: 0 });
  }

  inc(labels: Labels = {}, by = 1): void {
    const values = this.labelNames.map((n) => labels[n] ?? '');
    const key = values.join('\u0000');
    const existing = this.series.get(key);
    if (existing) existing.count += by;
    else this.series.set(key, { values, count: by });
  }

  value(labels: Labels = {}): number {
    const key = this.labelNames.map((n) => labels[n] ?? '').join('\u0000');
    return this.series.get(key)?.count ?? 0;
  }

  render(): string {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} counter`];
    for (const s of this.series.values()) {
      lines.push(`${this.name}${formatLabels(this.labelNames, s.values)} ${formatNumber(s.count)}`);
    }
    return lines.join('\n');
  }
}

// A value read when Prometheus scrapes, such as memory in use.
export class Sampled implements Metric {
  constructor(
    readonly name: string,
    readonly help: string,
    private readonly read: () => number,
    private readonly type: 'gauge' | 'counter' = 'gauge',
  ) {}

  render(): string {
    return [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} ${this.type}`, `${this.name} ${formatNumber(this.read())}`].join('\n');
  }
}

export class Histogram implements Metric {
  private readonly series = new Map<string, { values: string[]; buckets: number[]; sum: number; count: number }>();

  constructor(
    readonly name: string,
    readonly help: string,
    readonly labelNames: readonly string[],
    readonly buckets: readonly number[],
  ) {}

  observe(labels: Labels, value: number): void {
    const values = this.labelNames.map((n) => labels[n] ?? '');
    const key = values.join('\u0000');
    let s = this.series.get(key);
    if (!s) {
      s = { values, buckets: this.buckets.map(() => 0), sum: 0, count: 0 };
      this.series.set(key, s);
    }
    // Each bucket counts observations less than or equal to its boundary (cumulative).
    for (let i = 0; i < this.buckets.length; i++) {
      if (value <= (this.buckets[i] as number)) s.buckets[i] = (s.buckets[i] as number) + 1;
    }
    s.sum += value;
    s.count += 1;
  }

  render(): string {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} histogram`];
    for (const s of this.series.values()) {
      this.buckets.forEach((le, i) => {
        lines.push(`${this.name}_bucket${formatLabels(this.labelNames, s.values, ['le', formatNumber(le)])} ${s.buckets[i]}`);
      });
      lines.push(`${this.name}_bucket${formatLabels(this.labelNames, s.values, ['le', '+Inf'])} ${s.count}`);
      lines.push(`${this.name}_sum${formatLabels(this.labelNames, s.values)} ${formatNumber(s.sum)}`);
      lines.push(`${this.name}_count${formatLabels(this.labelNames, s.values)} ${s.count}`);
    }
    return lines.join('\n');
  }
}

// 0.5 and 2 are boundaries on purpose: "answered in under 500 ms" is one of the service's
// indicators, and "the 95th percentile above 2 seconds" is a line on the incident severity scale.
export const DURATION_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 2.5, 5, 10] as const;

export interface Metrics {
  requests: Counter;
  duration: Histogram;
  dispatchFailures: Counter;
  render(): string;
}

export const METRICS_CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';

export function createMetrics(readDatabaseUp: () => number = () => 0): Metrics {
  const startSeconds = Date.now() / 1000;
  const requests = new Counter('http_requests_total', 'HTTP requests handled, by method, route and status code.', ['method', 'route', 'status']);
  const duration = new Histogram(
    'http_request_duration_seconds',
    'Time taken to handle an HTTP request, in seconds.',
    ['method', 'route', 'status'],
    DURATION_BUCKETS,
  );
  const dispatchFailures = new Counter(
    'notifications_dispatch_failures_total',
    'Calls to the notifications service that failed or timed out. The status change itself still succeeded.',
  );
  const all: Metric[] = [
    requests,
    duration,
    dispatchFailures,
    new Sampled('waypoint_database_up', 'Whether the API currently has a working database (1) or not (0).', readDatabaseUp),
    new Sampled('process_start_time_seconds', 'Start time of the process since the Unix epoch, in seconds.', () => startSeconds),
    new Sampled('process_resident_memory_bytes', 'Resident memory size in bytes.', () => process.memoryUsage().rss),
    new Sampled(
      'process_cpu_seconds_total',
      'Total user and system CPU time spent, in seconds.',
      () => {
        const cpu = process.cpuUsage();
        return (cpu.user + cpu.system) / 1e6;
      },
      'counter',
    ),
  ];
  return {
    requests,
    duration,
    dispatchFailures,
    render: () => all.map((m) => m.render()).join('\n') + '\n',
  };
}
