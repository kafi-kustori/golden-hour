import type { Account, AccountTransfer, Lookup, Transfer } from '../../shared/types';
import { CityError, type CityClient } from '../city';

interface Kept<T> {
  at: number;
  value: Promise<T>;
}

/**
 * The bank records of one run, shared by its cases for a short time: the city allows only ten
 * requests a second. Whoever learns that an account changed calls `forget`.
 */
export class RunRecords implements Lookup {
  private readonly payments = new Map<string, Transfer>();
  private readonly accounts = new Map<string, Kept<Account | null>>();
  private readonly histories = new Map<string, Kept<AccountTransfer[]>>();

  constructor(
    private readonly city: CityClient,
    private readonly runId: string,
    private readonly maxAgeMs: number,
  ) {}

  async transfer(ref: string): Promise<Transfer | null> {
    const known = this.payments.get(ref);
    if (known) return known;
    const found = await this.city.transfer(this.runId, ref);
    if (found) this.payments.set(ref, found);
    return found;
  }

  account(id: string): Promise<Account | null> {
    return this.recent(this.accounts, id, () => this.city.account(this.runId, id));
  }

  transfers(id: string, range?: { from?: string; to?: string }): Promise<AccountTransfer[]> {
    const load = () => this.history(id, range);
    return range ? load() : this.recent(this.histories, id, load);
  }

  forget(accountIds: Array<string | undefined>): void {
    for (const id of accountIds) {
      if (!id) continue;
      this.accounts.delete(id);
      this.histories.delete(id);
    }
  }

  private async history(id: string, range?: { from?: string; to?: string }): Promise<AccountTransfer[]> {
    try {
      return await this.city.accountTransfers(this.runId, id, range);
    } catch (error) {
      if (error instanceof CityError && error.code === 'ACCOUNT_NOT_FOUND') return [];
      throw error;
    }
  }

  private recent<T>(store: Map<string, Kept<T>>, id: string, load: () => Promise<T>): Promise<T> {
    const kept = store.get(id);
    if (kept && Date.now() - kept.at < this.maxAgeMs) return kept.value;
    const value = load();
    store.set(id, { at: Date.now(), value });
    value.catch(() => {
      if (store.get(id)?.value === value) store.delete(id);
    });
    return value;
  }
}
