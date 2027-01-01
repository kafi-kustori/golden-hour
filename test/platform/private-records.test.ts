import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Queryable } from '../../src/platform/db';
import { beginAction, finishAction } from '../../src/platform/repo/actions';
import { createCase, saveCaseMessage, updateCase } from '../../src/platform/repo/cases';
import { cleanEvent, markFailed } from '../../src/platform/repo/events';
import { addStep } from '../../src/platform/repo/steps';

class FakeDb {
  calls: Array<{ sql: string; params: unknown[] }> = [];

  async query(sql: string, params: unknown[] = []) {
    this.calls.push({ sql, params });
    return { rows: [{ id: 'row-1', message_id: 'MSG-1' }], rowCount: 1 };
  }

  get saved(): string {
    return JSON.stringify(this.calls.flatMap((call) => call.params));
  }

  get lastParams(): unknown[] {
    return this.calls.at(-1)!.params;
  }
}

const PHONE = '01712345678';
const MASKED = '01XXX-220871';

function assertNoPhones(saved: string): void {
  for (const fragment of [PHONE, '1712345678', MASKED, '220871']) {
    assert.equal(saved.includes(fragment), false, fragment);
  }
}

test('saveCaseMessage cleans message text, customer and payload before saving', async () => {
  const db = new FakeDb();
  const message = {
    run_id: 'R-1',
    n: 1,
    kind: 'MESSAGE' as const,
    at: '2027-01-01T23:00:00+06:00',
    id: 'MSG-909',
    bank: 'BCB' as const,
    customer: { id: PHONE, name: `Rahima ${PHONE}`, accounts: ['BC-1029'] },
    text: `call ${PHONE} or ${MASKED}`,
    transfer_ref: null,
    attachments: [],
  };
  await saveCaseMessage(db as unknown as Queryable, 'run-1', message);
  assertNoPhones(db.saved);
  assert.ok(db.saved.includes('BC-1029'));
  assert.ok(db.saved.includes('MSG-909'));
});

test('createCase cleans text and state while keeping ids and amounts', async () => {
  const db = new FakeDb();
  await createCase(db as unknown as Queryable, 'run-1', {
    summary: `call ${PHONE}`,
    customer_name: `Rahima ${MASKED}`,
    customer_id: 'C-204',
    claimed_amount: 85000,
    stolen_amount: 16247,
    unsure: [`maybe ${PHONE}`],
    state: { note: `reach +8801712345678`, account_id: 'DW-123490' },
  });
  assertNoPhones(db.saved);
  assert.ok(db.saved.includes('C-204'));
  assert.ok(db.saved.includes('85000'));
  assert.ok(db.saved.includes('16247'));
  assert.ok(db.saved.includes('DW-123490'));
});

test('updateCase cleans the patch and keeps closed_at as a Date', async () => {
  const db = new FakeDb();
  const closedAt = new Date('2027-01-31T12:00:00.000Z');
  await updateCase(db as unknown as Queryable, 'case-1', {
    summary: `owner ${PHONE}`,
    closed_at: closedAt,
    state: { caller: `call ${MASKED}`, amount: 85000 },
  });
  assertNoPhones(db.saved);
  assert.ok(db.lastParams.some((param) => param === closedAt));
  assert.equal(db.lastParams.find((param) => param instanceof Date), closedAt);
  assert.ok(db.saved.includes('85000'));
});

test('addStep cleans title, detail and data before saving', async () => {
  const db = new FakeDb();
  await addStep(db as unknown as Queryable, 'case-1', {
    kind: 'UNDERSTAND',
    title: `caller ${PHONE}`,
    detail: `number ${MASKED}`,
    result: 'OK',
    bank: 'BCB',
    documents: ['BC-M04'],
    evidence: ['TRACE'],
    data: { phone: PHONE, account_id: 'BC-1029' },
  });
  assertNoPhones(db.saved);
  assert.ok(db.saved.includes('BC-M04'));
  assert.ok(db.saved.includes('BC-1029'));
});

test('beginAction cleans the request but not the purpose', async () => {
  const db = new FakeDb();
  await beginAction(db as unknown as Queryable, 'case-1', 'freeze:DW-123490', {
    type: 'REQUEST_FREEZE',
    account_id: 'DW-123490',
    amount: 50000,
    basis: PHONE,
    evidence: [`note ${MASKED}`],
  });
  assertNoPhones(db.saved);
  assert.ok(db.lastParams.includes('freeze:DW-123490'));
  assert.ok(db.saved.includes('DW-123490'));
  assert.ok(db.saved.includes('50000'));
});

test('finishAction cleans the result before saving', async () => {
  const db = new FakeDb();
  await finishAction(db as unknown as Queryable, 'action-1', 'DONE', {
    note: `frozen on ${PHONE}`,
    amount: 50000,
    account_id: 'DW-123490',
  });
  assertNoPhones(db.saved);
  assert.ok(db.saved.includes('DW-123490'));
  assert.ok(db.saved.includes('50000'));
});

test('markFailed cleans its error text before cutting it to 2000 characters', async () => {
  const db = new FakeDb();
  const error = `${'y'.repeat(1990)}${PHONE}`;
  await markFailed(db as unknown as Queryable, 'run-1', 3, error);
  const saved = db.lastParams[2] as string;
  assert.ok(saved.length <= 2000);
  assertNoPhones(saved);
  assertNoPhones(db.saved);
});

test('cleanEvent removes numbers from text, customer and nested fields but keeps token', async () => {
  const event = {
    run_id: 'R-1',
    n: 1,
    kind: 'MESSAGE',
    at: '2027-01-01T23:00:00+06:00',
    id: 'MSG-909',
    bank: 'BCB',
    text: `call ${PHONE} or +880 1712-345678`,
    customer: { id: PHONE, name: `Rahima ${MASKED}`, accounts: ['BC-1029'] },
    nested: { list: [{ note: PHONE }] },
    [PHONE]: 'key phone',
    token: MASKED,
  };
  const clean = cleanEvent(event as unknown as Parameters<typeof cleanEvent>[0]) as unknown as Record<string, any>;
  const saved = JSON.stringify(clean);
  assertNoPhones(saved.replace(JSON.stringify(clean.token), ''));
  assert.equal(clean.token, MASKED);
  assert.equal(clean.customer.accounts[0], 'BC-1029');
  assert.equal(clean.id, 'MSG-909');
  assert.equal(clean['[phone removed]'], 'key phone');
  assert.equal(clean.customer.name, 'Rahima [phone removed]');
  assert.equal(clean.nested.list[0].note, '[phone removed]');
});
