import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assessAccount } from '../../src/brain/assess';
import { investigate } from '../../src/brain/investigate';
import type { AccountTransfer, MonthTotal, Transfer } from '../../src/shared/types';
import {
  FakeLookup,
  loadPolicies,
  loadTransfer,
  makeAccount,
  makeTransfer,
  ordinaryFor,
} from './fakes';

const NOW = '2027-01-01T23:10:00+06:00';

function steadyMonths(count: number, amountIn: number, amountOut: number): MonthTotal[] {
  const months: MonthTotal[] = [];
  for (let index = 0; index < count; index += 1) {
    const monthNumber = 8 + index;
    const month = monthNumber <= 12
      ? `2026-${String(monthNumber).padStart(2, '0')}`
      : `2027-${String(monthNumber - 12).padStart(2, '0')}`;
    months.push({ month, in: amountIn, out: amountOut, count: 10 });
  }
  return months;
}

test('honest shop is not frozen even though stolen money reached it', async () => {
  const policies = loadPolicies();
  const lookup = new FakeLookup();
  const shop = makeAccount({
    account_id: 'NB-500',
    bank: 'NEON',
    type: 'BUSINESS',
    opened: '2020-01-15',
    monthly: steadyMonths(6, 100000, 90000),
    balance: 50000,
  });
  lookup.addAccount(shop);
  for (const index of [1, 2, 3]) {
    lookup.addTransfer(makeTransfer({
      ref: `H-${index}`,
      at: `2026-12-0${index}T12:00:00+06:00`,
      amount: 5000,
      from_account: 'NB-500',
      to_account: 'DW-700',
      from_bank: 'NEON',
      to_bank: 'DOEL',
    }));
  }
  lookup.addTransfer(makeTransfer({
    ref: 'TX-1',
    at: '2027-01-01T23:01:00+06:00',
    amount: 85000,
    from_account: 'BC-999',
    to_account: 'NB-500',
    to_bank: 'NEON',
  }));

  const result = await investigate(lookup, [await loadTransfer(lookup, 'TX-1')], {
    now: NOW,
    flagged: new Set<string>(),
    ordinary: ordinaryFor(policies),
  });

  const shopAssessment = result.assessments.find((item) => item.account_id === 'NB-500');
  assert.ok(shopAssessment);
  assert.notEqual(shopAssessment.verdict, 'FREEZE');
  assert.equal(result.trace.holdings.some((item) => item.account_id === 'NB-500'), false);
  assert.equal(result.trace.spent_at_honest, 85000);
});

test('agent with many unknown payers is not frozen', async () => {
  const policies = loadPolicies();
  const lookup = new FakeLookup();
  lookup.addAccount(makeAccount({
    account_id: 'DW-400',
    bank: 'DOEL',
    type: 'AGENT',
    opened: '2022-01-01',
    monthly: [
      { month: '2026-11', in: 50000, out: 40000, count: 20 },
      { month: '2026-12', in: 60000, out: 55000, count: 25 },
      { month: '2027-01', in: 85000, out: 80000, count: 15 },
    ],
    balance: 5000,
  }));
  lookup.addAccount(makeAccount({
    account_id: 'BC-600',
    bank: 'BCB',
    opened: '2024-01-01',
    balance: 0,
  }));
  lookup.addTransfer(makeTransfer({
    ref: 'TX-1',
    at: '2027-01-01T23:01:00+06:00',
    amount: 85000,
    from_account: 'BC-999',
    to_account: 'DW-400',
    to_bank: 'DOEL',
  }));
  lookup.addTransfer(makeTransfer({
    ref: 'TX-2',
    at: '2027-01-01T23:11:00+06:00',
    amount: 80000,
    from_account: 'DW-400',
    to_account: 'BC-600',
    from_bank: 'DOEL',
    to_bank: 'BCB',
  }));

  const result = await investigate(lookup, [await loadTransfer(lookup, 'TX-1')], {
    now: NOW,
    flagged: new Set<string>(),
    ordinary: ordinaryFor(policies),
  });

  const agentAssessment = result.assessments.find((item) => item.account_id === 'DW-400');
  assert.ok(agentAssessment);
  assert.notEqual(agentAssessment.verdict, 'FREEZE');
  assert.equal(agentAssessment.signals.some((signal) => signal.name.includes('1 to 10%')), false);
});

test('fast mule that keeps a small cut is frozen', async () => {
  const policies = loadPolicies();
  const lookup = new FakeLookup();
  lookup.addAccount(makeAccount({
    account_id: 'BC-220',
    bank: 'BCB',
    type: 'STUDENT',
    opened: '2026-12-15',
    sim_changed: '2026-12-31T20:00:00+06:00',
    monthly: [
      { month: '2026-12', in: 20000, out: 19000, count: 5 },
      { month: '2027-01', in: 85000, out: 80000, count: 4 },
    ],
    balance: 4000,
  }));
  lookup.addAccount(makeAccount({
    account_id: 'BC-900',
    bank: 'BCB',
    opened: '2024-01-01',
    balance: 0,
  }));
  lookup.addTransfer(makeTransfer({
    ref: 'TX-1',
    at: '2027-01-01T23:01:00+06:00',
    amount: 85000,
    from_account: 'BC-999',
    to_account: 'BC-220',
  }));
  lookup.addTransfer(makeTransfer({
    ref: 'TX-2',
    at: '2027-01-01T23:11:00+06:00',
    amount: 80000,
    from_account: 'BC-220',
    to_account: 'BC-900',
  }));

  const result = await investigate(lookup, [await loadTransfer(lookup, 'TX-1')], {
    now: NOW,
    flagged: new Set<string>(),
    ordinary: ordinaryFor(policies),
  });

  const mule = result.assessments.find((item) => item.account_id === 'BC-220');
  assert.ok(mule);
  assert.equal(mule.verdict, 'FREEZE');
  assert.equal(mule.signals.filter((signal) => signal.weight > 0).length >= 2, true);
  const holding = result.trace.holdings.find((item) => item.account_id === 'BC-220');
  assert.equal(holding?.stolen_here, 5000);
  assert.equal(holding?.freezable, 4000);
});

test('one suspicious signal is not enough to freeze', () => {
  const policies = loadPolicies();
  const history: AccountTransfer[] = [
    {
      ref: 'TX-0', at: '2026-12-01T10:00:00+06:00', dir: 'IN', amount: 5000,
      other_bank: 'BCB', other: 'BC-111', memo: '',
    },
    {
      ref: 'TX-1', at: '2027-01-01T23:00:00+06:00', dir: 'IN', amount: 8000,
      other_bank: 'BCB', other: 'BC-111', memo: '',
    },
    {
      ref: 'TX-2', at: '2027-01-01T23:20:00+06:00', dir: 'OUT', amount: 7000,
      other_bank: 'BCB', other: 'BC-222', memo: '',
    },
  ];
  const incoming: Transfer[] = [makeTransfer({
    ref: 'TX-1',
    at: '2027-01-01T23:00:00+06:00',
    amount: 8000,
    from_account: 'BC-111',
    to_account: 'BC-330',
  })];
  const account = makeAccount({
    account_id: 'BC-330',
    bank: 'BCB',
    type: 'STUDENT',
    opened: '2020-01-01',
    monthly: [],
    balance: 1000,
  });

  const assessment = assessAccount(
    account,
    incoming,
    history,
    ordinaryFor(policies)('BCB'),
    new Set<string>(),
    NOW,
  );

  assert.equal(assessment.score, 3);
  assert.equal(assessment.signals.length, 1);
  assert.equal(assessment.verdict, 'WATCH');
});

test('a shop is still steady on the first day of a month', () => {
  const fullMonths = ['2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12']
    .map((month) => ({ month, in: 200000, out: 190000, count: 40 }));
  const shop = makeAccount({
    account_id: 'OH-10',
    bank: 'OHB',
    type: 'BUSINESS',
    opened: '2026-05-01',
    monthly: [...fullMonths, { month: '2027-01', in: 9000, out: 0, count: 2 }],
  });
  const arrival = makeTransfer({
    ref: 'TX-1',
    at: '2027-01-01T23:01:00+06:00',
    amount: 9000,
    from_account: 'BC-9',
    to_account: 'OH-10',
    to_bank: 'OHB',
  });
  const assessment = assessAccount(shop, [arrival], [], ordinaryFor(loadPolicies())('OHB'), new Set(), NOW);
  assert.equal(assessment.verdict, 'LEAVE');
});

test('the account the victim named is frozen before the money moves on', () => {
  const receiver = makeAccount({ account_id: 'DW-5', bank: 'DOEL', opened: '2023-01-01', balance: 30000 });
  const arrival = makeTransfer({
    ref: 'TX-1',
    at: '2027-01-01T23:05:00+06:00',
    amount: 30000,
    from_account: 'BC-9',
    to_account: 'DW-5',
    to_bank: 'DOEL',
  });
  const ordinary = ordinaryFor(loadPolicies())('DOEL');
  const named = assessAccount(receiver, [arrival], [], ordinary, new Set(), NOW, new Set(['TX-1']));
  const further = assessAccount(receiver, [arrival], [], ordinary, new Set(), NOW);
  assert.equal(named.verdict, 'FREEZE');
  assert.notEqual(further.verdict, 'FREEZE');
});

test('a salary received earlier does not excuse the account tonight', () => {
  const account = makeAccount({ account_id: 'BC-7', bank: 'BCB', type: 'SALARY' });
  const salary: AccountTransfer = {
    ref: 'TX-0', at: '2026-12-01T10:00:00+06:00', dir: 'IN', amount: 40000, other_bank: 'BCB', other: 'BC-8', memo: 'salary',
  };
  const arrival = makeTransfer({
    ref: 'TX-1',
    at: '2027-01-01T23:01:00+06:00',
    amount: 60000,
    memo: 'salary',
    from_account: 'BC-9',
    to_account: 'BC-7',
  });
  const assessment = assessAccount(account, [arrival], [salary], ordinaryFor(loadPolicies())('BCB'), new Set(), NOW);
  assert.equal(assessment.signals.some((signal) => signal.weight < 0), false);
});
