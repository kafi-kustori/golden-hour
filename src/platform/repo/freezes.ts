import type { AccountFreeze } from '../../shared/types';
import type { Queryable } from '../db';

export type FreezeStatus = AccountFreeze['status'];

export type FreezeRow = {
  run: string;
  freeze_id: string;
  case_id: string | null;
  account_id: string;
  bank: string;
  amount: number;
  kind: AccountFreeze['kind'] | null;
  status: FreezeStatus;
  basis: string | null;
  evidence: string[];
  expires_at: Date | string | null;
  updated_at: Date | string;
};

export type FreezeInput = Omit<FreezeRow, 'updated_at'>;

/**
 * Saves a freeze as it stands now. The case and the amount of a known freeze never change.
 * A review that began meanwhile is over only when the freeze rests on another rule.
 */
export async function saveFreeze(db: Queryable, freeze: FreezeInput): Promise<FreezeRow> {
  const result = await db.query<FreezeRow>(
    `insert into freezes (run, freeze_id, case_id, account_id, bank, amount, kind, status, basis, evidence, expires_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::timestamptz)
     on conflict (run, freeze_id) do update set
       kind = excluded.kind, basis = excluded.basis, evidence = excluded.evidence,
       expires_at = excluded.expires_at, updated_at = now(),
       status = case when freezes.status = 'UNDER_REVIEW' and excluded.status = 'ACTIVE' and excluded.basis = freezes.basis
                     then freezes.status else excluded.status end
     returning *`,
    [
      freeze.run, freeze.freeze_id, freeze.case_id, freeze.account_id, freeze.bank, freeze.amount,
      freeze.kind, freeze.status, freeze.basis, JSON.stringify(freeze.evidence), freeze.expires_at,
    ],
  );
  return result.rows[0];
}

export async function findFreeze(db: Queryable, runUuid: string, freezeId: string): Promise<FreezeRow | null> {
  const result = await db.query<FreezeRow>('select * from freezes where run = $1 and freeze_id = $2', [runUuid, freezeId]);
  return result.rows[0] ?? null;
}

/** Changes live freezes only and returns the cases they belong to. */
export async function markFreezes(
  db: Queryable,
  runUuid: string,
  freezeIds: string[],
  status: 'UNDER_REVIEW' | 'LAPSED',
): Promise<string[]> {
  const result = await db.query<{ case_id: string | null }>(
    `update freezes set status = $3, updated_at = now()
     where run = $1 and freeze_id = any($2::text[]) and status in ('STARTING', 'ACTIVE', 'UNDER_REVIEW')
     returning case_id`,
    [runUuid, freezeIds, status],
  );
  return [...new Set(result.rows.flatMap((row) => (row.case_id ? [row.case_id] : [])))];
}
