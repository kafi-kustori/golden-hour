import { withoutPhones } from '../../shared/phones';
import type { ActionRequest } from '../../shared/types';
import type { Queryable } from '../db';

export type ActionStatus = 'SENDING' | 'PENDING' | 'DONE' | 'FAILED';

export type ActionRow = {
  id: string;
  case_id: string;
  purpose: string;
  city_action_id: string | null;
  type: string;
  request: ActionRequest;
  status: ActionStatus;
  result: unknown;
  ready_at: Date | string | null;
  attempts: number;
  created_at: Date | string;
  finished_at: Date | string | null;
};

/** Inserts a SENDING action, or returns the one already stored for (case, purpose). */
export async function beginAction(
  db: Queryable,
  caseId: string,
  purpose: string,
  request: ActionRequest,
): Promise<ActionRow> {
  request = withoutPhones(request);
  const inserted = await db.query<ActionRow>(
    `insert into actions (case_id, purpose, type, request)
     values ($1, $2, $3, $4::jsonb)
     on conflict (case_id, purpose) do nothing
     returning *`,
    [caseId, purpose, request.type, JSON.stringify(request)],
  );
  if (inserted.rows[0]) return inserted.rows[0];

  const existing = await db.query<ActionRow>(
    'select * from actions where case_id = $1 and purpose = $2',
    [caseId, purpose],
  );
  if (!existing.rows[0]) throw new Error(`action disappeared after conflict: ${purpose}`);
  return existing.rows[0];
}

export async function getAction(db: Queryable, id: string): Promise<ActionRow | null> {
  const result = await db.query<ActionRow>('select * from actions where id = $1', [id]);
  return result.rows[0] ?? null;
}

export async function listActions(db: Queryable, caseId: string): Promise<ActionRow[]> {
  const result = await db.query<ActionRow>(
    'select * from actions where case_id = $1 order by created_at asc, id asc',
    [caseId],
  );
  return result.rows;
}

/** Actions of all cases of a run that have one of these statuses, oldest first. */
export async function listRunActions(
  db: Queryable,
  runUuid: string,
  statuses: ActionStatus[],
): Promise<ActionRow[]> {
  const result = await db.query<ActionRow>(
    `select actions.* from actions
     join cases on cases.id = actions.case_id
     where cases.run = $1 and actions.status = any($2::text[])
     order by actions.created_at asc, actions.id asc`,
    [runUuid, statuses],
  );
  return result.rows;
}

/** The city numbers its actions per run, so the run is part of the search. */
export async function findActionByCityId(
  db: Queryable,
  runUuid: string,
  cityActionId: string,
): Promise<ActionRow | null> {
  const result = await db.query<ActionRow>(
    `select actions.* from actions
     join cases on cases.id = actions.case_id
     where cases.run = $1 and actions.city_action_id = $2`,
    [runUuid, cityActionId],
  );
  return result.rows[0] ?? null;
}

/** Changes nothing unless the action is still SENDING: a late call must not reopen a finished one. */
export async function markActionPending(
  db: Queryable,
  id: string,
  cityActionId: string,
  readyAt: string | Date | null,
): Promise<void> {
  await db.query(
    `update actions
     set status = 'PENDING', city_action_id = $2, ready_at = $3::timestamptz, attempts = attempts + 1
     where id = $1 and status = 'SENDING'`,
    [id, cityActionId, readyAt],
  );
}

export async function finishAction(
  db: Queryable,
  id: string,
  status: 'DONE' | 'FAILED',
  result: unknown,
): Promise<void> {
  result = withoutPhones(result);
  await db.query(
    `update actions set status = $2, result = $3::jsonb, finished_at = now() where id = $1`,
    [id, status, result === undefined ? null : JSON.stringify(result)],
  );
}
