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
    reported: new Set<string>(),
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
    reported: new Set<string>(),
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
  reported: new Set<string>(),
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

test('a payment made earlier the same night does not support the statement', async () => {
  const lookup = accountWithPayments([]);
  lookup.addTransfer(makeTransfer({
    ref: 'TX-EARLIER', at: '2027-01-01T09:30:00+06:00', amount: 30000, from_account: 'BC-50', to_account: 'NB-5', to_bank: 'NEON',
  }));
  const result = await judgeRelease(releaseLlm({ source_kind: 'OTHER' }), lookup, ASK);
  assert.equal(result.decision, 'KEEP');
  assert.equal(result.signals.some((signal) => signal.name === 'payer paid this account before'), false);
});

test('naming the victim and the amount does not free money that was reported as stolen', async () => {
  const llm = releaseLlm({ source_kind: 'SALE', payer_name: 'Rahima Garments', payer_account: 'BC-50', amount: 30000 });
  const lookup = accountWithPayments(['2026-12']);
  assert.equal((await judgeRelease(llm, lookup, ASK)).decision, 'RELEASE');
  const stolen = await judgeRelease(llm, lookup, { ...ASK, reported: new Set(['TX-2027-01']) });
  assert.equal(stolen.decision, 'KEEP');
  assert.match(stolen.reason, /reported as stolen/);
});

test('a reported payment is released when its sender paid regularly before', async () => {
  const llm = releaseLlm({ source_kind: 'SALARY', payer_name: 'Rahima Garments', amount: 30000 });
  const result = await judgeRelease(
    llm, accountWithPayments(['2026-10', '2026-11', '2026-12']), { ...ASK, reported: new Set(['TX-2027-01']) },
  );
  assert.equal(result.decision, 'RELEASE');
});

test('a reported payment to an established shop is released', async () => {
  const lookup = accountWithPayments([]);
  lookup.addAccount(makeAccount({
    account_id: 'NB-5',
    bank: 'NEON',
    type: 'BUSINESS',
    balance: 30000,
    monthly: ['2026-08', '2026-09', '2026-10', '2026-11', '2026-12'].map((month) => ({ month, in: 90000, out: 80000, count: 60 })),
  }));
  const llm = releaseLlm({ source_kind: 'SALE', payer_name: 'Rahima Garments', amount: 30000 });
  const result = await judgeRelease(llm, lookup, { ...ASK, reported: new Set(['TX-2027-01']) });
  assert.equal(result.decision, 'RELEASE');
});

test('on an unconnected bank a second payment of the night is no earlier dealing', async () => {
  const lookup = new FakeLookup();
  lookup.addAccount(makeAccount({ account_id: 'SK-5', bank: 'SKY', view: 'LIMITED', balance: undefined }));
  lookup.addAccount(makeAccount({ account_id: 'BC-50', bank: 'BCB' }));
  for (const [ref, time] of [['TX-1', '22:00'], ['TX-2', '22:05']] as const) {
    lookup.addTransfer(makeTransfer({
      ref, at: `2027-01-01T${time}:00+06:00`, amount: 30000, from_account: 'BC-50', to_account: 'SK-5', to_bank: 'SKY',
    }));
  }
  const tonight = (first: boolean) => [
    { ref: 'TX-1', at: '2027-01-01T22:00:00+06:00', dir: 'IN', amount: 30000, other_bank: 'BCB', dealt_before: first } as const,
    { ref: 'TX-2', at: '2027-01-01T22:05:00+06:00', dir: 'IN', amount: 30000, other_bank: 'BCB', dealt_before: true } as const,
  ];
  const ask = { ...ASK, account_id: 'SK-5', frozen_refs: ['TX-2'], ordinary: ordinaryFor(loadPolicies())('SKY') };
  lookup.setHistory('SK-5', tonight(false));
  assert.equal((await judgeRelease(releaseLlm({ source_kind: 'OTHER' }), lookup, ask)).decision, 'KEEP');
  lookup.setHistory('SK-5', tonight(true));
  assert.equal((await judgeRelease(releaseLlm({ source_kind: 'OTHER' }), lookup, ask)).decision, 'RELEASE');
});
