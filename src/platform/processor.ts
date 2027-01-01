import type { CityEvent, MessageEvent } from '../shared/types';
import type { CityClient } from './city';
import type { Db } from './db';
import { log as defaultLog, type Logger } from './log';
import { saveCaseMessage } from './repo/cases';
import { markFailed, markProcessed, unprocessedEvents, type EventRow } from './repo/events';
import {
  getRun, markBankConnected, markRunEnded, markRunStarted, type RunRow,
} from './repo/runs';

export interface EventContext {
  run: RunRow;
}

export interface ProcessorHandlers {
  /** Handlers only schedule work; they must not wait for a case to finish. */
  onMessage?: (event: MessageEvent, ctx: EventContext) => void | Promise<void>;
  onEvent?: (event: CityEvent, ctx: EventContext) => void | Promise<void>;
}

export interface ProcessorOptions {
  db: Db;
  city: CityClient;
  handlers?: ProcessorHandlers;
  log?: Logger;
  retryBaseMs?: number;
  now?: () => number;
}

export interface Processor {
  /** Queues a pass over the run's unprocessed events; serialised per run. */
  enqueue(runUuid: string): Promise<void>;
  stop(): void;
}

const DEFAULT_RETRY_BASE_MS = 1_000;
/** Less than two city minutes at evaluation speed, so a repaired fault still helps the case. */
const RETRY_CAP_MS = 15_000;
/** Retries a whole pass instead of one event; the city numbers its events from 0. */
const WHOLE_PASS = -1;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createProcessor(options: ProcessorOptions): Processor {
  const { db, city } = options;
  const handlers = options.handlers ?? {};
  const logger = options.log ?? defaultLog;
  const retryBaseMs = options.retryBaseMs ?? DEFAULT_RETRY_BASE_MS;
  const now = options.now ?? (() => Date.now());

  const locks = new Map<string, Promise<void>>();
  const waitingPass = new Map<string, Promise<void>>();
  const retryAt = new Map<string, Map<number, number>>();
  const retryTimers = new Map<string, Map<number, NodeJS.Timeout>>();

  function clearRetryTimer(runUuid: string, n: number): void {
    const timers = retryTimers.get(runUuid);
    const timer = timers?.get(n);
    if (timer) {
      clearTimeout(timer);
      timers?.delete(n);
      if (timers && timers.size === 0) retryTimers.delete(runUuid);
    }
    const due = retryAt.get(runUuid);
    due?.delete(n);
    if (due && due.size === 0) retryAt.delete(runUuid);
  }

  function scheduleRetry(runUuid: string, n: number, delay: number): void {
    let due = retryAt.get(runUuid);
    if (!due) {
      due = new Map();
      retryAt.set(runUuid, due);
    }
    due.set(n, now() + delay);

    let timers = retryTimers.get(runUuid);
    if (!timers) {
      timers = new Map();
      retryTimers.set(runUuid, timers);
    }
    const previous = timers.get(n);
    if (previous) clearTimeout(previous);
    const timer = setTimeout(() => {
      clearRetryTimer(runUuid, n);
      void enqueue(runUuid);
    }, delay);
    // Retries go on for as long as the run does, so on their own they must not keep the process alive.
    timer.unref();
    timers.set(n, timer);
  }

  async function handleEvent(run: RunRow, event: CityEvent): Promise<void> {
    switch (event.kind) {
      case 'BANK_JOINED': {
        const bank = typeof event.bank === 'string' ? event.bank : '';
        const token = typeof event.token === 'string' ? event.token : '';
        if (!bank || !token) throw new Error('BANK_JOINED is missing bank or token');
        await city.connectBank(run.run_id, bank, token);
        await markBankConnected(db, run.id, bank);
        return;
      }
      case 'RUN_STARTED': {
        const startsAt = typeof event.starts_at === 'string' ? event.starts_at : null;
        const endsAt = typeof event.ends_at === 'string' ? event.ends_at : null;
        const rawSpm = event.seconds_per_minute;
        const spm = typeof rawSpm === 'number'
          ? rawSpm
          : typeof rawSpm === 'string' && rawSpm.trim() !== ''
            ? Number(rawSpm)
            : null;
        const secondsPerMinute = spm !== null && Number.isFinite(spm) ? spm : null;
        await markRunStarted(db, run.id, {
          starts_at: startsAt,
          ends_at: endsAt,
          seconds_per_minute: secondsPerMinute,
        });
        run.status = 'RUNNING';
        run.starts_at = startsAt;
        run.ends_at = endsAt;
        run.seconds_per_minute = secondsPerMinute;
        return;
      }
      case 'RUN_ENDED': {
        await markRunEnded(db, run.id);
        run.status = 'ENDED';
        return;
      }
      case 'MESSAGE': {
        const message = event as unknown as MessageEvent;
        await saveCaseMessage(db, run.id, message);
        await handlers.onMessage?.(message, { run });
        return;
      }
      default: {
        await handlers.onEvent?.(event, { run });
      }
    }
  }

  async function processEvent(run: RunRow, row: EventRow): Promise<void> {
    try {
      await handleEvent(run, row.payload);
      await markProcessed(db, run.id, row.n);
      clearRetryTimer(run.id, row.n);
    } catch (error) {
      const message = messageOf(error);
      try {
        await markFailed(db, run.id, row.n, message);
      } catch (dbError) {
        logger.error('failed to record event failure', {
          run: run.run_id,
          n: row.n,
          error: dbError,
        });
      }
      const attempts = row.attempts + 1;
      logger.error('event processing failed', {
        run: run.run_id,
        n: row.n,
        kind: row.kind,
        attempts,
        error: message,
      });
      if (run.status !== 'ENDED') {
        scheduleRetry(run.id, row.n, Math.min(RETRY_CAP_MS, retryBaseMs * 2 ** (attempts - 1)));
      }
    }
  }

  async function processPass(runUuid: string): Promise<void> {
    const run = await getRun(db, runUuid);
    if (!run) return;
    const events = await unprocessedEvents(db, runUuid);
    const passNow = now();
    for (const row of events) {
      const due = retryAt.get(runUuid)?.get(row.n);
      if (due !== undefined && due > passNow) continue;
      await processEvent(run, row);
    }
  }

  function enqueue(runUuid: string): Promise<void> {
    // A pass that has not started yet will read this event too, so a burst needs only one more pass.
    const alreadyWaiting = waitingPass.get(runUuid);
    if (alreadyWaiting) return alreadyWaiting;
    const previous = locks.get(runUuid) ?? Promise.resolve();
    const next = previous
      .then(() => {
        waitingPass.delete(runUuid);
        return processPass(runUuid);
      })
      .catch((error) => {
        logger.error('run processing failed', { run: runUuid, error });
        // The events could not even be read, so none of them got a retry of its own.
        scheduleRetry(runUuid, WHOLE_PASS, RETRY_CAP_MS);
      });
    waitingPass.set(runUuid, next);
    locks.set(runUuid, next);
    void next.finally(() => {
      if (locks.get(runUuid) === next) locks.delete(runUuid);
    });
    return next;
  }

  function stop(): void {
    for (const timers of retryTimers.values()) {
      for (const timer of timers.values()) clearTimeout(timer);
    }
    retryTimers.clear();
    retryAt.clear();
  }

  return { enqueue, stop };
}
