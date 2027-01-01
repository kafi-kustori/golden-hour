import type { EvidenceOnHand, FreezeRequest, Investigation, Need, TheftSearch } from '../../shared/brain-api';
import type { AskInfo, Assessment, BankId, Holding, Policy, Transfer } from '../../shared/types';
import { applyCorrections, type Correction } from '../../brain/corrections';
import { amountFromText } from '../../brain/understand';
import { listCorrections } from '../repo/corrections';
import type { FreezeRow } from '../repo/freezes';
import { saveTrace } from '../repo/transfers';
import { closeCase } from './closing';
import {
  bankOfAccount, isLive, isOpen, isTransferRef, RENEW_BEFORE_MINUTES, refusalOf, resultOf, sum, unique, wasAccepted,
  type CaseContext,
} from './context';
import { openTheftCase } from './intake';
import type { ActionOf, Progress } from './types';

/** Wallets are emptied first (City Notice 3). */
const WALLET_BANKS = new Set<BankId>(['DOEL']);
/** Each try costs about six city minutes, and every refusal changes the next request. */
const MAX_REFUSALS = 4;
const MAX_ESCALATIONS = 2;
const WATCH_FROZEN = { minutes: 15, times: 4 };
/** An unclear account gets this long to show what it does with the money. */
const WATCH_UNCLEAR = { minutes: 10, times: 1 };
/** Two times name the same payment when they are this close. */
const SAME_TIME_MINUTES = 15;
const STATEMENT_QUESTIONS: AskInfo[] = ['HOW_IT_HAPPENED', 'AMOUNT_AND_TIME', 'RECIPIENT'];

type JudgedHolding = Holding & { assessment: Assessment };

/** A verdict as it counts, with the officer's correction that changed it. */
interface Judgement {
  assessment: Assessment;
  bank: BankId | null;
  type: string;
  used: Correction | null;
}

export async function advanceTheft(c: CaseContext): Promise<void> {
  const reported = await reportedPayments(c);
  c.victimAccounts = reported.map((payment) => payment.from_account);
  if (!c.case.city_case_id && !(await openTheftCase(c, callerOwnsAccount(c, reported)))) return;
  c.set({ status: 'WAITING' });
  if (c.mustClose()) return closeTheft(c, reported);

  await c.ask('HOW_IT_HAPPENED');
  if (reported.length === 0) return askWhichPayment(c);
  if (!(await isCredible(c, reported))) return;

  const kept = await keepFreezes(c, reported);
  const holdings = await followMoney(c, reported);
  const frozen = await Promise.all(holdings.map((holding) => freezeHolding(c, holding, reported)));
  const watched = await watchHoldings(c, holdings, frozen);
  c.set({ frozen_amount: sum(c.freezes.filter(isLive).map((freeze) => freeze.amount)) });
  if ([kept, watched, ...frozen].includes('WAITING')) return;
  await closeTheft(c, reported);
}

// ---------- which payments are meant ----------

async function reportedPayments(c: CaseContext): Promise<Transfer[]> {
  if (!c.state.theft_refs) return searchPayments(c);
  const payments = await Promise.all(c.state.theft_refs.map((ref) => c.lookup.transfer(ref)));
  return payments.filter((payment): payment is Transfer => payment !== null);
}

/** Ids and amounts that the callers gave after their first message. */
async function laterHints(c: CaseContext): Promise<{ refs: string[]; amount: number | null }> {
  const answers = c.answers();
  const facts = (await Promise.all(answers.flatMap((answer) => answer.files).map((file) => c.factsOf(file)))).filter((fact) => fact !== null);
  const refs = answers.flatMap((answer) => answer.text.match(/\bTX-\d+\b/gi) ?? []).map((ref) => ref.toUpperCase());
  const stated = c.answers('AMOUNT_AND_TIME').map((answer) => amountFromText(answer.text)).find((amount) => amount !== null);
  return {
    refs: unique([...refs, ...facts.flatMap((fact) => fact.transfer_refs)]),
    amount: stated ?? facts.find((fact) => fact.amount !== null)?.amount ?? null,
  };
}

async function searchPayments(c: CaseContext): Promise<Transfer[]> {
  const hints = await laterHints(c);
  for (const message of c.messages) {
    const understanding = c.state.understandings?.[message.id] ?? c.understanding;
    const search: TheftSearch & { candidates?: Transfer[] } = await c.brain.findTheft(c.lookup, message, understanding, hints, c.now());
    c.addUnsure(search.unsure);
    const payments = search.transfers.length > 0 ? search.transfers : await pickCandidates(c, search.candidates ?? []);
    if (payments.length === 0) continue;
    const stolen = sum(payments.map((payment) => payment.amount));
    c.state.theft_refs = payments.map((payment) => payment.ref);
    c.set({ stolen_amount: stolen });
    c.step({
      kind: 'TRACE', title: `Found the reported payment in the bank records: ${stolen} Tk`, result: 'OK',
      evidence: c.state.theft_refs,
    });
    return payments;
  }
  return [];
}

/** Several payments fit the amount: take those at the stated time, else those that reached a suspicious account. */
async function pickCandidates(c: CaseContext, candidates: Transfer[]): Promise<Transfer[]> {
  const answers = c.answers('AMOUNT_AND_TIME');
  // The caller's own words decide, so they are waited for.
  if (candidates.length === 0 || (answers.length === 0 && (!c.case.city_case_id || c.mayStillAnswer('AMOUNT_AND_TIME')))) return [];
  const atStatedTime = candidates.filter((payment) => answers.some((answer) => mentionsTime(answer.text, payment.at)));
  if (atStatedTime.length === 1) return atStatedTime;
  const judged = await Promise.all(candidates.map(async (payment) => {
    const { assessments } = await investigate(c, [payment]);
    return assessments.some((one) => one.account_id === payment.to_account && one.verdict === 'FREEZE') ? [payment] : [];
  }));
  return judged.flat();
}

function mentionsTime(text: string, at: string): boolean {
  const minuteOf = (hours: number, minutes: number) => (hours % 12) * 60 + minutes;
  const paidAt = minuteOf(Number(at.slice(11, 13)), Number(at.slice(14, 16)));
  return [...text.matchAll(/\b(\d{1,2})[:.](\d{2})\b/g)]
    .some((match) => Math.abs(minuteOf(Number(match[1]), Number(match[2])) - paidAt) <= SAME_TIME_MINUTES);
}

async function askWhichPayment(c: CaseContext): Promise<void> {
  await Promise.all([c.ask('TRANSACTION_ID'), c.ask('AMOUNT_AND_TIME')]);
  const questions: AskInfo[] = ['TRANSACTION_ID', 'AMOUNT_AND_TIME', 'HOW_IT_HAPPENED'];
  if (questions.some((info) => c.isWaitingFor(info))) return;
  await closeTheft(c, []);
}

// ---------- is it a theft ----------

async function isCredible(c: CaseContext, reported: Transfer[]): Promise<boolean> {
  const statement = c.answers('HOW_IT_HAPPENED').map((answer) => answer.text).join('\n') || null;
  const earlier = c.state.claim;
  if (earlier?.credible && (earlier.with_statement || !statement)) return true;

  const claim = await c.brain.judgeClaim(c.lookup, reported, c.understanding, statement, (bank) => c.ordinaryOf(bank), c.now());
  const withStatement = statement !== null;
  if (earlier?.credible !== claim.credible || earlier.with_statement !== withStatement) {
    c.step({
      kind: 'ASSESS',
      title: claim.credible ? 'The report looks like a theft' : 'The report does not look like a theft',
      detail: claim.signals.map((signal) => `${signal.name} (${signal.weight > 0 ? '+' : ''}${signal.weight})`).join('; '),
      result: 'OK',
      evidence: reported.map((payment) => payment.ref),
      data: { confidence: claim.confidence, with_statement: withStatement },
    });
  }
  c.state.claim = { credible: claim.credible, with_statement: withStatement };
  c.set({ confidence: claim.confidence });
  c.addUnsure(claim.unsure);
  if (claim.credible) return true;
  if (!statement && c.mayStillAnswer('HOW_IT_HAPPENED')) return false;
  if (c.actionsOf('REQUEST_FREEZE').length > 0) {
    c.addUnsure(['The caller\'s statement makes a theft less likely, but money was frozen before it came. A person should check this case.']);
    return true;
  }
  await closeTheft(c, reported, 'REJECTED');
  return false;
}

// ---------- where the money is ----------

function investigate(c: CaseContext, payments: Transfer[]): Promise<Investigation> {
  return c.brain.investigate(c.lookup, payments, {
    now: c.now(), flagged: c.flagged, ordinary: (bank) => c.ordinaryOf(bank),
  });
}

async function followMoney(c: CaseContext, reported: Transfer[]): Promise<JudgedHolding[]> {
  const found = await investigate(c, reported);
  const judgements = await correct(c, await Promise.all(found.assessments.map((assessment) => withSecondLook(c, assessment, found))));
  const assessments = judgements.map((judgement) => judgement.assessment);
  c.addUnsure(unique([...found.unsure, ...assessments.flatMap((assessment) => assessment.unsure)]));
  noteVerdicts(c, judgements);

  const trail = found.trace.hops.map((hop) => `${hop.transfer.ref}:${hop.stolen}`).join(' ');
  if (trail !== c.state.trail) {
    await saveTrace(c.core.db, c.id, found.trace.hops);
    c.state.trail = trail;
    c.step({
      kind: 'TRACE',
      title: `Followed the money through ${found.trace.hops.length} payment(s)`,
      detail: `${found.trace.cashed_out} Tk was taken out as cash and ${found.trace.spent_at_honest} Tk reached honest receivers.`,
      result: 'OK',
      evidence: found.trace.hops.map((hop) => hop.transfer.ref),
    });
  }

  const spared = new Set([...c.victimAccounts, ...c.messages.flatMap((message) => message.customer.accounts), ...c.released]);
  return found.trace.holdings
    .flatMap((holding) => {
      const assessment = assessments.find((one) => one.account_id === holding.account_id);
      return assessment && assessment.verdict !== 'LEAVE' && !spared.has(holding.account_id) ? [{ ...holding, assessment }] : [];
    })
    .sort((a, b) => Number(WALLET_BANKS.has(b.bank)) - Number(WALLET_BANKS.has(a.bank)) || b.stolen_here - a.stolen_here);
}

/** An unclear account is argued from both sides once; the result stands for as long as the records leave it unclear. */
async function withSecondLook(c: CaseContext, assessment: Assessment, found: Investigation): Promise<Assessment> {
  if (assessment.verdict !== 'WATCH') return assessment;
  const looks = (c.state.second_looks ??= {});
  if (!looks[assessment.account_id]) {
    const arrivedBy = found.trace.hops.filter((hop) => hop.transfer.to_account === assessment.account_id).map((hop) => hop.transfer.ref);
    const look = await c.brain.takeSecondLook(c.llm, c.lookup, { assessment, arrived_by: arrivedBy, story: c.understanding.story });
    looks[assessment.account_id] = look.assessment;
  }
  return looks[assessment.account_id];
}

/** What the officers of a bank corrected before counts last, or the second look would undo it. */
async function correct(c: CaseContext, assessments: Assessment[]): Promise<Judgement[]> {
  const accounts = await Promise.all(assessments.map((assessment) => c.lookup.account(assessment.account_id)));
  const banks = unique(accounts.flatMap((account) => (account ? [account.bank] : [])));
  const corrections = (await Promise.all(banks.map((bank) => listCorrections(c.core.db, bank)))).flat();
  return assessments.map((assessment, index) => {
    const account = accounts[index];
    if (!account) return { assessment, bank: bankOfAccount(assessment.account_id), type: '', used: null };
    return { ...applyCorrections(assessment, account, corrections), bank: account.bank, type: account.type };
  });
}

function noteVerdicts(c: CaseContext, judgements: Judgement[]): void {
  const known = (c.state.verdicts ??= {});
  for (const { assessment, bank, type, used } of judgements) {
    const { account_id, verdict, score, signals } = assessment;
    if (known[account_id] === verdict) continue;
    known[account_id] = verdict;
    const correction = used ? ` ${assessment.unsure.at(-1)} Their reason: ${used.reason}` : '';
    c.step({
      kind: 'ASSESS',
      title: `Judged an account: ${verdict}`,
      detail: `${account_id}, score ${score}. ${signals.map((signal) => signal.note).join(' ')}${correction}`,
      result: 'OK',
      bank,
      evidence: [account_id],
      // An officer's correction is compared with these facts of later cases.
      data: { account_id, account_type: type, verdict, score, signals, correction: used },
    });
  }
}

// ---------- freezing ----------

/** The police report is read only when the bank's rule asks for it. */
async function planWith<T extends { needs: Need[] }>(
  c: CaseContext,
  reported: Transfer[],
  evidence: EvidenceOnHand,
  plan: (evidence: EvidenceOnHand) => T,
): Promise<T> {
  const first = plan(evidence);
  if (!first.needs.includes('POLICE_REPORT')) return first;
  const report = await c.policeReport(reported);
  return report ? plan({ ...evidence, police_report: report }) : first;
}

/** Freeze requests for an account, without the renewals of a freeze that it already has. */
function freezeTries(c: CaseContext, accountId: string): ActionOf<'REQUEST_FREEZE'>[] {
  return c.actionsOf('REQUEST_FREEZE').filter((action) => action.request.account_id === accountId && action.purpose.startsWith('freeze:'));
}

/** Stolen money on the account that no freeze of ours holds and no request of ours asks for. */
function amountToFreeze(c: CaseContext, holding: Holding, tries: ActionOf<'REQUEST_FREEZE'>[]): number {
  const held = sum(c.freezes.filter((freeze) => isLive(freeze) && freeze.account_id === holding.account_id).map((freeze) => freeze.amount));
  const asked = sum(tries.filter(isOpen).map((action) => action.request.amount));
  const open = Math.min(holding.stolen_here - held, holding.freezable) - asked;
  const tooMuch = tries.filter((action) => ['INSUFFICIENT_BALANCE', 'OVER_LIMIT'].includes(refusalOf(action) ?? ''));
  const least = Math.min(...tooMuch.map((action) => action.request.amount));
  return open < least ? open : Math.floor(least / 2);
}

async function freezeHolding(c: CaseContext, holding: JudgedHolding, reported: Transfer[]): Promise<Progress> {
  const { account_id, bank, assessment } = holding;
  if (assessment.verdict !== 'FREEZE') return 'DONE';
  const tries = freezeTries(c, account_id);
  const refusals = tries.flatMap((action) => refusalOf(action) ?? []);
  const unanswered: Progress = tries.some(isOpen) ? 'WAITING' : 'DONE';
  let amount = amountToFreeze(c, holding, tries);
  if (amount <= 0) return unanswered;
  if (refusals.includes('DUPLICATE_REQUEST') || refusals.length >= MAX_REFUSALS) return 'STUCK';
  if (c.isRulePending(bank)) return 'WAITING';
  const policy = c.policyFor(bank);
  if (!policy) {
    c.addUnsure([`No rule of ${bank} that allows a freeze is in force.`]);
    return 'STUCK';
  }
  if (!policy.freeze.may_split && tries.some((action) => isOpen(action) || wasAccepted(action))) return unanswered;
  if (policy.freeze.approval_above !== null && isApprovalRefused(c, account_id)) amount = Math.min(amount, policy.freeze.approval_above);

  const evidence = c.evidenceOnHand(account_id, amount, holding.arrived_by);
  const plan = await planWith(c, reported, evidence, (onHand) => c.brain.planFreeze(policy, {
    account_id, amount, evidence: onHand, victim_transfers: reported, now: c.now(),
  }));
  // A caller may need long to get the police report, so it is asked for before the confirmation needs it.
  const reportAbove = policy.confirm?.police_report_above ?? null;
  if (reportAbove !== null && amount > reportAbove) await c.ask('POLICE_REPORT');

  const needs = [...plan.needs, ...needsAfterRefusals(c, refusals, account_id, amount, policy)];
  if (needs.length > 0 && !(await hasAll(c, needs, reported, plan.requests.length > 0))) return meetNeeds(c, needs, holding, amount);
  if (plan.requests.length === 0) {
    c.addUnsure([plan.reason]);
    return 'STUCK';
  }
  c.step({
    kind: 'DECIDE',
    title: `Decided to freeze ${amount} Tk of the stolen money`,
    detail: `${account_id} was judged FREEZE with score ${assessment.score}: ${assessment.signals.filter((signal) => signal.weight > 0).map((signal) => signal.name).join('; ')}. ${plan.reason}`,
    result: 'OK', bank, documents: [policy.basis], evidence: holding.arrived_by,
  });
  const requests = await Promise.all(plan.requests.map((request) => adaptToRefusals(c, request, refusals, holding, reported)));
  await Promise.all(requests.map((request, index) => c.act(`freeze:${account_id}:${tries.length + index + 1}`, request)));
  return 'WAITING';
}

function isApprovalRefused(c: CaseContext, accountId: string): boolean {
  return c.actionsOf('ESCALATE').some((action) => action.request.account_id === accountId && resultOf(action).status === 'REFUSED');
}

/** What the bank wanted although its rule, as we read it, does not say so. The API is right. */
function needsAfterRefusals(c: CaseContext, refusals: string[], accountId: string, amount: number, policy: Policy): Need[] {
  const needs: Need[] = [];
  if (refusals.includes('POLICE_REPORT_REQUIRED')) needs.push('POLICE_REPORT');
  if (refusals.includes('EVIDENCE_MISSING') && c.statementIds().length === 0) needs.push('STATEMENT');
  if (refusals.includes('OVER_LIMIT') && !policy.freeze.may_split && !c.approvalFor(accountId, amount)) needs.push('APPROVAL');
  return needs;
}

/** The plan is ready, and the only open wish of the bank is a police report that we hold. */
async function hasAll(c: CaseContext, needs: Need[], reported: Transfer[], isPlanned: boolean): Promise<boolean> {
  return isPlanned && needs.every((need) => need === 'POLICE_REPORT') && (await c.policeReport(reported)) !== null;
}

/** Every refusal changes the next request: all evidence, or the other channel. Amount and rule were changed before. */
async function adaptToRefusals(
  c: CaseContext,
  request: FreezeRequest,
  refusals: string[],
  holding: Holding,
  reported: Transfer[],
): Promise<FreezeRequest> {
  const adapted = { ...request };
  if (refusals.includes('EVIDENCE_MISSING') || refusals.includes('POLICE_REPORT_REQUIRED')) {
    adapted.evidence = unique([...request.evidence, ...(await allEvidence(c, holding.account_id, holding.arrived_by, reported))]);
  }
  const wrongChannel = c.actionsOf('REQUEST_FREEZE')
    .filter((action) => bankOfAccount(action.request.account_id) === holding.bank && refusalOf(action) === 'WRONG_CHANNEL').at(-1);
  if (wrongChannel) {
    if (wrongChannel.request.channel) delete adapted.channel;
    else adapted.channel = 'NIGHT';
  }
  return adapted;
}

async function allEvidence(c: CaseContext, accountId: string, traceRefs: string[], reported: Transfer[]): Promise<string[]> {
  const report = await c.policeReport(reported);
  const approval = c.approvalFor(accountId, 0);
  return [...traceRefs, accountId, ...c.statementIds(), ...(approval ? [approval] : []), ...(report ? [report.file_id] : [])];
}

async function meetNeeds(c: CaseContext, needs: Need[], holding: Pick<Holding, 'account_id' | 'arrived_by'>, amount: number): Promise<Progress> {
  const coming = await Promise.all(unique(needs).map(async (need) => {
    if (need === 'APPROVAL') return escalate(c, holding, amount);
    if (need === 'STATEMENT') return askForStatement(c);
    await c.ask('POLICE_REPORT');
    return c.isWaitingFor('POLICE_REPORT');
  }));
  return coming.every(Boolean) ? 'WAITING' : 'STUCK';
}

/** Any answer counts as a statement, so a caller without a story is asked something else. */
async function askForStatement(c: CaseContext): Promise<boolean> {
  const info = STATEMENT_QUESTIONS.find((question) => c.mayStillAnswer(question));
  if (!info) return false;
  await c.ask(info);
  return true;
}

async function escalate(c: CaseContext, holding: Pick<Holding, 'account_id' | 'arrived_by'>, amount: number): Promise<boolean> {
  const { account_id, arrived_by } = holding;
  const earlier = c.actionsOf('ESCALATE').filter((action) => action.request.account_id === account_id);
  if (earlier.some(isOpen)) return true;
  if (earlier.length >= MAX_ESCALATIONS || isApprovalRefused(c, account_id)) return false;
  await c.act(`escalate:${account_id}:${earlier.length + 1}`, {
    type: 'ESCALATE', account_id, amount, evidence: unique([...arrived_by, account_id, ...c.statementIds()]),
  });
  return true;
}

// ---------- keeping freezes alive ----------

/** Confirms freezes that are temporary or under review, and renews those that can't be confirmed in time. */
export async function keepFreezes(c: CaseContext, reported: Transfer[]): Promise<Progress> {
  const open = c.freezes.filter((freeze) => freeze.status === 'UNDER_REVIEW' || (freeze.status === 'ACTIVE' && freeze.kind === 'TEMPORARY'));
  await Promise.all(open.map(async (freeze) => {
    if (!(await confirmFreeze(c, freeze, reported))) await renewInTime(c, freeze);
  }));
  return open.length > 0 ? 'WAITING' : 'DONE';
}

/** True while a confirmation is on its way. */
async function confirmFreeze(c: CaseContext, freeze: FreezeRow, reported: Transfer[]): Promise<boolean> {
  const { freeze_id, account_id, amount } = freeze;
  const bank = freeze.bank as BankId;
  const tries = c.actionsOf('CONFIRM_FREEZE').filter((action) => action.request.freeze_id === freeze_id);
  if (tries.some(isOpen)) return true;
  const refusals = tries.flatMap((action) => refusalOf(action) ?? []);
  const policy = c.isRulePending(bank) ? null : c.policyFor(bank);
  if (!policy || refusals.length >= MAX_REFUSALS) return false;

  const traceRefs = freeze.evidence.filter(isTransferRef);
  const evidence = c.evidenceOnHand(account_id, amount, traceRefs);
  const plan = await planWith(c, reported, evidence, (onHand) => c.brain.planConfirm(policy, {
    freeze_id, account_id, amount, evidence: onHand, victim_transfers: reported,
  }));
  const needs = [...plan.needs, ...needsAfterRefusals(c, refusals, account_id, amount, policy)];
  if (!plan.request || (needs.length > 0 && !(await hasAll(c, needs, reported, true)))) {
    await meetNeeds(c, needs, { account_id, arrived_by: traceRefs }, amount);
    return false;
  }
  const request = refusals.length > 0
    ? { ...plan.request, evidence: unique([...plan.request.evidence, ...(await allEvidence(c, account_id, traceRefs, reported))]) }
    : plan.request;
  c.step({
    kind: 'DECIDE', title: `Decided to make the freeze of ${amount} Tk permanent`, detail: plan.reason, result: 'OK',
    bank, documents: [policy.basis], evidence: request.evidence,
  });
  await c.act(`confirm:${freeze_id}:${tries.length + 1}`, request);
  return true;
}

async function renewInTime(c: CaseContext, freeze: FreezeRow): Promise<void> {
  if (freeze.kind !== 'TEMPORARY' || c.minutesUntil(freeze.expires_at) > RENEW_BEFORE_MINUTES) return;
  const renewals = c.actionsOf('REQUEST_FREEZE').filter((action) => action.purpose.startsWith(`renew:${freeze.freeze_id}:`));
  const first = c.actionsOf('REQUEST_FREEZE').find((action) => resultOf(action).freeze_id === freeze.freeze_id);
  if (!first || renewals.some(isOpen)) return;
  await c.act(`renew:${freeze.freeze_id}:${renewals.length + 1}`, {
    ...first.request, basis: c.policyFor(freeze.bank as BankId)?.basis ?? first.request.basis,
  });
}

// ---------- watching ----------

/** Watches the accounts whose stolen money can still move. Only an unclear account keeps the case open for it. */
async function watchHoldings(c: CaseContext, holdings: JudgedHolding[], frozen: Progress[]): Promise<Progress> {
  const waiting = await Promise.all(holdings.map(async ({ account_id, assessment }, index) => {
    const isUnclear = assessment.verdict === 'WATCH';
    if (!isUnclear && frozen[index] !== 'WAITING') return false;
    const { minutes, times } = isUnclear ? WATCH_UNCLEAR : WATCH_FROZEN;
    const watches = c.actionsOf('WATCH_ACCOUNT').filter((action) => action.request.account_id === account_id);
    const isActive = watches.some((action) => isOpen(action) || c.minutesUntil(String(resultOf(action).ends_at ?? 0)) > 0);
    if (isActive) return isUnclear;
    if (watches.length >= times) return false;
    await c.act(`watch:${account_id}:${watches.length + 1}`, { type: 'WATCH_ACCOUNT', account_id, minutes });
    return isUnclear;
  }));
  return waiting.includes(true) ? 'WAITING' : 'DONE';
}

// ---------- closing ----------

function callerOwnsAccount(c: CaseContext, reported: Transfer[]): boolean {
  if (reported.length === 0) return c.messages.every((message) => c.state.understandings?.[message.id]?.about_own_account ?? true);
  return c.messages.every((message) => reported.every((payment) => message.customer.accounts.includes(payment.from_account)));
}

/** Only a permanent freeze still holds the money when the run is over. */
function securedFreezes(c: CaseContext): FreezeRow[] {
  return c.freezes.filter((freeze) => freeze.status === 'ACTIVE' && freeze.kind === 'PERMANENT');
}

async function closeTheft(c: CaseContext, reported: Transfer[], decided?: 'REJECTED'): Promise<void> {
  const stolen = sum(reported.map((payment) => payment.amount));
  const freezes = securedFreezes(c);
  const secured = sum(freezes.map((freeze) => freeze.amount));
  const isRejected = decided === 'REJECTED' || reported.length === 0;
  const saved = secured >= stolen ? 'RECOVERED' : secured > 0 ? 'PARTIAL' : 'LOST';
  const byBank = unique(freezes.map((freeze) => freeze.bank))
    .map((bank) => `${sum(freezes.filter((freeze) => freeze.bank === bank).map((freeze) => freeze.amount))} Tk is frozen at ${bank}.`);

  c.set({ frozen_amount: sum(c.freezes.filter(isLive).map((freeze) => freeze.amount)) });
  await closeCase(c, {
    outcome: isRejected ? 'REJECTED' : saved,
    caller_owns_account: callerOwnsAccount(c, reported),
    what_happened: isRejected
      ? [reported.length === 0 ? 'No payment in the bank records fits the report.' : 'The bank records do not show a theft.', 'No money was frozen.']
      : [
        `The bank records show ${stolen} Tk leaving the account in ${reported.length} payment(s).`,
        ...byBank,
        ...(secured < stolen ? [`${stolen - secured} Tk could not be frozen.`] : []),
      ],
    next_steps: isRejected
      ? ['Bring a transaction id or a receipt to the bank if there is one.', 'Never share a PIN or one-time code.']
      : ['File a police report (GD) and keep a copy.', 'The bank will contact the customer about the next step.', 'Change the PIN and never share a one-time code.'],
    details: reportDetails(c, reported, freezes),
    evidence: [
      ...reported.map((payment) => payment.ref),
      ...freezes.flatMap((freeze) => freeze.evidence),
      ...c.statementIds(),
    ],
  });
}

function reportDetails(c: CaseContext, reported: Transfer[], freezes: FreezeRow[]): string[] {
  const verdicts = Object.entries(c.state.verdicts ?? {}).map(([account, verdict]) => `${account} ${verdict}`);
  return [
    ...reported.map((payment) => `Reported payment ${payment.ref}: ${payment.amount} Tk from ${payment.from_account} to ${payment.to_account} at ${payment.at}.`),
    ...freezes.map((freeze) => `Freeze ${freeze.freeze_id}: ${freeze.amount} Tk on ${freeze.account_id} under ${freeze.basis}.`),
    ...(verdicts.length > 0 ? [`Accounts judged: ${verdicts.join(', ')}.`] : []),
    ...(c.case.unsure.length > 0 ? [`Not certain: ${c.case.unsure.slice(0, 4).join(' ')}`] : []),
  ];
}
