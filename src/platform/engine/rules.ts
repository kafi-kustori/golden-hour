import type { BankId, CityEvent, FileRef, Policy } from '../../shared/types';
import { pdfToPages } from '../pdf';
import { markFreezes } from '../repo/freezes';
import { casesTouchedByRule, listRunPolicies, saveRunPolicy } from '../repo/policies';
import type { RunRow } from '../repo/runs';
import type { Core } from './types';

const READ_TRIES = 3;
const MAX_PAGES = 6;

interface RuleDocument {
  id: string;
  effective: string;
  body: string | null;
  attachment: FileRef | null;
}

/** The quick part: the freezes stop counting at once, long before the new document has been read. */
export async function noteRuleChange(core: Core, run: RunRow, event: CityEvent): Promise<void> {
  const freezes = Array.isArray(event.freezes_under_review) ? event.freezes_under_review.map(String) : [];
  if (freezes.length > 0) await markFreezes(core.db, run.id, freezes, 'UNDER_REVIEW');
}

/** Reads the new document, saves it as a rule of this run only, and wakes the cases that wait for it. */
export async function readRuleChange(core: Core, run: RunRow, event: CityEvent): Promise<void> {
  const bank = event.bank as BankId;
  const document = event.document as RuleDocument;
  const withdrawn = typeof event.withdrawn === 'string' ? event.withdrawn : null;
  const known = await listRunPolicies(core.db, run.id);
  if (!known.some((rule) => rule.document_id === document.id)) {
    const policies = [...core.basePolicies, ...known.flatMap((rule) => (rule.policy ? [rule.policy] : []))];
    const previous = policies.find((policy) => policy.bank === bank && policy.basis === withdrawn)
      ?? core.brain.choosePolicy(bank, policies, new Set(), event.at);
    const policy = await readDocument(core, run, bank, document, previous);
    // A withdrawn document can't be cited any more, whatever the new one seems to say.
    const usable = policy && policy.basis === withdrawn ? { ...policy, basis: document.id } : policy;
    await saveRunPolicy(core.db, run.id, { document_id: document.id, bank, withdrawn, body: document.body, policy: usable });
    core.log.info('rule change read', { run: run.run_id, bank, document: document.id, basis: usable?.basis ?? null });
  }
  for (const caseId of await casesTouchedByRule(core.db, run.id, bank)) core.schedule(caseId, 0);
}

async function readDocument(
  core: Core,
  run: RunRow,
  bank: BankId,
  document: RuleDocument,
  previous: Policy | null,
): Promise<Policy | null> {
  const llm = core.llm.forCase(null, 0);
  for (let tries = 1; tries <= READ_TRIES; tries++) {
    try {
      const pages = document.body === null && document.attachment
        ? await pdfToPages(await core.city.file(fileUrl(run, document.attachment), 0), MAX_PAGES)
        : [];
      return await core.brain.readRuleChange(llm, bank, document.id, document.effective, { body: document.body, pages }, previous);
    } catch (error) {
      core.log.warn('a rule change could not be read', { run: run.run_id, document: document.id, tries, error });
      await new Promise((resolve) => setTimeout(resolve, tries * 1_000));
    }
  }
  // Most changes touch one number, so the old rule under the new document is the best guess. A refusal corrects it.
  return previous && { ...previous, basis: document.id, effective: document.effective };
}

/** A document of this run may not be known outside it, so a path without a run is asked for as a file of the run. */
function fileUrl(run: RunRow, file: FileRef): string {
  return file.url || `/v1/runs/${encodeURIComponent(run.run_id)}/files/${encodeURIComponent(file.id)}`;
}
