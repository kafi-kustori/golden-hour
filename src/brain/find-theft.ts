import type { AccountTransfer, Lookup, MessageEvent, Transfer, Understanding } from '../shared/types';
import type { TheftSearch } from '../shared/brain-api';

const DAY_MS = 24 * 60 * 60 * 1000;
// The caller's estimate may be rounded; bank records remain the source of truth.
const NEAR_AMOUNT_TOLERANCE = 0.1;
// Thieves often take the money in a few payments. A longer list that fits is likely a coincidence.
const MAX_COMBINED_TRANSFERS = 4;
const MAX_CANDIDATES_TO_COMBINE = 20;
// Payments of one theft leave minutes apart. Anything much smaller than the reported one is everyday spending.
const COMPANION_WINDOW_MS = 30 * 60 * 1000;
const COMPANION_MIN_SHARE = 0.25;
const CASH = 'CASH';

function uniqueNormalized(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim().toUpperCase()).filter((value) => value.length > 0))];
}

function parseTime(value: string): number {
  return Date.parse(value);
}

function isFromCustomer(transfer: Transfer, customerAccounts: string[]): boolean {
  return customerAccounts.includes(transfer.from_account);
}

async function loadReferenced(
  lookup: Lookup,
  refs: string[],
  message: MessageEvent,
  claimedAmount: number | null,
): Promise<TheftSearch> {
  const found = (await Promise.all(refs.map((ref) => lookup.transfer(ref))))
    .filter((transfer): transfer is Transfer => transfer !== null);
  const unsure: string[] = [];

  if (found.length === 0) {
    unsure.push(`No referenced transfer was found in bank records (${refs.join(', ')}).`);
    return { transfers: [], unsure };
  }

  const companions = await findCompanions(lookup, found, claimedAmount);
  if (companions.length > 0) {
    const named = companions.map((transfer) => transfer.ref).join(', ');
    unsure.push(`The caller named only ${refs.join(', ')}. ${named} left the same account minutes apart, to new receivers, so it is treated as part of the theft.`);
    found.push(...companions);
  }

  const recordedTotal = found.reduce((sum, transfer) => sum + transfer.amount, 0);
  if (claimedAmount !== null && claimedAmount !== recordedTotal) {
    unsure.push(
      `The caller reported ${claimedAmount} Tk but the bank record shows ${recordedTotal} Tk; the recorded amount was used.`,
    );
  }

  const outsideAccounts = found.filter((transfer) => !isFromCustomer(transfer, message.customer.accounts));
  if (outsideAccounts.length > 0) {
    const refsText = outsideAccounts.map((transfer) => transfer.ref).join(', ');
    unsure.push(
      `Transfer ${refsText} was not sent from the logged-in customer's accounts; a relative or third party may be reporting.`,
    );
  }

  return { transfers: found, unsure };
}

async function loadFullCandidate(
  lookup: Lookup,
  reference: string,
  unsure: string[],
): Promise<TheftSearch> {
  const full = await lookup.transfer(reference);
  if (!full) {
    unsure.push(`The matching outgoing transfer ${reference} could not be loaded from bank records.`);
    return { transfers: [], unsure };
  }
  return { transfers: [full], unsure };
}

/** The one set of payments that adds up to the amount, or null when there is none or more than one. */
function onlyCombination(candidates: AccountTransfer[], amount: number, smallest = 2): AccountTransfer[] | null {
  if (candidates.length > MAX_CANDIDATES_TO_COMBINE) {
    return null;
  }
  const matches: AccountTransfer[][] = [];
  const extend = (start: number, chosen: AccountTransfer[], left: number): void => {
    if (left === 0 && chosen.length >= smallest) {
      matches.push(chosen);
    }
    if (left <= 0 || chosen.length === MAX_COMBINED_TRANSFERS) {
      return;
    }
    for (let index = start; index < candidates.length; index += 1) {
      extend(index + 1, [...chosen, candidates[index]], left - candidates[index].amount);
    }
  };
  extend(0, [], amount);
  return matches.length === 1 ? matches[0] : null;
}

/**
 * Callers often name one payment of several ("they took it twice"). Finds the others: payments from
 * the same account, minutes away from the named one, to receivers it had never paid before.
 */
async function findCompanions(
  lookup: Lookup,
  named: Transfer[],
  claimedAmount: number | null,
): Promise<Transfer[]> {
  const missing = claimedAmount === null ? null : claimedAmount - named.reduce((sum, item) => sum + item.amount, 0);
  if (missing !== null && missing <= 0) {
    return [];
  }
  const [first] = named;
  const firstAt = parseTime(first.at);
  const history = await lookup.transfers(first.from_account);
  const paidBefore = new Set(history
    .filter((item) => item.dir === 'OUT' && parseTime(item.at) < firstAt - COMPANION_WINDOW_MS)
    .map((item) => item.other));
  const candidates = history.filter((item) => (
    item.dir === 'OUT'
    && item.other !== undefined
    && item.other !== CASH
    && !paidBefore.has(item.other)
    && !named.some((known) => known.ref === item.ref)
    && Math.abs(parseTime(item.at) - firstAt) <= COMPANION_WINDOW_MS
    && item.amount >= first.amount * COMPANION_MIN_SHARE
  ));
  const exact = missing === null ? null : onlyCombination(candidates, missing, 1);
  const total = candidates.reduce((sum, item) => sum + item.amount, 0);
  const fits = missing === null || total <= missing * (1 + NEAR_AMOUNT_TOLERANCE);
  const chosen = exact ?? (fits ? candidates : []);
  const loaded = await Promise.all(chosen.map((item) => lookup.transfer(item.ref)));
  return loaded.filter((transfer): transfer is Transfer => transfer !== null);
}

async function searchTonight(
  lookup: Lookup,
  accounts: string[],
  amount: number,
  now: string,
): Promise<TheftSearch> {
  const unsure: string[] = [];
  const nowMs = parseTime(now);
  const windowStart = nowMs - DAY_MS;

  const accountLists = await Promise.all(accounts.map((accountId) => lookup.transfers(accountId)));
  const candidates = accountLists
    .flat()
    .filter((transfer) => {
      if (transfer.dir !== 'OUT') {
        return false;
      }
      const time = parseTime(transfer.at);
      return Number.isFinite(time) && time >= windowStart && time <= nowMs;
    });

  if (candidates.length === 0) {
    unsure.push('No outgoing transfer from the accounts in question was found in the last 24 hours.');
    return { transfers: [], unsure };
  }

  const exact = candidates.filter((transfer) => transfer.amount === amount);
  if (exact.length === 1) {
    return loadFullCandidate(lookup, exact[0].ref, unsure);
  }
  if (exact.length > 1) {
    const refs = exact.map((transfer) => transfer.ref).join(', ');
    unsure.push(`Several outgoing transfers exactly match ${amount} Tk (${refs}); no transfer was selected.`);
    return { transfers: [], unsure };
  }

  const together = onlyCombination(candidates, amount);
  if (together) {
    const loaded = await Promise.all(together.map((transfer) => lookup.transfer(transfer.ref)));
    const transfers = loaded.filter((transfer): transfer is Transfer => transfer !== null);
    if (transfers.length === together.length) {
      const refs = transfers.map((transfer) => transfer.ref).join(', ');
      unsure.push(`No single transfer is ${amount} Tk, but these add up to it exactly: ${refs}.`);
      return { transfers, unsure };
    }
  }

  const near = candidates.filter((transfer) => (
    Math.abs(transfer.amount - amount) <= amount * NEAR_AMOUNT_TOLERANCE
  ));
  if (near.length === 0) {
    unsure.push(`No outgoing transfer in the last 24 hours matched ${amount} Tk exactly or within 10%.`);
    return { transfers: [], unsure };
  }

  const differences = near.map((transfer) => Math.abs(transfer.amount - amount));
  const closest = Math.min(...differences);
  const tied = near.filter((transfer) => Math.abs(transfer.amount - amount) === closest);
  if (tied.length > 1) {
    const refs = tied.map((transfer) => transfer.ref).join(', ');
    unsure.push(`Several outgoing transfers fit ${amount} Tk equally well (${refs}); no transfer was selected.`);
    return { transfers: [], unsure };
  }

  return loadFullCandidate(lookup, tied[0].ref, unsure);
}

export async function findTheft(
  lookup: Lookup,
  message: MessageEvent,
  understanding: Understanding,
  hints: { refs: string[]; amount: number | null },
  now: string,
): Promise<TheftSearch> {
  const refs = uniqueNormalized([
    ...understanding.transfer_refs,
    ...hints.refs,
    ...(message.transfer_ref ? [message.transfer_ref] : []),
  ]);
  const claimedAmount = hints.amount ?? understanding.amount;
  // Anyone may report a theft from someone else's account, so an account they name is searched too.
  const accounts = understanding.about_own_account
    ? message.customer.accounts
    : [...new Set([...message.customer.accounts, ...understanding.account_ids])];

  if (refs.length > 0) {
    const referenced = await loadReferenced(lookup, refs, message, claimedAmount);
    if (referenced.transfers.length > 0 || claimedAmount === null) {
      return referenced;
    }
    // A mistyped id must not lose the case while the amount still points at one transfer.
    const byAmount = await searchTonight(lookup, accounts, claimedAmount, now);
    return { transfers: byAmount.transfers, unsure: [...referenced.unsure, ...byAmount.unsure] };
  }
  if (claimedAmount === null) {
    return {
      transfers: [],
      unsure: ['No transfer reference or amount was given, so no transfer could be selected.'],
    };
  }
  return searchTonight(lookup, accounts, claimedAmount, now);
}
