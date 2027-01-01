import { pdf } from 'pdf-to-img';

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
