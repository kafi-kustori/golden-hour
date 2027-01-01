import type { BankId, Policy } from '../shared/types';

// City Notice 1: a circular outranks a manual when effective dates tie.
const CIRCULAR_MARKER = '-C';
const MANUAL_MARKER = '-M';

function documentRank(basis: string): number {
  const upper = basis.toUpperCase();
  if (upper.includes(CIRCULAR_MARKER)) {
    return 2;
  }
  if (upper.includes(MANUAL_MARKER)) {
    return 1;
  }
  return 0;
}

function cityDate(now: string): string {
  return now.slice(0, 10);
}

export function choosePolicy(
  bank: BankId,
  policies: Policy[],
  withdrawn: Set<string>,
  now: string,
): Policy | null {
  const today = cityDate(now);
  const candidates = policies.filter((policy) => (
    policy.bank === bank
    && !withdrawn.has(policy.basis)
    && policy.effective <= today
  ));
  if (candidates.length === 0) {
    return null;
  }
  const sorted = [...candidates].sort((a, b) => {
    const dateComparison = b.effective.localeCompare(a.effective);
    if (dateComparison !== 0) {
      return dateComparison;
    }
    const rankComparison = documentRank(b.basis) - documentRank(a.basis);
    if (rankComparison !== 0) {
      return rankComparison;
    }
    return a.basis.localeCompare(b.basis);
  });
  return sorted[0];
}

export { cityDate };
