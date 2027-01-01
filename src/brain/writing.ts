import { z } from 'zod';
import type { Llm, Understanding } from '../shared/types';

const closingSchema = z.object({
  message_to_caller: z.string(),
  report_to_bank: z.string(),
});

const CLOSING_SYSTEM = [
  'You write the closing of a bank fraud case.',
  'Return JSON only: { "message_to_caller": string, "report_to_bank": string }.',
  'message_to_caller is short and kind, in the caller language: bn means Bangla script, banglish means Bangla in Latin letters, en means English.',
  'report_to_bank is factual and written in English for the bank case file.',
  'Use only the supplied facts; do not invent amounts, names, or transfers.',
  'PRIVACY: if caller_owns_account is false, message_to_caller may ONLY say that the report was received and what to do next. Do not mention names, balances, transfers, accounts, or what happened.',
  'Never ask for a PIN, password, or one-time code in either text.',
  'Never promise that money will be returned or recovered in either text.',
].join('\n');

const PRIVATE_DETAIL = /\b(?:TX|BC|DW|NB|OH|SK)-\d+|[\d০-৯][\d০-৯,]{3,}/i;

/** City Notice 2: someone who doesn't own the account must not learn names, balances or transfers. */
function assertNothingPrivate(message: string): void {
  if (PRIVATE_DETAIL.test(message)) {
    throw new Error('message_to_caller must not mention ids or amounts, because the caller does not own the account');
  }
}

export async function writeClosing(
  llm: Llm,
  facts: {
    language: Understanding['language'];
    outcome: string;
    caller_owns_account: boolean;
    what_happened: string[];
    next_steps: string[];
  },
): Promise<{ message_to_caller: string; report_to_bank: string }> {
  return llm.json<{ message_to_caller: string; report_to_bank: string }>({
    purpose: 'write closing',
    system: CLOSING_SYSTEM,
    user: JSON.stringify({
      language: facts.language,
      outcome: facts.outcome,
      caller_owns_account: facts.caller_owns_account,
      what_happened: facts.what_happened,
      next_steps: facts.next_steps,
      caller_message_payload: facts.caller_owns_account
        ? { outcome: facts.outcome, what_happened: facts.what_happened, next_steps: facts.next_steps }
        : { outcome: facts.outcome, next_steps: facts.next_steps },
    }),
    parse: (value) => {
      const closing = closingSchema.parse(value);
      if (!facts.caller_owns_account) {
        assertNothingPrivate(closing.message_to_caller);
      }
      return closing;
    },
  });
}

export { closingSchema };
