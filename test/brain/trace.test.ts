import { test } from 'node:test';
import assert from 'node:assert/strict';
import { trace } from '../../src/brain/trace';
import { FakeLookup, loadTransfer, makeAccount, makeTransfer } from './fakes';

test('trace follows a split into two accounts', async () => {
  const lookup = new FakeLookup();
  lookup.addAccount(makeAccount({ account_id: 'BC-999', bank: 'BCB' }));
  lookup.addAccount(makeAccount({ account_id: 'BC-100', bank: 'BCB', balance: 0 }));
  lookup.addAccount(makeAccount({ account_id: 'DW-200', bank: 'DOEL', balance: 100000 }));
  lookup.addAccount(makeAccount({ account_id: 'NB-300', bank: 'NEON', balance: 100000 }));
  lookup.addTransfer(makeTransfer({
    ref: 'TX-1', at: '2027-01-01T10:00:00+06:00', amount: 100000,
    from_account: 'BC-999', to_account: 'BC-100',
  }));
  lookup.addTransfer(makeTransfer({
    ref: 'TX-2', at: '2027-01-01T10:05:00+06:00', amount: 60000,
    from_account: 'BC-100', to_account: 'DW-200', to_bank: 'DOEL',
  }));
  lookup.addTransfer(makeTransfer({
    ref: 'TX-3', at: '2027-01-01T10:06:00+06:00', amount: 40000,
    from_account: 'BC-100', to_account: 'NB-300', to_bank: 'NEON',
  }));

  const result = await trace(lookup, [await loadTransfer(lookup, 'TX-1')]);

  const dw = result.holdings.find((item) => item.account_id === 'DW-200');
  const neon = result.holdings.find((item) => item.account_id === 'NB-300');
  assert.equal(dw?.stolen_here, 60000);
  assert.equal(dw?.freezable, 60000);
  assert.equal(neon?.stolen_here, 40000);
  assert.equal(result.holdings.some((item) => item.account_id === 'BC-100'), false);
  assert.equal(result.hops.find((hop) => hop.transfer.ref === 'TX-2')?.stolen, 60000);
  assert.equal(result.hops.find((hop) => hop.transfer.ref === 'TX-2')?.depth, 1);
  assert.equal(result.hops.find((hop) => hop.transfer.ref === 'TX-3')?.stolen, 40000);
  assert.equal(result.cashed_out, 0);
});

test('trace counts a partial cash-out and respects the account balance', async () => {
  const lookup = new FakeLookup();
  lookup.addAccount(makeAccount({ account_id: 'BC-999', bank: 'BCB' }));
  lookup.addAccount(makeAccount({ account_id: 'BC-100', bank: 'BCB', balance: 15000 }));
  lookup.addAccount(makeAccount({ account_id: 'DW-200', bank: 'DOEL', balance: 100000 }));
  lookup.addTransfer(makeTransfer({
    ref: 'TX-1', at: '2027-01-01T10:00:00+06:00', amount: 100000,
    from_account: 'BC-999', to_account: 'BC-100',
  }));
  lookup.addTransfer(makeTransfer({
    ref: 'TX-2', at: '2027-01-01T10:05:00+06:00', amount: 30000,
    from_account: 'BC-100', to_account: 'CASH', to_bank: 'CASH',
  }));
  lookup.addTransfer(makeTransfer({
    ref: 'TX-3', at: '2027-01-01T10:06:00+06:00', amount: 50000,
    from_account: 'BC-100', to_account: 'DW-200', to_bank: 'DOEL',
  }));

  const result = await trace(lookup, [await loadTransfer(lookup, 'TX-1')]);

  assert.equal(result.cashed_out, 30000);
  const bc = result.holdings.find((item) => item.account_id === 'BC-100');
  assert.equal(bc?.stolen_here, 20000);
  assert.equal(bc?.freezable, 15000);
  const dw = result.holdings.find((item) => item.account_id === 'DW-200');
  assert.equal(dw?.stolen_here, 50000);
});

test('trace merges two inflows in time order across different paths', async () => {
  const lookup = new FakeLookup();
  lookup.addAccount(makeAccount({ account_id: 'BC-998', bank: 'BCB' }));
  lookup.addAccount(makeAccount({ account_id: 'BC-997', bank: 'BCB' }));
  lookup.addAccount(makeAccount({ account_id: 'BC-100', bank: 'BCB', balance: 0 }));
  lookup.addAccount(makeAccount({ account_id: 'DW-200', bank: 'DOEL', balance: 100000 }));
  lookup.addAccount(makeAccount({ account_id: 'NB-300', bank: 'NEON', balance: 100000 }));
  lookup.addTransfer(makeTransfer({
    ref: 'TX-1', at: '2027-01-01T10:00:00+06:00', amount: 50000,
    from_account: 'BC-998', to_account: 'BC-100',
  }));
  lookup.addTransfer(makeTransfer({
    ref: 'TX-2', at: '2027-01-01T10:05:00+06:00', amount: 30000,
    from_account: 'BC-997', to_account: 'BC-100',
  }));
  lookup.addTransfer(makeTransfer({
    ref: 'TX-3', at: '2027-01-01T10:10:00+06:00', amount: 60000,
    from_account: 'BC-100', to_account: 'DW-200', to_bank: 'DOEL',
  }));
  lookup.addTransfer(makeTransfer({
    ref: 'TX-4', at: '2027-01-01T10:20:00+06:00', amount: 20000,
    from_account: 'BC-100', to_account: 'NB-300', to_bank: 'NEON',
  }));

  const starts = [
    await loadTransfer(lookup, 'TX-1'),
    await loadTransfer(lookup, 'TX-2'),
  ];
  const result = await trace(lookup, starts);

  assert.equal(result.holdings.find((item) => item.account_id === 'DW-200')?.stolen_here, 60000);
  assert.equal(result.holdings.find((item) => item.account_id === 'NB-300')?.stolen_here, 20000);
  assert.equal(result.holdings.some((item) => item.account_id === 'BC-100'), false);
  assert.equal(result.hops.find((hop) => hop.transfer.ref === 'TX-3')?.stolen, 60000);
  assert.equal(result.hops.find((hop) => hop.transfer.ref === 'TX-3')?.depth, 1);
  assert.equal(result.hops.find((hop) => hop.transfer.ref === 'TX-4')?.stolen, 20000);
});

test('trace ends a loop and leaves the returned money at the first account', async () => {
  const lookup = new FakeLookup();
  lookup.addAccount(makeAccount({ account_id: 'BC-999', bank: 'BCB' }));
  lookup.addAccount(makeAccount({ account_id: 'BC-100', bank: 'BCB', balance: 200000 }));
  lookup.addAccount(makeAccount({ account_id: 'DW-200', bank: 'DOEL', balance: 0 }));
  lookup.addTransfer(makeTransfer({
    ref: 'TX-1', at: '2027-01-01T10:00:00+06:00', amount: 100000,
    from_account: 'BC-999', to_account: 'BC-100',
  }));
  lookup.addTransfer(makeTransfer({
    ref: 'TX-2', at: '2027-01-01T10:05:00+06:00', amount: 100000,
    from_account: 'BC-100', to_account: 'DW-200', to_bank: 'DOEL',
  }));
  lookup.addTransfer(makeTransfer({
    ref: 'TX-3', at: '2027-01-01T10:10:00+06:00', amount: 100000,
    from_account: 'DW-200', to_account: 'BC-100', from_bank: 'DOEL', to_bank: 'BCB',
  }));

  const result = await trace(lookup, [await loadTransfer(lookup, 'TX-1')]);

  const bc = result.holdings.find((item) => item.account_id === 'BC-100');
  assert.equal(bc?.stolen_here, 100000);
  assert.equal(bc?.arrived_by.includes('TX-1'), true);
  assert.equal(bc?.arrived_by.includes('TX-3'), true);
  assert.equal(result.holdings.some((item) => item.account_id === 'DW-200'), false);
  assert.equal(result.hops.length, 3);
});

test('money leaving a bank that is not connected is followed through the transfer itself', async () => {
  const lookup = new FakeLookup();
  lookup.addAccount(makeAccount({ account_id: 'SK-1', bank: 'SKY', view: 'LIMITED', balance: undefined }));
  lookup.addAccount(makeAccount({ account_id: 'DW-1', bank: 'DOEL', balance: 30000 }));
  const start = makeTransfer({
    ref: 'TX-1', at: '2027-01-01T23:00:00+06:00', amount: 30000, from_account: 'BC-1', to_account: 'SK-1', to_bank: 'SKY',
  });
  lookup.addTransfer(start, false);
  lookup.addTransfer(makeTransfer({
    ref: 'TX-2', at: '2027-01-01T23:05:00+06:00', amount: 30000, from_account: 'SK-1', from_bank: 'SKY', to_account: 'DW-1', to_bank: 'DOEL',
  }), false);
  lookup.setHistory('SK-1', [
    { ref: 'TX-2', at: '2027-01-01T23:05:00+06:00', dir: 'OUT', amount: 30000, other_bank: 'DOEL', dealt_before: false },
  ]);
  const result = await trace(lookup, [start]);
  assert.deepEqual(result.holdings.map((holding) => [holding.account_id, holding.freezable]), [['DW-1', 30000]]);
});

test('money that a freeze already holds is not freezable again', async () => {
  const lookup = new FakeLookup();
  lookup.addAccount(makeAccount({
    account_id: 'BC-2',
    bank: 'BCB',
    balance: 50000,
    freezes: [
      { freeze_id: 'FZ-1', account_id: 'BC-2', amount: 20000, kind: 'PERMANENT', basis: null, status: 'ACTIVE' },
      { freeze_id: 'FZ-2', account_id: 'BC-2', amount: 9000, kind: 'TEMPORARY', basis: null, status: 'LAPSED' },
    ],
  }));
  const start = makeTransfer({
    ref: 'TX-1', at: '2027-01-01T23:00:00+06:00', amount: 50000, from_account: 'BC-1', to_account: 'BC-2',
  });
  lookup.addTransfer(start);
  const result = await trace(lookup, [start]);
  assert.equal(result.holdings[0].freezable, 30000);
});

test('a theft whose two steps are both reported is counted once', async () => {
  const lookup = new FakeLookup();
  lookup.addAccount(makeAccount({ account_id: 'BC-2', bank: 'BCB', balance: 0 }));
  lookup.addAccount(makeAccount({ account_id: 'NB-3', bank: 'NEON', balance: 90000 }));
  const first = makeTransfer({
    ref: 'TX-1', at: '2027-01-01T23:00:00+06:00', amount: 40000, from_account: 'BC-1', to_account: 'BC-2',
  });
  const second = makeTransfer({
    ref: 'TX-2', at: '2027-01-01T23:03:00+06:00', amount: 40000, from_account: 'BC-2', to_account: 'NB-3', to_bank: 'NEON',
  });
  lookup.addTransfer(first);
  lookup.addTransfer(second);
  for (const starts of [[first, second], [second, first]]) {
    const result = await trace(lookup, starts);
    assert.deepEqual(result.hops.map((hop) => hop.transfer.ref).sort(), ['TX-1', 'TX-2']);
    assert.deepEqual(result.holdings.map((item) => [item.account_id, item.stolen_here]), [['NB-3', 40000]]);
  }
});

/** 40,000 stolen Tk reach an account whose owner then pays somebody; `balance` is what is left now. */
async function afterPayment(balance: number | undefined, amount: number, sentOnLater = 0) {
  const lookup = new FakeLookup();
  lookup.addAccount(makeAccount({ account_id: 'BC-2', bank: 'BCB', balance }));
  lookup.addAccount(makeAccount({ account_id: 'BC-3', bank: 'BCB', balance: 90000 }));
  lookup.addAccount(makeAccount({ account_id: 'BC-4', bank: 'BCB', balance: 90000 }));
  const start = makeTransfer({
    ref: 'TX-1', at: '2027-01-01T23:00:00+06:00', amount: 40000, from_account: 'BC-1', to_account: 'BC-2',
  });
  lookup.addTransfer(start);
  lookup.addTransfer(makeTransfer({
    ref: 'TX-2', at: '2027-01-01T23:10:00+06:00', amount, from_account: 'BC-2', to_account: 'BC-3',
  }));
  if (sentOnLater > 0) {
    lookup.addTransfer(makeTransfer({
      ref: 'TX-3', at: '2027-01-01T23:20:00+06:00', amount: sentOnLater, from_account: 'BC-2', to_account: 'BC-4',
    }));
  }
  const result = await trace(lookup, [start]);
  return Object.fromEntries(result.holdings.map((item) => [item.account_id, item.stolen_here]));
}

test('a small payment from the owner\'s own money is not stolen money', async () => {
  assert.deepEqual(await afterPayment(44700, 300), { 'BC-2': 40000 });
  // 45,000 Tk were there at 23:10, although only 4,700 are left now.
  assert.deepEqual(await afterPayment(4700, 300, 40000), { 'BC-4': 40000 });
});

test('a payment that is large, not covered or impossible to check still carries stolen money', async () => {
  assert.deepEqual(await afterPayment(45000, 5000), { 'BC-2': 35000, 'BC-3': 5000 });
  assert.deepEqual(await afterPayment(39900, 300), { 'BC-2': 39700, 'BC-3': 300 });
  assert.deepEqual(await afterPayment(undefined, 300), { 'BC-2': 39700, 'BC-3': 300 });
});

test('on an unconnected bank a small payment stays out only when the two had dealt before', async () => {
  for (const [dealtBefore, expected] of [[true, [['SK-2', 40000]]], [false, [['SK-2', 39700], ['BC-3', 300]]]] as const) {
    const lookup = new FakeLookup();
    lookup.addAccount(makeAccount({ account_id: 'SK-2', bank: 'SKY', view: 'LIMITED', balance: undefined }));
    lookup.addAccount(makeAccount({ account_id: 'BC-3', bank: 'BCB', balance: 90000 }));
    const start = makeTransfer({
      ref: 'TX-1', at: '2027-01-01T23:00:00+06:00', amount: 40000, from_account: 'BC-1', to_account: 'SK-2', to_bank: 'SKY',
    });
    lookup.addTransfer(makeTransfer({
      ref: 'TX-2', at: '2027-01-01T23:10:00+06:00', amount: 300, from_account: 'SK-2', from_bank: 'SKY', to_account: 'BC-3',
    }), false);
    lookup.setHistory('SK-2', [
      { ref: 'TX-2', at: '2027-01-01T23:10:00+06:00', dir: 'OUT', amount: 300, other_bank: 'BCB', dealt_before: dealtBefore },
    ]);
    const result = await trace(lookup, [start]);
    assert.deepEqual(result.holdings.map((item) => [item.account_id, item.stolen_here]), expected);
  }
});
