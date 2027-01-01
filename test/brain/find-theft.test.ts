import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findTheft } from '../../src/brain/find-theft';
import type { MessageEvent, Understanding } from '../../src/shared/types';
import { FakeLookup, loadTransfer, makeTransfer } from './fakes';

const NOW = '2027-01-01T23:10:00+06:00';

function message(customerAccounts: string[]): MessageEvent {
  return {
    run_id: 'R-1',
    n: 1,
    kind: 'MESSAGE',
    at: NOW,
    id: 'MSG-1',
    bank: 'BCB',
    customer: { id: 'C-1', name: 'Test Caller', accounts: customerAccounts },
    text: 'amar account theke 100000 taka chole gese',
    transfer_ref: null,
    attachments: [],
  };
}

function understanding(overrides: Partial<Understanding>): Understanding {
  return {
    intent: 'THEFT_REPORT',
    language: 'banglish',
    amount: 100000,
    transfer_refs: ['TX-1'],
    account_ids: [],
    time_hint: null,
    about_own_account: true,
    story: 'Caller says money left the account.',
    tries_to_instruct_system: false,
    confidence: 0.9,
    ...overrides,
  };
}

test('amount mismatch uses the bank record and explains the difference', async () => {
  const lookup = new FakeLookup();
  lookup.addTransfer(makeTransfer({
    ref: 'TX-1',
    at: '2027-01-01T23:01:00+06:00',
    amount: 85000,
    from_account: 'BC-1',
    to_account: 'BC-2',
  }));

  const result = await findTheft(
    lookup,
    message(['BC-1']),
    understanding({ amount: 100000, transfer_refs: ['TX-1'] }),
    { refs: [], amount: null },
    NOW,
  );

  assert.equal(result.transfers.length, 1);
  assert.equal(result.transfers[0].ref, 'TX-1');
  assert.equal(result.transfers[0].amount, 85000);
  assert.equal(result.unsure.some((note) => note.includes('100000') && note.includes('85000')), true);
  assert.equal(result.unsure.some((note) => note.includes('recorded amount was used')), true);
});

test('without a reference, equal candidates tonight return none with an explanation', async () => {
  const lookup = new FakeLookup();
  lookup.addTransfer(makeTransfer({
    ref: 'TX-10',
    at: '2027-01-01T21:10:00+06:00',
    amount: 85000,
    from_account: 'BC-1',
    to_account: 'BC-2',
  }));
  lookup.addTransfer(makeTransfer({
    ref: 'TX-11',
    at: '2027-01-01T22:10:00+06:00',
    amount: 85000,
    from_account: 'BC-1',
    to_account: 'BC-3',
  }));

  const result = await findTheft(
    lookup,
    message(['BC-1']),
    understanding({ amount: 85000, transfer_refs: [] }),
    { refs: [], amount: null },
    NOW,
  );

  assert.equal(result.transfers.length, 0);
  assert.equal(result.unsure.some((note) => note.includes('Several outgoing transfers')), true);
});

test('without a reference, an exact match wins over a near match', async () => {
  const lookup = new FakeLookup();
  lookup.addTransfer(makeTransfer({
    ref: 'TX-10',
    at: '2027-01-01T21:10:00+06:00',
    amount: 85000,
    from_account: 'BC-1',
    to_account: 'BC-2',
  }));
  lookup.addTransfer(makeTransfer({
    ref: 'TX-11',
    at: '2027-01-01T22:10:00+06:00',
    amount: 84000,
    from_account: 'BC-1',
    to_account: 'BC-3',
  }));

  const result = await findTheft(
    lookup,
    message(['BC-1']),
    understanding({ amount: 85000, transfer_refs: [] }),
    { refs: [], amount: null },
    NOW,
  );

  assert.equal(result.transfers.length, 1);
  assert.equal(result.transfers[0].ref, 'TX-10');
  assert.equal((await loadTransfer(lookup, 'TX-10')).amount, 85000);
});

test('a mistyped id falls back to the amount', async () => {
  const lookup = new FakeLookup();
  lookup.addTransfer(makeTransfer({
    ref: 'TX-7', at: '2027-01-01T23:01:00+06:00', amount: 100000, from_account: 'BC-1', to_account: 'BC-9',
  }));
  const result = await findTheft(
    lookup, message(['BC-1']), understanding({ transfer_refs: ['TX-404'] }), { refs: [], amount: null }, NOW,
  );
  assert.deepEqual(result.transfers.map((transfer) => transfer.ref), ['TX-7']);
});

test('a theft taken in several payments is found when they add up to the amount', async () => {
  const lookup = new FakeLookup();
  for (const [ref, amount] of [['TX-1', 60000], ['TX-2', 40000], ['TX-3', 95000]] as const) {
    lookup.addTransfer(makeTransfer({
      ref, at: '2027-01-01T23:01:00+06:00', amount, from_account: 'BC-1', to_account: 'BC-9',
    }));
  }
  const result = await findTheft(
    lookup, message(['BC-1']), understanding({ transfer_refs: [] }), { refs: [], amount: null }, NOW,
  );
  assert.deepEqual(result.transfers.map((transfer) => transfer.ref).sort(), ['TX-1', 'TX-2']);
});

function emptiedAccount(): FakeLookup {
  const lookup = new FakeLookup();
  for (const [ref, at, amount, to] of [
    ['TX-0', '2026-12-01T10:00:00+06:00', 15000, 'BC-7'],
    ['TX-1', '2027-01-01T23:01:00+06:00', 20000, 'BC-9'],
    ['TX-2', '2027-01-01T23:02:00+06:00', 22000, 'BC-8'],
    ['TX-3', '2027-01-01T23:03:00+06:00', 15000, 'BC-7'],
    ['TX-4', '2027-01-01T23:04:00+06:00', 300, 'BC-6'],
  ] as const) {
    lookup.addTransfer(makeTransfer({ ref, at, amount, from_account: 'BC-1', to_account: to }));
  }
  return lookup;
}

test('a caller who names one payment of several gets the others found, without everyday payments', async () => {
  const noAmount = await findTheft(
    emptiedAccount(), message(['BC-1']), understanding({ amount: null, transfer_refs: ['TX-1'] }), { refs: [], amount: null }, NOW,
  );
  assert.deepEqual(noAmount.transfers.map((transfer) => transfer.ref), ['TX-1']);
  const others = noAmount.unsure.filter((note) => note.startsWith('Other payments'));
  assert.equal(others.length, 1);
  assert.match(others[0], /TX-2 \(22000 Tk\)/);
  assert.doesNotMatch(others[0], /TX-3|TX-4/);

  const fullAmount = await findTheft(
    emptiedAccount(), message(['BC-1']), understanding({ amount: 42000, transfer_refs: ['TX-1'] }), { refs: [], amount: null }, NOW,
  );
  assert.deepEqual(fullAmount.transfers.map((transfer) => transfer.ref), ['TX-1', 'TX-2']);

  const oneAmount = await findTheft(
    emptiedAccount(), message(['BC-1']), understanding({ amount: 20000, transfer_refs: ['TX-1'] }), { refs: [], amount: null }, NOW,
  );
  assert.deepEqual(oneAmount.transfers.map((transfer) => transfer.ref), ['TX-1']);
});

test('without an amount, a payment that repeats the named one belongs to the theft', async () => {
  const lookup = emptiedAccount();
  for (const [ref, amount, to] of [['TX-5', 9000, 'BC-9'], ['TX-6', 20000, 'BC-5']] as const) {
    lookup.addTransfer(makeTransfer({ ref, at: '2027-01-01T23:05:00+06:00', amount, from_account: 'BC-1', to_account: to }));
  }
  const result = await findTheft(
    lookup, message(['BC-1']), understanding({ amount: null, transfer_refs: ['TX-1'] }), { refs: [], amount: null }, NOW,
  );
  assert.deepEqual(result.transfers.map((transfer) => transfer.ref), ['TX-1', 'TX-5', 'TX-6']);
  assert.equal(result.unsure.some((note) => note.startsWith('Other payments') && note.includes('TX-2')), true);
});

test('transfers that fit equally well are offered as candidates, and only then', async () => {
  const search = async (amounts: number[], claimed: number) => {
    const lookup = new FakeLookup();
    amounts.forEach((amount, index) => lookup.addTransfer(makeTransfer({
      ref: `TX-${index + 1}`, at: `2027-01-01T2${index}:00:00+06:00`, amount, from_account: 'BC-1', to_account: `BC-${index + 2}`,
    })));
    const result = await findTheft(
      lookup, message(['BC-1']), understanding({ amount: claimed, transfer_refs: ['TX-404'] }), { refs: [], amount: null }, NOW,
    );
    return [result.transfers, result.candidates].map((list) => list.map((transfer) => transfer.ref).sort());
  };
  assert.deepEqual(await search([50000, 50000, 700], 50000), [[], ['TX-1', 'TX-2']]);
  assert.deepEqual(await search([49000, 51000, 700], 50000), [[], ['TX-1', 'TX-2']]);
  assert.deepEqual(await search([30000, 20000, 20000], 50000), [[], ['TX-1', 'TX-2', 'TX-3']]);
  assert.deepEqual(await search([50000, 700], 50000), [['TX-1'], []]);
  assert.deepEqual(await search([700, 900], 50000), [[], []]);
});
