import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDb } from './test-db';

test('rowCount is 0 for an empty select and right for selects and updates with rows', async () => {
  const db = await createTestDb();
  try {
    const empty = await db.query<{ id: string }>('select id from banks where id = $1', ['NOPE']);
    assert.equal(empty.rowCount, 0);

    const selected = await db.query<{ id: string }>('select id from banks where id = $1', ['BCB']);
    assert.equal(selected.rowCount, 1);

    const updated = await db.query('update banks set name = $1 where id = $2', ['Byte City Bank', 'BCB']);
    assert.equal(updated.rowCount, 1);

    const updatedNone = await db.query('update banks set name = $1 where id = $2', ['Nobody', 'NOPE']);
    assert.equal(updatedNone.rowCount, 0);

    const selectedNoValues = await db.query<{ id: string }>("select id from banks where id = 'BCB'");
    assert.equal(selectedNoValues.rowCount, 1);

    const updatedNoValues = await db.query("update banks set name = 'Byte City Bank' where id = 'BCB'");
    assert.equal(updatedNoValues.rowCount, 1);
  } finally {
    await db.end();
  }
});

test('a pool query started during a checked-out transaction runs only after release', async () => {
  const db = await createTestDb();
  try {
    const client = await db.connect();
    await client.query('begin');
    await client.query("insert into banks (id, name) values ('ZX', 'Zed')");
    let finished = false;
    const pending = db.query<{ id: string }>("select id from banks where id = 'ZX'").then((result) => {
      finished = true;
      return result;
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(finished, false);

    await client.query('commit');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(finished, false);

    client.release();
    const result = await pending;
    assert.equal(finished, true);
    assert.equal(result.rows.length, 1);
    assert.equal(result.rows[0].id, 'ZX');
  } finally {
    await db.end();
  }
});

test('a failed query does not block the next one', async () => {
  const db = await createTestDb();
  try {
    await assert.rejects(() => db.query('select * from no_such_table'));
    const result = await db.query<{ value: number }>('select 1 as value');
    assert.equal(result.rows[0].value, 1);
    assert.equal(result.rowCount, 1);
  } finally {
    await db.end();
  }
});
