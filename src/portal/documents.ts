import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { currentUser, officerBank } from './auth.ts';

export interface LibraryDocument {
  id: string;
  issuer: string;
  title: string;
  effective: string;
  body: string;
}

const LIBRARY_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../data/library.json');

function isLibraryDocument(value: unknown): value is LibraryDocument {
  if (!value || typeof value !== 'object') return false;
  const doc = value as Record<string, unknown>;
  return (
    typeof doc.id === 'string' &&
    typeof doc.issuer === 'string' &&
    typeof doc.title === 'string' &&
    typeof doc.effective === 'string' &&
    typeof doc.body === 'string'
  );
}

/** Reads data/library.json if present; a missing or unreadable file is an empty library. */
export async function loadLibrary(): Promise<LibraryDocument[]> {
  try {
    const raw = await readFile(LIBRARY_PATH, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(isLibraryDocument) : [];
  } catch {
    return [];
  }
}

export async function registerDocuments(portal: FastifyInstance): Promise<void> {
  portal.get('/api/documents', async (req, reply) => {
    const bank = officerBank(currentUser(req), reply);
    if (!bank) return reply;

    const library = await loadLibrary();
    const documents = library
      .filter((doc) => {
        const issuer = doc.issuer.toUpperCase();
        return issuer === 'CITY' || issuer === bank.toUpperCase();
      })
      .sort((a, b) => {
        const ownA = a.issuer.toUpperCase() === bank.toUpperCase() ? 0 : 1;
        const ownB = b.issuer.toUpperCase() === bank.toUpperCase() ? 0 : 1;
        return ownA - ownB || b.effective.localeCompare(a.effective);
      });
    return reply.send(documents);
  });
}
