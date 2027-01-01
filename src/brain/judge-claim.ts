import type {
  Account,
  AccountTransfer,
  BankId,
  Lookup,
  Policy,
  Signal,
  Transfer,
  Understanding,
} from '../shared/types';
import type { ClaimJudgement } from '../shared/brain-api';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** Weights for deciding whether a theft claim is credible or a dispute about an honest payment. */
export const CLAIM_CONSTANTS = {
  WEIGHT_PAID_BEFORE_ONCE: -2,
  WEIGHT_PAID_BEFORE_SEVERAL: -4,
  SEVERAL_PRIOR_PAYMENTS: 2,
  WEIGHT_RECEIVER_STEADY: -3,
  // Thieves take ordinary amounts too, so a usual amount says little.
  WEIGHT_AMOUNT_USUAL: -1,
  WEIGHT_STORY_QUARREL: -3,
  WEIGHT_STORY_PURCHASE: -1,
  WEIGHT_FIRST_PAYMENT: 2,
  WEIGHT_UNUSUAL_AMOUNT: 2,
  WEIGHT_RECEIVER_PASSES_FAST: 3,
  FAST_PASS_MINUTES: 60,
  FAST_PASS_SHARE: 0.5,
  STEADY_BUSINESS_MONTHS: 6,
  STEADY_OLD_DAYS: 365,
  STEADY_AGENT_MONTHS: 3,
  // A one-sided score of this size gives full confidence.
  FULL_CONFIDENCE_SCORE: 6,
} as const;

/** Buying words only. "Refund" and "complaint" are left out, because every real victim uses them too. */
const PURCHASE_PATTERN = new RegExp(
  [
    '\\b(?:purchase|purchased|buy|bought|goods|product|delivery|delivered|shop|seller|merchant)\\b',
    '\\b(?:kinlam|kinsi|kinchi|kinechi|kena|dokan|dokandar|ponno)\\b',
    '(?:কেনা|কিনেছি|কিনলাম|কিনেছিলাম|পণ্য|ডেলিভারি|দোকান|বিক্রেতা)',
  ].join('|'),
  'i',
);

function parseTime(value: string): number {
  return Date.parse(value);
}

function openedDaysAgo(account: Account, now: string): number | null {
  const opened = parseTime(account.opened);
  const nowMs = parseTime(now);
  if (!Number.isFinite(opened) || !Number.isFinite(nowMs)) {
    return null;
  }
  const days = (nowMs - opened) / DAY_MS;
  return days >= 0 ? days : null;
}

function isSteadyReceiver(account: Account, transfers: AccountTransfer[], now: string): boolean {
  const type = account.type.toUpperCase();
  if (type !== 'BUSINESS' && type !== 'AGENT') {
    return false;
  }
  const days = openedDaysAgo(account, now);
  const oldEnough = days !== null && days > CLAIM_CONSTANTS.STEADY_OLD_DAYS;
  const monthly = [...account.monthly].sort((a, b) => a.month.localeCompare(b.month));

  if (type === 'AGENT') {
    const currentMonth = now.slice(0, 7);
    const earlierBothWays = monthly.filter((entry) => (
      entry.month < currentMonth && entry.in > 0 && entry.out > 0
    )).length;
    return oldEnough || earlierBothWays >= CLAIM_CONSTANTS.STEADY_AGENT_MONTHS;
  }

  const totalsPositive = monthly.length >= CLAIM_CONSTANTS.STEADY_BUSINESS_MONTHS
    && monthly.every((entry) => entry.in + entry.out > 0);
  const counterparties = new Map<string, number>();
  for (const transfer of transfers) {
    if (transfer.other && transfer.other !== 'CASH') {
      counterparties.set(transfer.other, (counterparties.get(transfer.other) ?? 0) + 1);
    }
  }
  const repeated = [...counterparties.values()].filter((count) => count >= 2).length;
  return totalsPositive || (oldEnough && repeated > 0);
}

function mentionsPurchase(understanding: Understanding, statement: string | null): boolean {
  return PURCHASE_PATTERN.test(`${understanding.story}\n${statement ?? ''}`);
}

function ordinaryRangeFor(
  account: Account,
  ordinary: (bank: BankId) => Policy['ordinary'],
): Policy['ordinary'][string] | null {
  const table = ordinary(account.bank);
  return table[account.type.toUpperCase()] ?? null;
}

export async function judgeClaim(
  lookup: Lookup,
  transfers: Transfer[],
  understanding: Understanding,
  statement: string | null,
  ordinary: (bank: BankId) => Policy['ordinary'],
  now: string,
): Promise<ClaimJudgement> {
  const signals: Signal[] = [];
  const unsure: string[] = [];
  const C = CLAIM_CONSTANTS;
  const accountCache = new Map<string, Account | null>();
  const transferCache = new Map<string, AccountTransfer[]>();

  async function getAccount(accountId: string): Promise<Account | null> {
    if (accountCache.has(accountId)) {
      return accountCache.get(accountId) ?? null;
    }
    const account = await lookup.account(accountId);
    accountCache.set(accountId, account);
    return account;
  }

  async function getTransfers(accountId: string): Promise<AccountTransfer[]> {
    if (transferCache.has(accountId)) {
      return transferCache.get(accountId) ?? [];
    }
    const history = await lookup.transfers(accountId);
    transferCache.set(accountId, history);
    return history;
  }

  if (transfers.length === 0) {
    unsure.push('No bank transfer was supplied to judge the claim.');
    return { credible: false, confidence: 0, signals, unsure };
  }

  let totalPriorPayments = 0;
  let priorUnknown = false;
  let firstPaymentSeen = false;

  let receiverSteadyAccount: Account | null = null;
  let allUsual = true;
  let usualKnown = false;
  let anyUnusual = false;
  let unusualNote = '';
  let fastPassNote: string | null = null;

  for (const transfer of transfers) {
    const receiver = transfer.to_account === 'CASH' ? null : await getAccount(transfer.to_account);
    const sender = transfer.from_account === 'CASH' ? null : await getAccount(transfer.from_account);
    const receiverTransfers = receiver ? await getTransfers(transfer.to_account) : [];
    const senderTransfers = sender ? await getTransfers(transfer.from_account) : [];

    if (receiver && !receiverSteadyAccount && isSteadyReceiver(receiver, receiverTransfers, now)) {
      receiverSteadyAccount = receiver;
    }

    // How many times had this sender paid this receiver before this transfer?
    const transferTime = parseTime(transfer.at);
    const priorRefs = new Set<string>();
    let priorKnown = false;
    if (receiver) {
      if (receiver.view === 'LIMITED') {
        const matching = receiverTransfers.find((item) => item.ref === transfer.ref);
        if (matching?.dealt_before === true) {
          priorRefs.add(`dealt:${transfer.ref}`);
          priorUnknown = true;
        } else if (matching?.dealt_before === false) {
          priorKnown = true;
        } else {
          priorUnknown = true;
        }
      } else {
        priorKnown = true;
        for (const item of receiverTransfers) {
          if (item.dir === 'IN' && item.other === transfer.from_account && item.ref !== transfer.ref) {
            const at = parseTime(item.at);
            if (Number.isFinite(at) && at < transferTime) {
              priorRefs.add(item.ref);
            }
          }
        }
      }
    }
    if (sender) {
      for (const item of senderTransfers) {
        if (item.dir === 'OUT' && item.other === transfer.to_account && item.ref !== transfer.ref) {
          const at = parseTime(item.at);
          if (Number.isFinite(at) && at < transferTime) {
            priorRefs.add(item.ref);
          }
        }
      }
    }
    if (!receiver) {
      priorUnknown = true;
    }

    if (priorRefs.size > 0) {
      totalPriorPayments += priorRefs.size;
    } else if (priorKnown) {
      firstPaymentSeen = true;
    }

    // Was the amount usual for the sender's account type at the sender's bank?
    if (sender) {
      const range = ordinaryRangeFor(sender, ordinary);
      if (range) {
        usualKnown = true;
        if (transfer.amount > range.largest_payment) {
          allUsual = false;
          anyUnusual = true;
          if (!unusualNote) {
            unusualNote = `Payment of ${transfer.amount} Tk is above the sender's ordinary largest payment of ${range.largest_payment} Tk for ${sender.type.toUpperCase()}.`;
          }
        }
      } else {
        unsure.push(`No ordinary range for sender account type ${sender.type.toUpperCase()} at ${sender.bank}; amount usualness could not be checked.`);
      }
    } else if (transfer.from_account !== 'CASH') {
      unsure.push(`Sender account ${transfer.from_account} could not be looked up; its ordinary activity is unknown.`);
    }

    // Did the receiver move most of the money on quickly?
    if (receiver) {
      const windowEnd = transferTime + C.FAST_PASS_MINUTES * 60 * 1000;
      const outgoingSoon = new Map<string, number>();
      for (const item of receiverTransfers) {
        if (item.dir !== 'OUT' || item.ref === transfer.ref) {
          continue;
        }
        const at = parseTime(item.at);
        if (Number.isFinite(at) && at >= transferTime && at <= windowEnd) {
          outgoingSoon.set(item.ref, item.amount);
        }
      }
      const passed = [...outgoingSoon.values()].reduce((sum, amount) => sum + amount, 0);
      if (passed >= transfer.amount * C.FAST_PASS_SHARE) {
        const shown = Math.min(passed, transfer.amount);
        fastPassNote = `Receiver passed on ${shown} of ${transfer.amount} Tk within ${C.FAST_PASS_MINUTES} minutes.`;
      }
    } else if (transfer.to_account !== 'CASH') {
      unsure.push(`Receiver account ${transfer.to_account} could not be looked up; its onward activity is unknown.`);
    }
  }

  if (receiverSteadyAccount) {
    const type = receiverSteadyAccount.type.toUpperCase();
    const days = openedDaysAgo(receiverSteadyAccount, now);
    const monthCount = receiverSteadyAccount.monthly.length;
    signals.push({
      name: 'receiver is an established business or agent',
      weight: C.WEIGHT_RECEIVER_STEADY,
      note: `Receiver ${receiverSteadyAccount.account_id} is ${type} with ${monthCount} month(s) of history and opened ${days === null ? 'unknown days' : Math.round(days) + ' days'} ago.`,
    });
  }

  if (totalPriorPayments > 0) {
    const several = totalPriorPayments >= C.SEVERAL_PRIOR_PAYMENTS;
    signals.push({
      name: 'sender paid this receiver before',
      weight: several ? C.WEIGHT_PAID_BEFORE_SEVERAL : C.WEIGHT_PAID_BEFORE_ONCE,
      note: `Sender had paid this receiver ${totalPriorPayments} time(s) before this transfer${several ? ' (several times)' : ''}.`,
    });
    if (priorUnknown) {
      unsure.push('One account had a LIMITED view, so prior payment count may be incomplete.');
    }
  } else if (firstPaymentSeen) {
    signals.push({
      name: 'first payment to this receiver',
      weight: C.WEIGHT_FIRST_PAYMENT,
      note: 'No earlier payment from this sender to this receiver was found in the visible records.',
    });
  } else if (priorUnknown) {
    unsure.push('Prior payments between sender and receiver could not be checked completely.');
  }

  if (anyUnusual) {
    signals.push({
      name: 'unusual amount for the sender',
      weight: C.WEIGHT_UNUSUAL_AMOUNT,
      note: unusualNote,
    });
  } else if (allUsual && usualKnown) {
    signals.push({
      name: 'amount usual for the sender',
      weight: C.WEIGHT_AMOUNT_USUAL,
      note: `All payment(s), up to ${Math.max(...transfers.map((item) => item.amount))} Tk, fit the sender's ordinary largest payment.`,
    });
  }

  if (fastPassNote) {
    signals.push({
      name: 'receiver passes money on fast',
      weight: C.WEIGHT_RECEIVER_PASSES_FAST,
      note: fastPassNote,
    });
  }

  if (understanding.intent === 'DISPUTE') {
    signals.push({
      name: 'caller describes a quarrel over a payment',
      weight: C.WEIGHT_STORY_QUARREL,
      note: `The caller paid willingly and is unhappy with the other side: ${understanding.story}`,
    });
  } else if (mentionsPurchase(understanding, statement)) {
    signals.push({
      name: 'story mentions a purchase',
      weight: C.WEIGHT_STORY_PURCHASE,
      note: `The story mentions buying something, which can also be part of a fraud: ${understanding.story}`,
    });
  }

  const score = signals.reduce((sum, signal) => sum + signal.weight, 0);
  const absoluteTotal = signals.reduce((sum, signal) => sum + Math.abs(signal.weight), 0);
  // Turning away a real victim costs more than a freeze that can be undone, so a tie goes to the caller.
  const credible = score >= 0;
  const magnitude = Math.min(1, Math.abs(score) / C.FULL_CONFIDENCE_SCORE);
  const oneSidedness = absoluteTotal > 0 ? Math.abs(score) / absoluteTotal : 0;
  const confidence = absoluteTotal > 0 ? Math.round(magnitude * oneSidedness * 100) / 100 : 0;

  if (signals.length === 0) {
    unsure.push('No history or story facts were available to judge the claim.');
  }

  return { credible, confidence, signals, unsure };
}
