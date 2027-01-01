// For toWellFormed: the project's library setting stops at ES2023.
/// <reference lib="es2024.string" />
import { withoutPhones } from '../../shared/phones';
import type { CityEvent } from '../../shared/types';
import type { Queryable } from '../db';

export type EventRow = {
  run: string;
  n: number;
  kind: string;
  at: Date | string | null;
  payload: CityEvent;
  processed_at: Date | string | null;
  attempts: number;
  last_error: string | null;
  received_at: Date | string;
};

function storable(value: unknown): unknown {
  if (typeof value === 'string') return value.replaceAll('\u0000', '').toWellFormed();
  if (Array.isArray(value)) return value.map((item) => storable(item));
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [storable(key), storable(item)]));
}

/**
 * jsonb holds neither a NUL nor half a surrogate pair, so an event with one could never be saved.
 * Phone numbers go too: everything after this, case_messages included, reads the saved event.
 */
export function cleanEvent(event: CityEvent): CityEvent {
  const stored = storable(event) as CityEvent;
  const clean = withoutPhones(stored);
  // A bank's token is a credential, so not one character of it may change.
  if ('token' in stored) clean.token = stored.token;
  return clean;
}

/** Returns true when the event was new; a repeat of (run, n) is ignored. */
export async function saveEvent(q: Queryable, runUuid: string, event: CityEvent): Promise<boolean> {
  const result = await q.query(
    `insert into events (run, n, kind, at, payload)
     values ($1, $2, $3, $4::timestamptz, $5::jsonb)
     on conflict (run, n) do nothing
     returning n`,
    [runUuid, event.n, event.kind, event.at, JSON.stringify(event)],
  );
  return (result.rowCount ?? result.rows.length) > 0;
}

export async function unprocessedEvents(db: Queryable, runUuid: string): Promise<EventRow[]> {
  const result = await db.query<EventRow>(
    `select run, n, kind, at, payload, processed_at, attempts, last_error, received_at
     from events
     where run = $1 and processed_at is null
     order by n asc`,
    [runUuid],
  );
  return result.rows;
}

export async function markProcessed(db: Queryable, runUuid: string, n: number): Promise<void> {
  await db.query(
    'update events set processed_at = now(), last_error = null where run = $1 and n = $2',
    [runUuid, n],
  );
}

export async function markFailed(db: Queryable, runUuid: string, n: number, error: string): Promise<void> {
  await db.query(
    'update events set attempts = attempts + 1, last_error = $3 where run = $1 and n = $2',
    [runUuid, n, withoutPhones(error).slice(0, 2000)],
  );
}

/** Largest n such that every event from 1 to n is saved. */
export async function contiguousEventN(db: Queryable, runUuid: string): Promise<number> {
  const result = await db.query<{ n: number }>(
    'select n from events where run = $1 order by n asc',
    [runUuid],
  );
  let expected = 1;
  for (const row of result.rows) {
    if (row.n === expected) expected += 1;
    else if (row.n > expected) break;
  }
  return expected - 1;
}
