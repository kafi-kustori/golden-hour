export interface SchedulerOptions {
  concurrency?: number;
  /** Injectable clock in milliseconds. */
  now?: () => number;
  agingMs?: number;
  onError?: (error: unknown, key: string) => void;
}

interface QueuedJob {
  run: () => unknown;
  done: () => void;
}

interface Entry {
  key: string;
  priority: number;
  enqueuedAt: number;
  seq: number;
  jobs: QueuedJob[];
}

export interface Scheduler {
  /** Lower priority number runs first (0 freeze/confirm, 1 theft, 2 release, 3 question). */
  schedule(key: string, priority: number, job: () => unknown): Promise<void>;
  tick(): void;
  drain(): Promise<void>;
  stats(): { running: number; waiting: number };
}

export function createScheduler(options: SchedulerOptions = {}): Scheduler {
  const concurrency = options.concurrency ?? 12;
  const now = options.now ?? (() => Date.now());
  const agingMs = options.agingMs ?? 10_000;
  const onError = options.onError ?? (() => {});

  const waiting = new Map<string, Entry>();
  const runningKeys = new Set<string>();
  let runningCount = 0;
  let seq = 0;
  let idleResolvers: Array<() => void> = [];

  function effectivePriority(entry: Entry, at: number): number {
    const waited = Math.max(0, at - entry.enqueuedAt);
    return Math.max(0, entry.priority - Math.floor(waited / agingMs));
  }

  function pickNext(at: number): Entry | undefined {
    let best: Entry | undefined;
    let bestPriority = Infinity;
    for (const entry of waiting.values()) {
      if (runningKeys.has(entry.key)) continue;
      const p = effectivePriority(entry, at);
      if (
        p < bestPriority ||
        (p === bestPriority && best !== undefined &&
          (entry.enqueuedAt < best.enqueuedAt ||
            (entry.enqueuedAt === best.enqueuedAt && entry.seq < best.seq)))
      ) {
        best = entry;
        bestPriority = p;
      }
    }
    return best;
  }

  function settleIfIdle(): void {
    if (runningCount === 0 && waiting.size === 0) {
      const resolvers = idleResolvers;
      idleResolvers = [];
      for (const resolve of resolvers) resolve();
    }
  }

  function tick(): void {
    while (runningCount < concurrency && waiting.size > 0) {
      const next = pickNext(now());
      if (!next) break;
      start(next);
    }
  }

  function start(entry: Entry): void {
    waiting.delete(entry.key);
    runningKeys.add(entry.key);
    runningCount += 1;
    void (async () => {
      for (const job of entry.jobs) {
        try {
          await job.run();
        } catch (error) {
          try {
            onError(error, entry.key);
          } catch {
            // A broken error callback must not wedge the scheduler.
          }
        }
        job.done();
      }
    })().finally(() => {
      runningKeys.delete(entry.key);
      runningCount -= 1;
      tick();
      settleIfIdle();
    });
  }

  function schedule(key: string, priority: number, job: () => unknown): Promise<void> {
    return new Promise<void>((resolve) => {
      const existing = waiting.get(key);
      if (existing) {
        // Same key is already waiting: merge into one run at the higher priority.
        existing.jobs.push({ run: job, done: resolve });
        existing.priority = Math.min(existing.priority, priority);
      } else {
        waiting.set(key, {
          key,
          priority,
          enqueuedAt: now(),
          seq: seq++,
          jobs: [{ run: job, done: resolve }],
        });
      }
      tick();
    });
  }

  function drain(): Promise<void> {
    if (runningCount === 0 && waiting.size === 0) return Promise.resolve();
    return new Promise<void>((resolve) => idleResolvers.push(resolve));
  }

  function stats(): { running: number; waiting: number } {
    return { running: runningCount, waiting: waiting.size };
  }

  return { schedule, tick, drain, stats };
}
