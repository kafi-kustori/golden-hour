import { test } from 'node:test';
import assert from 'node:assert/strict';
import { judgeClaim } from '../../src/brain/judge-claim';
import type { MonthTotal, Understanding } from '../../src/shared/types';
import { FakeLookup, loadPolicies, loadTransfer, makeAccount, makeTransfer, ordinaryFor } from './fakes';

const NOW = '2027-01-01T23:10:00+06:00';

function steadyMonths(): MonthTotal[] {
  return ['2026-08', '2026-09', '2026-10', '2026-11', '2026-12'].map((month) => ({
    month,
    in: 100000,
    out: 90000,
    count: 12,
  })).concat([{ month: '2027-01', in: 100000, out: 90000, count: 12 }]);
}

function understanding(overrides: Partial<Understanding>): Understanding {
  return {
    intent: 'THEFT_REPORT',
    language: 'en',
    amount: null,
    transfer_refs: [],
    account_ids: [],
    time_hint: null,
    about_own_account: true,
    story: 'The caller reports money was taken.',
    tries_to_instruct_system: false,
    confidence: 0.9,
    ...overrides,
  };
}

test('a quarrel about goods is not a credible theft claim', async () => {
  const policies = loadPolicies();
  const lookup = new FakeLookup();
  lookup.addAccount(makeAccount({
    account_id: 'BC-1',
    bank: 'BCB',
    type: 'PERSONAL',
    opened: '2020-01-01',
    balance: 10000,
  }));
  lookup.addAccount(makeAccount({
    account_id: 'BC-2',
    bank: 'BCB',
    type: 'BUSINESS',
    opened: '2019-01-01',
    monthly: steadyMonths(),
    balance: 50000,
  }));
  lookup.addTransfer(makeTransfer({
    ref: 'TX-1',
    at: '2027-01-01T23:00:00+06:00',
    amount: 10000,
    from_account: 'BC-1',
    to_account: 'BC-2',
  }));

  const transfer = await loadTransfer(lookup, 'TX-1');
  const claim = understanding({
    intent: 'DISPUTE',
    amount: 10000,
    transfer_refs: ['TX-1'],
    story: 'Caller paid for goods and then quarrelled about delivery.',
  });
  const result = await judgeClaim(
    lookup,
    [transfer],
    claim,
    'I bought a product; it was damaged and we had a quarrel.',
    ordinaryFor(policies),
    NOW,
  );

  assert.equal(result.credible, false);
  assert.equal(result.signals.some((signal) => signal.name.includes('quarrel')), true);
  assert.equal(result.signals.some((signal) => signal.weight > 0), false);
});

test('a fast-moving unusual first payment from an unknown payer is a credible theft claim', async () => {
  const policies = loadPolicies();
  const lookup = new FakeLookup();
  lookup.addAccount(makeAccount({
    account_id: 'BC-1',
    bank: 'BCB',
    type: 'PERSONAL',
    opened: '2020-01-01',
    balance: 200000,
  }));
  lookup.addAccount(makeAccount({
    account_id: 'BC-3',
    bank: 'BCB',
    type: 'STUDENT',
    opened: '2026-12-01',
    balance: 1000,
  }));
  lookup.addAccount(makeAccount({
    account_id: 'BC-4',
    bank: 'BCB',
    opened: '2024-01-01',
    balance: 0,
  }));
  lookup.addTransfer(makeTransfer({
    ref: 'TX-1',
    at: '2027-01-01T23:00:00+06:00',
    amount: 85000,
    from_account: 'BC-1',
    to_account: 'BC-3',
  }));
  lookup.addTransfer(makeTransfer({
    ref: 'TX-2',
    at: '2027-01-01T23:08:00+06:00',
    amount: 80000,
    from_account: 'BC-3',
    to_account: 'BC-4',
  }));

  const transfer = await loadTransfer(lookup, 'TX-1');
  const claim = understanding({
    intent: 'THEFT_REPORT',
    amount: 85000,
    transfer_refs: ['TX-1'],
    story: 'The caller was tricked into sending money to a stranger.',
  });
  const result = await judgeClaim(
    lookup,
    [transfer],
    claim,
    'A man called pretending to be from the bank and told me to send the money.',
    ordinaryFor(policies),
    NOW,
  );

  assert.equal(result.credible, true);
  assert.equal(result.signals.some((signal) => signal.name.includes('passes money on fast')), true);
});

test('a first payment of an ordinary amount stays credible, even when the victim asks for a refund', async () => {
  const lookup = new FakeLookup();
  lookup.addAccount(makeAccount({ account_id: 'BC-1', bank: 'BCB' }));
  lookup.addAccount(makeAccount({ account_id: 'BC-9', bank: 'BCB', type: 'STUDENT' }));
  lookup.addTransfer(makeTransfer({
    ref: 'TX-1',
    at: '2027-01-01T23:00:00+06:00',
    amount: 10000,
    from_account: 'BC-1',
    to_account: 'BC-9',
  }));
  const judgement = await judgeClaim(
    lookup,
    [await loadTransfer(lookup, 'TX-1')],
    understanding({ story: 'Money left without permission; the caller wants a refund and files a complaint.' }),
    'taka ferot chai, ami kono order kori nai',
    ordinaryFor(loadPolicies()),
    NOW,
  );
  assert.equal(judgement.credible, true);
});

/** One thief took the money in two payments, three minutes apart. */
function takeTwice(lookup: FakeLookup, thief: string, bank: 'BCB' | 'SKY' = 'BCB'): void {
  for (const [ref, at] of [['TX-1', '23:00'], ['TX-2', '23:03']] as const) {
    lookup.addTransfer(makeTransfer({
      ref, at: `2027-01-01T${at}:00+06:00`, amount: 20000, from_account: 'BC-1', to_account: thief, to_bank: bank,
    }));
  }
}

async function judgeBoth(lookup: FakeLookup) {
  return judgeClaim(
    lookup,
    [await loadTransfer(lookup, 'TX-1'), await loadTransfer(lookup, 'TX-2')],
    understanding({}),
    null,
    ordinaryFor(loadPolicies()),
    NOW,
  );
}

test('a theft taken in two payments does not look like paying somebody known', async () => {
  const lookup = new FakeLookup();
  lookup.addAccount(makeAccount({ account_id: 'BC-1', bank: 'BCB' }));
  lookup.addAccount(makeAccount({ account_id: 'BC-9', bank: 'BCB' }));
  takeTwice(lookup, 'BC-9');
  const result = await judgeBoth(lookup);
  assert.equal(result.credible, true);
  assert.equal(result.signals.some((signal) => signal.name === 'sender paid this receiver before'), false);
});

test('the second stolen payment to an unconnected bank is not an earlier dealing', async () => {
  const lookup = new FakeLookup();
  lookup.addAccount(makeAccount({ account_id: 'SK-9', bank: 'SKY', view: 'LIMITED', balance: undefined }));
  lookup.addAccount(makeAccount({ account_id: 'BC-1', bank: 'BCB' }));
  takeTwice(lookup, 'SK-9', 'SKY');
  lookup.setHistory('SK-9', [
    { ref: 'TX-1', at: '2027-01-01T23:00:00+06:00', dir: 'IN', amount: 20000, other_bank: 'BCB', dealt_before: false },
    { ref: 'TX-2', at: '2027-01-01T23:03:00+06:00', dir: 'IN', amount: 20000, other_bank: 'BCB', dealt_before: true },
  ]);
  const result = await judgeBoth(lookup);
  assert.equal(result.credible, true);
  assert.equal(result.signals.some((signal) => signal.name === 'sender paid this receiver before'), false);
});

test('one earlier payment counts once, however many payments are reported', async () => {
  const lookup = new FakeLookup();
  lookup.addAccount(makeAccount({ account_id: 'BC-1', bank: 'BCB' }));
  lookup.addAccount(makeAccount({ account_id: 'BC-9', bank: 'BCB' }));
  lookup.addTransfer(makeTransfer({
    ref: 'TX-0', at: '2026-12-01T10:00:00+06:00', amount: 500, from_account: 'BC-1', to_account: 'BC-9',
  }));
  takeTwice(lookup, 'BC-9');
  const result = await judgeBoth(lookup);
  const before = result.signals.find((signal) => signal.name === 'sender paid this receiver before');
  assert.match(before?.note ?? '', / 1 time/);
});

test('an old idle shop account does not become an established shop through the stolen payments', async () => {
  const lookup = new FakeLookup();
  lookup.addAccount(makeAccount({ account_id: 'BC-1', bank: 'BCB' }));
  lookup.addAccount(makeAccount({ account_id: 'BC-9', bank: 'BCB', type: 'BUSINESS', opened: '2022-01-01' }));
  takeTwice(lookup, 'BC-9');
  const result = await judgeBoth(lookup);
  assert.equal(result.credible, true);
  assert.equal(result.signals.some((signal) => signal.name.includes('established')), false);
});

test('a quarrel over a large first purchase is not accepted as theft', async () => {
  const lookup = new FakeLookup();
  lookup.addAccount(makeAccount({ account_id: 'BC-1', bank: 'BCB', type: 'SALARY' }));
  lookup.addAccount(makeAccount({ account_id: 'BC-2', bank: 'BCB' }));
  lookup.addTransfer(makeTransfer({
    ref: 'TX-1', at: '2027-01-01T20:00:00+06:00', amount: 60000, from_account: 'BC-1', to_account: 'BC-2',
  }));
  const result = await judgeClaim(
    lookup,
    [await loadTransfer(lookup, 'TX-1')],
    understanding({ intent: 'DISPUTE', story: 'The caller bought a phone and is unhappy with its condition.' }),
    null,
    ordinaryFor(loadPolicies()),
    NOW,
  );
  assert.equal(result.credible, false);
});
