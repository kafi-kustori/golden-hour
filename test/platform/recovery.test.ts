import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CityError, type CityClient } from '../../src/platform/city';
import type { Db } from '../../src/platform/db';
import { createLogger } from '../../src/platform/log';
import type { Processor } from '../../src/platform/processor';
import { createRecovery } from '../../src/platform/recovery';
import type { CityEvent } from '../../src/shared/types';

function normalize(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim().toLowerCase();
}

interface FakeRun {
  id: string;
  city_url: string;
  run_id: string;
  status: string;
  starts_at: null;
  ends_at: null;
  seconds_per_minute: null;
  created_at: Date;
}

/** PostgreSQL refuses half a surrogate pair and a NUL, which JSON.stringify writes as these escapes. */
const UNSTORABLE = /\\u0000|\\ud[89a-f]/;

class FakeDb {
  runs: FakeRun[];
  events: Array<{ run: string; n: number; kind: string; at: string; payload: CityEvent }> = [];
  runBanks: Array<{ run: string; bank: string; token: string }> = [];

  constructor(runs: FakeRun[]) {
    this.runs = runs;
  }

  async query(sql: string, params: unknown[] = []) {
    const text = normalize(sql);
    const ok = (rows: unknown[] = [], rowCount = rows.length) => ({ rows, rowCount });

    if (text.startsWith('select * from runs where city_url = $1 and status in')) {
      return ok(this.runs.filter((r) => r.city_url === params[0] && ['JOINING', 'RUNNING'].includes(r.status)));
    }
    if (text.startsWith('select n from events where run = $1 order by n asc')) {
      return ok(this.events.filter((e) => e.run === params[0]).sort((a, b) => a.n - b.n).map((e) => ({ n: e.n })));
    }
    if (text.startsWith('insert into run_banks')) {
      const [run, bank, token] = params as [string, string, string];
      if (!this.runBanks.some((b) => b.run === run && b.bank === bank)) this.runBanks.push({ run, bank, token });
      return ok([], 1);
    }
    if (text.startsWith('insert into events')) {
      const [run, n, kind, at, payload] = params as [string, number, string, string, string];
      if (Number.isNaN(Date.parse(at))) throw new Error('invalid input syntax for type timestamp');
      if (UNSTORABLE.test(payload)) throw new Error('unsupported Unicode escape sequence');
      if (!this.events.some((e) => e.run === run && e.n === n)) {
        this.events.push({ run, n, kind, at, payload: JSON.parse(payload) });
        return ok([{ n }], 1);
      }
      return ok([], 0);
    }
    if (text.startsWith("update runs set status = 'ended'")) {
      const run = this.runs.find((r) => r.id === params[0]);
      if (run) run.status = 'ENDED';
      return ok([], 1);
    }
    throw new Error(`unexpected sql in fake: ${sql}`);
  }
}

function makeRun(id: string, runId: string, status: string): FakeRun {
  return {
    id,
    city_url: 'http://city.test',
    run_id: runId,
    status,
    starts_at: null,
    ends_at: null,
    seconds_per_minute: null,
    created_at: new Date(),
  };
}

test('recover catches up missing events, processes them and marks ended runs', async () => {
  const runs = [
    makeRun('run-1', 'R-1', 'RUNNING'),
    makeRun('run-2', 'R-2', 'JOINING'),
    makeRun('run-3', 'R-3', 'ENDED'),
  ];
  const db = new FakeDb(runs);
  db.events.push({
    run: 'run-1',
    n: 1,
    kind: 'RUN_STARTED',
    at: '2027-01-01T23:00:00+06:00',
    payload: { run_id: 'R-1', n: 1, kind: 'RUN_STARTED', at: '2027-01-01T23:00:00+06:00' },
  });

  const inboxCalls: Array<{ run: string; after: number }> = [];
  const city = {
    inbox: async (runId: string, after: number) => {
      inboxCalls.push({ run: runId, after });
      if (runId === 'R-1') {
        return [
          { run_id: 'R-1', n: 2, kind: 'BANK_JOINED', at: '2027-01-01T23:00:00+06:00', bank: 'BCB', token: 'tok' },
          { run_id: 'R-1', n: 3, kind: 'RUN_ENDED', at: '2027-01-01T23:01:00+06:00' },
        ] as CityEvent[];
      }
      throw new CityError(404, 'RUN_NOT_FOUND', 'no run');
    },
    getRun: async () => ({ status: 'ENDED' }),
  } as unknown as CityClient;

  const processed: string[] = [];
  const processor = {
    enqueue: async (runId: string) => { processed.push(runId); },
  } as unknown as Processor;

  const recovery = createRecovery({
    db: db as unknown as Db,
    city,
    processor,
    cityUrl: 'http://city.test',
    log: createLogger(() => {}),
  });

  await recovery.recover();

  assert.deepEqual(inboxCalls, [{ run: 'R-1', after: 1 }, { run: 'R-2', after: 0 }]);
  assert.equal(runs[0].status, 'ENDED');
  assert.equal(runs[1].status, 'ENDED');
  assert.equal(runs[2].status, 'ENDED');
  assert.deepEqual(db.events.filter((e) => e.run === 'run-1').map((e) => e.n), [1, 2, 3]);
  assert.deepEqual(db.runBanks, [{ run: 'run-1', bank: 'BCB', token: 'tok' }]);
  assert.deepEqual(processed, ['run-1']);
});

test('an event that cannot be saved is logged and does not block the ones after it', async () => {
  const db = new FakeDb([makeRun('run-1', 'R-1', 'RUNNING')]);
  const at = '2027-01-01T23:00:00+06:00';
  const city = {
    inbox: async () => [
      { run_id: 'R-1', n: 1, kind: 'MESSAGE', at: 'not a time', text: 'one' },
      { run_id: 'R-1', n: 2, kind: 'MESSAGE', at, text: 'taka\u0000 gese \ud83d' },
      { run_id: 'R-1', n: 3, kind: 'MESSAGE', at, text: 'three' },
    ] as CityEvent[],
    getRun: async () => ({ status: 'RUNNING' }),
  } as unknown as CityClient;
  const processed: string[] = [];
  const lines: string[] = [];
  const recovery = createRecovery({
    db: db as unknown as Db,
    city,
    processor: { enqueue: async (runId: string) => { processed.push(runId); } } as unknown as Processor,
    cityUrl: 'http://city.test',
    log: createLogger((line) => lines.push(line)),
  });

  await recovery.recover();

  assert.deepEqual(db.events.map((e) => [e.n, e.payload.text]), [[2, 'taka gese \ufffd'], [3, 'three']]);
  assert.deepEqual(processed, ['run-1']);
  assert.deepEqual(lines.map((line) => JSON.parse(line).n), [1]);
});

test('only RUN_NOT_FOUND ends a run; after another failure its saved events are still tried', async () => {
  const runs = [makeRun('run-1', 'R-1', 'RUNNING'), makeRun('run-2', 'R-2', 'JOINING')];
  const processed: string[] = [];
  const city = {
    inbox: async (runId: string) => {
      if (runId === 'R-1') throw new CityError(404, 'PATH_NOT_FOUND', 'The API has no such path.');
      return [];
    },
    getRun: async () => { throw new CityError(404, 'HTTP_404', 'Not Found'); },
  } as unknown as CityClient;
  const recovery = createRecovery({
    db: new FakeDb(runs) as unknown as Db,
    city,
    processor: { enqueue: async (runId: string) => { processed.push(runId); } } as unknown as Processor,
    cityUrl: 'http://city.test',
    log: createLogger(() => {}),
  });

  await recovery.recover();

  assert.deepEqual(runs.map((run) => run.status), ['RUNNING', 'JOINING']);
  assert.deepEqual(processed, ['run-1', 'run-2']);
});
