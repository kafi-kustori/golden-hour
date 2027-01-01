import { readFileSync } from 'node:fs';
import type {
  Account,
  AccountTransfer,
  BankId,
  Llm,
  Lookup,
  Policy,
  Transfer,
} from '../../src/shared/types';

export class FakeLookup implements Lookup {
  private transfersByRef = new Map<string, Transfer>();
  private accountsById = new Map<string, Account>();
  private histories = new Map<string, AccountTransfer[]>();

  addTransfer(transfer: Transfer, addHistory = true): void {
    this.transfersByRef.set(transfer.ref, transfer);
    if (!addHistory) {
      return;
    }
    this.pushHistory(transfer.from_account, {
      ref: transfer.ref,
      at: transfer.at,
      dir: 'OUT',
      amount: transfer.amount,
      other_bank: transfer.to_bank,
      other: transfer.to_account,
      memo: transfer.memo,
    });
    if (transfer.to_account !== 'CASH') {
      this.pushHistory(transfer.to_account, {
        ref: transfer.ref,
        at: transfer.at,
        dir: 'IN',
        amount: transfer.amount,
        other_bank: transfer.from_bank,
        other: transfer.from_account,
        memo: transfer.memo,
      });
    }
  }

  addAccount(account: Account): void {
    this.accountsById.set(account.account_id, account);
  }

  setHistory(accountId: string, transfers: AccountTransfer[]): void {
    this.histories.set(accountId, [...transfers]);
  }

  pushHistory(accountId: string, transfer: AccountTransfer): void {
    const existing = this.histories.get(accountId) ?? [];
    existing.push(transfer);
    this.histories.set(accountId, existing);
  }

  async transfer(ref: string): Promise<Transfer | null> {
    return this.transfersByRef.get(ref) ?? null;
  }

  async account(id: string): Promise<Account | null> {
    return this.accountsById.get(id) ?? null;
  }

  async transfers(
    id: string,
    range?: { from?: string; to?: string },
  ): Promise<AccountTransfer[]> {
    let list = [...(this.histories.get(id) ?? [])];
    if (range?.from) {
      const fromMs = Date.parse(range.from);
      list = list.filter((item) => Date.parse(item.at) >= fromMs);
    }
    if (range?.to) {
      const toMs = Date.parse(range.to);
      list = list.filter((item) => Date.parse(item.at) <= toMs);
    }
    return list;
  }
}

export interface LlmCall {
  purpose: string;
  system: string;
  user: string;
  imageCount: number;
}

export class FakeLlm implements Llm {
  calls: LlmCall[] = [];

  constructor(private readonly handler: (call: LlmCall) => unknown) {}

  async json<T>(args: {
    purpose: string;
    system: string;
    user: string;
    images?: Buffer[];
    parse: (value: unknown) => T;
  }): Promise<T> {
    const call: LlmCall = {
      purpose: args.purpose,
      system: args.system,
      user: args.user,
      imageCount: args.images?.length ?? 0,
    };
    this.calls.push(call);
    const raw = this.handler(call);
    if (raw instanceof Error) {
      throw raw;
    }
    return args.parse(raw);
  }
}

export function makeAccount(
  partial: Partial<Account> & Pick<Account, 'account_id' | 'bank'>,
): Account {
  return {
    view: 'FULL',
    type: 'PERSONAL',
    opened: '2020-01-01',
    monthly: [],
    sim_changed: null,
    balance: 0,
    ...partial,
  };
}

export function makeTransfer(
  partial: Partial<Transfer> & Pick<Transfer, 'ref' | 'at' | 'amount' | 'from_account' | 'to_account'>,
): Transfer {
  return {
    memo: '',
    from_bank: 'BCB',
    to_bank: 'BCB',
    ...partial,
  };
}

export async function loadTransfer(lookup: Lookup, ref: string): Promise<Transfer> {
  const transfer = await lookup.transfer(ref);
  if (!transfer) {
    throw new Error(`Missing test transfer ${ref}`);
  }
  return transfer;
}

export function loadPolicies(): Policy[] {
  const url = new URL('../../data/policies.json', import.meta.url);
  return JSON.parse(readFileSync(url, 'utf8')) as Policy[];
}

export function ordinaryFor(policies: Policy[]): (bank: BankId) => Policy['ordinary'] {
  return (bank: BankId) => {
    const policy = policies.find((item) => item.bank === bank);
    if (!policy) {
      throw new Error(`No policy fixture for bank ${bank}`);
    }
    return policy.ordinary;
  };
}
