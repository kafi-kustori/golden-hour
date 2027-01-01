import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Queryable } from '../../src/platform/db';
import {
  findActionByCityId, listRunActions, markActionPending, type ActionStatus,
} from '../../src/platform/repo/actions';

interface FakeAction {
  id: string;
  case_id: string;
  status: ActionStatus;
  city_action_id: string | null;
}

/** Two runs with one case each. The city numbers its actions per run, so both have an A-1. */
class FakeDb {
  cases = [{ id: 'case-1', run: 'run-1' }, { id: 'case-2', run: 'run-2' }, { id: 'case-3', run: 'run-1' }];
  actions: FakeAction[] = [
    { id: 'a', case_id: 'case-1', status: 'DONE', city_action_id: 'A-1' },
    { id: 'b', case_id: 'case-2', status: 'PENDING', city_action_id: 'A-1' },
    { id: 'c', case_id: 'case-3', status: 'SENDING', city_action_id: null },
    { id: 'd', case_id: 'case-3', status: 'PENDING', city_action_id: 'A-2' },
  ];

  async query(sql: string, params: unknown[] = []) {
    const text = sql.replace(/\s+/g, ' ').trim().toLowerCase();
    const ok = (rows: unknown[] = []) => ({ rows, rowCount: rows.length });
    if (text.startsWith("update actions set status = 'pending'")) {
      const onlySending = text.endsWith("where id = $1 and status = 'sending'");
      const action = this.actions.find((a) => a.id === params[0] && (!onlySending || a.status === 'SENDING'));
      if (action) Object.assign(action, { status: 'PENDING', city_action_id: params[1] });
      return ok();
    }
    if (text.startsWith('select actions.* from actions join cases on cases.id = actions.case_id where cases.run = $1')) {
      const inRun = this.actions.filter((a) => this.cases.some((c) => c.id === a.case_id && c.run === params[0]));
      if (text.includes('actions.status = any($2::text[])')) {
        return ok(inRun.filter((a) => (params[1] as string[]).includes(a.status)));
      }
      if (text.includes('actions.city_action_id = $2')) {
        return ok(inRun.filter((a) => a.city_action_id === params[1]));
      }
    }
    throw new Error(`unexpected sql in fake: ${sql}`);
  }
}

test('a late answer of the city does not reopen a finished action', async () => {
  const db = new FakeDb();
  await markActionPending(db as unknown as Queryable, 'a', 'A-9', '2027-01-01T23:15:00+06:00');
  await markActionPending(db as unknown as Queryable, 'c', 'A-3', '2027-01-01T23:15:00+06:00');
  assert.deepEqual(db.actions.find((a) => a.id === 'a'), {
    id: 'a', case_id: 'case-1', status: 'DONE', city_action_id: 'A-1',
  });
  assert.deepEqual(db.actions.find((a) => a.id === 'c'), {
    id: 'c', case_id: 'case-3', status: 'PENDING', city_action_id: 'A-3',
  });
});

test('listRunActions gives the actions of every case of the run with these statuses', async () => {
  const db = new FakeDb() as unknown as Queryable;
  const open = await listRunActions(db, 'run-1', ['SENDING', 'PENDING']);
  assert.deepEqual(open.map((action) => action.id), ['c', 'd']);
  assert.deepEqual(await listRunActions(db, 'run-2', ['DONE']), []);
});

test('findActionByCityId looks only inside its run', async () => {
  const db = new FakeDb() as unknown as Queryable;
  assert.equal((await findActionByCityId(db, 'run-1', 'A-1'))?.id, 'a');
  assert.equal((await findActionByCityId(db, 'run-2', 'A-1'))?.id, 'b');
  assert.equal(await findActionByCityId(db, 'run-2', 'A-2'), null);
});
