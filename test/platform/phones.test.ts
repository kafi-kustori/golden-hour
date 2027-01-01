import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PHONE_PATTERN, withoutPhones } from '../../src/shared/phones';

const PHONES = [
  '01712345678',
  '+8801712345678',
  '8801712345678',
  '008801712345678',
  '+880 1712-345678',
  '+880-1712-345678',
  '+88 01712 345678',
  '01712-345678',
  '01712 345 678',
  '017 1234 5678',
  '01712 - 345678',
  '01712\u2013345678',
  '০১৭১২৩৪৫৬৭৮',
  '০১৭১২-৩৪৫৬৭৮',
  '+৮৮০ ১৭১২-৩৪৫৬৭৮',
  '01XXX-220871',
  '01XXX220871',
  '01xxx-220871',
  '+8801XXX-220871',
  '০১XXX-২২০৮৭১',
];

const SAFE = [
  'TX-7043816',
  'BC-1029',
  'DW-0300',
  'DW-123490',
  'MSG-909',
  'C-204',
  'K-1',
  '16247',
  '85000',
  '1,20,000',
  '৳ 1,20,000',
  '৮৫০০০',
  '2027-01-31',
  '2027-01-31 1500000',
  '31-01-2027',
  '01/03/2027',
  '01-03-2027 12:30',
  '10:15',
  '2027-01-01T23:10:00+06:00',
  '/v1/runs/R-1/files/F-3',
  '1767225600000',
];

test('PHONE_PATTERN compiles as a JavaScript regular expression', () => {
  assert.doesNotThrow(() => new RegExp(PHONE_PATTERN, 'g'));
});

test('removes every phone number shape completely', () => {
  for (const phone of PHONES) {
    assert.equal(withoutPhones(phone), '[phone removed]', phone);
    assert.equal(withoutPhones(`call ${phone} now`), 'call [phone removed] now', phone);
  }
});

test('leaves ids, amounts, dates and paths exactly as they are', () => {
  for (const text of SAFE) {
    assert.equal(withoutPhones(text), text, text);
  }
});

test('leaves the document ids and policy bases in data/ unchanged', () => {
  const library = JSON.parse(readFileSync(new URL('../../data/library.json', import.meta.url), 'utf8'));
  for (const entry of library) {
    assert.equal(withoutPhones(entry.id), entry.id, entry.id);
  }
  const policies = JSON.parse(readFileSync(new URL('../../data/policies.json', import.meta.url), 'utf8'));
  for (const policy of policies) {
    assert.equal(withoutPhones(policy.basis), policy.basis, policy.basis);
  }
});

test('an id that starts with 01 is not joined with the date or amount after it', () => {
  for (const text of ['TX-0143816 2027-01-01 5000', 'TX-0143816 - 5000 taka', 'DW-0172 1500000 taka']) {
    assert.equal(withoutPhones(text), text);
  }
  assert.equal(withoutPhones('DW-0172 01712345678'), 'DW-0172 [phone removed]');
  assert.equal(withoutPhones('Mob-01712345678'), 'Mob-[phone removed]');
});

test('does not match a phone glued to a digit on either side', () => {
  assert.equal(withoutPhones('101712345678'), '101712345678');
  assert.equal(withoutPhones('017123456789'), '017123456789');
  assert.equal(withoutPhones('৯০১৭১২৩৪৫৬৭৮'), '৯০১৭১২৩৪৫৬৭৮');
  assert.equal(withoutPhones('০১৭১২৩৪৫৬৭৮৯'), '০১৭১২৩৪৫৬৭৮৯');
});

test('removes a number glued to letters and several numbers in one string', () => {
  assert.equal(withoutPhones('number01712345678te'), 'number[phone removed]te');
  assert.equal(
    withoutPhones('A 01712345678 B +8801712345678 C'),
    'A [phone removed] B [phone removed] C',
  );
});

test('returns a deep copy and leaves the input unchanged', () => {
  const input = {
    note: 'call 01712345678',
    nested: { list: ['+880 1712-345678', 85000, true, null] },
  };
  const copy = withoutPhones(input);
  assert.notEqual(copy, input);
  assert.notEqual(copy.nested, input.nested);
  assert.notEqual(copy.nested.list, input.nested.list);
  assert.equal(input.note, 'call 01712345678');
  assert.equal(input.nested.list[0], '+880 1712-345678');
  assert.deepEqual(copy, {
    note: 'call [phone removed]',
    nested: { list: ['[phone removed]', 85000, true, null] },
  });
  assert.equal(withoutPhones(undefined), undefined);
});

test('cleans object keys as well as values', () => {
  const copy = withoutPhones({ '01712345678': '01XXX-220871' });
  assert.deepEqual(copy, { '[phone removed]': '[phone removed]' });
});

test('keeps Date and Buffer values, and Uint8Array, as the same objects', () => {
  const date = new Date('2027-01-31T00:00:00.000Z');
  const buffer = Buffer.from('01712345678');
  const bytes = new Uint8Array([1, 2, 3]);
  const copy = withoutPhones({ date, buffer, bytes });
  assert.equal(copy.date, date);
  assert.equal(copy.buffer, buffer);
  assert.equal(copy.bytes, bytes);
});

test('uses the replacement text that the caller gives', () => {
  assert.equal(withoutPhones('01712345678', 'X'), 'X');
  assert.equal(withoutPhones('a +880 1712-345678 b', '$&'), 'a $& b');
});

test('keeps a string that is exactly a UUID unchanged', () => {
  const id = '01712345-678a-4abc-8def-0123456789ab';
  assert.equal(withoutPhones(id), id);
  assert.deepEqual(withoutPhones({ id }), { id });
});
