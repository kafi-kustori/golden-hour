import type {
  Account,
  AccountTransfer,
  ActivityRange,
  Assessment,
  Lookup,
  MonthTotal,
  Policy,
  Signal,
  Transfer,
} from '../shared/types';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** All scoring numbers live here so a verdict can be explained and repeated. */
export const ASSESS_CONSTANTS = {
  // Suspicious weights.
  FAST_OUT_MINUTES: 60,
  FAST_OUT_SHARE: 0.5,
  WEIGHT_FAST_OUT: 3,
  WEIGHT_NAMED_BY_VICTIM: 2,
  WEIGHT_FIRST_TIME_PAYER: 2,
  WEIGHT_SEVERAL_FIRST_TIME_PAYERS: 1,
  SEVERAL_FIRST_TIME_PAYERS: 2,
  WEIGHT_UNUSUAL_AMOUNT: 1,
  WEIGHT_MONTH_SPIKE: 1,
  MONTH_SPIKE_FACTOR: 3,
  WEIGHT_NEW_ACCOUNT: 1,
  NEW_ACCOUNT_DAYS: 90,
  WEIGHT_SIM_CHANGED: 1,
  SIM_CHANGE_HOURS: 72,
  WEIGHT_KEEP_SMALL_CUT: 1,
  KEEP_CUT_MIN: 0.01,
  KEEP_CUT_MAX: 0.1,
  WEIGHT_FLAGGED: 2,
  WEIGHT_CASHED_OUT_SOON: 1,
  // One step further on, this says as much as "the victim's payment went straight here".
  WEIGHT_FROM_SUSPECT: 2,
  // Honest weights.
  WEIGHT_HONEST_BUSINESS: -5,
  // Full months only: the running month is partly over and can't be compared.
  BUSINESS_STEADY_MONTHS: 5,
  BUSINESS_STEADY_MAX_RATIO: 3,
  BUSINESS_OLD_DAYS: 365,
  WEIGHT_HONEST_AGENT: -4,
  WEIGHT_REGULAR_PAYER: -3,
  // Weaker, because the bank doesn't say how often: two thieves may have dealt before as well.
  WEIGHT_DEALT_BEFORE: -2,
  REGULAR_PRIOR_PAYMENTS: 2,
  SALARY_RENT_AMOUNT_TOLERANCE: 0.05,
  WEIGHT_SALARY_RENT: -2,
  // Cancels the two signals that a fee from a new payer can't avoid: "reported" and "first-time payer".
  WEIGHT_STUDENT_FEE: -4,
  PERCENT_SCALE: 100,
  // Verdict thresholds.
  FREEZE_SCORE: 4,
  FREEZE_MIN_SUSPICIOUS_SIGNALS: 2,
  WATCH_SCORE: 2,
  STRONG_HONEST_WEIGHT: -3,
} as const;

const SIGNAL_FAST_OUT = 'most received money left within 60 minutes';
const SIGNAL_NAMED_BY_VICTIM = 'reported payment went straight here';
const SIGNAL_FIRST_TIME = 'first-time payer tonight';
const SIGNAL_SEVERAL_FIRST_TIME = 'several first-time payers tonight';
const SIGNAL_UNUSUAL_AMOUNT = 'payment above ordinary largest payment';
const SIGNAL_MONTH_SPIKE = 'month far above earlier months';
const SIGNAL_NEW_ACCOUNT = 'account opened recently';
const SIGNAL_SIM_CHANGED = 'SIM changed recently';
const SIGNAL_KEEP_SMALL_CUT = 'passes money on and keeps 1 to 10%';
const SIGNAL_FLAGGED = 'flagged by another case';
const SIGNAL_CASHED_OUT = 'cashed out soon after receiving';
const SIGNAL_FROM_SUSPECT = 'passed on at once by a suspicious account';
const SIGNAL_HONEST_BUSINESS = 'steady business history';
const SIGNAL_HONEST_AGENT = 'agent money both ways in earlier months';
const SIGNAL_REGULAR_PAYER = 'this payer paid regularly before';
const SIGNAL_SALARY_RENT = 'salary or rent pattern';
const SIGNAL_STUDENT_FEE = 'student paid a school or university with it';

const EDUCATION_OWNER = /university|college|school|institute|academy|বিশ্ববিদ্যালয়|কলেজ/i;

/** What only the records of other accounts can tell about this one. */
export interface Links {
  /** Refs of arrivals that an account judged FREEZE had received less than an hour before. */
  fromSuspect?: Set<string>;
  /** Taka that a student's account paid to schools and universities after the money came. */
  feesPaid?: number;
}

export interface IncomingFact {
  ref: string;
  from: string;
  amount: number;
  at: string;
  dealtBefore: boolean | undefined;
  fromSuspect: boolean;
}

export interface AccountFacts {
  account_id: string;
  type: string;
  view: Account['view'];
  opened: string;
  now: string;
  monthly: MonthTotal[];
  simChanged: string | null | undefined;
  incoming: IncomingFact[];
  transfers: AccountTransfer[];
  /** The part of `transfers` from before tonight. */
  history: AccountTransfer[];
  ordinaryRange: ActivityRange | null;
  flagged: boolean;
  namedByVictim: boolean;
  feesPaid: number;
}

function parseTime(value: string): number {
  return Date.parse(value);
}

function finiteTime(value: string): number | null {
  const parsed = parseTime(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * The payments that can speak for somebody: older than a day before the first payment in question. What
 * happened the same night proves nothing, because a thief can pay one account again and again.
 */
export function paymentsBeforeTonight(
  transfers: AccountTransfer[],
  inQuestion: Array<{ at: string }>,
  now: string,
): AccountTransfer[] {
  const first = Math.min(parseTime(now), ...inQuestion.map((item) => parseTime(item.at)));
  return transfers.filter((item) => parseTime(item.at) < first - DAY_MS);
}

function monthlySorted(monthly: MonthTotal[]): MonthTotal[] {
  return [...monthly].sort((a, b) => a.month.localeCompare(b.month));
}

function monthTotal(entry: MonthTotal): number {
  return entry.in + entry.out;
}

function counterpartyOf(transfer: AccountTransfer): string | null {
  if (!transfer.other || transfer.other === 'CASH') {
    return null;
  }
  return transfer.other;
}

function hasRepeatedCounterparties(transfers: AccountTransfer[]): { distinct: number; maxCount: number } {
  const counts = new Map<string, number>();
  for (const transfer of transfers) {
    const other = counterpartyOf(transfer);
    if (other) {
      counts.set(other, (counts.get(other) ?? 0) + 1);
    }
  }
  let distinct = 0;
  let maxCount = 0;
  for (const count of counts.values()) {
    if (count >= 2) {
      distinct += 1;
    }
    maxCount = Math.max(maxCount, count);
  }
  return { distinct, maxCount };
}

/** The running month is only partly over, so it is kept apart from the full months before it. */
function splitMonths(monthly: MonthTotal[], now: string): { earlier: MonthTotal[]; current: MonthTotal | null } {
  const currentMonth = now.slice(0, 7);
  return {
    earlier: monthly.filter((entry) => entry.month < currentMonth),
    current: monthly.find((entry) => entry.month === currentMonth) ?? null,
  };
}

/** A real agent takes and pays out money every month. An account lent to a thief has slept for a while. */
function isWorkingAgent(facts: AccountFacts, earlier: MonthTotal[]): boolean {
  const [year, month] = facts.now.split('-').map(Number);
  const lastMonth = month === 1 ? `${year - 1}-12` : `${year}-${String(month - 1).padStart(2, '0')}`;
  return facts.type === 'AGENT'
    && earlier.some((entry) => entry.month === lastMonth && entry.in > 0 && entry.out > 0);
}

function isSteadyMonthly(monthly: MonthTotal[]): boolean {
  if (monthly.length < ASSESS_CONSTANTS.BUSINESS_STEADY_MONTHS) {
    return false;
  }
  const totals = monthly.map(monthTotal);
  if (totals.some((total) => total <= 0)) {
    return false;
  }
  const smallest = Math.min(...totals);
  const largest = Math.max(...totals);
  return largest <= smallest * ASSESS_CONSTANTS.BUSINESS_STEADY_MAX_RATIO;
}

export function gatherFacts(
  account: Account,
  incoming: Transfer[],
  transfers: AccountTransfer[],
  ordinary: Policy['ordinary'],
  flagged: Set<string>,
  now: string,
  reported: Set<string>,
  links: Links,
): AccountFacts {
  const type = account.type.toUpperCase();
  const ordinaryRange = ordinary[type] ?? null;
  const incomingFacts = incoming.map((transfer) => {
    const related = transfers.find((item) => item.ref === transfer.ref);
    return {
      ref: transfer.ref,
      from: transfer.from_account,
      amount: transfer.amount,
      at: transfer.at,
      dealtBefore: related?.dealt_before,
      fromSuspect: links.fromSuspect?.has(transfer.ref) ?? false,
    };
  });
  return {
    account_id: account.account_id,
    type,
    view: account.view,
    opened: account.opened,
    now,
    monthly: monthlySorted(account.monthly),
    simChanged: account.sim_changed,
    incoming: incomingFacts,
    transfers,
    history: paymentsBeforeTonight(transfers, incoming, now),
    ordinaryRange,
    flagged: flagged.has(account.account_id),
    namedByVictim: incoming.some((transfer) => reported.has(transfer.ref)),
    feesPaid: links.feesPaid ?? 0,
  };
}

interface PriorPaymentSummary {
  firstTimePayerKeys: Set<string>;
  regularPayers: Array<{ payer: string; count: number }>;
}

function summarizePriorPayers(facts: AccountFacts, unsure: string[]): PriorPaymentSummary {
  const firstTimePayerKeys = new Set<string>();
  const regularPayers: Array<{ payer: string; count: number }> = [];
  const seenRegular = new Set<string>();
  const notes = new Set<string>();
  // The first payment of the night makes dealt_before true on the next ones, so one false settles it.
  const newTonight = new Set(facts.incoming
    .filter((item) => item.dealtBefore === false)
    .map((item) => item.from || item.ref));

  for (const incoming of facts.incoming) {
    if (facts.view === 'LIMITED') {
      const payer = incoming.from || incoming.ref;
      if (newTonight.has(payer)) {
        firstTimePayerKeys.add(payer);
      } else if (incoming.dealtBefore === true) {
        if (!seenRegular.has(payer)) {
          seenRegular.add(payer);
          regularPayers.push({ payer, count: 1 });
        }
        const note = 'The account is LIMITED, so how often this payer paid before could not be counted.';
        if (!notes.has(note)) {
          notes.add(note);
          unsure.push(note);
        }
      } else {
        const note = 'The account is LIMITED and dealt_before was missing, so first-time payer could not be checked.';
        if (!notes.has(note)) {
          notes.add(note);
          unsure.push(note);
        }
      }
      continue;
    }

    const prior = facts.history.filter((transfer) => (
      transfer.dir === 'IN'
      && transfer.other === incoming.from
    ));
    if (prior.length === 0) {
      firstTimePayerKeys.add(incoming.from || incoming.ref);
    } else if (prior.length >= ASSESS_CONSTANTS.REGULAR_PRIOR_PAYMENTS && !seenRegular.has(incoming.from)) {
      seenRegular.add(incoming.from);
      regularPayers.push({ payer: incoming.from, count: prior.length });
    }
  }
  return { firstTimePayerKeys, regularPayers };
}

/** Strangers who paid in the last 24 hours, traced or not: one thief collects from several victims. */
function strangersTonight(facts: AccountFacts, tracedStrangers: Set<string>): number {
  const since = parseTime(facts.now) - DAY_MS;
  const known = new Set(facts.history.filter((item) => item.dir === 'IN').map(counterpartyOf));
  const strangers = new Set(tracedStrangers);
  for (const item of facts.transfers) {
    if (item.dir !== 'IN' || !(parseTime(item.at) >= since)) {
      continue;
    }
    if (facts.view === 'LIMITED') {
      if (item.dealt_before === false) {
        strangers.add(facts.incoming.find((incoming) => incoming.ref === item.ref)?.from || item.ref);
      }
      continue;
    }
    const payer = counterpartyOf(item);
    if (payer && !known.has(payer)) {
      strangers.add(payer);
    }
  }
  return strangers.size;
}

interface FlowSummary {
  received: number;
  passedSoon: number;
  leftSoonShare: number;
  keepShare: number;
  cashedSoon: { ref: string; amount: number; minutes: number } | null;
}

function summarizeFlows(facts: AccountFacts): FlowSummary {
  const received = facts.incoming.reduce((sum, item) => sum + item.amount, 0);
  const outgoing = facts.transfers.filter((item) => item.dir === 'OUT');
  const windowMs = ASSESS_CONSTANTS.FAST_OUT_MINUTES * 60 * 1000;
  const soonRefs = new Map<string, number>();
  const allLaterRefs = new Map<string, number>();

  for (const incoming of facts.incoming) {
    const incomingTime = parseTime(incoming.at);
    if (!Number.isFinite(incomingTime)) {
      continue;
    }
    for (const out of outgoing) {
      const outTime = parseTime(out.at);
      if (outTime >= incomingTime) {
        allLaterRefs.set(out.ref, out.amount);
      }
      if (outTime >= incomingTime && outTime <= incomingTime + windowMs) {
        soonRefs.set(out.ref, out.amount);
      }
    }
  }

  const rawSoon = [...soonRefs.values()].reduce((sum, amount) => sum + amount, 0);
  const passedSoon = received > 0 ? Math.min(rawSoon, received) : 0;
  const leftSoonShare = received > 0 ? passedSoon / received : 0;
  const rawLater = [...allLaterRefs.values()].reduce((sum, amount) => sum + amount, 0);
  const passedAll = received > 0 ? Math.min(rawLater, received) : 0;
  const keepShare = received > 0 ? (received - passedAll) / received : 0;

  let cashedSoon: FlowSummary['cashedSoon'] = null;
  for (const incoming of facts.incoming) {
    const incomingTime = parseTime(incoming.at);
    if (!Number.isFinite(incomingTime)) {
      continue;
    }
    for (const out of outgoing) {
      const isCash = out.other === 'CASH' || out.other_bank === 'CASH';
      const outTime = parseTime(out.at);
      if (isCash && outTime >= incomingTime && outTime <= incomingTime + windowMs) {
        const minutes = Math.round((outTime - incomingTime) / 60000);
        if (!cashedSoon || minutes < cashedSoon.minutes) {
          cashedSoon = { ref: out.ref, amount: out.amount, minutes };
        }
      }
    }
  }

  return { received, passedSoon, leftSoonShare, keepShare, cashedSoon };
}

function hasSalaryRentRecurrence(facts: AccountFacts, incoming: IncomingFact): boolean {
  if (facts.view === 'LIMITED') {
    return false;
  }
  const prior = facts.history.filter((transfer) => (
    transfer.dir === 'IN'
    && transfer.other === incoming.from
  ));
  const months = new Set<string>();
  for (const transfer of prior) {
    if (Math.abs(transfer.amount - incoming.amount) <= incoming.amount * ASSESS_CONSTANTS.SALARY_RENT_AMOUNT_TOLERANCE) {
      months.add(transfer.at.slice(0, 7));
    }
  }
  months.add(incoming.at.slice(0, 7));
  return months.size >= 2 && prior.length > 0;
}

function openedDaysAgo(facts: AccountFacts, nowMs: number): number | null {
  const openedMs = finiteTime(facts.opened);
  if (openedMs === null || !Number.isFinite(nowMs)) {
    return null;
  }
  const days = (nowMs - openedMs) / DAY_MS;
  return days >= 0 ? days : null;
}

function simHoursAgo(simChanged: string | null | undefined, nowMs: number): number | null {
  if (!simChanged) {
    return null;
  }
  const changedMs = finiteTime(simChanged);
  if (changedMs === null || !Number.isFinite(nowMs)) {
    return null;
  }
  const hours = (nowMs - changedMs) / HOUR_MS;
  return hours >= 0 ? hours : null;
}

function percent(value: number): string {
  return `${Math.round(value * ASSESS_CONSTANTS.PERCENT_SCALE)}%`;
}

export function verdictForScore(score: number, signals: Signal[]): Assessment['verdict'] {
  const C = ASSESS_CONSTANTS;
  const suspiciousCount = signals.filter((signal) => signal.weight > 0).length;
  const strongHonest = signals.some((signal) => (
    signal.name === SIGNAL_HONEST_BUSINESS || signal.name === SIGNAL_HONEST_AGENT
  ));
  let verdict: Assessment['verdict'] = 'LEAVE';
  if (score >= C.FREEZE_SCORE && suspiciousCount >= C.FREEZE_MIN_SUSPICIOUS_SIGNALS) {
    verdict = 'FREEZE';
  } else if (score >= C.WATCH_SCORE) {
    verdict = 'WATCH';
  }
  // City Notice 3: an established honest shop or agent pattern is never frozen on suspicion alone.
  if (verdict === 'FREEZE' && strongHonest) {
    verdict = 'WATCH';
  }
  return verdict;
}

/**
 * Pure scoring over already-gathered facts. Every signal names its actual numbers so the
 * decision can be read by a bank officer.
 */
export function scoreFacts(facts: AccountFacts): Assessment {
  const signals: Signal[] = [];
  const unsure: string[] = [];
  const nowMs = parseTime(facts.now);
  const C = ASSESS_CONSTANTS;

  if (facts.incoming.length === 0) {
    unsure.push('No incoming transfer was supplied, so received-money signals could not be checked.');
  }

  const flow = summarizeFlows(facts);
  const { earlier, current } = splitMonths(facts.monthly, facts.now);
  // Strangers pay a working agent all day and he pays it out again, so neither says anything about him.
  const workingAgent = isWorkingAgent(facts, earlier);
  const paidFees = flow.received > 0 && facts.feesPaid >= flow.received * C.FAST_OUT_SHARE;
  if (!workingAgent && !paidFees && flow.received > 0 && flow.leftSoonShare >= C.FAST_OUT_SHARE) {
    signals.push({
      name: SIGNAL_FAST_OUT,
      weight: C.WEIGHT_FAST_OUT,
      note: `${flow.passedSoon} of ${flow.received} Tk received (${percent(flow.leftSoonShare)}) left within ${C.FAST_OUT_MINUTES} minutes.`,
    });
  }

  if (facts.namedByVictim) {
    signals.push({
      name: SIGNAL_NAMED_BY_VICTIM,
      weight: C.WEIGHT_NAMED_BY_VICTIM,
      note: 'The payment reported as stolen was sent to this account itself.',
    });
  }

  const payers = summarizePriorPayers(facts, unsure);
  const firstTimeCount = workingAgent ? 0 : payers.firstTimePayerKeys.size;
  if (firstTimeCount >= 1) {
    signals.push({
      name: SIGNAL_FIRST_TIME,
      weight: C.WEIGHT_FIRST_TIME_PAYER,
      note: `${firstTimeCount} payer(s) had not paid this account before tonight.`,
    });
  }
  const strangers = workingAgent ? 0 : strangersTonight(facts, payers.firstTimePayerKeys);
  if (strangers >= C.SEVERAL_FIRST_TIME_PAYERS) {
    signals.push({
      name: SIGNAL_SEVERAL_FIRST_TIME,
      weight: C.WEIGHT_SEVERAL_FIRST_TIME_PAYERS,
      note: `${strangers} different first-time payers sent money in the last 24 hours.`,
    });
  }

  if (facts.ordinaryRange) {
    const largestIncoming = Math.max(...facts.incoming.map((item) => item.amount), 0);
    if (largestIncoming > facts.ordinaryRange.largest_payment) {
      signals.push({
        name: SIGNAL_UNUSUAL_AMOUNT,
        weight: C.WEIGHT_UNUSUAL_AMOUNT,
        note: `Payment of ${largestIncoming} Tk is above the bank's ordinary largest payment of ${facts.ordinaryRange.largest_payment} Tk for ${facts.type}.`,
      });
    }
  }

  if (!paidFees && current && earlier.length > 0) {
    const earlierAverage = earlier.reduce((sum, entry) => sum + entry.in, 0) / earlier.length;
    const spiked = current.in > 0 && current.in >= earlierAverage * C.MONTH_SPIKE_FACTOR;
    if (spiked) {
      signals.push({
        name: SIGNAL_MONTH_SPIKE,
        weight: C.WEIGHT_MONTH_SPIKE,
        note: `This month received ${current.in} Tk against an earlier monthly average of ${Math.round(earlierAverage)} Tk over ${earlier.length} month(s).`,
      });
    }
  }

  const openedDays = openedDaysAgo(facts, nowMs);
  if (openedDays !== null && openedDays <= C.NEW_ACCOUNT_DAYS) {
    signals.push({
      name: SIGNAL_NEW_ACCOUNT,
      weight: C.WEIGHT_NEW_ACCOUNT,
      note: `Account was opened ${Math.round(openedDays)} days ago (within ${C.NEW_ACCOUNT_DAYS} days).`,
    });
  }

  if (facts.view === 'LIMITED') {
    if (facts.simChanged === null) {
      // null means the bank reported no SIM change.
    } else if (facts.simChanged === undefined) {
      unsure.push('SIM change history is not visible on this LIMITED account.');
    }
    unsure.push('Outgoing payment details such as CASH labels and memos are not visible on this LIMITED view.');
  } else {
    const hours = simHoursAgo(facts.simChanged, nowMs);
    if (hours !== null && hours <= C.SIM_CHANGE_HOURS) {
      signals.push({
        name: SIGNAL_SIM_CHANGED,
        weight: C.WEIGHT_SIM_CHANGED,
        note: `SIM was changed ${Math.round(hours)} hours ago (within ${C.SIM_CHANGE_HOURS} hours).`,
      });
    }
  }

  if (facts.type !== 'AGENT' && !paidFees && flow.received > 0 && flow.keepShare < 1) {
    if (flow.keepShare >= C.KEEP_CUT_MIN && flow.keepShare <= C.KEEP_CUT_MAX) {
      const kept = Math.round(flow.received * flow.keepShare);
      signals.push({
        name: SIGNAL_KEEP_SMALL_CUT,
        weight: C.WEIGHT_KEEP_SMALL_CUT,
        note: `Kept ${kept} of ${flow.received} Tk received (${percent(flow.keepShare)}, between 1% and 10%) while passing the rest on.`,
      });
    }
  }

  if (facts.flagged) {
    signals.push({
      name: SIGNAL_FLAGGED,
      weight: C.WEIGHT_FLAGGED,
      note: 'Another case already flagged this account.',
    });
  }

  if (flow.cashedSoon && !workingAgent) {
    signals.push({
      name: SIGNAL_CASHED_OUT,
      weight: C.WEIGHT_CASHED_OUT_SOON,
      note: `Cashed out ${flow.cashedSoon.amount} Tk (${flow.cashedSoon.ref}) ${flow.cashedSoon.minutes} minutes after receiving money.`,
    });
  }

  if (facts.type === 'BUSINESS') {
    const steady = isSteadyMonthly(earlier);
    const repeated = hasRepeatedCounterparties(facts.history);
    const openedLongAgo = openedDays !== null && openedDays > C.BUSINESS_OLD_DAYS;
    const repeatedEnough = repeated.distinct >= 1;
    const oldWithRepeats = openedLongAgo && repeatedEnough;
    if (steady || oldWithRepeats) {
      const parts: string[] = [];
      if (steady) {
        parts.push(`${earlier.length} full months of steady totals`);
      }
      if (oldWithRepeats) {
        parts.push(`opened ${Math.round(openedDays ?? 0)} days ago with ${repeated.distinct} repeated counterparties`);
      }
      signals.push({
        name: SIGNAL_HONEST_BUSINESS,
        weight: C.WEIGHT_HONEST_BUSINESS,
        note: `BUSINESS history: ${parts.join('; ')}.`,
      });
    }
  }

  if (workingAgent) {
    const bothWaysMonths = earlier.filter((entry) => entry.in > 0 && entry.out > 0).length;
    signals.push({
      name: SIGNAL_HONEST_AGENT,
      weight: C.WEIGHT_HONEST_AGENT,
      note: `AGENT had money coming in and going out in ${bothWaysMonths} earlier month(s), last month included.`,
    });
  }

  // Thieves shop and cash out too, so this says nothing about an established shop or agent.
  const fromSuspect = facts.incoming.find((item) => item.fromSuspect);
  if (fromSuspect && !isEstablishedTrader(signals)) {
    signals.push({
      name: SIGNAL_FROM_SUSPECT,
      weight: C.WEIGHT_FROM_SUSPECT,
      note: `${fromSuspect.from}, itself judged FREEZE, sent ${fromSuspect.amount} Tk here within ${C.FAST_OUT_MINUTES} minutes of receiving the money.`,
    });
  }

  if (paidFees) {
    signals.push({
      name: SIGNAL_STUDENT_FEE,
      weight: C.WEIGHT_STUDENT_FEE,
      note: `${facts.feesPaid} Tk went on to an account whose owner, by the bank's record, is a school or university.`,
    });
  }

  if (payers.regularPayers.length > 0 && facts.view === 'FULL') {
    const payer = payers.regularPayers[0];
    signals.push({
      name: SIGNAL_REGULAR_PAYER,
      weight: C.WEIGHT_REGULAR_PAYER,
      note: `Payer ${payer.payer} paid this account ${payer.count} times before (at least ${C.REGULAR_PRIOR_PAYMENTS}).`,
    });
  } else if (payers.regularPayers.length > 0 && facts.view === 'LIMITED') {
    const payer = payers.regularPayers[0];
    signals.push({
      name: SIGNAL_REGULAR_PAYER,
      weight: C.WEIGHT_DEALT_BEFORE,
      note: `The bank says this account dealt with ${payer.payer} before tonight, but not how often.`,
    });
  }

  // Only a repeated payment counts. A memo proves nothing, because the sender writes it.
  const recurring = facts.incoming.find((item) => hasSalaryRentRecurrence(facts, item));
  if (recurring) {
    signals.push({
      name: SIGNAL_SALARY_RENT,
      weight: C.WEIGHT_SALARY_RENT,
      note: `${recurring.from} paid about ${recurring.amount} Tk in an earlier month as well, like a salary or rent.`,
    });
  }

  const score = signals.reduce((sum, signal) => sum + signal.weight, 0);
  const verdict = verdictForScore(score, signals);

  return {
    account_id: facts.account_id,
    score,
    verdict,
    signals,
    unsure,
  };
}

export function assessAccount(
  account: Account,
  incoming: Transfer[],
  transfers: AccountTransfer[],
  ordinary: Policy['ordinary'],
  flagged: Set<string>,
  now: string,
  reported: Set<string> = new Set(),
  links: Links = {},
): Assessment {
  const facts = gatherFacts(account, incoming, transfers, ordinary, flagged, now, reported, links);
  return scoreFacts(facts);
}

/**
 * What a student's account paid to schools and universities after the money came. Only the owner on the
 * bank's record of the receiving account counts, because the sender writes the memo.
 */
export async function feesPaidByStudent(
  lookup: Lookup,
  account: Account,
  incoming: Transfer[],
  transfers: AccountTransfer[],
): Promise<number> {
  if (account.type.toUpperCase() !== 'STUDENT') {
    return 0;
  }
  const first = Math.min(...incoming.map((item) => parseTime(item.at)));
  const later = transfers.filter((item) => item.dir === 'OUT' && parseTime(item.at) >= first);
  let paid = 0;
  for (const item of later) {
    const receiver = item.other ?? (await lookup.transfer(item.ref))?.to_account;
    const owner = receiver && receiver !== 'CASH' ? (await lookup.account(receiver))?.owner : undefined;
    // NFC, because the last letter of the Bangla word for university can be stored in two ways.
    if (owner && EDUCATION_OWNER.test(owner.normalize('NFC'))) {
      paid += item.amount;
    }
  }
  return paid;
}

/** A shop or an agent whose earlier months show real trade. */
export function isEstablishedTrader(signals: Signal[]): boolean {
  return signals.some((signal) => (
    signal.name === SIGNAL_HONEST_BUSINESS || signal.name === SIGNAL_HONEST_AGENT
  ));
}

/** Honest for the trace means LEAVE with at least one honest signal of -3 or stronger. */
export function isHonestForTrace(assessment: Assessment): boolean {
  return assessment.verdict === 'LEAVE'
    && assessment.signals.some((signal) => signal.weight <= ASSESS_CONSTANTS.STRONG_HONEST_WEIGHT);
}
