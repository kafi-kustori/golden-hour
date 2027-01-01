import { test } from 'node:test';
import assert from 'node:assert/strict';
import { takeSecondLook } from '../../src/brain/second-look';
import type { Assessment } from '../../src/shared/types';
import { FakeLlm, FakeLookup, makeAccount } from './fakes';

const ACCOUNT_ID = 'BC-100';
const OWNER_NAME = 'Rahima Begum';

function watchAssessment(score = 2): Assessment {
  return {
    account_id: ACCOUNT_ID,
    score,
    verdict: 'WATCH',
    signals: [
      { name: 'first signal', weight: 1, note: 'one' },
      { name: 'second signal', weight: 1, note: 'two' },
    ],
    unsure: [],
  };
}

function lookupWithHistory(): FakeLookup {
  const lookup = new FakeLookup();
  lookup.addAccount(makeAccount({
    account_id: ACCOUNT_ID,
    bank: 'BCB',
    owner: OWNER_NAME,
    phone: '+8801711111111',
    customer_id: 'CUST-77',
    type: 'PERSONAL',
    opened: '2024-01-01',
    monthly: [{ month: '2027-01', in: 85000, out: 80000, count: 2 }],
  }));
  lookup.setHistory(ACCOUNT_ID, [
    {
      ref: 'TX-1', at: '2027-01-01T23:01:00+06:00', dir: 'IN', amount: 85000,
      other_bank: 'BCB', other: 'BC-999', memo: 'rent',
    },
    {
      ref: 'TX-2', at: '2027-01-01T23:11:00+06:00', dir: 'OUT', amount: 80000,
      other_bank: 'BCB', other: 'BC-888', memo: 'payment',
    },
  ]);
  return lookup;
}

function ask(assessment: Assessment) {
  return { assessment, arrived_by: ['TX-1'], story: 'The caller says the money was rent.' };
}

test('FREEZE and LEAVE accounts get no second look call', async () => {
  const llm = new FakeLlm(() => ({ theft: [], innocence: [] }));
  const lookup = lookupWithHistory();

  for (const verdict of ['FREEZE', 'LEAVE'] as const) {
    const assessment: Assessment = { ...watchAssessment(), verdict };
    const result = await takeSecondLook(llm, lookup, ask(assessment));
    assert.equal(result.assessment, assessment);
    assert.deepEqual(result.arguments, []);
  }
  assert.equal(llm.calls.length, 0);
});

test('an argument citing an unknown row is dropped', async () => {
  const llm = new FakeLlm(() => ({
    theft: [{ reason: 'money came from a stolen card', ids: ['TX-999'], strength: 2 }],
    innocence: [],
  }));
  const assessment = watchAssessment();
  const result = await takeSecondLook(llm, lookupWithHistory(), ask(assessment));

  assert.deepEqual(result.arguments, []);
  assert.equal(result.assessment.score, assessment.score);
  assert.equal(result.assessment.verdict, 'WATCH');
  assert.equal(result.assessment.unsure.length, 1);
  assert.match(result.assessment.unsure[0], /1 argument/);
});

test('arguments without a reason or without rows do not move the score', async () => {
  const llm = new FakeLlm(() => ({
    theft: [{ reason: ' ', ids: ['TX-1'], strength: 2 }, { reason: 'it looks wrong', ids: [], strength: 2 }],
  }));
  const assessment = watchAssessment();
  const result = await takeSecondLook(llm, lookupWithHistory(), ask(assessment));

  assert.deepEqual(result.arguments, []);
  assert.equal(result.assessment.score, assessment.score);
  assert.match(result.assessment.unsure[0], /2 argument/);
});

test('the score moves by at most 2 and strengths are clamped', async () => {
  const llm = new FakeLlm(() => ({
    theft: [
      { reason: 'fast pass on', ids: ['TX-1'], strength: 5 },
      { reason: 'fast pass out', ids: ['TX-2'], strength: 2 },
      { reason: 'third argument ignored', ids: ['TX-1'], strength: 2 },
    ],
    innocence: [],
  }));
  const assessment = watchAssessment();
  const result = await takeSecondLook(llm, lookupWithHistory(), ask(assessment));

  assert.equal(result.assessment.score, assessment.score + 2);
  assert.equal(result.arguments.length, 2);
  const signal = result.assessment.signals.find((item) => item.name === 'second look');
  assert.equal(signal?.weight, 2);
});

test('an innocence argument turns WATCH into LEAVE', async () => {
  const llm = new FakeLlm(() => ({
    theft: [],
    innocence: [{ reason: 'payer is a long-standing landlord', ids: ['TX-1'], strength: 2 }],
  }));
  const result = await takeSecondLook(llm, lookupWithHistory(), ask(watchAssessment(2)));

  assert.equal(result.assessment.score, 0);
  assert.equal(result.assessment.verdict, 'LEAVE');
  assert.equal(result.arguments.length, 1);
  assert.equal(result.arguments[0].side, 'INNOCENCE');
});

test('a theft argument turns WATCH into FREEZE near the threshold', async () => {
  const llm = new FakeLlm(() => ({
    theft: [{ reason: 'money left again within minutes', ids: ['TX-1', 'TX-2'], strength: 2 }],
    innocence: [],
  }));
  const result = await takeSecondLook(llm, lookupWithHistory(), ask(watchAssessment(2)));

  assert.equal(result.assessment.score, 4);
  assert.equal(result.assessment.verdict, 'FREEZE');
  assert.equal(result.arguments[0].side, 'THEFT');
});

test('a failing call keeps the assessment', async () => {
  const llm = new FakeLlm(() => new Error('model unavailable'));
  const assessment = watchAssessment();
  const result = await takeSecondLook(llm, lookupWithHistory(), ask(assessment));

  assert.equal(result.assessment.score, assessment.score);
  assert.equal(result.assessment.verdict, assessment.verdict);
  assert.deepEqual(result.assessment.signals, assessment.signals);
  assert.deepEqual(result.arguments, []);
  assert.equal(
    result.assessment.unsure.includes('The second look did not answer, so the score stands as it was.'),
    true,
  );
  assert.deepEqual(assessment.unsure, []);
});

test('the owner name, phone and customer id are not sent to the model', async () => {
  const llm = new FakeLlm(() => ({ theft: [], innocence: [] }));
  await takeSecondLook(llm, lookupWithHistory(), ask(watchAssessment()));

  assert.equal(llm.calls.length, 1);
  const sent = llm.calls[0].user;
  assert.equal(sent.includes(OWNER_NAME), false);
  assert.equal(sent.includes('+8801711111111'), false);
  assert.equal(sent.includes('CUST-77'), false);
  assert.equal(sent.includes('TX-1'), true);
  assert.equal(sent.includes('TX-2'), true);
});
