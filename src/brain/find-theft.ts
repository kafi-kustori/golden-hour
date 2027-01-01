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

async function loadFull(lookup: Lookup, items: AccountTransfer[]): Promise<Transfer[]> {
  const loaded = await Promise.all(items.map((item) => lookup.transfer(item.ref)));
  return loaded.filter((transfer): transfer is Transfer => transfer !== null);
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
    return { transfers: [], candidates: [], unsure };
  }

  const companions = await findCompanions(lookup, found, claimedAmount);
  if (companions.taken.length > 0) {
    const named = companions.taken.map((transfer) => transfer.ref).join(', ');
    unsure.push(`The caller named only ${refs.join(', ')}. ${named} left the same account minutes apart, to new receivers, so it is treated as part of the theft.`);
    found.push(...companions.taken);
  }
  if (companions.left.length > 0) {
    const others = companions.left.map((item) => `${item.ref} (${item.amount} Tk)`).join(', ');
    unsure.push(`Other payments left the same account minutes apart, to new receivers, but without the stolen amount it is not known whether they belong to the theft, so they were not added: ${others}.`);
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

  return { transfers: found, candidates: [], unsure };
}

async function loadFullCandidate(
  lookup: Lookup,
  reference: string,
  unsure: string[],
): Promise<TheftSearch> {
  const full = await lookup.transfer(reference);
  if (!full) {
    unsure.push(`The matching outgoing transfer ${reference} could not be loaded from bank records.`);
    return { transfers: [], candidates: [], unsure };
  }
  return { transfers: [full], candidates: [], unsure };
}

/** Every set of payments that adds up to the amount. */
function combinations(candidates: AccountTransfer[], amount: number, smallest = 2): AccountTransfer[][] {
  if (candidates.length > MAX_CANDIDATES_TO_COMBINE) {
    return [];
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
  return matches;
}

/**
 * Callers often name one payment of several ("they took it twice"). Finds the others: payments from
 * the same account, minutes away from the named one, to receivers it had never paid before. `left` are
 * those that may as well be the customer's own.
 */
async function findCompanions(
  lookup: Lookup,
  named: Transfer[],
  claimedAmount: number | null,
): Promise<{ taken: Transfer[]; left: AccountTransfer[] }> {
  const missing = claimedAmount === null ? null : claimedAmount - named.reduce((sum, item) => sum + item.amount, 0);
  if (missing !== null && missing <= 0) {
    return { taken: [], left: [] };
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
  if (missing === null) {
    // No amount to check against, so only a payment that repeats the named one is surely the thief's.
    const repeats = (item: AccountTransfer): boolean => named.some((known) => (
      known.to_account === item.other || known.amount === item.amount
    ));
    return {
      taken: await loadFull(lookup, candidates.filter(repeats)),
      left: candidates.filter((item) => !repeats(item)),
    };
  }
  const exact = combinations(candidates, missing, 1);
  const total = candidates.reduce((sum, item) => sum + item.amount, 0);
  const fits = total <= missing * (1 + NEAR_AMOUNT_TOLERANCE);
  const chosen = exact.length === 1 ? exact[0] : (fits ? candidates : []);
  return { taken: await loadFull(lookup, chosen), left: [] };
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
    return { transfers: [], candidates: [], unsure };
  }

  const exact = candidates.filter((transfer) => transfer.amount === amount);
  if (exact.length === 1) {
    return loadFullCandidate(lookup, exact[0].ref, unsure);
  }
  if (exact.length > 1) {
    const refs = exact.map((transfer) => transfer.ref).join(', ');
    unsure.push(`Several outgoing transfers exactly match ${amount} Tk (${refs}); no transfer was selected.`);
    return { transfers: [], candidates: await loadFull(lookup, exact), unsure };
  }

  const together = combinations(candidates, amount);
  if (together.length === 1) {
    const transfers = await loadFull(lookup, together[0]);
    if (transfers.length === together[0].length) {
      const refs = transfers.map((transfer) => transfer.ref).join(', ');
      unsure.push(`No single transfer is ${amount} Tk, but these add up to it exactly: ${refs}.`);
      return { transfers, candidates: [], unsure };
    }
  }

  const near = candidates.filter((transfer) => (
    Math.abs(transfer.amount - amount) <= amount * NEAR_AMOUNT_TOLERANCE
  ));
  if (near.length === 0 && together.length > 1) {
    const several = [...new Set(together.flat())];
    const refs = several.map((transfer) => transfer.ref).join(', ');
    unsure.push(`Several sets of outgoing transfers add up to ${amount} Tk (${refs}); no transfer was selected.`);
    return { transfers: [], candidates: await loadFull(lookup, several), unsure };
  }
  if (near.length === 0) {
    unsure.push(`No outgoing transfer in the last 24 hours matched ${amount} Tk exactly or within 10%.`);
    return { transfers: [], candidates: [], unsure };
  }

  const differences = near.map((transfer) => Math.abs(transfer.amount - amount));
  const closest = Math.min(...differences);
  const tied = near.filter((transfer) => Math.abs(transfer.amount - amount) === closest);
  if (tied.length > 1) {
    const refs = tied.map((transfer) => transfer.ref).join(', ');
    unsure.push(`Several outgoing transfers fit ${amount} Tk equally well (${refs}); no transfer was selected.`);
    return { transfers: [], candidates: await loadFull(lookup, tied), unsure };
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
    return { ...byAmount, unsure: [...referenced.unsure, ...byAmount.unsure] };
  }
  if (claimedAmount === null) {
    return {
      transfers: [],
      candidates: [],
      unsure: ['No transfer reference or amount was given, so no transfer could be selected.'],
    };
  }
  return searchTonight(lookup, accounts, claimedAmount, now);
}
