/**
 * Sliding-window limiter: at most `limit` requests in any `windowMs`. The TMS allows
 * 30/min per key; we default to 28 to leave headroom for clock skew. A 429 with
 * Retry-After pauses the whole key, so concurrent callers back off together instead
 * of hammering a limiter that is already tripped.
 */
export class SlidingWindowLimiter {
  private stamps: number[] = [];
  private pausedUntil = 0;
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly limit: number,
    private readonly windowMs = 60_000,
    private readonly now: () => number = Date.now,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {}

  /** Resolves when the caller may send one request. Calls are served FIFO. */
  acquire(): Promise<void> {
    const turn = this.queue.then(() => this.waitForSlot());
    this.queue = turn.catch(() => undefined);
    return turn;
  }

  pauseFor(ms: number) {
    this.pausedUntil = Math.max(this.pausedUntil, this.now() + ms);
  }

  stats() {
    const t = this.now();
    return {
      inWindow: this.stamps.filter((s) => t - s < this.windowMs).length,
      limit: this.limit,
      pausedForMs: Math.max(0, this.pausedUntil - t),
    };
  }

  private async waitForSlot(): Promise<void> {
    for (;;) {
      const t = this.now();
      if (t < this.pausedUntil) {
        await this.sleep(this.pausedUntil - t);
        continue;
      }
      this.stamps = this.stamps.filter((s) => t - s < this.windowMs);
      if (this.stamps.length < this.limit) {
        this.stamps.push(t);
        return;
      }
      const oldest = this.stamps[0]!;
      await this.sleep(Math.max(5, this.windowMs - (t - oldest) + 5));
    }
  }
}
