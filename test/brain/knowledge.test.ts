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

/** A long rule book: an opening, a list of contents, other topics, and the card charges at the far end. */
function ruleBook(heading: (title: string, number: number) => string): string {
  const topics = ['Parking', 'Seals', 'Uniforms', 'Archives', 'Visitors', 'Keys'];
  return [
    'Byte City Bank. In force from 1 June 2026.',
    [...topics, 'Cards'].map((title, index) => `${index + 1}. ${title} and card fees ............ ${index + 2}`).join('\n'),
    ...topics.flatMap((title, index) => [heading(title, index + 1), 'The officer writes everything in the register. '.repeat(15)]),
    heading('Cards', topics.length + 1),
    '| Item | Charge |\n|---|---:|\n| Debit card | 612 Tk a year |',
  ].join('\n\n');
}

test('the answer at the end of a long document reaches the LLM, together with its first section', () => {
  for (const heading of [
    (title: string) => `## ${title}`,
    (title: string, number: number) => `${number}. ${title}`,
    (title: string, number: number) => `${number}. ${title}\nAll sums are in Taka.`,
  ]) {
    const body = ruleBook(heading);
    assert.equal(body.indexOf('612 Tk') > 3000, true);
    const [picked] = selectKnowledge('Debit card er fee koto?', 'BCB', [
      { id: 'BC-M1', issuer: 'BCB', kind: 'DOCUMENT', title: 'Schedule of charges', body },
    ]);
    assert.match(picked.body, /^Byte City Bank\. In force from 1 June 2026\./);
    assert.match(picked.body, /Cards\n(All sums are in Taka\.\n)?\n\| Item \| Charge \|\n\|---\|---:\|\n\| Debit card \| 612 Tk a year \|/);
    assert.doesNotMatch(picked.body, /\.{4}/);
    assert.equal(picked.body.length <= 3000, true);
  }
});

test('a matching section that is too long by itself is cut and not left out', () => {
  const body = [
    'Byte City Bank.',
    'The officer writes everything in the register. '.repeat(20),
    `Debit card: 612 Tk a year. ${'Each card costs 1,500 Tk. '.repeat(150)}`,
  ].join('\n\n');
  const [picked] = selectKnowledge('Debit card er fee koto?', 'BCB', [
    { id: 'BC-M1', issuer: 'BCB', kind: 'DOCUMENT', title: 'Schedule of charges', body },
  ]);
  assert.match(picked.body, /612 Tk a year/);
  assert.match(picked.body, /(Each|card|costs|1,500|Tk\.) $/);
  assert.equal(picked.body.length <= 3000, true);
});
