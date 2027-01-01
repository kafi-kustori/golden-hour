import { withoutPhones } from '../../shared/phones';
import type { MessageEvent } from '../../shared/types';
import type { Queryable } from '../db';

export type CaseStatus = 'OPEN' | 'WAITING' | 'CLOSED' | 'REPLIED' | 'FAILED';

export type CaseRow = {
  id: string;
  run: string;
  city_case_id: string | null;
  status: CaseStatus;
  intent: string | null;
  outcome: string | null;
  summary: string | null;
  customer_id: string | null;
  customer_name: string | null;
  home_bank: string | null;
  claimed_amount: number | null;
  stolen_amount: number | null;
  frozen_amount: number;
  confidence: string | number | null;
  urgent: boolean;
  unsure: string[];
  message_to_caller: string | null;
  report_to_bank: string | null;
  state: Record<string, unknown>;
  opened_at: Date | string;
  updated_at: Date | string;
  closed_at: Date | string | null;
};

export type CaseMessageRow = {
  run: string;
  message_id: string;
  case_id: string | null;
  customer_id: string | null;
  bank: string | null;
  payload: MessageEvent;
  at: Date | string | null;
};

export interface NewCase {
  city_case_id?: string | null;
  status?: CaseStatus;
  intent?: string | null;
  outcome?: string | null;
  summary?: string | null;
  customer_id?: string | null;
  customer_name?: string | null;
  home_bank?: string | null;
  claimed_amount?: number | null;
  stolen_amount?: number | null;
  frozen_amount?: number;
  confidence?: number | null;
  urgent?: boolean;
  unsure?: string[];
  message_to_caller?: string | null;
  report_to_bank?: string | null;
  state?: Record<string, unknown>;
}

export type CasePatch = Partial<
  Pick<
    CaseRow,
    | 'city_case_id'
    | 'status'
    | 'intent'
    | 'outcome'
    | 'summary'
    | 'customer_id'
    | 'customer_name'
    | 'home_bank'
    | 'claimed_amount'
    | 'stolen_amount'
    | 'frozen_amount'
    | 'confidence'
    | 'urgent'
    | 'unsure'
    | 'message_to_caller'
    | 'report_to_bank'
    | 'state'
    | 'closed_at'
  >
>;

const PATCH_COLUMNS: Record<keyof CasePatch, { column: string; json?: boolean }> = {
  city_case_id: { column: 'city_case_id' },
  status: { column: 'status' },
  intent: { column: 'intent' },
  outcome: { column: 'outcome' },
  summary: { column: 'summary' },
  customer_id: { column: 'customer_id' },
  customer_name: { column: 'customer_name' },
  home_bank: { column: 'home_bank' },
  claimed_amount: { column: 'claimed_amount' },
  stolen_amount: { column: 'stolen_amount' },
  frozen_amount: { column: 'frozen_amount' },
  confidence: { column: 'confidence' },
  urgent: { column: 'urgent' },
  unsure: { column: 'unsure', json: true },
  message_to_caller: { column: 'message_to_caller' },
  report_to_bank: { column: 'report_to_bank' },
  state: { column: 'state', json: true },
  closed_at: { column: 'closed_at' },
};

export async function createCase(db: Queryable, runUuid: string, input: NewCase = {}): Promise<CaseRow> {
  input = withoutPhones(input);
  const result = await db.query<CaseRow>(
    `insert into cases
       (run, city_case_id, status, intent, outcome, summary, customer_id, customer_name, home_bank,
        claimed_amount, stolen_amount, frozen_amount, confidence, urgent, unsure, message_to_caller,
        report_to_bank, state)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::jsonb, $16, $17, $18::jsonb)
     returning *`,
    [
      runUuid,
      input.city_case_id ?? null,
      input.status ?? 'OPEN',
      input.intent ?? null,
      input.outcome ?? null,
      input.summary ?? null,
      input.customer_id ?? null,
      input.customer_name ?? null,
      input.home_bank ?? null,
      input.claimed_amount ?? null,
      input.stolen_amount ?? null,
      input.frozen_amount ?? 0,
      input.confidence ?? null,
      input.urgent ?? false,
      JSON.stringify(input.unsure ?? []),
      input.message_to_caller ?? null,
      input.report_to_bank ?? null,
      JSON.stringify(input.state ?? {}),
    ],
  );
  return result.rows[0];
}

export async function getCase(db: Queryable, id: string): Promise<CaseRow | null> {
  const result = await db.query<CaseRow>('select * from cases where id = $1', [id]);
  return result.rows[0] ?? null;
}

export async function updateCase(db: Queryable, id: string, patch: CasePatch): Promise<CaseRow | null> {
  patch = withoutPhones(patch);
  const sets: string[] = [];
  const values: unknown[] = [id];
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    const spec = PATCH_COLUMNS[key as keyof CasePatch];
    if (!spec) continue;
    values.push(spec.json ? JSON.stringify(value) : value);
    sets.push(`${spec.column} = $${values.length}${spec.json ? '::jsonb' : ''}`);
  }
  sets.push('updated_at = now()');
  const result = await db.query<CaseRow>(
    `update cases set ${sets.join(', ')} where id = $1 returning *`,
    values,
  );
  return result.rows[0] ?? null;
}

/** Saves an incoming message; a repeat of (run, message_id) is ignored. */
export async function saveCaseMessage(
  db: Queryable,
  runUuid: string,
  message: MessageEvent,
): Promise<boolean> {
  message = withoutPhones(message);
  const result = await db.query(
    `insert into case_messages (run, message_id, customer_id, bank, payload, at)
     values ($1, $2, $3, $4, $5::jsonb, $6::timestamptz)
     on conflict (run, message_id) do nothing
     returning message_id`,
    [
      runUuid,
      message.id,
      message.customer?.id ?? null,
      message.bank ?? null,
      JSON.stringify(message),
      message.at ?? null,
    ],
  );
  return (result.rowCount ?? result.rows.length) > 0;
}

export async function attachMessageToCase(
  db: Queryable,
  runUuid: string,
  messageId: string,
  caseId: string,
): Promise<void> {
  await db.query(
    'update case_messages set case_id = $3 where run = $1 and message_id = $2',
    [runUuid, messageId, caseId],
  );
}

export async function caseMessages(db: Queryable, caseId: string): Promise<CaseMessageRow[]> {
  const result = await db.query<CaseMessageRow>(
    'select * from case_messages where case_id = $1 order by at asc, message_id asc',
    [caseId],
  );
  return result.rows;
}

export async function addCaseBank(
  db: Queryable,
  caseId: string,
  bank: string,
  role: 'HOME' | 'HOLDER',
): Promise<void> {
  await db.query(
    'insert into case_banks (case_id, bank, role) values ($1, $2, $3) on conflict do nothing',
    [caseId, bank, role],
  );
}
