import type {
  Account,
  AccountTransfer,
  Assessment,
  BankId,
  Lookup,
  Policy,
  Transfer,
} from '../shared/types';
import type { Investigation } from '../shared/brain-api';
import { ASSESS_CONSTANTS, assessAccount, feesPaidByStudent, isHonestForTrace } from './assess';
import { trace, type HonestCheck } from './trace';

const FAST_OUT_MS = ASSESS_CONSTANTS.FAST_OUT_MINUTES * 60 * 1000;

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
  // The money moves forward in time, so whoever sent it on is judged before whoever received it.
  const verdicts = new Map<string, Assessment['verdict']>();

  function isFromSuspect(transfer: Transfer): boolean {
    const sentAt = Date.parse(transfer.at);
    return verdicts.get(transfer.from_account) === 'FREEZE'
      && (reached.get(transfer.from_account)?.arrivals ?? []).some((arrival) => {
        const waited = sentAt - Date.parse(arrival.at);
        return waited >= 0 && waited <= FAST_OUT_MS;
      });
  }

  async function assess(account: Account, arrivals: Transfer[]): Promise<Assessment> {
    const history = await cachedTransfers(account.account_id);
    return assessAccount(
      account,
      arrivals,
      history,
      ctx.ordinary(account.bank),
      ctx.flagged,
      ctx.now,
      reported,
      {
        fromSuspect: new Set(arrivals.filter(isFromSuspect).map((transfer) => transfer.ref)),
        feesPaid: await feesPaidByStudent(cachedLookup, account, arrivals, history),
      },
    );
  }

  const honestCheck: HonestCheck = async (account, arrival) => {
    const entry = reached.get(account.account_id) ?? { account, arrivals: [] };
    entry.arrivals.push(arrival.transfer);
    reached.set(account.account_id, entry);
    verdicts.set(account.account_id, (await assess(account, entry.arrivals)).verdict);
    return isHonestForTrace(await assess(account, [arrival.transfer]));
  };

  const traceResult = await trace(cachedLookup, starts, { isHonest: honestCheck, notes: unsure });

  const assessments: Assessment[] = [];
  for (const { account, arrivals } of reached.values()) {
    const assessment = await assess(account, arrivals);
    verdicts.set(account.account_id, assessment.verdict);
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

