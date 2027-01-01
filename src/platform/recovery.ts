import type { CityEvent } from '../shared/types';
import { CityError, type CityClient } from './city';
import type { Db } from './db';
import { log as defaultLog, type Logger } from './log';
import type { Processor } from './processor';
import { cleanEvent, contiguousEventN } from './repo/events';
import { activeRuns, markRunEnded, saveEventForRun, type RunRow } from './repo/runs';

export interface RecoveryDeps {
  db: Db;
  city: CityClient;
  processor: Processor;
  cityUrl: string;
  log?: Logger;
  pollMs?: number;
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
}

export interface Recovery {
  recover(): Promise<void>;
  pollInbox(): Promise<void>;
  startPolling(): void;
  stop(): void;
}

const DEFAULT_POLL_MS = 20_000;

/** Any other 404, such as a wrong path or a proxy's own page, says nothing about the run. */
function isNotFound(error: unknown): boolean {
  return error instanceof CityError && error.code === 'RUN_NOT_FOUND';
}

export function createRecovery(deps: RecoveryDeps): Recovery {
  const logger = deps.log ?? defaultLog;
  const pollMs = deps.pollMs ?? DEFAULT_POLL_MS;
  const setIntervalFn = deps.setInterval ?? ((fn, ms) => setInterval(fn, ms));
  const clearIntervalFn = deps.clearInterval ?? ((handle) => clearInterval(handle as NodeJS.Timeout));
  let timer: unknown = null;
  let polling = false;

  async function syncRun(run: RunRow): Promise<void> {
    const after = await contiguousEventN(deps.db, run.id);
    let events: CityEvent[];
    try {
      events = await deps.city.inbox(run.run_id, after);
    } catch (error) {
      if (isNotFound(error)) {
        await markRunEnded(deps.db, run.id);
        logger.warn('run not found at city; marked ended', { run: run.run_id });
        return;
      }
      // The events that we already hold need not wait until the city answers.
      await deps.processor.enqueue(run.id);
      throw error;
    }

    for (const event of events) {
      try {
        await saveEventForRun(deps.db, run.id, cleanEvent(event));
      } catch (error) {
        logger.error('failed to save event', { run: run.run_id, n: event.n, kind: event.kind, error });
      }
    }
    await deps.processor.enqueue(run.id);

    try {
      const cityRun = await deps.city.getRun(run.run_id);
      if (cityRun.status === 'ENDED') await markRunEnded(deps.db, run.id);
    } catch (error) {
      if (isNotFound(error)) await markRunEnded(deps.db, run.id);
      else throw error;
    }
  }

  async function syncActiveRuns(label: string): Promise<void> {
    const runs = await activeRuns(deps.db, deps.cityUrl);
    for (const run of runs) {
      try {
        await syncRun(run);
      } catch (error) {
        logger.error(`${label} failed for run`, { run: run.run_id, error });
      }
    }
  }

  async function recover(): Promise<void> {
    await syncActiveRuns('recovery');
  }

  async function pollInbox(): Promise<void> {
    if (polling) return;
    polling = true;
    try {
      await syncActiveRuns('inbox poll');
    } finally {
      polling = false;
    }
  }

  function startPolling(): void {
    if (timer !== null) return;
    timer = setIntervalFn(() => {
      void pollInbox();
    }, pollMs);
    (timer as { unref?: () => void }).unref?.();
  }

  function stop(): void {
    if (timer !== null) {
      clearIntervalFn(timer);
      timer = null;
    }
  }

  return { recover, pollInbox, startPolling, stop };
}
