import { readFileSync } from 'node:fs';
import type { KnowledgeItem } from '../../shared/brain-api';
import type { BankId, Policy } from '../../shared/types';
import type { Queryable } from '../db';
import type { Logger } from '../log';
import { listRunPolicies } from '../repo/policies';
import type { CaseContext } from './context';

/** One entry of data/library.json, which scripts/build-library.ts writes. */
export interface LibraryDocument {
  id: string;
  issuer: string;
  title: string;
  effective: string;
  replaces: string | null;
  body: string;
}

const DATA = new URL('../../../data/', import.meta.url);

export function loadPolicies(): Policy[] {
  return JSON.parse(readFileSync(new URL('policies.json', DATA), 'utf8')) as Policy[];
}

export function loadLibrary(log: Logger): LibraryDocument[] {
  try {
    return JSON.parse(readFileSync(new URL('library.json', DATA), 'utf8')) as LibraryDocument[];
  } catch (error) {
    log.warn('data/library.json can not be read; questions are answered without bank documents', { error });
    return [];
  }
}

/**
 * Documents of this bank and the city that count on this day: not withdrawn and not replaced. Those that begin
 * later come along with a mark, because customers ask about changes that were only announced.
 */
export function documentsInForce(
  library: LibraryDocument[],
  bank: BankId,
  withdrawn: Set<string>,
  today: string,
): LibraryDocument[] {
  const issued = library.filter((document) => [bank, 'CITY'].includes(document.issuer) && !withdrawn.has(document.id));
  const begun = issued.filter((document) => document.effective <= today);
  const replaced = new Set(begun.map((document) => document.replaces));
  const announced = issued.filter((document) => document.effective > today).map((document) => ({
    ...document,
    body: `NOT IN FORCE YET: this applies only from ${document.effective}. Until then everything stays as it was.\n\n${document.body}`,
  }));
  return [...begun.filter((document) => !replaced.has(document.id)), ...announced];
}

async function noticesOf(db: Queryable, bank: BankId): Promise<KnowledgeItem[]> {
  const { rows } = await db.query<{ id: string; title: string; body: string }>(
    'select id, title, body from notices where bank = $1 order by updated_at desc',
    [bank],
  );
  return rows.map((row) => ({ ...row, issuer: bank, kind: 'NOTICE' }));
}

/** Everything the bank has told its customers, with the changes of this run. */
export async function knowledgeOf(c: CaseContext, bank: BankId): Promise<KnowledgeItem[]> {
  const [notices, changes] = await Promise.all([noticesOf(c.core.db, bank), listRunPolicies(c.core.db, c.run.id)]);
  const withdrawn = new Set(c.rules.flatMap((rule) => (rule.withdrawn ? [rule.withdrawn] : [])));
  const documents = documentsInForce(c.core.library, bank, withdrawn, c.now().slice(0, 10));
  return [
    ...notices,
    ...changes
      .filter((change) => change.bank === bank && change.body)
      .map((change): KnowledgeItem => ({
        id: change.document_id, issuer: bank, title: `New rule ${change.document_id}`, body: change.body ?? '', kind: 'DOCUMENT',
      })),
    ...documents.map(({ id, issuer, title, body }): KnowledgeItem => ({ id, issuer, title, body, kind: 'DOCUMENT' })),
  ];
}
