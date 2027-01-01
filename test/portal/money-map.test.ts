import assert from 'node:assert/strict';
import test from 'node:test';
import { buildGraph } from '../../web/src/MoneyMap.tsx';
import type { Freeze, Transfer } from '../../web/src/types.ts';
import { freezeTone, isActiveFreeze } from '../../web/src/ui.tsx';

function makeTransfer(hop: number, fromNode: number, toNode: number, overrides: Partial<Transfer> = {}): Transfer {
  return {
    ref: `TX-${hop}${fromNode}${toNode}`,
    at: '2027-01-01T17:00:00.000Z',
    amount: 50000,
    stolenPart: 50000,
    hop,
    fromAccount: `DW-100${fromNode}`,
    toAccount: `DW-100${toNode}`,
    fromBank: 'DOEL',
    toBank: 'DOEL',
    fromNode,
    toNode,
    ...overrides,
  };
}

function makeFreeze(status: string): Freeze {
  return {
    freezeId: `FZ-${status}`,
    caseId: 'case-1',
    accountId: 'DW-1002',
    bank: 'DOEL',
    amount: 40000,
    kind: 'TEMPORARY',
    status,
    basis: 'DW-C11',
    evidence: [],
    expiresAt: null,
    updatedAt: '2027-01-01T17:10:00.000Z',
  };
}

function columnsByAccount(transfers: Transfer[]): Record<string, number> {
  return Object.fromEntries(buildGraph(transfers, []).nodes.map((node) => [node.account, node.column]));
}

test('a lapsed freeze holds no money, so the map does not show it as frozen', () => {
  for (const status of ['LAPSED', 'lapsed', 'RELEASED']) {
    assert.equal(isActiveFreeze(status), false, status);
    assert.equal(freezeTone(status), 'muted', status);
  }
  for (const status of ['STARTING', 'ACTIVE', 'UNDER_REVIEW']) assert.equal(isActiveFreeze(status), true, status);

  const graph = buildGraph([makeTransfer(1, 1, 2)], [makeFreeze('LAPSED'), makeFreeze('ACTIVE')]);
  assert.equal(graph.nodes.find((node) => node.account === 'DW-1002')?.frozen, 40000);
  assert.equal(graph.otherFreezes.length, 0);
});

test('money that returns to an account leaves every box in the column where it was first reached', () => {
  const trail = [makeTransfer(1, 1, 2), makeTransfer(2, 2, 3)];
  const expected = { 'DW-1001': 0, 'DW-1002': 1, 'DW-1003': 2 };
  assert.deepEqual(columnsByAccount(trail), expected);

  // Back one step, back to the start, and round again.
  const loop = [...trail, makeTransfer(3, 3, 2), makeTransfer(4, 3, 1), makeTransfer(5, 1, 2)];
  assert.deepEqual(columnsByAccount(loop), expected);
  assert.equal(buildGraph(loop, []).width, buildGraph(trail, []).width);
});

test('an account reached early keeps its column when a longer path reaches it again', () => {
  const columns = columnsByAccount([
    makeTransfer(1, 1, 2),
    makeTransfer(1, 1, 3),
    makeTransfer(2, 3, 4),
    makeTransfer(3, 4, 2),
  ]);
  assert.deepEqual(columns, { 'DW-1001': 0, 'DW-1002': 1, 'DW-1003': 1, 'DW-1004': 2 });
});

test('the node number, not the masked id, decides which ends are the same account', () => {
  const masked = { fromAccount: 'DW-**90', toAccount: 'DW-**90' };
  const graph = buildGraph(
    [
      makeTransfer(1, 1, 2, { fromAccount: 'BC-**29', fromBank: 'BCB', toAccount: 'DW-**90' }),
      makeTransfer(2, 2, 3, masked),
      makeTransfer(3, 3, 2, masked),
    ],
    [],
  );
  assert.deepEqual(
    graph.nodes.map((node) => [node.account, node.column]),
    [
      ['BC-**29', 0],
      ['DW-**90', 1],
      ['DW-**90', 2],
    ],
  );
  assert.equal(graph.edges[1].to, graph.edges[2].from);
  assert.equal(graph.edges[0].to, graph.edges[2].to);
});

test('each cash out stays a box of its own', () => {
  const cash = { toAccount: 'CASH', toBank: 'CASH' };
  const graph = buildGraph(
    [makeTransfer(1, 1, 2), makeTransfer(2, 2, 3, { ...cash, ref: 'TX-8' }), makeTransfer(2, 2, 3, { ...cash, ref: 'TX-9' })],
    [],
  );
  assert.equal(graph.nodes.filter((node) => node.cashOut).length, 2);
});
