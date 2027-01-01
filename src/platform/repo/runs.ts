import type { CityEvent } from '../../shared/types';
import type { Db, Queryable } from '../db';
import { cleanEvent, saveEvent } from './events';

export type RunStatus = 'JOINING' | 'RUNNING' | 'ENDED';

export type RunRow = {
  id: string;
  city_url: string;
  run_id: string;
  status: RunStatus;
  starts_at: Date | string | null;
  ends_at: Date | string | null;
  seconds_per_minute: string | number | null;
  created_at: Date | string;
};

export type RunIdentity = 'USE_EXISTING' | 'CREATE_NEW';

export interface RunIdentityInput {
  existing: { status: string } | null;
  kind: string;
  bank?: string | null;
  token?: string | null;
  storedToken?: string | null;
  /** The existing run already holds a different event under this event's number. */
  numberTaken?: boolean;
}

/**
 * The city reuses run ids such as R-1. A BANK_JOINED belongs to a new run when it arrives after
 * the old run ended, brings another token for a bank, or reuses a number for another event.
 * With the token that we already hold it was only sent again, even if the run has ended since.
 */
export function decideRunIdentity(input: RunIdentityInput): RunIdentity {
  if (!input.existing) return 'CREATE_NEW';
  if (input.kind !== 'BANK_JOINED') return 'USE_EXISTING';
  if (input.numberTaken) return 'CREATE_NEW';
  if (input.token != null && input.storedToken === input.token) return 'USE_EXISTING';
  if (input.existing.status === 'ENDED') return 'CREATE_NEW';
  if (
    input.bank &&
    input.token != null &&
    input.storedToken != null &&
    input.storedToken !== input.token
  ) {
    return 'CREATE_NEW';
  }
  return 'USE_EXISTING';
}

export interface PersistResult {
  runId: string;
  isNew: boolean;
  createdRun: boolean;
}

/** Saves a BANK_JOINED's bank row (if any) and then the event itself. */
export async function saveEventForRun(q: Queryable, runUuid: string, event: CityEvent): Promise<boolean> {
  if (event.kind === 'BANK_JOINED' && typeof event.bank === 'string' && typeof event.token === 'string') {
    await q.query(
      `insert into run_banks (run, bank, token) values ($1, $2, $3)
       on conflict (run, bank) do nothing`,
      [runUuid, event.bank, event.token],
    );
  }
  return saveEvent(q, runUuid, event);
}

const SAVE_TO_LATEST_RUN = `
  with latest as (
    select id from runs where city_url = $1 and run_id = $2 order by created_at desc, id desc limit 1
  ), saved as (
    insert into events (run, n, kind, at, payload)
    select id, $3::integer, $4::text, $5::timestamptz, $6::jsonb from latest
    on conflict (run, n) do nothing
    returning n
  )
  select latest.id as run, exists (select 1 from saved) as is_new from latest`;

/** Null when this run is not known yet. */
async function saveToLatestRun(db: Db, cityUrl: string, event: CityEvent): Promise<PersistResult | null> {
  const result = await db.query<{ run: string; is_new: boolean }>(SAVE_TO_LATEST_RUN, [
    cityUrl, event.run_id, event.n, event.kind, event.at, JSON.stringify(event),
  ]);
  const row = result.rows[0];
  return row ? { runId: row.run, isNew: row.is_new, createdRun: false } : null;
}

/**
 * Saves one event. Only a BANK_JOINED can start a new run, so only it waits for the lock;
 * everything else is a single statement, and a burst of messages is saved side by side.
 */
export async function persistEvent(db: Db, cityUrl: string, received: CityEvent): Promise<PersistResult> {
  const event = cleanEvent(received);
  if (event.kind !== 'BANK_JOINED') {
    const saved = await saveToLatestRun(db, cityUrl, event);
    if (saved) return saved;
  }
  return persistUnderLock(db, cityUrl, event);
}

async function persistUnderLock(db: Db, cityUrl: string, event: CityEvent): Promise<PersistResult> {
  const client = await db.connect();
  let broken = false;
  try {
    await client.query('begin');
    // Serialises run creation for the same (city_url, run_id) across processes.
    await client.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [
      `events:${cityUrl}:${event.run_id}`,
    ]);

    const latest = await client.query<RunRow>(
      `select * from runs
       where city_url = $1 and run_id = $2
       order by created_at desc, id desc
       limit 1`,
      [cityUrl, event.run_id],
    );
    const existing = latest.rows[0] ?? null;

    const bank = typeof event.bank === 'string' ? event.bank : null;
    const token = typeof event.token === 'string' ? event.token : null;
    let storedToken: string | null = null;
    let numberTaken = false;
    if (existing && event.kind === 'BANK_JOINED' && bank) {
      const known = await client.query<{ token: string | null; number_taken: boolean }>(
        `select (select token from run_banks where run = $1 and bank = $2) as token,
                exists (
                  select 1 from events
                  where run = $1 and n = $3 and payload->>'token' is distinct from $4
                ) as number_taken`,
        [existing.id, bank, event.n, token],
      );
      storedToken = known.rows[0]?.token ?? null;
      numberTaken = known.rows[0]?.number_taken ?? false;
    }

    const decision = decideRunIdentity({
      existing,
      kind: event.kind,
      bank,
      token,
      storedToken,
      numberTaken,
    });

    let runUuid: string;
    let createdRun = false;
    if (!existing || decision === 'CREATE_NEW') {
      // The city reused this run id, so the older run is over. Left active, recovery would
      // read the new run's inbox into the old run and work every case twice.
      await client.query(
        "update runs set status = 'ENDED' where city_url = $1 and run_id = $2 and status <> 'ENDED'",
        [cityUrl, event.run_id],
      );
      const inserted = await client.query<{ id: string }>(
        'insert into runs (city_url, run_id) values ($1, $2) returning id',
        [cityUrl, event.run_id],
      );
      runUuid = inserted.rows[0].id;
      createdRun = true;
    } else {
      runUuid = existing.id;
    }

    const isNew = await saveEventForRun(client, runUuid, event);
    await client.query('commit');
    return { runId: runUuid, isNew, createdRun };
  } catch (error) {
    try {
      await client.query('rollback');
    } catch {
      // The connection may already be gone; the original error matters.
      broken = true;
    }
    throw error;
  } finally {
    // Without a rollback the transaction may still be open, and the next user's writes would be lost in it.
    client.release(broken);
  }
}

export async function latestRun(db: Queryable, cityUrl: string, runId: string): Promise<RunRow | null> {
  const result = await db.query<RunRow>(
    `select * from runs
     where city_url = $1 and run_id = $2
     order by created_at desc, id desc
     limit 1`,
    [cityUrl, runId],
  );
  return result.rows[0] ?? null;
}

export async function getRun(db: Queryable, runUuid: string): Promise<RunRow | null> {
  const result = await db.query<RunRow>('select * from runs where id = $1', [runUuid]);
  return result.rows[0] ?? null;
}

export async function activeRuns(db: Queryable, cityUrl: string): Promise<RunRow[]> {
  const result = await db.query<RunRow>(
    `select * from runs
     where city_url = $1 and status in ('JOINING', 'RUNNING')
     order by created_at asc, id asc`,
    [cityUrl],
  );
  return result.rows;
}

export async function markRunStarted(
  db: Queryable,
  runUuid: string,
  times: { starts_at?: string | null; ends_at?: string | null; seconds_per_minute?: number | null },
): Promise<void> {
  await db.query(
    `update runs
     set status = 'RUNNING',
         starts_at = coalesce($2::timestamptz, starts_at),
         ends_at = coalesce($3::timestamptz, ends_at),
         seconds_per_minute = coalesce($4::numeric, seconds_per_minute)
     where id = $1`,
    [runUuid, times.starts_at ?? null, times.ends_at ?? null, times.seconds_per_minute ?? null],
  );
}

export async function markRunEnded(db: Queryable, runUuid: string): Promise<void> {
  await db.query("update runs set status = 'ENDED' where id = $1", [runUuid]);
}

export async function bankToken(db: Queryable, runUuid: string, bank: string): Promise<string | null> {
  const result = await db.query<{ token: string }>(
    'select token from run_banks where run = $1 and bank = $2',
    [runUuid, bank],
  );
  return result.rows[0]?.token ?? null;
}

export async function markBankConnected(db: Queryable, runUuid: string, bank: string): Promise<void> {
  await db.query('update run_banks set connected = true where run = $1 and bank = $2', [runUuid, bank]);
}
