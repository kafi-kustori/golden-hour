import type { KnowledgeItem } from '../../shared/brain-api';
import type { Understanding } from '../../shared/types';
import { CityError } from '../city';
import type { CaseContext } from './context';
import { knowledgeOf } from './knowledge';

const MAX_OWN_ACCOUNTS = 3;
const RECENT_TRANSFERS = 10;
const ANSWER_TRIES = 2;

const NO_ANSWER: Record<Understanding['language'], string> = {
  en: 'Thank you for your message. We could not find a certain answer right now. Please contact your bank\'s help desk or a branch. Never share your PIN or a one-time code.',
  bn: 'আপনার বার্তার জন্য ধন্যবাদ। এই মুহূর্তে নিশ্চিত উত্তর দেওয়া যাচ্ছে না। আপনার ব্যাংকের হেল্প ডেস্ক বা শাখায় যোগাযোগ করুন। PIN বা ওয়ান-টাইম কোড কাউকে দেবেন না।',
  banglish: 'Apnar message er jonno dhonnobad. Ei muhurte nishchit uttor deya jacche na. Apnar bank er help desk ba branch e jogajog korun. PIN ba one-time code kauke deben na.',
};

/** What customers may know about their own accounts. Nobody else's account is ever added here. */
async function ownAccounts(c: CaseContext): Promise<KnowledgeItem[]> {
  const { bank, customer } = c.messages[0];
  const items = await Promise.all(customer.accounts.slice(0, MAX_OWN_ACCOUNTS).map(async (id): Promise<KnowledgeItem[]> => {
    const [account, transfers] = await Promise.all([c.lookup.account(id), c.lookup.transfers(id)]);
    if (!account) return [];
    const { type, opened, balance, freezes } = account;
    const recent = transfers.slice(0, RECENT_TRANSFERS).map(({ ref, at, dir, amount, other_bank }) => ({ ref, at, dir, amount, other_bank }));
    const held = (freezes ?? []).map(({ amount, kind, status }) => ({ amount, kind, status }));
    return [{
      id, issuer: bank, title: `The caller's own account ${id}`, kind: 'DOCUMENT',
      body: JSON.stringify({ type, opened, balance, freezes: held, recent_transfers: recent }),
    }];
  }));
  return items.flat();
}

async function writeReply(c: CaseContext): Promise<{ reply: string; used: string[]; unsure: string[] }> {
  const message = c.messages[0];
  const { understanding } = c;
  const library = await knowledgeOf(c, message.bank);
  const chosen = c.brain.selectKnowledge(`${message.text}\n${understanding.story}`, message.bank, library);
  const asksAboutAccount = ['ACCOUNT_QUESTION', 'FREEZE_COMPLAINT'].includes(understanding.intent) && understanding.about_own_account;
  const knowledge = asksAboutAccount ? [...chosen, ...(await ownAccounts(c))] : chosen;
  for (let tries = 1; tries <= ANSWER_TRIES; tries++) {
    try {
      return await c.brain.answerQuestion(c.llm, message, understanding, knowledge, c.now());
    } catch (error) {
      c.core.log.warn('a question was not answered', { case: c.id, tries, error });
    }
  }
  return { reply: NO_ANSWER[understanding.language], used: [], unsure: ['The language model did not answer, so the caller got a general reply.'] };
}

export async function answerQuestion(c: CaseContext): Promise<void> {
  // The text is saved first, so that a repeated try sends the same words.
  if (!c.case.message_to_caller) {
    const { reply, used, unsure } = c.understanding.intent === 'SPAM'
      ? { reply: NO_ANSWER[c.understanding.language], used: [], unsure: [] }
      : await writeReply(c);
    c.set({ message_to_caller: reply });
    c.addUnsure(unsure);
    c.step({
      kind: 'DECIDE', title: 'Wrote an answer from the bank documents', result: 'OK', bank: c.messages[0].bank, documents: used,
    });
    await c.flush();
  }
  try {
    await c.core.city.reply(c.run.run_id, c.messages[0].id, c.case.message_to_caller ?? '', 2);
  } catch (error) {
    // A refused reply is not accepted the next time either; anything else is tried again.
    if (!(error instanceof CityError) || error.unknown || error.status !== 409) throw error;
    c.step({ kind: 'ERROR', title: 'The reply was not accepted', detail: error.code, result: 'FAILED' });
  }
  c.set({ status: 'REPLIED', urgent: false, closed_at: new Date().toISOString() });
  c.step({ kind: 'REPLY', title: 'Answered the caller', detail: c.case.message_to_caller ?? '', result: 'OK', bank: c.messages[0].bank });
}
