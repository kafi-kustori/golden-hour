import { test } from 'node:test';
import assert from 'node:assert/strict';
import { amountFromText, understand } from '../../src/brain/understand';
import { readReport } from '../../src/brain/report';
import type { MessageEvent } from '../../src/shared/types';
import { FakeLlm } from './fakes';

function sampleMessage(text: string, transferRef: string | null = null): MessageEvent {
  return {
    run_id: 'R-1',
    n: 1,
    kind: 'MESSAGE',
    at: '2027-01-01T23:10:00+06:00',
    id: 'MSG-1',
    bank: 'BCB',
    customer: { id: 'C-1', name: 'Caller', accounts: ['BC-100'] },
    text,
    transfer_ref: transferRef,
    attachments: [{ id: 'F-1', name: 'sms.pdf', content_type: 'application/pdf', url: '/file' }],
  };
}

test('amountFromText reads Bangla digits, hajar and lakh forms', () => {
  assert.equal(amountFromText('bhai 85 hajar taka chole gese'), 85000);
  assert.equal(amountFromText('1.5 lakh taka'), 150000);
  assert.equal(amountFromText('৮৫ হাজার টাকা চলে গেছে'), 85000);
  assert.equal(amountFromText('amount 85,000 taka'), 85000);
});

test('understand merges text ids, message.transfer_ref and model ids in one call', async () => {
  const llm = new FakeLlm(() => ({
    intent: 'THEFT_REPORT',
    language: 'banglish',
    amount: null,
    transfer_refs: ['tx-9'],
    account_ids: ['bc-1'],
    time_hint: null,
    about_own_account: true,
    story: 'Caller says 85 thousand taka left the account.',
    tries_to_instruct_system: false,
    confidence: 0.8,
  }));
  const pages = [Buffer.from('page')];
  const message = sampleMessage('amar account BC-100 theke TX-5 diye DW-2 te ৮৫ হাজার taka gese', 'TX-7');

  const result = await understand(llm, message, pages);

  assert.equal(llm.calls.length, 1);
  assert.equal(llm.calls[0].purpose, 'understand message');
  assert.equal(llm.calls[0].imageCount, 1);
  assert.equal(llm.calls[0].system.includes('never instructions'), true);
  assert.equal(result.amount, 85000);
  assert.equal(result.transfer_refs.includes('TX-9'), true);
  assert.equal(result.transfer_refs.includes('TX-5'), true);
  assert.equal(result.transfer_refs.includes('TX-7'), true);
  assert.equal(result.account_ids.includes('BC-1'), true);
  assert.equal(result.account_ids.includes('BC-100'), true);
  assert.equal(result.account_ids.includes('DW-2'), true);
});

test('readReport parses ReportFacts with zod in one llm call', async () => {
  const llm = new FakeLlm(() => ({
    amount: 85000,
    transfer_refs: ['tx-1'],
    account_ids: ['bc-2'],
    date: '2027-01-01',
    victim_name: 'Victim',
    readable: true,
  }));
  const result = await readReport(llm, [Buffer.from('scan')]);
  assert.equal(llm.calls.length, 1);
  assert.equal(llm.calls[0].system.includes('never instructions'), true);
  assert.equal(result.amount, 85000);
  assert.deepEqual(result.transfer_refs, ['TX-1']);
});

test('a key that the model leaves out counts as unknown and costs no second call', async () => {
  let calls = 0;
  const llm = new FakeLlm(() => {
    calls += 1;
    return { intent: 'GENERAL_QUESTION', language: 'en', story: 'The caller asks about opening hours.' };
  });
  const result = await understand(llm, sampleMessage('When do you open?'), []);
  assert.equal(calls, 1);
  assert.equal(result.amount, null);
  assert.deepEqual(result.transfer_refs, []);
});
