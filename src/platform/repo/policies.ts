import type { CityEvent, Policy } from '../../shared/types';
import type { Queryable } from '../db';
import type { RunRow } from './runs';

export interface RunPolicy {
  document_id: string;
  bank: string;
  withdrawn: string | null;
  body: string | null;
  /** Null when the document holds no freeze rule. */
  policy: Policy | null;
}

export async function saveRunPolicy(db: Queryable, runUuid: string, rule: RunPolicy): Promise<void> {
  await db.query(
    `insert into run_policies (run, document_id, bank, withdrawn, body, policy)
     values ($1, $2, $3, $4, $5, $6::jsonb)
     on conflict (run, document_id) do nothing`,
    [runUuid, rule.document_id, rule.bank, rule.withdrawn, rule.body, JSON.stringify(rule.policy)],
  );
}

export async function listRunPolicies(db: Queryable, runUuid: string): Promise<RunPolicy[]> {
  const result = await db.query<RunPolicy>(
    'select document_id, bank, withdrawn, body, policy from run_policies where run = $1 order by created_at',
    [runUuid],
  );
  return result.rows;
}

/** Rule changes of running runs whose document was never read. */
export async function unreadRuleChanges(
  db: Queryable,
  cityUrl: string,
): Promise<Array<{ run: RunRow; event: CityEvent }>> {
  const result = await db.query<{ run: RunRow; event: CityEvent }>(
    `select to_jsonb(r) as run, e.payload as event
     from events e join runs r on r.id = e.run
     where r.city_url = $1 and r.status <> 'ENDED' and e.kind = 'RULE_CHANGE'
       and not exists (select 1 from run_policies p where p.run = e.run and p.document_id = e.payload->'document'->>'id')
     order by e.run, e.n`,
    [cityUrl],
  );
  return result.rows;
}

/** Open cases that wait for a rule of this bank, or hold a freeze that is under review. */
export async function casesTouchedByRule(db: Queryable, runUuid: string, bank: string): Promise<string[]> {
  const result = await db.query<{ id: string }>(
    `select c.id from cases c
     where c.run = $1 and (
       exists (select 1 from freezes f where f.run = c.run and f.case_id = c.id and f.status = 'UNDER_REVIEW')
       or (c.status in ('OPEN', 'WAITING') and exists (select 1 from case_banks b where b.case_id = c.id and b.bank = $2)))`,
    [runUuid, bank],
  );
  return result.rows.map((row) => row.id);
}
