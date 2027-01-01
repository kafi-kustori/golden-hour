import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Queryable } from '../../src/platform/db';
import { PHONE_PATTERN } from '../../src/shared/phones';
import { findPhoneColumns } from '../../scripts/check-private-logs';

const COLUMNS = [
  { table_name: 'cases', column_name: 'summary' },
  { table_name: 'events', column_name: 'payload' },
  { table_name: 'steps', column_name: 'detail' },
];

const COUNTS: Record<string, number> = {
  'cases.summary': 2,
  'events.payload': 0,
  'steps.detail': 1,
};

class FakeDb {
  calls: Array<{ sql: string; params: unknown[] }> = [];

  async query(sql: string, params: unknown[] = []) {
    this.calls.push({ sql, params });
    if (this.calls.length === 1) return { rows: COLUMNS, rowCount: COLUMNS.length };
    const match = sql.match(/from "([^"]+)" where \("([^"]+)"/);
    const key = match ? `${match[1]}.${match[2]}` : '';
    const rows = COUNTS[key] ?? 0;
    return { rows: [{ rows }], rowCount: 1 };
  }
}

test('findPhoneColumns searches the listed columns and passes the pattern as a parameter', async () => {
  const db = new FakeDb();
  const found = await findPhoneColumns(db as unknown as Queryable);
  assert.equal(db.calls.length, 1 + COLUMNS.length);
  for (const call of db.calls) {
    assert.ok(call.sql.trim().toLowerCase().startsWith('select'), call.sql);
  }
  const first = db.calls[0];
  assert.ok(first.sql.includes("c.data_type in ('text', 'character varying', 'json', 'jsonb')"));
  assert.ok(first.sql.includes('BASE TABLE'));
  assert.ok(first.sql.includes('order by c.table_name, c.ordinal_position'));
  assert.equal(first.params.length, 0);
  for (const call of db.calls.slice(1)) {
    assert.deepEqual(call.params, [PHONE_PATTERN]);
    assert.equal(call.sql.includes(PHONE_PATTERN), false);
    assert.ok(call.sql.includes('::text ~ $1'));
  }
});

test('findPhoneColumns quotes identifiers and returns only columns with rows above zero', async () => {
  const db = new FakeDb();
  const found = await findPhoneColumns(db as unknown as Queryable);
  assert.deepEqual(found, [
    { table: 'cases', column: 'summary', rows: 2 },
    { table: 'steps', column: 'detail', rows: 1 },
  ]);
  assert.ok(db.calls[1].sql.includes('from "cases" where ("summary"::text ~ $1)'));
  assert.ok(db.calls[3].sql.includes('from "steps" where ("detail"::text ~ $1)'));
});

test('quoteIdent doubles inner double quotes', async () => {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const db = {
    async query(sql: string, params: unknown[] = []) {
      calls.push({ sql, params });
      if (calls.length === 1) return { rows: [{ table_name: 'odd"table', column_name: 'a"b' }], rowCount: 1 };
      return { rows: [{ rows: 1 }], rowCount: 1 };
    },
  };
  const found = await findPhoneColumns(db as unknown as Queryable);
  assert.deepEqual(found, [{ table: 'odd"table', column: 'a"b', rows: 1 }]);
  assert.ok(calls[1].sql.includes('from "odd""table" where ("a""b"::text ~ $1)'));
});
