import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isSameMatter, mentionsName, soundOf, understandByCode, type Matter } from '../../src/platform/engine/intake';
import type { MessageEvent } from '../../src/shared/types';

function message(text: string, transferRef: string | null = null): MessageEvent {
  return {
    run_id: 'RUN-77',
    n: 3,
    kind: 'MESSAGE',
    at: '2027-01-01T09:00:00+06:00',
    id: 'M-77',
    bank: 'DOEL',
    customer: { id: 'CUS-77', name: 'Test Person', accounts: ['DW-7701'] },
    text,
    transfer_ref: transferRef,
    attachments: [],
  };
}

function matter(parts: Partial<Matter> = {}): Matter {
  return { refs: [], amount: null, customers: [], texts: [], ...parts };
}

const TAHMINA = { id: 'CUS-A', name: 'Tahmina Chowdhury' };
const RAFIQ = { id: 'CUS-B', name: 'Rafiqul Islam' };

test('isSameMatter compares refs, customer, amount and named relatives in both orders', () => {
  const cases: Array<{ name: string; mine: Matter; other: Matter; expected: boolean }> = [
    {
      name: 'same payment ref wins even when amounts differ',
      mine: matter({ refs: ['TX-901'], amount: 40000, customers: [TAHMINA] }),
      other: matter({ refs: ['TX-901'], amount: 95000, customers: [RAFIQ] }),
      expected: true,
    },
    {
      name: 'different payment refs keep cases apart with same customer and amount',
      mine: matter({ refs: ['TX-902'], amount: 40000, customers: [TAHMINA] }),
      other: matter({ refs: ['TX-903'], amount: 40000, customers: [TAHMINA] }),
      expected: false,
    },
    {
      name: 'same customer and amount within ten percent',
      mine: matter({ amount: 50000, customers: [TAHMINA] }),
      other: matter({ amount: 54000, customers: [TAHMINA] }),
      expected: true,
    },
    {
      name: 'same customer and clearly different amount',
      mine: matter({ amount: 50000, customers: [TAHMINA] }),
      other: matter({ amount: 80000, customers: [TAHMINA] }),
      expected: false,
    },
    {
      name: 'relative naming the other customer with the same amount',
      mine: matter({ amount: 32000, customers: [TAHMINA], texts: ['amar bon Rafiqul Islam ke 32000 taka diyechi'] }),
      other: matter({ amount: 32000, customers: [RAFIQ], texts: ['amar taka 32000 hariye gese'] }),
      expected: true,
    },
    {
      name: 'same amount but no name in common',
      mine: matter({ amount: 32000, customers: [TAHMINA], texts: ['amar taka 32000 hariye gese'] }),
      other: matter({ amount: 32000, customers: [RAFIQ], texts: ['amar taka 32000 hariye gese'] }),
      expected: false,
    },
  ];
  for (const { name, mine, other, expected } of cases) {
    assert.equal(isSameMatter(mine, other), expected, name);
    assert.equal(isSameMatter(other, mine), expected, `${name} reversed`);
  }
});

test('soundOf gives one sound for spelling variants and Bangla script', () => {
  const same: Array<[string, string]> = [
    ['Rahima', 'Rohima'],
    ['Karim', 'Korim'],
    ['Farid', 'Phorid'],
    ['Rahima', 'রহিমা'],
    ['Karim', 'করিম'],
  ];
  for (const [a, b] of same) assert.equal(soundOf(a), soundOf(b), `${a} = ${b}`);
  assert.notEqual(soundOf('Karim'), soundOf('Farid'));
  assert.notEqual(soundOf('Rahima'), soundOf('Rafiqul'));
});

test('mentionsName matches across spellings and scripts but not common words or short names', () => {
  const cases: Array<[string, string, boolean]> = [
    ['amar bon Rohima ke taka diyechi', 'Rahima', true],
    ['আমার বোন রহিমা টাকা নিয়েছে', 'Rahima', true],
    ['amar bon Rohima taka niyeche', 'রহিমা', true],
    ['Md Mohammad Mst', 'Md Mohammad Mst', false],
    ['Md Rahman called today', 'Md Karim', false],
    ['Rana came today', 'Rina', false],
    ['rina came today', 'Rina', true],
    ['hello there friend', 'Rahima', false],
  ];
  for (const [text, name, expected] of cases) assert.equal(mentionsName(text, name), expected, `${text} / ${name}`);
});

test('understandByCode reads intent and language in English, Banglish and Bangla', () => {
  const cases: Array<{ name: string; text: string; ref?: string | null; intent: string; language: string; amount: number | null }> = [
    { name: 'theft in English', text: 'My phone was stolen on the bus', intent: 'THEFT_REPORT', language: 'banglish', amount: null },
    { name: 'theft in Banglish', text: 'amar 72 hajar taka churi hoyeche', intent: 'THEFT_REPORT', language: 'banglish', amount: 72000 },
    { name: 'theft in Bangla', text: 'আমার টাকা চুরি হয়েছে', intent: 'THEFT_REPORT', language: 'bn', amount: null },
    { name: 'transfer ref alone', text: 'please check this', ref: 'TX-610', intent: 'THEFT_REPORT', language: 'banglish', amount: null },
    { name: 'freeze in English', text: 'please freeze my card now', intent: 'FREEZE_COMPLAINT', language: 'banglish', amount: null },
    { name: 'freeze in Banglish', text: 'amar account atke ache', intent: 'FREEZE_COMPLAINT', language: 'banglish', amount: null },
    { name: 'freeze in Bangla', text: 'আমার অ্যাকাউন্ট ফ্রিজ করুন', intent: 'FREEZE_COMPLAINT', language: 'bn', amount: null },
    { name: 'theft wins over freeze', text: 'my card is frozen and my money was stolen', intent: 'THEFT_REPORT', language: 'banglish', amount: null },
    { name: 'plain question', text: 'What are your branch opening hours?', intent: 'GENERAL_QUESTION', language: 'banglish', amount: null },
  ];
  for (const c of cases) {
    const result = understandByCode(message(c.text, c.ref ?? null));
    assert.equal(result.intent, c.intent, c.name);
    assert.equal(result.language, c.language, c.name);
    assert.equal(result.amount, c.amount, c.name);
    assert.equal(result.confidence, 0.3, c.name);
  }
});

test('understandByCode collects TX ids, account ids and the amount from text and field once', () => {
  const result = understandByCode(message(
    'TX-511 e 45000 taka gese, abar TX-511, TX-512, bc-2201 theke dw-3302 e, BC-2201 abar',
    'TX-511',
  ));
  assert.deepEqual(result.transfer_refs, ['TX-511', 'TX-512']);
  assert.deepEqual(result.account_ids, ['BC-2201', 'DW-3302']);
  assert.equal(result.amount, 45000);
});

test('understandByCode includes a transfer_ref from the field even when the text has none', () => {
  const result = understandByCode(message('hello please check', 'TX-730'));
  assert.deepEqual(result.transfer_refs, ['TX-730']);
  assert.deepEqual(result.account_ids, []);
  assert.equal(result.intent, 'THEFT_REPORT');
});
