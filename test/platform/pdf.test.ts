import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { copyPages, missingPages, pdfToPages } from '../../src/platform/pdf';

const noWait = async () => {};

/** Page images are not read here, so each fake page only carries its number. */
function fakePages(count: number): Buffer[] {
  return Array.from({ length: count }, (_, i) => Buffer.from(String(i + 1)));
}

function blankPdf(pageCount: number): Buffer {
  const pages = Array.from({ length: pageCount }, (_, i) => i + 3);
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Count ${pageCount} /Kids [${pages.map((n) => `${n} 0 R`).join(' ')}] >>`,
    ...pages.map(() => '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 30 30] >>'),
  ];
  let file = '%PDF-1.4\n';
  const offsets = objects.map((object, i) => {
    const offset = file.length;
    file += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return `${String(offset).padStart(10, '0')} 00000 n \n`;
  });
  const xref = file.length;
  file += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.join('')}`;
  file += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(file, 'latin1');
}

test('renders three pages unless more are asked for', async () => {
  const file = blankPdf(5);
  assert.equal((await pdfToPages(file)).length, 3);
  assert.equal((await pdfToPages(file, Infinity)).length, 5);
});

test('page footers show which pages a copy lacks', () => {
  assert.deepEqual(missingPages('cover\nPage 2 of 5\ntext\nPage 3 of 5'), [4, 5]);
  assert.deepEqual(missingPages('Page 1 of 3\ntext\nPage 3 of 3'), [2]);
  assert.deepEqual(missingPages('cover\nPage 2 of 3\ntext\nPage 3 of 3'), []);
  assert.equal(missingPages('a notice without footers'), null);
});

test('copies a long document a few pages per call, in page order', async () => {
  const calls: string[] = [];
  const text = await copyPages(fakePages(10), async (pages) => {
    calls.push(pages.join(','));
    return pages.map((page) => `text ${page}\nPage ${page} of 10`).join('\n');
  }, noWait);
  assert.deepEqual(calls, ['1,2,3', '4,5,6', '7,8,9', '10']);
  assert.deepEqual(text.match(/(?<=text )\d+/g), fakePages(10).map(String));
});

test('refuses a copy that does not reach the last page', async () => {
  const withoutLast = async (pages: Buffer[]) => pages
    .map((page) => (String(page) === '5' ? 'text' : `text\nPage ${page} of 5`)).join('\n');
  await assert.rejects(copyPages(fakePages(5), withoutLast, noWait), /page 5/i);
});

test('repeats a failed call up to four times', async () => {
  const waits: number[] = [];
  let failures = 4;
  const unstable = async () => {
    if (failures-- > 0) throw new TypeError('fetch failed');
    return 'text';
  };
  assert.equal(await copyPages(fakePages(1), unstable, async (ms) => { waits.push(ms); }), 'text');
  assert.deepEqual(waits, [1_000, 2_000, 4_000, 8_000]);
  failures = 5;
  await assert.rejects(copyPages(fakePages(1), unstable, noWait), /fetch failed/);
});

test('every document in the library is there to its last page', () => {
  const library = JSON.parse(readFileSync(new URL('../../data/library.json', import.meta.url), 'utf8')) as
    Array<{ id: string; body: string }>;
  const incomplete = library.filter(({ body }) => body.trim() === '' || missingPages(body)?.length);
  assert.deepEqual(incomplete.map(({ id }) => id), []);
});
