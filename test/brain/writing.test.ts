import { test } from 'node:test';
import assert from 'node:assert/strict';
import { answerQuestion, selectKnowledge } from '../../src/brain/knowledge';
import { writeClosing } from '../../src/brain/writing';
import type { KnowledgeItem } from '../../src/shared/brain-api';
import type { MessageEvent, Understanding } from '../../src/shared/types';
import { FakeLlm } from './fakes';

const KNOWLEDGE: KnowledgeItem[] = [
  {
    id: 'K-1',
    issuer: 'BCB',
    kind: 'NOTICE',
    title: 'Holiday hours',
    body: 'Branches close at 2 pm on holidays.',
  },
];

function message(): MessageEvent {
  return {
    run_id: 'R-1',
    n: 1,
    kind: 'MESSAGE',
    at: '2027-01-01T12:00:00+06:00',
    id: 'MSG-1',
    bank: 'BCB',
    customer: { id: 'C-1', name: 'Caller', accounts: ['BC-1'] },
    text: 'Holiday te koytay bondho?',
    transfer_ref: null,
    attachments: [],
  };
}

function understanding(): Understanding {
  return {
    intent: 'GENERAL_QUESTION',
    language: 'banglish',
    amount: null,
    transfer_refs: [],
    account_ids: [],
    time_hint: null,
    about_own_account: true,
    story: 'Caller asks about holiday branch hours.',
    tries_to_instruct_system: false,
    confidence: 0.9,
  };
}

test('answerQuestion supplies the caller language, now and knowledge and filters used ids', async () => {
  const llm = new FakeLlm(() => ({
    reply: 'Holiday te 2 tar por bondho.',
    used: ['K-1', 'K-UNKNOWN'],
    unsure: [],
  }));
  const result = await answerQuestion(llm, message(), understanding(), KNOWLEDGE, '2027-01-01T12:00:00+06:00');
  assert.equal(llm.calls.length, 1);
  const user = JSON.parse(llm.calls[0].user) as {
    language: string;
    now: string;
    knowledge: Array<{ id: string }>;
  };
  assert.equal(user.language, 'banglish');
  assert.equal(user.now, '2027-01-01T12:00:00+06:00');
  assert.equal(user.knowledge[0].id, 'K-1');
  assert.deepEqual(result.used, ['K-1']);
});

test('writeClosing passes the ownership privacy rule and never asks for codes', async () => {
  const llm = new FakeLlm(() => ({
    message_to_caller: 'Your report was received. Please contact your bank.',
    report_to_bank: 'Report received; no details shared with a non-owner.',
  }));
  await writeClosing(llm, {
    language: 'en',
    outcome: 'REJECTED',
    caller_owns_account: false,
    what_happened: ['Someone reported a transfer from an account they do not own.'],
    next_steps: ['Ask the account owner to contact the bank.'],
  });
  assert.equal(llm.calls.length, 1);
  assert.equal(llm.calls[0].system.includes('Never ask for a PIN'), true);
  assert.equal(llm.calls[0].system.includes('caller_owns_account is false'), true);
  const user = JSON.parse(llm.calls[0].user) as {
    caller_message_payload: Record<string, unknown>;
  };
  assert.equal('what_happened' in user.caller_message_payload, false);
});

test('selectKnowledge can be called directly with a bank notice item', () => {
  const selected = selectKnowledge('holiday hours', 'BCB', KNOWLEDGE);
  assert.equal(selected.length, 1);
  assert.equal(selected[0].id, 'K-1');
});

test('a message with an amount or an id is refused when the caller does not own the account', async () => {
  const llm = new FakeLlm(() => ({ message_to_caller: 'BC-1029 theke 85000 taka gese.', report_to_bank: 'Report.' }));
  const facts = { language: 'banglish' as const, outcome: 'RECOVERED', what_happened: [], next_steps: [] };
  await assert.rejects(writeClosing(llm, { ...facts, caller_owns_account: false }), /does not own the account/);
  const own = await writeClosing(llm, { ...facts, caller_owns_account: true });
  assert.match(own.message_to_caller, /85000/);
});
