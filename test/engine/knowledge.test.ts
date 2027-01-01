import { test } from 'node:test';
import assert from 'node:assert/strict';
import { documentsInForce, type LibraryDocument } from '../../src/platform/engine/knowledge';

function doc(parts: Partial<LibraryDocument> & { id: string }): LibraryDocument {
  return {
    issuer: 'DOEL',
    title: `Notice ${parts.id}`,
    effective: '2026-06-01',
    replaces: null,
    body: `Body of ${parts.id}`,
    ...parts,
  };
}

const TODAY = '2027-01-01';

function sampleLibrary(): LibraryDocument[] {
  return [
    doc({ id: 'KEEP-MINE', issuer: 'DOEL' }),
    doc({ id: 'KEEP-CITY', issuer: 'CITY' }),
    doc({ id: 'OTHER-BANK', issuer: 'NEON' }),
    doc({ id: 'WITHDRAWN', issuer: 'DOEL' }),
    doc({ id: 'OLD-RULE', issuer: 'DOEL', effective: '2026-01-01' }),
    doc({ id: 'NEW-RULE', issuer: 'CITY', effective: '2026-09-01', replaces: 'OLD-RULE' }),
    doc({ id: 'TODAY-RULE', issuer: 'DOEL', effective: TODAY }),
    doc({ id: 'LATER-RULE', issuer: 'DOEL', effective: '2027-03-15' }),
    doc({ id: 'STILL-OLD', issuer: 'DOEL', effective: '2026-02-01' }),
    doc({ id: 'FUTURE-REPLACEMENT', issuer: 'DOEL', effective: '2027-04-01', replaces: 'STILL-OLD' }),
  ];
}

test('documentsInForce keeps only this bank and the city, not withdrawn or replaced', () => {
  const result = documentsInForce(sampleLibrary(), 'DOEL', new Set(['WITHDRAWN']), TODAY);
  assert.deepEqual(result.map((d) => d.id), [
    'KEEP-MINE', 'KEEP-CITY', 'NEW-RULE', 'TODAY-RULE', 'STILL-OLD', 'LATER-RULE', 'FUTURE-REPLACEMENT',
  ]);
});

test('documentsInForce marks later documents and leaves today and later-replaced ones unchanged', () => {
  const result = documentsInForce(sampleLibrary(), 'DOEL', new Set(['WITHDRAWN']), TODAY);
  const byId = new Map(result.map((d) => [d.id, d]));

  const later = byId.get('LATER-RULE');
  assert.ok(later);
  assert.equal(later.body.startsWith('NOT IN FORCE YET'), true);
  assert.equal(later.body.includes('2027-03-15'), true);
  assert.equal(later.body.includes('Body of LATER-RULE'), true);

  const futureReplacement = byId.get('FUTURE-REPLACEMENT');
  assert.ok(futureReplacement);
  assert.equal(futureReplacement.body.startsWith('NOT IN FORCE YET'), true);
  assert.equal(futureReplacement.body.includes('2027-04-01'), true);
  assert.equal(futureReplacement.body.includes('Body of FUTURE-REPLACEMENT'), true);

  for (const id of ['TODAY-RULE', 'STILL-OLD', 'KEEP-MINE']) {
    const kept = byId.get(id);
    assert.ok(kept, id);
    assert.equal(kept.body, `Body of ${id}`, id);
  }
});

test('documentsInForce does not change the input library', () => {
  const library = sampleLibrary();
  const before = JSON.stringify(library);
  const result = documentsInForce(library, 'DOEL', new Set(['WITHDRAWN']), TODAY);
  assert.equal(JSON.stringify(library), before);
  const announced = result.find((d) => d.id === 'LATER-RULE');
  assert.ok(announced);
  assert.notEqual(announced, library.find((d) => d.id === 'LATER-RULE'));
});
