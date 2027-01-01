import { test } from 'node:test';
import assert from 'node:assert/strict';
import { judgeRelease } from '../../src/brain/release';
import { FakeLlm, FakeLookup, loadPolicies, loadTransfer, makeAccount, makeTransfer, ordinaryFor } from './fakes';

const NOW = '2027-01-01T23:10:00+06:00';

function releaseLlm(facts: Record<string, unknown>): FakeLlm {
  return new FakeLlm(() => facts);
}

test('judgeRelease releases when the statement matches records and assess is LEAVE', async () => {
  const policies = loadPolicies();
  const lookup = new FakeLookup();
  lookup.addAccount(makeAccount({
    account_id: 'BC-WORK',
    bank: 'BCB',
    type: 'SALARY',
    opened: '2019-01-01',
    monthly: [
      { month: '2026-08', in: 60000, out: 55000, count: 5 },
      { month: '2026-09', in: 60000, out: 55000, count: 5 },
      { month: '2026-10', in: 60000, out: 55000, count: 5 },
      { month: '2026-11', in: 60000, out: 55000, count: 5 },
      { month: '2026-12', in: 60000, out: 55000, count: 5 },
      { month: '2027-01', in: 60000, out: 55000, count: 5 },
    ],
    balance: 20000,
  }));
  for (const [index, month] of ['2026-09', '2026-10', '2026-11', '2026-12'].entries()) {
    lookup.addTransfer(makeTransfer({
      ref: `TX-OLD-${index}`,
      at: `${month}-05T10:00:00+06:00`,
      amount: 50000,
      from_account: 'BC-EMP',
      to_account: 'BC-WORK',
      memo: 'salary',
    }));
  }
  lookup.addTransfer(makeTransfer({
    ref: 'TX-F',
    at: '2027-01-01T10:00:00+06:00',
    amount: 50000,
    from_account: 'BC-EMP',
    to_account: 'BC-WORK',
    memo: 'salary',
  }));

  const llm = releaseLlm({
    source_kind: 'SALARY',
    payer_name: null,
    payer_account: 'BC-EMP',
    amount: 50000,
    regular: true,
  });
  const result = await judgeRelease(llm, lookup, {
    account_id: 'BC-WORK',
    frozen_refs: ['TX-F'],
    statement: 'This is my monthly salary from my employer.',
    ordinary: ordinaryFor(policies)('BCB'),
    flagged: new Set<string>(),
    now: NOW,
  });

  assert.equal(result.decision, 'RELEASE');
  assert.equal(result.signals.some((signal) => signal.name === 'payer paid this account before'), true);
});

test('judgeRelease keeps the freeze when statement payer disagrees with records', async () => {
  const policies = loadPolicies();
  const lookup = new FakeLookup();
  lookup.addAccount(makeAccount({
    account_id: 'BC-WORK',
    bank: 'BCB',
    type: 'SALARY',
    opened: '2019-01-01',
    balance: 20000,
  }));
  lookup.addTransfer(makeTransfer({
    ref: 'TX-F',
    at: '2027-01-01T10:00:00+06:00',
    amount: 50000,
    from_account: 'BC-EMP',
    to_account: 'BC-WORK',
  }));

  const llm = releaseLlm({
    source_kind: 'SALARY',
    payer_name: null,
    payer_account: 'BC-OTHER',
    amount: 50000,
    regular: false,
  });
  const result = await judgeRelease(llm, lookup, {
    account_id: 'BC-WORK',
    frozen_refs: ['TX-F'],
    statement: 'My friend sent this as salary.',
    ordinary: ordinaryFor(policies)('BCB'),
    flagged: new Set<string>(),
    now: NOW,
  });

  assert.equal(result.decision, 'KEEP');
  assert.equal(result.reason.includes('BC-OTHER'), true);
  assert.ok(await loadTransfer(lookup, 'TX-F'));
});

function accountWithPayments(months: string[]): FakeLookup {
  const lookup = new FakeLookup();
  lookup.addAccount(makeAccount({ account_id: 'NB-5', bank: 'NEON', type: 'SALARY', balance: 30000 }));
  lookup.addAccount(makeAccount({ account_id: 'BC-50', bank: 'BCB', type: 'BUSINESS', owner: 'Rohima Garments' }));
  for (const month of [...months, '2027-01']) {
    lookup.addTransfer(makeTransfer({
      ref: `TX-${month}`, at: `${month}-01T10:00:00+06:00`, amount: 30000, from_account: 'BC-50', to_account: 'NB-5', to_bank: 'NEON',
    }));
  }
  return lookup;
}

const ASK = {
  account_id: 'NB-5',
  frozen_refs: ['TX-2027-01'],
  statement: 'statement text',
  ordinary: ordinaryFor(loadPolicies())('NEON'),
  flagged: new Set<string>(),
  now: NOW,
};

test('a true salary is released even when the caller rounds, spells differently and does not say it is regular', async () => {
  const llm = releaseLlm({ source_kind: 'SALARY', payer_name: 'Rahima Garments Ltd', amount: 31000 });
  const result = await judgeRelease(llm, accountWithPayments(['2026-10', '2026-11', '2026-12']), ASK);
  assert.equal(result.decision, 'RELEASE');
});

test('a salary from a payer who never paid before keeps the freeze', async () => {
  const llm = releaseLlm({ source_kind: 'SALARY', payer_name: 'Rahima Garments', amount: 30000, regular: true });
  const result = await judgeRelease(llm, accountWithPayments([]), ASK);
  assert.equal(result.decision, 'KEEP');
});

test('a statement that nothing in the records supports keeps the freeze', async () => {
  const llm = releaseLlm({ source_kind: 'OTHER' });
  const result = await judgeRelease(llm, accountWithPayments([]), ASK);
  assert.equal(result.decision, 'KEEP');
  assert.match(result.reason, /supports the statement/);
});
