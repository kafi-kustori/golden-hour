import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import type { QueryResult, QueryResultRow } from 'pg';
import type { Db } from '../../src/platform/db';

interface RawResult<R> {
  rows: R[];
  rowCount?: number;
  affectedRows?: number;
}

function toQueryResult<R extends QueryResultRow>(raw: RawResult<R>): QueryResult<R> {
  const rowCount = raw.rows.length > 0 ? raw.rows.length : raw.rowCount ?? raw.affectedRows ?? 0;
  return {
    command: '',
    oid: 0,
    fields: [],
    rows: raw.rows,
    rowCount,
  };
}

function createLock(): () => Promise<() => void> {
  let held: Promise<void> = Promise.resolve();
  return async () => {
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    const wait = held;
    held = held.then(() => released);
    await wait;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      release();
    };
  };
}

export async function createTestDb(): Promise<Db> {
  const pglite = new PGlite();
  const schema = readFileSync(new URL('../../db/schema.sql', import.meta.url), 'utf8');
  await pglite.exec(schema);
  const acquire = createLock();

  async function run<R extends QueryResultRow>(text: string, values?: unknown[]): Promise<QueryResult<R>> {
    if (values && values.length > 0) {
      const raw = await pglite.query<R>(text, values) as unknown as RawResult<R>;
      return toQueryResult(raw);
    }
    const results = await pglite.exec(text) as unknown as RawResult<R>[];
    return toQueryResult(results[results.length - 1] ?? { rows: [] });
  }

  async function query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[],
  ): Promise<QueryResult<R>> {
    const release = await acquire();
    try {
      return await run<R>(text, values);
    } finally {
      release();
    }
  }

  const db = {
    query,
    async connect() {
      const release = await acquire();
      return {
        query: <R extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]) => run<R>(text, values),
        release,
      };
    },
    async end() {
      await pglite.close();
    },
  };
  return db as unknown as Db;
}
