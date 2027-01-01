import type { Outcome, Understanding } from '../../shared/types';
import { CityError } from '../city';
import { unique, type CaseContext } from './context';

type Language = Understanding['language'];
type Texts = Record<Language, string>;

export interface ClosingFacts {
  outcome: Outcome;
  /** False as soon as one caller of the case does not own the account. */
  caller_owns_account: boolean;
  /** For the caller's ears: amounts and banks, but nothing about other people's accounts. */
  what_happened: string[];
  next_steps: string[];
  /** Added to the bank's report word for word: the accounts, payments and reasons. */
  details: string[];
  evidence: string[];
}

/** With less time left than this, the fixed text is used: a late closing is worth nothing. */
const MINUTES_FOR_WRITING = 2;

/** All that somebody who does not own the account may learn (City Notice 2). */
const ONLY_RECEIVED: Texts = {
  en: 'We have received your report and a bank team is looking at it. Please ask the account owner to contact their own bank. If money was stolen, file a police report (GD). Never share a PIN or one-time code with anyone.',
  bn: 'আপনার জানানো তথ্য আমরা পেয়েছি, ব্যাংকের দল বিষয়টি দেখছে। অ্যাকাউন্টের মালিককে তাঁর নিজের ব্যাংকে যোগাযোগ করতে বলুন। টাকা চুরি হয়ে থাকলে থানায় জিডি করুন। PIN বা ওয়ান-টাইম কোড কাউকে দেবেন না।',
  banglish: 'Apnar report amra peyechi, bank er team bishoy ta dekhche. Account er malik ke nijer bank e jogajog korte bolun. Taka churi hoye thakle thanay GD korun. PIN ba one-time code kauke deben na.',
};

const TO_OWNER: Record<Outcome, Texts> = {
  RECOVERED: {
    en: 'We have frozen the full amount you reported, so it can not be moved now. Your bank will contact you about the next step. Please file a police report (GD) and keep a copy.',
    bn: 'আপনার জানানো পুরো টাকা আমরা আটকে দিয়েছি, এখন তা সরানো যাবে না। পরের ধাপ আপনার ব্যাংক জানাবে। থানায় জিডি করে একটি কপি রেখে দিন।',
    banglish: 'Apnar janano puro taka amra atke diyechi, ekhon ta sorano jabe na. Porer dhap apnar bank janabe. Thanay GD kore ekta copy rekhe din.',
  },
  PARTIAL: {
    en: 'We have frozen part of the money you reported. The rest had already been moved or withdrawn. Your bank will contact you about the next step. Please file a police report (GD) and keep a copy.',
    bn: 'আপনার জানানো টাকার একটি অংশ আমরা আটকাতে পেরেছি। বাকি টাকা আগেই সরিয়ে বা তুলে নেওয়া হয়েছে। পরের ধাপ আপনার ব্যাংক জানাবে। থানায় জিডি করে একটি কপি রেখে দিন।',
    banglish: 'Apnar janano takar ekta ongsho amra atkate perechi. Baki taka agei soriye ba tule neya hoyeche. Porer dhap apnar bank janabe. Thanay GD kore ekta copy rekhe din.',
  },
  LOST: {
    en: 'We followed the money you reported, but we could not freeze it in time. We are sorry. Please file a police report (GD), keep a copy and take it to your bank. Change your PIN now.',
    bn: 'আপনার জানানো টাকা কোথায় গেছে আমরা দেখেছি, কিন্তু সময়মতো আটকানো যায়নি। আমরা দুঃখিত। থানায় জিডি করে কপিটি ব্যাংকে দিন। এখনই PIN বদলে নিন।',
    banglish: 'Apnar janano taka kothay geche amra dekhechi, kintu somoy moto atkano jayni. Amra dukkhito. Thanay GD kore copy ta bank e din. Ekhoni PIN bodle nin.',
  },
  REJECTED: {
    en: 'We checked your report against the bank records and could not treat it as a theft, so no money was frozen. If you have a transaction id or a receipt that shows otherwise, please bring it to your bank.',
    bn: 'ব্যাংকের রেকর্ডের সঙ্গে মিলিয়ে দেখে এটিকে চুরি হিসেবে ধরা যায়নি, তাই কোনো টাকা আটকানো হয়নি। আপনার কাছে লেনদেনের আইডি বা রসিদ থাকলে ব্যাংকে নিয়ে আসুন।',
    banglish: 'Bank er record er sathe miliye dekhe eta ke churi hisebe dhora jayni, tai kono taka atkano hoyni. Apnar kache transaction id ba receipt thakle bank e niye ashun.',
  },
  DUPLICATE: {
    en: 'This matter has already been reported and handled in another case. You do not need to report it again. Your bank will contact you about the next step.',
    bn: 'এই ঘটনাটি আগেই জানানো হয়েছে এবং আরেকটি কেসে দেখা হয়েছে। আবার জানানোর দরকার নেই। পরের ধাপ আপনার ব্যাংক জানাবে।',
    banglish: 'Ei ghotona ta agei janano hoyeche ebong arekta case e dekha hoyeche. Abar jananor dorkar nei. Porer dhap apnar bank janabe.',
  },
  RELEASED: {
    en: 'We checked where the money came from and lifted the freeze on your account. You can use the money again. We are sorry for the trouble.',
    bn: 'টাকা কোথা থেকে এসেছে তা আমরা যাচাই করেছি এবং আপনার অ্যাকাউন্টের ফ্রিজ তুলে নিয়েছি। টাকা আবার ব্যবহার করতে পারবেন। অসুবিধার জন্য দুঃখিত।',
    banglish: 'Taka kotha theke esheche ta amra jachai korechi ebong apnar account er freeze tule niyechi. Taka abar bebohar korte parben. Osubidhar jonno dukkhito.',
  },
  RELEASE_REFUSED: {
    en: 'We could not confirm from the bank records where the frozen money came from, so the freeze stays for now. Please bring papers that show the source of the money to your bank.',
    bn: 'আটকে থাকা টাকা কোথা থেকে এসেছে তা ব্যাংকের রেকর্ড থেকে নিশ্চিত করা যায়নি, তাই ফ্রিজ আপাতত থাকছে। টাকার উৎস দেখায় এমন কাগজ নিয়ে ব্যাংকে আসুন।',
    banglish: 'Atke thaka taka kotha theke esheche ta bank er record theke nishchit kora jayni, tai freeze apatoto thakche. Takar utso dekhay emon kagoj niye bank e ashun.',
  },
};

export function fixedMessage(language: Language, outcome: Outcome, ownsAccount: boolean): string {
  return ownsAccount ? TO_OWNER[outcome][language] : ONLY_RECEIVED[language];
}

async function writeTexts(c: CaseContext, facts: ClosingFacts): Promise<{ toCaller: string; toBank: string }> {
  const { language } = c.understanding;
  const report = (opening: string) => [opening, ...facts.details].join('\n');
  const fixed = {
    toCaller: fixedMessage(language, facts.outcome, facts.caller_owns_account),
    toBank: report([`Outcome: ${facts.outcome}.`, ...facts.what_happened].join(' ')),
  };
  if (c.minutesUntil(c.run.ends_at) < MINUTES_FOR_WRITING) return fixed;
  try {
    const written = await c.brain.writeClosing(c.llm, {
      language,
      outcome: facts.outcome,
      caller_owns_account: facts.caller_owns_account,
      what_happened: facts.what_happened,
      next_steps: facts.next_steps,
    });
    return { toCaller: written.message_to_caller, toBank: report(written.report_to_bank) };
  } catch (error) {
    c.core.log.warn('closing text could not be written; the fixed text is used', { case: c.id, error });
    return fixed;
  }
}

async function closeAtCity(c: CaseContext, facts: ClosingFacts, toCaller: string, toBank: string): Promise<void> {
  const close = (evidence: string[]) => c.core.city.closeCase(c.run.run_id, c.cityCaseId(), {
    outcome: facts.outcome, message_to_caller: toCaller, report_to_bank: toBank, evidence,
  }, 0);
  try {
    await close(unique(facts.evidence));
  } catch (error) {
    if (!(error instanceof CityError)) throw error;
    if (error.code === 'CASE_CLOSED') return; // an earlier try worked
    if (error.status !== 400 && error.status !== 404) throw error;
    // An id that the city does not take must not keep the case open until the run is over.
    c.core.log.warn('closing evidence was refused; closing with the payments only', { case: c.id, code: error.code });
    await close(c.state.theft_refs ?? []);
  }
}

export async function closeCase(c: CaseContext, facts: ClosingFacts): Promise<void> {
  const { toCaller, toBank } = await writeTexts(c, facts);
  c.set({ outcome: facts.outcome, message_to_caller: toCaller, report_to_bank: toBank });
  await c.flush();
  await closeAtCity(c, facts, toCaller, toBank);
  c.set({ status: 'CLOSED', urgent: false, closed_at: new Date().toISOString() });
  c.step({ kind: 'CLOSE', title: `Closed the case: ${facts.outcome}`, result: 'OK', evidence: unique(facts.evidence) });
  await c.flush();
}
