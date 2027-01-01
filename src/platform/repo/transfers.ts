import type { Hop } from '../../shared/types';
import type { Queryable } from '../db';

const SAVE_TRACE = `
  with hops as (
    select * from jsonb_to_recordset($2::jsonb) as h(
      ref text, from_account text, to_account text, from_bank text, to_bank text,
      amount integer, stolen_part integer, hop integer, at timestamptz)
  ), gone as (
    delete from case_transfers where case_id = $1::uuid and ref not in (select ref from hops)
  ), saved as (
    insert into case_transfers (case_id, ref, from_account, to_account, from_bank, to_bank, amount, stolen_part, hop, at)
    select $1::uuid, ref, from_account, to_account, from_bank, to_bank, amount, stolen_part, hop, at from hops
    on conflict (case_id, ref) do update set stolen_part = excluded.stolen_part, hop = excluded.hop
  ), holders as (
    insert into case_banks (case_id, bank, role)
    select distinct $1::uuid, side.bank, 'HOLDER'
    from hops cross join lateral (values (from_account, from_bank), (to_account, to_bank)) as side(account, bank)
    where side.account <> 'CASH' and side.bank is not null
    on conflict do nothing
  )
  insert into case_links (a, b, account_id)
  select distinct least($1::uuid, other.case_id), greatest($1::uuid, other.case_id), other.to_account
  from hops
  join case_transfers other on other.to_account = hops.to_account and other.case_id <> $1::uuid
  join cases on cases.id = other.case_id
  where hops.to_account <> 'CASH' and cases.run = (select run from cases where id = $1::uuid)
  on conflict do nothing`;

/** Replaces the case's money trail, and records the banks it touched and the cases that share an account with it. */
export async function saveTrace(db: Queryable, caseId: string, hops: Hop[]): Promise<void> {
  const rows = hops.map(({ transfer, stolen, depth }) => ({ ...transfer, stolen_part: stolen, hop: depth }));
  await db.query(SAVE_TRACE, [caseId, JSON.stringify(rows)]);
}
