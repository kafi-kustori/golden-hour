import { withoutPhones } from '../../shared/phones';
import type { Step, StepKind } from '../../shared/types';
import type { Queryable } from '../db';

export type StepRow = {
  id: string | number;
  case_id: string;
  at: Date | string;
  city_at: Date | string | null;
  kind: StepKind;
  title: string;
  detail: string | null;
  result: string | null;
  bank: string | null;
  documents: string[];
  evidence: string[];
  data: Record<string, unknown>;
};

export async function addStep(
  db: Queryable,
  caseId: string,
  step: Step,
  cityAt?: string | Date | null,
): Promise<void> {
  step = withoutPhones(step);
  await db.query(
    `insert into steps
       (case_id, city_at, kind, title, detail, result, bank, documents, evidence, data)
     values ($1, $2::timestamptz, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10::jsonb)`,
    [
      caseId,
      cityAt ?? null,
      step.kind,
      step.title,
      step.detail ?? null,
      step.result ?? null,
      step.bank ?? null,
      JSON.stringify(step.documents ?? []),
      JSON.stringify(step.evidence ?? []),
      JSON.stringify(step.data ?? {}),
    ],
  );
}

export async function listSteps(db: Queryable, caseId: string): Promise<StepRow[]> {
  const result = await db.query<StepRow>(
    'select * from steps where case_id = $1 order by id asc',
    [caseId],
  );
  return result.rows;
}
