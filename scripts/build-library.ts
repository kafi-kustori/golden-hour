// Reads every bank document once and saves it as text in data/library.json, so that answering a
// customer or showing a document needs no PDF at run time. Repeat it when the documents change:
//   npm run library
// A PDF is read again only when its saved copy is missing, outdated or not proven whole by its page
// footers. Delete data/library.json to read all of them again.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { z } from 'zod';
import { CityClient, type CityDocument } from '../src/platform/city';
import { loadConfig } from '../src/platform/config';
import type { Queryable } from '../src/platform/db';
import { createLlm } from '../src/platform/llm';
import { copyPages, missingPages, pdfToPages } from '../src/platform/pdf';

type LibraryEntry = Pick<CityDocument, 'id' | 'issuer' | 'title' | 'effective' | 'replaces'> & { body: string };

const TARGET = new URL('../data/library.json', import.meta.url);
// Each reader makes one call at a time; the LLM client allows six at once.
const READERS = 5;
const COPY_SYSTEM = [
  'You copy a bank document from page images into Markdown.',
  'Copy every word, number, list, table and page footer exactly, in the language of the page. Do not translate, shorten, explain or add anything.',
  'Copy all of one page before any of the next, without a marker of your own between them.',
  'Reply with JSON only: { "body": string }.',
].join('\n');
const copySchema = z.object({ body: z.string().min(1) });

let costUsd = 0;
// Nothing is saved to the database here; the calls are only added up.
const costCounter = {
  query: async (_sql: string, values: unknown[]) => {
    costUsd += Number(values[5]);
    return { rows: [], rowCount: 0 };
  },
} as unknown as Queryable;

const config = loadConfig(process.env);
const city = new CityClient({ baseUrl: config.cityUrl, key: config.cityKey });
const llm = createLlm({ config, db: costCounter, timeoutMs: 90_000 }).forCase(null, 1);

const saved = new Map<string, LibraryEntry>();
if (existsSync(TARGET)) {
  for (const entry of JSON.parse(readFileSync(TARGET, 'utf8')) as LibraryEntry[]) saved.set(entry.id, entry);
}

function savedCopy(document: CityDocument): string | null {
  const entry = saved.get(document.id);
  const current = entry?.title === document.title && entry.effective === document.effective;
  return current && missingPages(entry.body)?.length === 0 ? entry.body : null;
}

async function readPdf(document: CityDocument): Promise<string> {
  if (!document.attachment) throw new Error('has neither text nor a file');
  const pages = await pdfToPages(await city.file(document.attachment.url), Infinity);
  return copyPages(pages, async (images) => {
    const copy = await llm.json({
      purpose: 'copy bank document',
      system: COPY_SYSTEM,
      // No title or page numbers here: the model would write them into the copy, and the footers would prove nothing.
      user: 'Copy these pages.',
      images,
      parse: (value) => copySchema.parse(value),
    });
    return copy.body;
  });
}

const documents = await city.documents(null);
const bodies = new Map<string, string>();
const failures: string[] = [];
const waiting = [...documents];
await Promise.all(Array.from({ length: READERS }, async () => {
  for (let next = waiting.shift(); next; next = waiting.shift()) {
    try {
      bodies.set(next.id, next.body ?? savedCopy(next) ?? await readPdf(next));
    } catch (error) {
      failures.push(`${next.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}));

const library = documents.flatMap(({ id, issuer, title, effective, replaces }) => {
  const body = bodies.get(id);
  // A document that could not be read keeps its earlier entry, so a lost connection never makes the library smaller.
  const entry = body === undefined ? saved.get(id) : { id, issuer, title, effective, replaces, body };
  return entry ? [entry] : [];
});
writeFileSync(TARGET, `${JSON.stringify(library, null, 1)}\n`);
console.log(`${library.length} documents saved to data/library.json; reading the PDFs cost $${costUsd.toFixed(4)}`);
if (failures.length > 0) {
  console.error(`FAILED for ${failures.length} documents, run it again:\n${failures.join('\n')}`);
  process.exitCode = 1;
}
city.stop();
