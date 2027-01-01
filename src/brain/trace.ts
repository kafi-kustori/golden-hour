import type { Account, AccountTransfer, Holding, Hop, Lookup, TraceResult, Transfer } from '../shared/types';

// Six hops beyond the reported transfer is deep enough for the city's laundering patterns.
export const MAX_TRACE_DEPTH = 6;
// So small beside the stolen money an account holds, a payment is more likely its owner's shopping.
const EVERYDAY_SHARE = 0.1;
const CASH = 'CASH';

export interface ArrivalInfo {
  transfer: Transfer;
  stolen: number;
  depth: number;
}

/** Says whether money reaching this account should stop there as an honest receiver. */
export type HonestCheck = (account: Account, arrival: ArrivalInfo) => boolean | Promise<boolean>;

export interface TraceOptions {
  isHonest?: HonestCheck;
  notes?: string[];
}

interface Lot {
  time: number;
  remaining: number;
  depth: number;
  ref: string;
}

interface AccountState {
  account: Account;
  lots: Lot[];
  history: AccountTransfer[];
  arrivedBy: string[];
  minDepth: number;
  outgoingScheduled: boolean;
}

type TraceEvent =
  | { kind: 'arrival'; time: number; accountId: string; amount: number; depth: number; transfer: Transfer }
  | { kind: 'outgoing'; time: number; accountId: string; transfer: AccountTransfer };

function eventKindOrder(event: TraceEvent): number {
  // Arrivals at a time are processed before outgoing transfers at the same time,
  // because the rule says outgoing "at or after" arrival carries stolen money.
  return event.kind === 'arrival' ? 0 : 1;
}

function compareEvents(a: TraceEvent, b: TraceEvent): number {
  if (a.time !== b.time) {
    return a.time - b.time;
  }
  const kindDifference = eventKindOrder(a) - eventKindOrder(b);
  if (kindDifference !== 0) {
    return kindDifference;
  }
  return a.transfer.ref.localeCompare(b.transfer.ref);
}

function pushEvent(queue: TraceEvent[], event: TraceEvent): void {
  const index = queue.findIndex((queued) => compareEvents(event, queued) < 0);
  if (index === -1) {
    queue.push(event);
  } else {
    queue.splice(index, 0, event);
  }
}

function parseTime(value: string): number {
  return Date.parse(value);
}

function normalizedOptions(
  honestOrOptions: HonestCheck | TraceOptions,
  notes: string[] | undefined,
): Required<TraceOptions> {
  if (typeof honestOrOptions === 'function') {
    return { isHonest: honestOrOptions, notes: notes ?? [] };
  }
  return {
    isHonest: honestOrOptions.isHonest ?? (() => false),
    notes: honestOrOptions.notes ?? notes ?? [],
  };
}

const HOLDING_STATUSES = new Set(['STARTING', 'ACTIVE', 'UNDER_REVIEW']);

/** Money that a freeze already holds can't be frozen a second time. */
function alreadyFrozen(account: Account): number {
  return (account.freezes ?? [])
    .filter((freeze) => HOLDING_STATUSES.has(freeze.status))
    .reduce((sum, freeze) => sum + freeze.amount, 0);
}

/**
 * Is this a small payment that the owner's own money covers? His own money at that moment is the balance
 * with all later transfers undone, less the stolen money he holds. A LIMITED account shows no balance,
 * but it says whether the two had dealt before.
 */
function isEverydayPayment(state: AccountState, payment: AccountTransfer): boolean {
  const held = state.lots.reduce((sum, lot) => sum + lot.remaining, 0);
  if (payment.amount > held * EVERYDAY_SHARE) {
    return false;
  }
  const { account } = state;
  if (account.view === 'LIMITED') {
    return payment.dealt_before === true;
  }
  if (typeof account.balance !== 'number') {
    return false;
  }
  let balanceBefore = account.balance + payment.amount;
  for (const item of state.history) {
    if (parseTime(item.at) > parseTime(payment.at)) {
      balanceBefore += item.dir === 'OUT' ? item.amount : -item.amount;
    }
  }
  return balanceBefore - held >= payment.amount;
}

/**
 * Breadth-first, time-ordered trace of stolen money. Every inflow into an account joins one
 * FIFO lot queue, so money from different paths is merged by arrival time. Each transfer is
 * followed once and depth is capped, so loops terminate.
 */
export async function trace(
  lookup: Lookup,
  starts: Transfer[],
  honestOrOptions: HonestCheck | TraceOptions = () => false,
  notesArgument?: string[],
): Promise<TraceResult> {
  const options = normalizedOptions(honestOrOptions, notesArgument);
  const notes = options.notes;
  const queue: TraceEvent[] = [];
  const hops: Hop[] = [];
  const states = new Map<string, AccountState>();
  const accounts = new Map<string, Account | null>();
  const processedOutgoing = new Set<string>();
  const startRefs = new Set(starts.map((start) => start.ref));
  const noteOnce = new Set<string>();
  let cashedOut = 0;
  let spentAtHonest = 0;

  function addNote(key: string, message: string): void {
    if (noteOnce.has(key)) {
      return;
    }
    noteOnce.add(key);
    notes.push(message);
  }

  async function getAccount(accountId: string): Promise<Account | null> {
    if (accounts.has(accountId)) {
      return accounts.get(accountId) ?? null;
    }
    const account = await lookup.account(accountId);
    accounts.set(accountId, account);
    return account;
  }

  /** An account's own list names the recipient, except at a bank that isn't connected. */
  async function resolveTransfer(account: Account, transfer: AccountTransfer): Promise<Transfer | null> {
    const recipient = transfer.other ?? (transfer.other_bank === CASH ? CASH : null);
    if (recipient === null) {
      return lookup.transfer(transfer.ref);
    }
    return {
      ref: transfer.ref,
      at: transfer.at,
      amount: transfer.amount,
      memo: transfer.memo ?? '',
      from_account: account.account_id,
      from_bank: account.bank,
      to_account: recipient,
      to_bank: transfer.other_bank,
    };
  }

  async function scheduleOutgoing(state: AccountState, earliestTime: number): Promise<void> {
    if (state.outgoingScheduled) {
      return;
    }
    state.outgoingScheduled = true;
    state.history = await lookup.transfers(state.account.account_id);
    const outgoing = state.history
      .filter((item) => item.dir === 'OUT')
      .map((item) => ({ item, time: parseTime(item.at) }))
      .filter((entry) => entry.time >= earliestTime)
      .sort((a, b) => a.time - b.time || a.item.ref.localeCompare(b.item.ref));
    for (const entry of outgoing) {
      pushEvent(queue, {
        kind: 'outgoing',
        time: entry.time,
        accountId: state.account.account_id,
        transfer: entry.item,
      });
    }
  }

  async function processArrival(event: Extract<TraceEvent, { kind: 'arrival' }>): Promise<void> {
    if (event.accountId === CASH) {
      cashedOut += event.amount;
      return;
    }
    const account = await getAccount(event.accountId);
    if (!account) {
      addNote(
        `missing:${event.accountId}`,
        `Account ${event.accountId} could not be looked up; ${event.amount} Tk sent there could not be traced.`,
      );
      return;
    }
    const honest = await options.isHonest(account, {
      transfer: event.transfer,
      stolen: event.amount,
      depth: event.depth,
    });
    if (honest) {
      spentAtHonest += event.amount;
      return;
    }

    let state = states.get(account.account_id);
    if (!state) {
      state = {
        account,
        lots: [],
        history: [],
        arrivedBy: [],
        minDepth: event.depth,
        outgoingScheduled: false,
      };
      states.set(account.account_id, state);
    }
    state.lots.push({
      time: event.time,
      remaining: event.amount,
      depth: event.depth,
      ref: event.transfer.ref,
    });
    state.arrivedBy.push(event.transfer.ref);
    state.minDepth = Math.min(state.minDepth, event.depth);

    if (account.view === 'LIMITED') {
      addNote(
        `limited:${account.account_id}`,
        `Account ${account.account_id} is LIMITED: its owner, balance and older history are not visible.`,
      );
    }
    await scheduleOutgoing(state, event.time);
  }

  async function processOutgoing(event: Extract<TraceEvent, { kind: 'outgoing' }>): Promise<void> {
    if (processedOutgoing.has(event.transfer.ref)) {
      return;
    }
    processedOutgoing.add(event.transfer.ref);
    const state = states.get(event.accountId);
    if (!state) {
      return;
    }
    const isStart = startRefs.has(event.transfer.ref);
    if (!isStart && isEverydayPayment(state, event.transfer)) {
      return;
    }

    let leftToSend = event.transfer.amount;
    let stolen = 0;
    let sourceDepth = Number.POSITIVE_INFINITY;
    for (const lot of state.lots) {
      if (leftToSend <= 0) {
        break;
      }
      if (lot.remaining <= 0) {
        continue;
      }
      if (lot.time > event.time) {
        continue;
      }
      // No money is pushed beyond the depth cap; it stays held at the depth-six account.
      if (lot.depth >= MAX_TRACE_DEPTH) {
        continue;
      }
      const taken = Math.min(lot.remaining, leftToSend);
      lot.remaining -= taken;
      leftToSend -= taken;
      stolen += taken;
      sourceDepth = Math.min(sourceDepth, lot.depth);
    }
    // A step that was reported itself has its hop and its arrival already.
    if (stolen <= 0 || isStart) {
      return;
    }

    const full = await resolveTransfer(state.account, event.transfer);
    if (!full) {
      addNote(
        `unknown-target:${event.transfer.ref}`,
        `${stolen} Tk left ${state.account.account_id} with transfer ${event.transfer.ref}, but its recipient is not visible.`,
      );
      return;
    }
    const depth = sourceDepth + 1;
    hops.push({ transfer: full, stolen, depth });

    if (full.to_account === CASH) {
      cashedOut += stolen;
      return;
    }
    pushEvent(queue, {
      kind: 'arrival',
      time: event.time,
      accountId: full.to_account,
      amount: stolen,
      depth,
      transfer: full,
    });
  }

  for (const start of starts) {
    if (start.amount <= 0) {
      continue;
    }
    const alreadyListed = hops.some((hop) => hop.transfer.ref === start.ref);
    if (alreadyListed) {
      continue;
    }
    hops.push({ transfer: start, stolen: start.amount, depth: 0 });
    pushEvent(queue, {
      kind: 'arrival',
      time: parseTime(start.at),
      accountId: start.to_account,
      amount: start.amount,
      depth: 0,
      transfer: start,
    });
  }

  while (queue.length > 0) {
    const event = queue.shift();
    if (!event) {
      break;
    }
    if (event.kind === 'arrival') {
      await processArrival(event);
    } else {
      await processOutgoing(event);
    }
  }

  const holdings: Holding[] = [];
  for (const state of states.values()) {
    const stolenHere = state.lots.reduce((sum, lot) => sum + lot.remaining, 0);
    if (stolenHere <= 0) {
      continue;
    }
    const account = state.account;
    const freezable = typeof account.balance === 'number'
      ? Math.min(stolenHere, Math.max(0, account.balance - alreadyFrozen(account)))
      : stolenHere;
    holdings.push({
      account_id: account.account_id,
      bank: account.bank,
      stolen_here: stolenHere,
      freezable,
      arrived_by: [...new Set(state.arrivedBy)],
      depth: state.minDepth,
    });
  }

  return {
    hops,
    holdings,
    cashed_out: cashedOut,
    spent_at_honest: spentAtHonest,
  };
}
