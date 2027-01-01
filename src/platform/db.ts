import { readFileSync } from 'node:fs';
import pg from 'pg';
import type { Pool, QueryResult, QueryResultRow } from 'pg';
import { log as defaultLog, type Logger } from './log';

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

export function createDb(url: string, log: Logger = defaultLog): Db {
  const pool = new pg.Pool({
    connectionString: url,
    max: 10,
    // 10 s is ample for a TLS sign-in far away, and none of our queries needs 15 s. Past that the
    // database is not answering, and a failed query is tried again while a hanging one never is.
    connectionTimeoutMillis: 10_000,
    query_timeout: 15_000,
    keepAlive: true,
    ...(isLocalHost(url) ? {} : { ssl: { rejectUnauthorized: false } }),
  });
  // An 'error' event that nobody listens to ends the process; the pool replaces the connection itself.
  pool.on('error', (error) => log.error('idle database connection lost', { error }));
  // The pool listens only to idle connections. One lost in use fails its query, which reports it.
  pool.on('connect', (client) => client.on('error', () => {}));
  return pool;
}

export async function migrate(db: Db): Promise<void> {
  const sql = readFileSync(new URL('../../db/schema.sql', import.meta.url), 'utf8');
  await db.query(sql);
}
