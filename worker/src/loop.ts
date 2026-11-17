import { setTimeout as sleep } from 'node:timers/promises';
import type pg from 'pg';
import type { Config } from './config.js';
import { errorMessage, isMissingTable } from './db.js';
import { Heartbeat } from './heartbeat.js';
import type { Logger } from './log.js';
import type { Metrics } from './metrics.js';
import { ProviderError, send } from './provider.js';
import { claim, markFailed, markSent, release, retryLater, type Claimed } from './queue.js';

/** Delay before the next attempt: base, 2 x base, 4 x base … capped, give or take 10% so retries spread out. */
export function backoffMs(attempts: number, baseMs: number, maxMs: number, random: () => number = Math.random): number {
  const exponential = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempts - 1));
  return Math.round(exponential * (0.9 + 0.2 * random()));
}

export class Worker {
  private readonly inFlight = new Map<string, Promise<void>>();
  /** Aborted at SIGTERM: wakes the loop from its sleep. */
  private readonly stopSignal = new AbortController();
  /** Aborted when the drain time is up: cancels the sends still in flight. */
  private readonly abortSends = new AbortController();
  private readonly stopRequested = new Promise<void>((resolve) => {
    this.stopSignal.signal.addEventListener('abort', () => resolve(), { once: true });
  });
  private readonly heartbeat: Heartbeat;
  private loop: Promise<void> | undefined;
  private stopping = false;
  private lastDbOkAt = 0;
  private dbState: 'unknown' | 'ok' | 'no_table' | 'down' = 'unknown';

  constructor(
    private readonly pool: pg.Pool,
    private readonly config: Config,
    private readonly metrics: Metrics,
    private readonly log: Logger,
    /** Called if the loop ever ends by itself. It never should; the process is then of no use. */
    private readonly onLoopDied: (err: unknown) => void = () => undefined,
  ) {
    this.heartbeat = new Heartbeat(config.heartbeatFile, config.heartbeatIntervalMs, () => this.healthy(), log);
  }

  /** Healthy means: the loop is running, and the database answered within the last heartbeat interval. */
  healthy(): boolean {
    return this.loop !== undefined && !this.stopping && Date.now() - this.lastDbOkAt <= this.config.heartbeatIntervalMs;
  }

  start(): void {
    this.loop = this.run().catch((err: unknown) => {
      // Nothing in the loop should throw. If it does: stop being healthy, and say so to whoever started us.
      this.log.error('the worker loop stopped unexpectedly', { error: errorMessage(err) });
      this.loop = undefined;
      this.onLoopDied(err);
    });
    this.heartbeat.start();
  }

  /**
   * Stops claiming, waits for the sends in flight, and releases the rows of any
   * that are still not finished when the drain time is up.
   */
  async stop(): Promise<void> {
    this.stopping = true;
    this.heartbeat.stop();
    this.stopSignal.abort();

    const drained = (async (): Promise<'drained'> => {
      await this.loop;
      if (this.inFlight.size > 0) this.log.info('waiting for sends in flight', { in_flight: this.inFlight.size });
      await Promise.allSettled([...this.inFlight.values()]);
      return 'drained';
    })();
    const outcome = await Promise.race([drained, sleep(this.config.drainMs, 'late' as const, { ref: false })]);
    if (outcome === 'late') {
      this.log.warn('drain time is up, releasing the rows still in flight', { in_flight: this.inFlight.size });
      this.abortSends.abort();
      await drained;
    }
  }

  private dbAnswered(state: 'ok' | 'no_table'): void {
    this.lastDbOkAt = Date.now();
    if (state !== this.dbState) {
      if (state === 'no_table') this.log.warn('waiting for the API to create notification_queue');
      else this.log.info(this.dbState === 'down' ? 'database is back' : 'queue table found, looking for work');
      this.dbState = state;
    }
    this.heartbeat.nudge();
  }

  private dbFailed(err: unknown): void {
    if (this.dbState !== 'down') {
      this.dbState = 'down';
      this.log.error('database not reachable, will keep trying', { error: errorMessage(err) });
    }
  }

  private async pause(ms: number): Promise<void> {
    await sleep(ms, undefined, { signal: this.stopSignal.signal }).catch(() => undefined);
  }

  private async run(): Promise<void> {
    let dbBackoffMs = 500;
    while (!this.stopping) {
      const free = this.config.concurrency - this.inFlight.size;
      if (free <= 0) {
        // Every slot is busy. Wait for one send to finish, then claim for the free slot.
        await Promise.race([...this.inFlight.values(), this.stopRequested]);
        continue;
      }

      let rows: Claimed[];
      try {
        rows = await claim(this.pool, free, this.config.visibilityTimeoutSeconds);
      } catch (err) {
        if (isMissingTable(err)) {
          // The database answers; the API just hasn't created the table yet. Wait for it.
          this.dbAnswered('no_table');
          await this.pause(2_000);
        } else {
          this.dbFailed(err);
          await this.pause(dbBackoffMs);
          dbBackoffMs = Math.min(5_000, dbBackoffMs * 2);
        }
        continue;
      }
      dbBackoffMs = 500;
      this.dbAnswered('ok');

      for (const row of rows) {
        const done = this.deliver(row).finally(() => this.inFlight.delete(row.id));
        this.inFlight.set(row.id, done);
      }

      // Fewer rows than free slots means the queue is empty for now.
      if (rows.length < free) await this.pause(this.config.pollIntervalMs);
    }
  }

  /** Sends one claimed row and records what happened. Never throws. */
  private async deliver(row: Claimed): Promise<void> {
    const fields = { queue_id: Number(row.id), kind: row.kind, attempt: row.attempts };
    let failure: string | undefined;
    try {
      await send(this.config.providerUrl, row, this.config.providerTimeoutMs, this.abortSends.signal);
    } catch (err) {
      if (!(err instanceof ProviderError)) {
        if (this.abortSends.signal.aborted) {
          // Shutdown cut this send short. Whether the provider got the message is unknown,
          // so the row goes back on the queue: it may be sent twice, it cannot be lost.
          const released = await this.finish(row, 'release', () => release(this.pool, row));
          this.log.info('send interrupted by shutdown, row released', { ...fields, released });
          return;
        }
      }
      failure = errorMessage(err);
    }

    if (failure === undefined) {
      const seconds = await this.finish(row, 'mark sent', () => markSent(this.pool, row));
      if (typeof seconds === 'number') {
        this.metrics.sent.inc({ result: 'ok' });
        this.metrics.delivery.observe(seconds);
        this.log.info('notification sent', { ...fields, delivery_seconds: Math.round(seconds * 1000) / 1000 });
      }
      return;
    }

    if (row.attempts >= this.config.maxAttempts) {
      const done = await this.finish(row, 'mark failed', () => markFailed(this.pool, row, failure));
      if (done === true) {
        this.metrics.sent.inc({ result: 'failed' });
        this.log.error('notification failed, giving up', { ...fields, max_attempts: this.config.maxAttempts, error: failure });
      }
      return;
    }

    const delayMs = backoffMs(row.attempts, this.config.backoffBaseMs, this.config.backoffMaxMs);
    const done = await this.finish(row, 'requeue', () => retryLater(this.pool, row, delayMs, failure));
    if (done === true) {
      this.metrics.retries.inc();
      this.log.warn('send failed, will retry', { ...fields, retry_in_ms: delayMs, error: failure });
    }
  }

  /**
   * Runs the statement that finishes a row, trying a few times if the database
   * doesn't answer. If it never does, the row stays `sending` and is claimed
   * again after the visibility timeout. That is the one way a message that was
   * delivered can be delivered twice without a crash.
   */
  private async finish<T>(row: Claimed, what: string, statement: () => Promise<T>): Promise<T | undefined> {
    const fields = { queue_id: Number(row.id), attempt: row.attempts };
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        const result = await statement();
        this.lastDbOkAt = Date.now();
        if (result === null || result === false) {
          // Another worker claimed the row after the visibility timeout. It is theirs now.
          this.log.warn(`could not ${what}: the row was claimed by another worker`, fields);
          return undefined;
        }
        return result;
      } catch (err) {
        this.log.warn(`could not ${what}`, { ...fields, try: attempt, error: errorMessage(err) });
        if (attempt < 3) await sleep(250 * attempt);
      }
    }
    this.log.error(`gave up trying to ${what}: the row stays claimed until the visibility timeout`, fields);
    return undefined;
  }
}
