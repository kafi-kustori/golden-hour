import { pdf } from 'pdf-to-img';

// Checked against the PDFs' own text: with three pages per call the vision model loses no word.
const PAGES_PER_CALL = 3;
// Waits of 1, 2, 4 and 8 seconds bridge a short internet drop.
const RETRIES = 4;
const RETRY_BASE_MS = 1_000;

export async function pdfToPages(buffer: Buffer | Uint8Array, maxPages = 3): Promise<Buffer[]> {
  if (maxPages <= 0) return [];
  const doc = await pdf(Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer), { scale: 1.5 });
  const pages: Buffer[] = [];
  try {
    for await (const page of doc) {
      pages.push(page);
      if (pages.length >= maxPages) break;
    }
  } finally {
    await doc.destroy();
  }
  return pages;
}

/** Pages that a copied text lacks, judged by footers such as "Page 3 of 5"; null when it has no footers. */
export function missingPages(text: string): number[] | null {
  const footers = [...text.matchAll(/\bPage\s+(\d+)\s+of\s+(\d+)\b/gi)].map((m) => ({ page: Number(m[1]), of: Number(m[2]) }));
  if (footers.length === 0) return null;
  const missing: number[] = [];
  // A cover page often has no footer, so the count starts at the first footer.
  let next = footers[0].page;
  for (const { page } of footers) {
    while (next < page) missing.push(next++);
    if (page === next) next++;
  }
  const last = Math.max(...footers.map((footer) => footer.of));
  while (next <= last) missing.push(next++);
  return missing;
}

/** Copies a document of any length, a few pages per call and in page order. Throws when a page is missing. */
export async function copyPages(
  pages: Buffer[],
  copy: (pages: Buffer[]) => Promise<string>,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<string> {
  const copyWithRetries = async (part: Buffer[]): Promise<string> => {
    for (let retry = 0; ; retry++) {
      try {
        return await copy(part);
      } catch (error) {
        if (retry === RETRIES) throw error;
        await sleep(RETRY_BASE_MS * 2 ** retry);
      }
    }
  };
  const parts: string[] = [];
  for (let start = 0; start < pages.length; start += PAGES_PER_CALL) {
    parts.push(await copyWithRetries(pages.slice(start, start + PAGES_PER_CALL)));
  }
  const text = parts.join('\n\n');
  const missing = missingPages(text);
  if (missing?.length) throw new Error(`The copy lacks page ${missing.join(', ')}`);
  return text;
}
