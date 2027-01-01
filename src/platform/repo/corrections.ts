import type { Correction } from '../../brain/corrections';
import type { Queryable } from '../db';

export type NewCorrection = Omit<Correction, 'id' | 'created_at'> & { created_by: string };

const COLUMNS = 'id, case_id, bank, account_id, account_type, decided, should_be, signals, reason, created_at';

/** One account has one correction per case, so a second one replaces the first. */
export async function saveCorrection(db: Queryable, input: NewCorrection): Promise<Correction> {
  const result = await db.query<Correction>(
    `insert into corrections
       (case_id, bank, account_id, account_type, decided, should_be, signals, reason, created_by)
     values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9)
     on conflict (case_id, account_id) do update
       set bank = excluded.bank, account_type = excluded.account_type, decided = excluded.decided,
           should_be = excluded.should_be, signals = excluded.signals, reason = excluded.reason,
           created_by = excluded.created_by, created_at = now()
     returning ${COLUMNS}`,
    [
      input.case_id,
      input.bank,
      input.account_id,
      input.account_type,
      input.decided,
      input.should_be,
      JSON.stringify(input.signals),
      input.reason,
      input.created_by,
    ],
  );
  return result.rows[0];
}

/** Everything that was corrected at this bank, in all its cases, newest first. */
export async function listCorrections(db: Queryable, bank: string): Promise<Correction[]> {
  const result = await db.query<Correction>(
    `select ${COLUMNS} from corrections where bank = $1 order by created_at desc`,
    [bank],
  );
  return result.rows;
}

/** False when it does not exist, or when it belongs to another bank and the person is no admin. */
export async function removeCorrection(
  db: Queryable,
  id: string,
  by: { admin: boolean; bank: string | null },
): Promise<boolean> {
  const result = await db.query(
    'delete from corrections where id = $1 and ($2::boolean or bank = $3) returning id',
    [id, by.admin, by.bank],
  );
  return result.rows.length > 0;
}
