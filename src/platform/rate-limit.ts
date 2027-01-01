export interface RateLimitOptions {
  /** Requests per second; default 8. */
  rate?: number;
  /** Bucket capacity; default 2. One second can take a full bucket plus the rate: the city allows 10. */
  burst?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

interface Waiter {
  priority: number;
  seq: number;
  resolve: () => void;
}

/** Token bucket with a priority FIFO queue. Lower priority number goes first. */
export class RateLimiter {
  private tokens: number;
  private lastRefill: number;
  private waiters: Waiter[] = [];
  private seq = 0;
  private timer: unknown = null;
  private readonly rate: number;
  private readonly capacity: number;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;

  constructor(options: RateLimitOptions = {}) {
    this.rate = options.rate ?? 8;
    this.capacity = options.burst ?? 2;
    this.tokens = this.capacity;
    this.now = options.now ?? (() => Date.now());
    this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as NodeJS.Timeout));
    this.lastRefill = this.now();
  }

  acquire(priority = 1): Promise<void> {
    this.refill();
    if (this.tokens >= 1 && this.waiters.length === 0) {
      this.tokens -= 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.waiters.push({ priority, seq: this.seq++, resolve });
      this.schedule();
    });
  }

  tick(): void {
    this.refill();
    while (this.tokens >= 1 && this.waiters.length > 0) {
      const index = this.pickNext();
      const [waiter] = this.waiters.splice(index, 1);
      this.tokens -= 1;
      waiter.resolve();
    }
    if (this.waiters.length > 0) this.schedule();
  }

  private pickNext(): number {
    let best = 0;
    for (let i = 1; i < this.waiters.length; i++) {
      const a = this.waiters[i];
      const b = this.waiters[best];
      if (a.priority < b.priority || (a.priority === b.priority && a.seq < b.seq)) best = i;
    }
    return best;
  }

  private refill(): void {
    const t = this.now();
    if (t > this.lastRefill) {
      this.tokens = Math.min(this.capacity, this.tokens + ((t - this.lastRefill) / 1000) * this.rate);
      this.lastRefill = t;
    }
  }

  private schedule(): void {
    if (this.timer !== null || this.waiters.length === 0) return;
    const delayMs = this.tokens >= 1
      ? 0
      : Math.max(1, Math.ceil(((1 - this.tokens) / this.rate) * 1000));
    this.timer = this.setTimer(() => {
      this.timer = null;
      this.tick();
    }, delayMs);
  }

  stop(): void {
    if (this.timer !== null) {
      this.clearTimer(this.timer);
      this.timer = null;
    }
  }
}

const OUTSIDE_RUN = '\u0000outside';

/** One bucket per run plus one shared bucket for calls outside runs. */
export class RateLimits {
  private readonly buckets = new Map<string, RateLimiter>();

  constructor(private readonly options: RateLimitOptions = {}) {}

  forRun(run: string | null): RateLimiter {
    const key = run ?? OUTSIDE_RUN;
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = new RateLimiter(this.options);
      this.buckets.set(key, bucket);
    }
    return bucket;
  }

  acquire(run: string | null, priority = 1): Promise<void> {
    return this.forRun(run).acquire(priority);
  }

  stop(): void {
    for (const bucket of this.buckets.values()) bucket.stop();
    this.buckets.clear();
  }
}
