import { writeFileSync } from 'node:fs';
import type { Logger } from './log.js';

/**
 * Touches a file every `intervalMs` for as long as `healthy()` says so.
 *
 * The worker has no HTTP endpoint to probe. Whatever supervises it can look at
 * the age of this file instead: fresh means the loop is turning and the
 * database answers; stale means it isn't, or the process is stuck.
 */
export class Heartbeat {
  private timer: NodeJS.Timeout | undefined;
  private lastTouchAt = 0;
  private complained = false;

  constructor(
    private readonly file: string,
    private readonly intervalMs: number,
    private readonly healthy: () => boolean,
    private readonly log: Logger,
  ) {}

  start(): void {
    this.timer = setInterval(() => this.beat(), this.intervalMs);
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /**
   * Call when the worker has just become healthy (first contact with the
   * database, or contact regained), so the file doesn't wait for the next tick.
   */
  nudge(): void {
    if (this.timer !== undefined && Date.now() - this.lastTouchAt >= this.intervalMs) this.beat();
  }

  private beat(): void {
    if (!this.healthy()) return;
    try {
      // Writing the time also sets the file's modification time, which is what a probe reads.
      writeFileSync(this.file, `${new Date().toISOString()}\n`);
      this.lastTouchAt = Date.now();
      this.complained = false;
    } catch (err) {
      if (!this.complained) {
        this.complained = true;
        this.log.error('cannot write the heartbeat file', {
          file: this.file,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
}
