import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assessAccount } from '../../src/brain/assess';
import { investigate } from '../../src/brain/investigate';
import type { Account, AccountTransfer, Assessment, MonthTotal, Transfer } from '../../src/shared/types';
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

function payment(ref: string, at: string, amount: number, from: string, to: string): Transfer {
  const bankOf = (id: string) => ({ BC: 'BCB', DW: 'DOEL', NB: 'NEON', OH: 'OHB', SK: 'SKY' } as const)[id.slice(0, 2)] ?? 'CASH';
  return makeTransfer({
    ref, at: `${at}:00+06:00`, amount, from_account: from, to_account: to, from_bank: bankOf(from), to_bank: bankOf(to),
  });
}

function follow(lookup: FakeLookup, ...starts: Transfer[]) {
  return investigate(lookup, starts, { now: NOW, flagged: new Set<string>(), ordinary: ordinaryFor(loadPolicies()) });
}

function signalNames(assessment: Assessment | undefined): string[] {
  return assessment?.signals.map((signal) => signal.name) ?? [];
}

test('payments made the same night do not make a thief a regular payer', () => {
  const account = makeAccount({ account_id: 'BC-9', bank: 'BCB' });
  const arrival = payment('TX-3', '2027-01-01T23:01', 40000, 'BC-1', 'BC-9');
  const history: AccountTransfer[] = (['21:00', '22:00', '23:01'] as const).map((time, index) => ({
    ref: `TX-${index + 1}`, at: `2027-01-01T${time}:00+06:00`, dir: 'IN', amount: 40000, other_bank: 'BCB', other: 'BC-1', memo: '',
  }));
  const names = signalNames(assessAccount(account, [arrival], history, {}, new Set(), NOW));
  assert.equal(names.includes('this payer paid regularly before'), false);
  assert.equal(names.includes('first-time payer tonight'), true);
});

test('two stolen payments do not turn an old idle account into a steady shop', async () => {
  const lookup = new FakeLookup();
  lookup.addAccount(makeAccount({ account_id: 'BC-9', bank: 'BCB', type: 'BUSINESS', opened: '2021-01-01', balance: 60000 }));
  const starts = [
    payment('TX-1', '2027-01-01T23:00', 30000, 'BC-1', 'BC-9'),
    payment('TX-2', '2027-01-01T23:04', 30000, 'BC-1', 'BC-9'),
  ];
  starts.forEach((start) => lookup.addTransfer(start));
  const result = await follow(lookup, ...starts);
  assert.equal(result.assessments[0].verdict, 'FREEZE');
  assert.equal(result.trace.holdings[0].stolen_here, 60000);
});

test('on an unconnected bank the second payment of a first-time payer is no sign of an old dealing', () => {
  const account = makeAccount({ account_id: 'SK-9', bank: 'SKY', view: 'LIMITED', balance: undefined });
  const arrivals = [
    payment('TX-1', '2027-01-01T23:00', 30000, 'BC-1', 'SK-9'),
    payment('TX-2', '2027-01-01T23:04', 30000, 'BC-1', 'SK-9'),
  ];
  const history: AccountTransfer[] = arrivals.map((item, index) => ({
    ref: item.ref, at: item.at, dir: 'IN', amount: item.amount, other_bank: 'BCB', dealt_before: index > 0,
  }));
  const assessment = assessAccount(account, arrivals, history, {}, new Set(), NOW);
  assert.equal(assessment.signals.some((signal) => signal.weight < 0), false);
});

/** A thief's first account BC-2 passes the money on to NB-3, where it still sits. */
function moneyPassedOn(passedOnAt: string): { lookup: FakeLookup; start: Transfer } {
  const lookup = new FakeLookup();
  lookup.addAccount(makeAccount({ account_id: 'BC-2', bank: 'BCB', balance: 2000 }));
  lookup.addAccount(makeAccount({
    account_id: 'NB-3', bank: 'NEON', balance: 38000, monthly: steadyMonths(5, 30000, 30000),
  }));
  const start = payment('TX-1', '2027-01-01T19:00', 40000, 'BC-1', 'BC-2');
  lookup.addTransfer(start);
  lookup.addTransfer(payment('TX-2', passedOnAt, 38000, 'BC-2', 'NB-3'));
  return { lookup, start };
}

test('the last account, where the stolen money still sits, is frozen as well', async () => {
  const { lookup, start } = moneyPassedOn('2027-01-01T19:03');
  const result = await follow(lookup, start);
  assert.deepEqual(result.assessments.map((item) => [item.account_id, item.verdict]), [['BC-2', 'FREEZE'], ['NB-3', 'FREEZE']]);
});

test('a payment that a suspicious account makes hours later does not condemn its receiver', async () => {
  const { lookup, start } = moneyPassedOn('2027-01-01T22:03');
  const result = await follow(lookup, start);
  assert.deepEqual(result.assessments.map((item) => [item.account_id, item.verdict]), [['BC-2', 'FREEZE'], ['NB-3', 'WATCH']]);
});

test('a thief who shops at once does not harm the shop or its supplier', async () => {
  const lookup = new FakeLookup();
  lookup.addAccount(makeAccount({ account_id: 'BC-2', bank: 'BCB', balance: 2000 }));
  lookup.addAccount(makeAccount({
    account_id: 'OH-3', bank: 'OHB', type: 'BUSINESS', balance: 90000, monthly: steadyMonths(5, 200000, 190000),
  }));
  lookup.addAccount(makeAccount({ account_id: 'OH-4', bank: 'OHB', balance: 30000 }));
  const start = payment('TX-1', '2027-01-01T22:00', 40000, 'BC-1', 'BC-2');
  lookup.addTransfer(start);
  lookup.addTransfer(payment('TX-2', '2027-01-01T22:03', 38000, 'BC-2', 'OH-3'));
  lookup.addTransfer(payment('TX-3', '2027-01-01T22:20', 30000, 'OH-3', 'OH-4'));
  const result = await follow(lookup, start);
  assert.equal(result.assessments.find((item) => item.account_id === 'OH-3')?.verdict, 'LEAVE');
  assert.equal(result.assessments.some((item) => item.account_id === 'OH-4'), false);
});

test('strangers of the last 24 hours count, even when their payments are not traced yet', () => {
  const arrival = payment('TX-1', '2027-01-01T23:00', 20000, 'BC-1', 'NB-9');
  const others = (older: boolean): AccountTransfer[] => [
    { ref: 'TX-1', at: arrival.at, dir: 'IN', amount: 20000, other_bank: 'BCB', other: 'BC-1' },
    { ref: 'TX-5', at: '2027-01-01T21:00:00+06:00', dir: 'IN', amount: 18000, other_bank: 'DOEL', other: 'DW-5' },
    ...(older ? [{ ref: 'TX-0', at: '2026-12-02T21:00:00+06:00', dir: 'IN', amount: 18000, other_bank: 'DOEL', other: 'DW-5' } as const] : []),
  ];
  const full = makeAccount({ account_id: 'NB-9', bank: 'NEON' });
  const several = 'several first-time payers tonight';
  assert.equal(signalNames(assessAccount(full, [arrival], others(false), {}, new Set(), NOW)).includes(several), true);
  assert.equal(signalNames(assessAccount(full, [arrival], others(true), {}, new Set(), NOW)).includes(several), false);

  const limited = makeAccount({ account_id: 'SK-9', bank: 'SKY', view: 'LIMITED', balance: undefined });
  const seen = (dealt: boolean): AccountTransfer[] => [
    { ref: 'TX-1', at: arrival.at, dir: 'IN', amount: 20000, other_bank: 'BCB', dealt_before: false },
    { ref: 'TX-5', at: '2027-01-01T21:00:00+06:00', dir: 'IN', amount: 18000, other_bank: 'DOEL', dealt_before: dealt },
  ];
  assert.equal(signalNames(assessAccount(limited, [arrival], seen(false), {}, new Set(), NOW)).includes(several), true);
  assert.equal(signalNames(assessAccount(limited, [arrival], seen(true), {}, new Set(), NOW)).includes(several), false);
});

/** Stolen money reaches an agent, who pays a customer and hands out cash within minutes. */
async function throughAgent(monthly: MonthTotal[]) {
  const lookup = new FakeLookup();
  lookup.addAccount(makeAccount({ account_id: 'DW-4', bank: 'DOEL', type: 'AGENT', balance: 50000, monthly }));
  lookup.addAccount(makeAccount({ account_id: 'BC-6', bank: 'BCB', balance: 20000 }));
  const start = payment('TX-1', '2027-01-01T22:00', 30000, 'BC-1', 'DW-4');
  lookup.addTransfer(start);
  lookup.addTransfer(payment('TX-2', '2027-01-01T22:05', 20000, 'DW-4', 'BC-6'));
  lookup.addTransfer(payment('TX-3', '2027-01-01T22:08', 9000, 'DW-4', 'CASH'));
  return follow(lookup, start);
}

test('a working agent is left alone and the trace stops before his customer', async () => {
  const result = await throughAgent(steadyMonths(6, 60000, 55000));
  assert.deepEqual(result.assessments.map((item) => [item.account_id, item.verdict]), [['DW-4', 'LEAVE']]);
  assert.equal(result.trace.holdings.length, 0);
});

test('an agent account without business in both directions last month is judged like any other', async () => {
  for (const monthly of [
    [],
    [{ month: '2026-12', in: 60000, out: 0, count: 9 }],
    [{ month: '2026-07', in: 900, out: 800, count: 3 }, { month: '2026-08', in: 700, out: 900, count: 2 }],
  ]) {
    const result = await throughAgent(monthly);
    assert.equal(result.assessments[0].verdict, 'FREEZE');
    assert.equal(result.assessments.some((item) => item.account_id === 'BC-6'), true);
  }
});

/** A student account receives much more than usual and pays most of it on within minutes. */
async function studentPays(to: Partial<Account>, memo: string, cash = 0) {
  const lookup = new FakeLookup();
  lookup.addAccount(makeAccount({
    account_id: 'NB-7',
    bank: 'NEON',
    type: 'STUDENT',
    balance: 2000,
    monthly: [...steadyMonths(5, 6000, 6000), { month: '2027-01', in: 58000, out: 56000, count: 2 }],
  }));
  lookup.addAccount(makeAccount({ account_id: 'BC-8', bank: 'BCB', type: 'BUSINESS', balance: 900000, ...to }));
  const start = payment('TX-1', '2027-01-01T22:00', 58000, 'BC-1', 'NB-7');
  lookup.addTransfer(start);
  lookup.addTransfer({ ...payment('TX-2', '2027-01-01T22:10', 56000 - cash, 'NB-7', 'BC-8'), memo });
  if (cash > 0) {
    lookup.addTransfer(payment('TX-3', '2027-01-01T22:12', cash, 'NB-7', 'CASH'));
  }
  return follow(lookup, start);
}

test('a student who pays the semester fee is not frozen', async () => {
  const bangla = 'বাইট সিটি বিশ্ববিদ্যালয়';
  for (const owner of ['Byte City University', 'City Technical COLLEGE', bangla.normalize('NFC'), bangla.normalize('NFC').replace('\u09af\u09bc', '\u09df')]) {
    const result = await studentPays({ owner }, '');
    const [student] = result.assessments;
    assert.equal(student.verdict, 'LEAVE', owner);
    assert.equal(signalNames(student).includes('most received money left within 60 minutes'), false);
    assert.equal(signalNames(student).includes('month far above earlier months'), false);
    assert.equal(result.assessments.length, 1);
    assert.equal(result.trace.spent_at_honest, 58000);
  }
});

test('a memo about fees, a hidden owner or mostly cash excuses no student account', async () => {
  const memoOnly = await studentPays({ owner: 'Karim Uddin' }, 'university semester fee');
  const hiddenOwner = await studentPays({ view: 'LIMITED', owner: undefined, balance: undefined }, 'university semester fee');
  const mostlyCash = await studentPays({ owner: 'Byte City University' }, '', 40000);
  for (const result of [memoOnly, hiddenOwner, mostlyCash]) {
    assert.equal(result.assessments[0].verdict, 'FREEZE');
  }
});
