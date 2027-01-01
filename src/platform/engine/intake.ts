import { amountFromText } from '../../brain/understand';
import type { Intent, MessageEvent, Understanding } from '../../shared/types';
import { CityError } from '../city';
import type { Queryable } from '../db';
import { closeCase } from './closing';
import { unique, type CaseContext } from './context';
import type { CaseState } from './types';

const UNDERSTAND_TRIES = 3;
/** More than two city minutes of waiting for the model cost more than a rough reading by code. */
const UNDERSTAND_LIMIT_MS = 20_000;
const SAME_AMOUNT_TOLERANCE = 0.1;

const TAKE_MESSAGE = `
  with message as (
    select message_id from case_messages where run = $1 and message_id = $2 and case_id is null for update
  ), opened as (
    insert into cases (run, customer_id, customer_name, home_bank) select $1, $3, $4, $5 from message returning id
  ), home as (
    insert into case_banks (case_id, bank, role) select id, $5, 'HOME' from opened
  ), attached as (
    update case_messages set case_id = (select id from opened)
    where run = $1 and message_id = $2 and exists (select 1 from opened)
  )
  select coalesce((select id from opened), (select case_id from case_messages where run = $1 and message_id = $2)) as id`;

/** Gives a message its own case row at once, so that its cost and steps have a place. Safe to repeat. */
export async function takeMessage(db: Queryable, runUuid: string, message: MessageEvent): Promise<string> {
  const { customer, bank } = message;
  const { rows } = await db.query<{ id: string }>(TAKE_MESSAGE, [runUuid, message.id, customer.id, customer.name, bank]);
  return rows[0].id;
}

// ---------- understanding ----------

const FREEZE_WORDS = /\b(?:freeze|frozen|froze|unfreeze|blocked|atke|atkano)\b|ফ্রিজ|আটক|আটকে|ব্লক/i;
const THEFT_WORDS = /\b(?:stolen|stole|steal|theft|fraud|scam|hacked|churi|chole g[ae]se|chole geche|protarok|thok)\w*|চুরি|প্রতার|চলে গে|হ্যাক|ঠক/i;

/** A rough reading without the model, so that a case goes on while the model is away. */
export function understandByCode(message: MessageEvent): Understanding {
  const { text } = message;
  const amount = amountFromText(text);
  let intent: Intent = 'GENERAL_QUESTION';
  if (message.transfer_ref || THEFT_WORDS.test(text)) intent = 'THEFT_REPORT';
  else if (FREEZE_WORDS.test(text)) intent = 'FREEZE_COMPLAINT';
  return {
    intent,
    language: /[\u0980-\u09ff]/.test(text) ? 'bn' : 'banglish',
    amount,
    transfer_refs: unique([...(text.match(/\bTX-\d+\b/gi) ?? []).map((ref) => ref.toUpperCase()), ...(message.transfer_ref ? [message.transfer_ref] : [])]),
    account_ids: unique((text.match(/\b(?:BC|DW|NB|OH|SK)-\d+\b/gi) ?? []).map((id) => id.toUpperCase())),
    time_hint: null,
    about_own_account: true,
    story: `The customer wrote a message that the service read as ${intent}.`,
    tries_to_instruct_system: false,
    confidence: 0.3,
  };
}

async function understandOne(c: CaseContext, message: MessageEvent): Promise<Understanding> {
  const started = Date.now();
  const pages = await c.pagesOf(message.attachments ?? []);
  for (let tries = 1; tries <= UNDERSTAND_TRIES && Date.now() - started < UNDERSTAND_LIMIT_MS; tries++) {
    try {
      return await c.brain.understand(c.llm, message, pages);
    } catch (error) {
      c.core.log.warn('a message was not understood', { case: c.id, tries, error });
      await new Promise((resolve) => setTimeout(resolve, tries * 1_000));
    }
  }
  c.addUnsure(['The language model did not answer, so the message was read by simple rules only.']);
  return understandByCode(message);
}

/** Reads the messages that nobody has read yet: a joined message is read again in its new case. */
export async function understandMessages(c: CaseContext): Promise<void> {
  const known = (c.state.understandings ??= {});
  const unread = c.messages.filter((message) => !known[message.id]);
  if (unread.length === 0) return;
  await Promise.all(unread.map(async (message) => {
    const understood = await understandOne(c, message);
    known[message.id] = understood;
    c.step({
      kind: 'UNDERSTAND',
      title: `Read the message: ${understood.intent}`,
      detail: understood.story,
      result: 'OK',
      bank: message.bank,
      data: { language: understood.language, amount: understood.amount, confidence: understood.confidence },
    });
    if (understood.tries_to_instruct_system) c.addUnsure(['The message tries to give the system instructions. They were ignored.']);
  }));
  const main = c.understanding;
  c.set({
    intent: main.intent, claimed_amount: main.amount, summary: main.story, urgent: main.intent === 'THEFT_REPORT',
  });
}

// ---------- the same matter reported twice ----------

/** What a case says about its matter, to compare it with another one. */
export interface Matter {
  refs: string[];
  amount: number | null;
  customers: Array<{ id: string; name: string }>;
  texts: string[];
}

interface OtherCase {
  id: string;
  status: string;
  city_case_id: string;
  claimed_amount: number | null;
  stolen_amount: number | null;
  state: CaseState;
  messages: MessageEvent[];
}

const OTHER_THEFT_CASES = `
  select o.id, o.status, o.city_case_id, o.claimed_amount, o.stolen_amount, o.state,
    (select jsonb_agg(m.payload) from case_messages m where m.case_id = o.id) as messages
  from cases o
  where o.run = $1 and o.id <> $2 and o.city_case_id is not null and o.outcome is distinct from 'DUPLICATE'
    and o.intent in ('THEFT_REPORT', 'DISPUTE')
  order by o.opened_at`;

function matterOf(row: Pick<OtherCase, 'claimed_amount' | 'stolen_amount' | 'state' | 'messages'>): Matter {
  return {
    refs: row.state.theft_refs ?? [],
    amount: row.stolen_amount ?? row.claimed_amount,
    customers: (row.messages ?? []).map((message) => message.customer),
    texts: (row.messages ?? []).map((message) => message.text),
  };
}

/** Words that many names share and that identify nobody. */
const COMMON_NAME_WORDS = new Set(['md', 'mohammad', 'mohammed', 'muhammad', 'mst', 'mosammat', 'mr', 'mrs', 'ms', 'মো', 'মোঃ', 'মোহাম্মদ', 'মোছাঃ']);
/** Bangla consonants in the Latin letters that people write them with; letters that sound alike share one. */
const BANGLA_CONSONANTS: Record<string, string> = {
  ক: 'k', খ: 'k', গ: 'g', ঘ: 'g', ঙ: 'n', চ: 'c', ছ: 'c', জ: 'j', ঝ: 'j', ঞ: 'n', ট: 't', ঠ: 't', ড: 'd', ঢ: 'd', ণ: 'n',
  ত: 't', থ: 't', দ: 'd', ধ: 'd', ন: 'n', প: 'p', ফ: 'f', ব: 'b', ভ: 'b', ম: 'm', য: 'j', র: 'r', ল: 'l', শ: 's', ষ: 's',
  স: 's', হ: 'h', ৎ: 't', '\u0982': 'n', '\u09dc': 'r', '\u09dd': 'r',
};

/** The consonants of a word: "Rahima", "Rohima" and "রহিমা" all become "rhm". */
export function soundOf(word: string): string {
  return [...word.normalize('NFC').toLowerCase().replace(/\u09a1\u09bc|\u09a2\u09bc/g, 'ড়')]
    .map((letter) => BANGLA_CONSONANTS[letter] ?? (/[a-z]/.test(letter) ? letter : ''))
    .join('')
    .replace(/ch+/g, 'c').replace(/ph/g, 'f').replace(/([bdgjkst])h/g, '$1')
    .replace(/[vw]/g, 'b').replace(/z/g, 'j').replace(/q/g, 'k')
    .replace(/[aeiouy]/g, '')
    .replace(/(.)\1+/g, '$1');
}

function wordsOf(text: string): string[] {
  return text.match(/[\p{L}\p{M}]+/gu) ?? [];
}

/** Two sounds can belong to many words, so a short name must be written in full and the same way. */
const MIN_SOUNDS = 3;

export function mentionsName(text: string, name: string): boolean {
  const words = wordsOf(text);
  const sounds = new Set(words.map(soundOf));
  const spellings = new Set(words.map((word) => word.toLowerCase()));
  return wordsOf(name)
    .filter((word) => !COMMON_NAME_WORDS.has(word.toLowerCase()) && word.length > 2)
    .some((word) => spellings.has(word.toLowerCase()) || (soundOf(word).length >= MIN_SOUNDS && sounds.has(soundOf(word))));
}

function isSameAmount(a: number | null, b: number | null): boolean {
  return a !== null && b !== null && Math.abs(a - b) <= Math.max(a, b) * SAME_AMOUNT_TOLERANCE;
}

export function isSameMatter(mine: Matter, other: Matter): boolean {
  if (mine.refs.some((ref) => other.refs.includes(ref))) return true;
  // Both are certain about their payments, and the payments differ.
  if (mine.refs.length > 0 && other.refs.length > 0) return false;
  const amountsDiffer = mine.amount !== null && other.amount !== null && !isSameAmount(mine.amount, other.amount);
  if (mine.customers.some((customer) => other.customers.some((known) => known.id === customer.id))) return !amountsDiffer;
  const names = (texts: string[], people: Matter['customers']) => people.some((person) => texts.some((text) => mentionsName(text, person.name)));
  return isSameAmount(mine.amount, other.amount)
    && (names(mine.texts, other.customers) || names(other.texts, mine.customers));
}

// The rows move first, so deleting the empty case takes nothing with it.
const JOIN_CASE = `
  with messages as (update case_messages set case_id = $2 where case_id = $1),
    moved as (update steps set case_id = $2 where case_id = $1),
    calls as (update llm_calls set case_id = $2 where case_id = $1),
    banks as (insert into case_banks (case_id, bank, role)
      select $2, bank, role from case_banks where case_id = $1 on conflict do nothing)
  delete from cases where id = $1`;

/** False when the other case was closed in the meantime. */
async function joinCase(c: CaseContext, other: OtherCase): Promise<boolean> {
  try {
    for (const message of c.messages) await c.core.city.addMessage(c.run.run_id, other.city_case_id, message.id, 0);
  } catch (error) {
    if (!(error instanceof CityError)) throw error;
    if (error.code === 'CASE_CLOSED') return false;
    if (error.code !== 'MESSAGE_IN_CASE') throw error;
  }
  c.step({ kind: 'LINK', title: 'The same matter was reported again; the message joined this case', result: 'OK' });
  await c.flush();
  await c.core.db.query(JOIN_CASE, [c.id, other.id]);
  c.core.schedule(other.id);
  return true;
}

async function closeAsDuplicate(c: CaseContext, other: OtherCase, callerOwnsAccount: boolean): Promise<void> {
  c.step({ kind: 'LINK', title: `Another case already covers this matter: ${other.city_case_id}`, result: 'OK' });
  await closeCase(c, {
    outcome: 'DUPLICATE',
    caller_owns_account: callerOwnsAccount,
    what_happened: ['The same matter was reported before and has been handled in another case.'],
    next_steps: ['There is no need to report it again.', 'Never share a PIN or one-time code.'],
    details: [`Handled in case ${other.city_case_id}.`],
    evidence: c.state.theft_refs ?? [],
  });
}

/** Opens a case at the city unless another case already covers the matter. False when this case is finished with that. */
export async function openTheftCase(c: CaseContext, callerOwnsAccount: boolean): Promise<boolean> {
  return c.core.inOrder(c.run.id, async () => {
    const { rows } = await c.core.db.query<OtherCase>(OTHER_THEFT_CASES, [c.run.id, c.id]);
    const mine = matterOf({ ...c.case, state: c.state, messages: c.messages });
    const other = rows.find((row) => isSameMatter(mine, matterOf(row)));
    if (other && other.status !== 'CLOSED' && await joinCase(c, other)) return false;
    await c.openAtCity();
    if (!other) return true;
    await closeAsDuplicate(c, other, callerOwnsAccount);
    return false;
  });
}
