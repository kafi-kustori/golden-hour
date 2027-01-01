import { readFileSync } from 'node:fs';
import pg from 'pg';
import type { Pool, QueryResult, QueryResultRow } from 'pg';

export type Db = Pool;

/** Anything that can run a query: the pool or a checked-out transaction client. */
export interface Queryable {
  query<R extends QueryResultRow = any>(text: string, values?: unknown[]): Promise<QueryResult<R>>;
}

function isLocalHost(url: string): boolean {
  try {
    const host = new URL(url).hostname;
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

export function createDb(url: string): Db {
  return new pg.Pool({
    connectionString: url,
    max: 10,
    ...(isLocalHost(url) ? {} : { ssl: { rejectUnauthorized: false } }),
  });
}

export async function migrate(db: Db): Promise<void> {
  const sql = readFileSync(new URL('../../db/schema.sql', import.meta.url), 'utf8');
  await db.query(sql);
}
