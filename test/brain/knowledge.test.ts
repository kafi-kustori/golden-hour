import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selectKnowledge } from '../../src/brain/knowledge';
import type { KnowledgeItem } from '../../src/shared/brain-api';

const LONG_BODY = 'hours '.repeat(1000);

const ITEMS: KnowledgeItem[] = [
  {
    id: 'CITY-N',
    issuer: 'CITY',
    kind: 'NOTICE',
    title: 'City banking hours notice',
    body: 'Banks close on holidays.',
  },
  {
    id: 'BCB-N',
    issuer: 'BCB',
    kind: 'NOTICE',
    title: 'Branch notice',
    body: 'Short notice about hours and holiday.',
  },
  {
    id: 'BCB-D',
    issuer: 'BCB',
    kind: 'DOCUMENT',
    title: 'Loan guide',
    body: 'Rules for a loan and the mobile app.',
  },
  {
    id: 'FOREIGN',
    issuer: 'FC-02',
    kind: 'NOTICE',
    title: 'Loan hours holiday',
    body: 'Foreign rule that matches every word but must be dropped.',
  },
  {
    id: 'BCB-LONG',
    issuer: 'BCB',
    kind: 'DOCUMENT',
    title: 'Long document',
    body: LONG_BODY,
  },
];

test('selectKnowledge drops foreign issuers, puts a bank notice first and cuts bodies to 3000 chars', () => {
  const selected = selectKnowledge('What are the loan hours on a holiday?', 'BCB', ITEMS);

  assert.equal(selected.some((item) => item.id === 'FOREIGN'), false);
  assert.equal(selected.length <= 5, true);
  assert.equal(selected[0].id, 'BCB-N');
  const longItem = selected.find((item) => item.id === 'BCB-LONG');
  assert.equal(longItem?.body.length, 3000);
  assert.equal(selected.some((item) => item.id === 'BCB-D'), true);
});

test('selectKnowledge matches a Bangla question through the topic table', () => {
  const selected = selectKnowledge('লোন নেওয়ার নিয়ম কী?', 'BCB', ITEMS);
  assert.equal(selected.some((item) => item.id === 'BCB-D'), true);
  assert.equal(selected.some((item) => item.id === 'FOREIGN'), false);
});

test('notices about other things do not push the document with the answer out', () => {
  const notices: KnowledgeItem[] = Array.from({ length: 6 }, (_, index) => ({
    id: `N-${index}`, issuer: 'BCB', kind: 'NOTICE', title: 'Parking', body: 'The garage is being painted.',
  }));
  const selected = selectKnowledge('How do I get a loan?', 'BCB', [...notices, ...ITEMS]);
  assert.equal(selected[0].id, 'BCB-D');
});
