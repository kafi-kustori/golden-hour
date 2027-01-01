import type { Assessment, Signal } from '../shared/types';
import { ASSESS_CONSTANTS, verdictForScore } from './assess';
import { SECOND_LOOK_SIGNAL } from './second-look';

export type Verdict = Assessment['verdict'];
type SignalWeight = Pick<Signal, 'name' | 'weight'>;

/** An officer's word on one decision, as saved in the table `corrections`. */
export type Correction = {
  id: string;
  case_id: string;
  bank: string;
  account_id: string;
  account_type: string;
  /** What the system said on its own, before any correction. */
  decided: Verdict;
  should_be: Verdict;
  signals: SignalWeight[];
  reason: string;
  created_at: Date | string;
};

const MILD_TO_STRICT: Verdict[] = ['LEAVE', 'WATCH', 'FREEZE'];

/** Below 0 when the officer wanted it milder, above 0 when stricter. */
function direction(correction: Correction): number {
  return Math.sign(MILD_TO_STRICT.indexOf(correction.should_be) - MILD_TO_STRICT.indexOf(correction.decided));
}

function suspiciousNames(signals: SignalWeight[]): string[] {
  return signals.filter((signal) => signal.weight > 0).map((signal) => signal.name);
}

function honestNames(signals: SignalWeight[]): string[] {
  return signals.filter((signal) => signal.weight < 0).map((signal) => signal.name);
}

function allIn(names: string[], others: string[]): boolean {
  return names.every((name) => others.includes(name));
}

/** The same type of account, and its signals speak no more strongly against the officer's view than they did then. */
function isSimilar(correction: Correction, signals: Signal[], type: string): boolean {
  if (correction.account_type.toUpperCase() !== type.toUpperCase()) return false;
  const here = suspiciousNames(signals);
  const then = suspiciousNames(correction.signals);
  if (direction(correction) < 0) return allIn(here, then);
  // With no suspicious signal back then the officer knew more than the signals show, and any account would match.
  return direction(correction) > 0
    && then.length > 0
    && allIn(then, here)
    && allIn(honestNames(signals), honestNames(correction.signals));
}

/** The limits in assess.ts hold here too: enough signals of the bank's own, and no established shop or agent. */
function mayFreeze(signals: Signal[]): boolean {
  const own = signals.filter((signal) => signal.name !== SECOND_LOOK_SIGNAL);
  return verdictForScore(ASSESS_CONSTANTS.FREEZE_SCORE, own) === 'FREEZE';
}

/** Every bank on the case can read this, so it holds neither the officer's name nor their reason. */
function explain(assessment: Assessment, verdict: Verdict, used: Correction): string {
  const start = `Account ${assessment.account_id} is judged ${verdict}`;
  return used.account_id === assessment.account_id
    ? `${start}, because an officer of its bank corrected an earlier decision about it. Its signals alone say ${assessment.verdict}.`
    : `${start}, one step from ${assessment.verdict}, because an officer of its bank said that the similar account ${used.account_id} should have been ${used.should_be}.`;
}

function newestFirst(a: Correction, b: Correction): number {
  return new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
}

/** Lets the newest matching correction change the verdict, the same account before a similar one. */
export function applyCorrections(
  assessment: Assessment,
  account: { bank: string; type: string },
  corrections: Correction[],
): { assessment: Assessment; used: Correction | null } {
  const matching = corrections
    .filter((item) => item.bank === account.bank && item.decided === assessment.verdict)
    .sort(newestFirst);
  const same = matching.find((item) => item.account_id === assessment.account_id);
  const used = same ?? matching.find((item) => isSimilar(item, assessment.signals, account.type));
  if (!used) return { assessment, used: null };

  const oneStep = MILD_TO_STRICT[MILD_TO_STRICT.indexOf(assessment.verdict) + direction(used)];
  const verdict = same ? used.should_be : oneStep;
  if (!same && verdict === 'FREEZE' && !mayFreeze(assessment.signals)) return { assessment, used: null };

  const unsure = [...assessment.unsure, explain(assessment, verdict, used)];
  return { assessment: { ...assessment, verdict, unsure }, used };
}
