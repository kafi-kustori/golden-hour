import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { CityEvent, MessageEvent } from '../../src/shared/types';
import { createTestDb } from './test-db';
import { persistEvent } from '../../src/platform/repo/runs';
import { createCase, saveCaseMessage, attachMessageToCase, caseMessages } from '../../src/platform/repo/cases';
import { beginAction, finishAction, getAction, listActions } from '../../src/platform/repo/actions';
import { addStep, listSteps } from '../../src/platform/repo/steps';

const CITY_URL = 'http://city.test';

async function createRun(db: Awaited<ReturnType<typeof createTestDb>>): Promise<string> {
  const event: CityEvent = {
    run_id: 'R-1', n: 1, kind: 'BANK_JOINED', at: '2027-01-01T10:00:00+06:00',
    bank: 'BCB', name: 'Byte City Bank', token: 'token-1',
  };
  const saved = await persistEvent(db, CITY_URL, event);
  return saved.runId;
}

test('persistEvent ignores a repeat of the same event', async () => {
  const db = await createTestDb();
  try {
    const event: CityEvent = {
      run_id: 'R-1', n: 1, kind: 'BANK_JOINED', at: '2027-01-01T10:00:00+06:00',
      bank: 'BCB', name: 'Byte City Bank', token: 'token-1',
    };
    const first = await persistEvent(db, CITY_URL, event);
    const second = await persistEvent(db, CITY_URL, event);
    assert.equal(first.isNew, true);
    assert.equal(first.createdRun, true);
    assert.equal(second.isNew, false);
    assert.equal(second.createdRun, false);
    assert.equal(second.runId, first.runId);
    const rows = await db.query<{ n: number }>('select n from events where run = $1::uuid', [first.runId]);
    assert.equal(rows.rows.length, 1);
  } finally {
    await db.end();
  }
});

test('a message is saved once and attached to its case', async () => {
  const db = await createTestDb();
  try {
    const runId = await createRun(db);
    const message: MessageEvent = {
      run_id: 'R-1', n: 2, kind: 'MESSAGE', at: '2027-01-01T10:01:00+06:00', id: 'MSG-1', bank: 'BCB',
      customer: { id: 'C-1', name: 'Test Caller', accounts: ['BC-1001'] },
      text: 'I lost money', transfer_ref: 'TX-1', attachments: [],
    };
    assert.equal(await saveCaseMessage(db, runId, message), true);
    assert.equal(await saveCaseMessage(db, runId, message), false);

    const kase = await createCase(db, runId, { city_case_id: 'K-1', intent: 'THEFT_REPORT', summary: 'Lost money' });
    await attachMessageToCase(db, runId, 'MSG-1', kase.id);
    const attached = await caseMessages(db, kase.id);
    assert.equal(attached.length, 1);
    assert.equal(attached[0].message_id, 'MSG-1');
    assert.equal(attached[0].case_id, kase.id);
    assert.equal(attached[0].customer_id, 'C-1');
  } finally {
    await db.end();
  }
});

test('actions are unique per purpose and steps keep their order', async () => {
  const db = await createTestDb();
  try {
    const runId = await createRun(db);
    const kase = await createCase(db, runId);
    const request = {
      type: 'REQUEST_FREEZE' as const, account_id: 'BC-1001', amount: 20000, basis: 'DOC-1', evidence: ['TX-1'],
    };
    const first = await beginAction(db, kase.id, 'freeze-main', request);
    const second = await beginAction(db, kase.id, 'freeze-main', request);
    assert.equal(first.status, 'SENDING');
    assert.equal(second.id, first.id);
    assert.deepEqual(second.request, request);

    await finishAction(db, first.id, 'DONE', { status: 'ACCEPTED', freeze_id: 'FZ-1' });
    const finished = await getAction(db, first.id);
    assert.equal(finished?.status, 'DONE');
    assert.deepEqual(finished?.result, { status: 'ACCEPTED', freeze_id: 'FZ-1' });
    assert.equal((await listActions(db, kase.id)).length, 1);

    await addStep(db, kase.id, { kind: 'UNDERSTAND', title: 'Read message', detail: 'The caller reports a loss', bank: 'BCB' });
    await addStep(db, kase.id, { kind: 'TRACE', title: 'Follow transfer', bank: 'BCB', data: { hop: 1 } });
    await addStep(db, kase.id, { kind: 'DECIDE', title: 'Ask for a freeze', evidence: ['TX-1'] });
    const steps = await listSteps(db, kase.id);
    assert.deepEqual(steps.map((step) => step.title), ['Read message', 'Follow transfer', 'Ask for a freeze']);
    assert.deepEqual(steps[1].data, { hop: 1 });
    assert.deepEqual(steps[2].evidence, ['TX-1']);
  } finally {
    await db.end();
  }
});
