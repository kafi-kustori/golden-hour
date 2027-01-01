import type {
  Account,
  AccountTransfer,
  BankId,
  Lookup,
  Policy,
  Transfer,
} from '../shared/types';
import type { Investigation } from '../shared/brain-api';
import { assessAccount, isHonestForTrace } from './assess';
import { trace, type HonestCheck } from './trace';

export async function investigate(
  lookup: Lookup,
  starts: Transfer[],
  ctx: { now: string; flagged: Set<string>; ordinary: (bank: BankId) => Policy['ordinary'] },
): Promise<Investigation> {
  const accountCache = new Map<string, Account | null>();
  const transfersCache = new Map<string, AccountTransfer[]>();
  const transferCache = new Map<string, Transfer | null>();
  const unsure: string[] = [];

  async function cachedAccount(accountId: string): Promise<Account | null> {
    if (accountCache.has(accountId)) {
      return accountCache.get(accountId) ?? null;
    }
    const account = await lookup.account(accountId);
    accountCache.set(accountId, account);
    return account;
  }

  async function cachedTransfers(accountId: string): Promise<AccountTransfer[]> {
    if (transfersCache.has(accountId)) {
      return transfersCache.get(accountId) ?? [];
    }
    const history = await lookup.transfers(accountId);
    transfersCache.set(accountId, history);
    return history;
  }

  async function cachedTransfer(ref: string): Promise<Transfer | null> {
    if (transferCache.has(ref)) {
      return transferCache.get(ref) ?? null;
    }
    const transfer = await lookup.transfer(ref);
    transferCache.set(ref, transfer);
    return transfer;
  }

  const cachedLookup: Lookup = {
    transfer: cachedTransfer,
    account: cachedAccount,
    transfers: cachedTransfers,
  };

  const reported = new Set(starts.map((start) => start.ref));
  const reached = new Map<string, { account: Account; arrivals: Transfer[] }>();

  const honestCheck: HonestCheck = async (account, arrival) => {
    const entry = reached.get(account.account_id);
    if (entry) {
      entry.arrivals.push(arrival.transfer);
    } else {
      reached.set(account.account_id, { account, arrivals: [arrival.transfer] });
    }
    const history = await cachedTransfers(account.account_id);
    const assessment = assessAccount(
      account,
      [arrival.transfer],
      history,
      ctx.ordinary(account.bank),
      ctx.flagged,
      ctx.now,
      reported,
    );
    return isHonestForTrace(assessment);
  };

  const traceResult = await trace(cachedLookup, starts, { isHonest: honestCheck, notes: unsure });

  const assessments = [];
  for (const entry of reached.values()) {
    const history = await cachedTransfers(entry.account.account_id);
    const assessment = assessAccount(
      entry.account,
      entry.arrivals,
      history,
      ctx.ordinary(entry.account.bank),
      ctx.flagged,
      ctx.now,
      reported,
    );
    assessments.push(assessment);
    for (const note of assessment.unsure) {
      unsure.push(note);
    }
  }

  const uniqueUnsure = [...new Set(unsure)];
  const investigation: Investigation = {
    trace: traceResult,
    assessments,
    unsure: uniqueUnsure,
  };
  return investigation;
}

