import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { CityClient } from '../../src/platform/city';
import type { Db } from '../../src/platform/db';
import { createLogger } from '../../src/platform/log';
import { createProcessor } from '../../src/platform/processor';
import type { CityEvent } from '../../src/shared/types';

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

interface FakeEvent {
  run: string;
  n: number;
  kind: string;
  at: string;
  payload: CityEvent;
  processed_at: Date | null;
  attempts: number;
  last_error: string | null;
  received_at: Date;
}

interface FakeRun {
  id: string;
  city_url: string;
  run_id: string;
  status: string;
  starts_at: Date | string | null;
  ends_at: Date | string | null;
  seconds_per_minute: string | number | null;
  created_at: Date;
}

function normalize(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim().toLowerCase();
}

class FakeDb {
  runs: FakeRun[];
  events: FakeEvent[];
  banks = new Map<string, boolean>();
  caseMessages: unknown[][] = [];
  down = false;

  constructor(runs: FakeRun[], events: FakeEvent[]) {
    this.runs = runs;
    this.events = events;
  }

  async query(sql: string, params: unknown[] = []) {
    const text = normalize(sql);
    const ok = (rows: unknown[] = [], rowCount = rows.length) => ({ rows, rowCount });

    if (this.down) throw new Error('database is down');
    if (text === 'select * from runs where id = $1') {
      const run = this.runs.find((r) => r.id === params[0]);
      return ok(run ? [run] : []);
    }
    if (text.startsWith('select run, n, kind, at, payload') && text.includes('processed_at is null')) {
      const rows = this.events
        .filter((e) => e.run === params[0] && e.processed_at === null)
        .map((e) => ({ ...e }))
        .sort((a, b) => a.n - b.n);
      return ok(rows);
    }
    if (text.startsWith('update events set processed_at = now()')) {
      const event = this.events.find((e) => e.run === params[0] && e.n === params[1]);
      if (event) {
        event.processed_at = new Date();
        event.last_error = null;
      }
      return ok([], 1);
    }
    if (text.startsWith('update events set attempts = attempts + 1')) {
      const event = this.events.find((e) => e.run === params[0] && e.n === params[1]);
      if (event) {
        event.attempts += 1;
        event.last_error = String(params[2]);
      }
      return ok([], 1);
    }
    if (text.startsWith("update runs set status = 'running'")) {
      const run = this.runs.find((r) => r.id === params[0]);
      if (run) {
        run.status = 'RUNNING';
        run.starts_at = params[1] as string | null;
        run.ends_at = params[2] as string | null;
        run.seconds_per_minute = params[3] as number | null;
      }
      return ok([], 1);
    }
    if (text.startsWith("update runs set status = 'ended'")) {
      const run = this.runs.find((r) => r.id === params[0]);
      if (run) run.status = 'ENDED';
      return ok([], 1);
    }
    if (text.startsWith('update run_banks set connected = true')) {
      this.banks.set(`${String(params[0])}:${String(params[1])}`, true);
      return ok([], 1);
    }
    if (text.startsWith('insert into case_messages')) {
      this.caseMessages.push(params);
      return ok([{ message_id: params[1] }], 1);
    }
    throw new Error(`unexpected sql in fake: ${sql}`);
  }
}

function makeRun(overrides: Partial<FakeRun> = {}): FakeRun {
  return {
    id: 'run-1',
    city_url: 'http://city.test',
    run_id: 'R-1',
    status: 'JOINING',
    starts_at: null,
    ends_at: null,
    seconds_per_minute: null,
    created_at: new Date(),
    ...overrides,
  };
}

function makeEvent(run: string, n: number, kind: string, extra: Record<string, unknown> = {}): FakeEvent {
  const payload = {
    run_id: 'R-1',
    n,
    kind,
    at: '2027-01-01T23:00:00+06:00',
    ...extra,
  } as CityEvent;
  return {
    run,
    n,
    kind,
    at: payload.at,
    payload,
    processed_at: null,
    attempts: 0,
    last_error: null,
    received_at: new Date(),
  };
}

test('processes events in order and routes each kind', async () => {
  const run = makeRun();
  const events = [
    makeEvent('run-1', 1, 'BANK_JOINED', { bank: 'BCB', token: 'tok-1' }),
    makeEvent('run-1', 2, 'RUN_STARTED', {
      starts_at: '2027-01-01T23:00:00+06:00',
      ends_at: '2027-01-02T01:00:00+06:00',
      seconds_per_minute: 9,
    }),
    makeEvent('run-1', 3, 'MESSAGE', {
      id: 'MSG-1',
      bank: 'BCB',
      customer: { id: 'C-1', name: 'A', accounts: [] },
      text: 'hello',
      transfer_ref: null,
      attachments: [],
    }),
    makeEvent('run-1', 4, 'ACTION_RESULT', { action_id: 'A-1', result: { status: 'ACCEPTED' } }),
    makeEvent('run-1', 5, 'RUN_ENDED'),
  ];
  const db = new FakeDb([run], events);
  const connected: string[] = [];
  const city = {
    connectBank: async (runId: string, bank: string, token: string) => {
      connected.push(`${runId}:${bank}:${token}`);
    },
  } as unknown as CityClient;
  const seen: string[] = [];
  const processor = createProcessor({
    db: db as unknown as Db,
    city,
    log: createLogger(() => {}),
    handlers: {
      onMessage: (message) => { seen.push(`message:${message.id}`); },
      onEvent: (event) => { seen.push(`event:${event.kind}`); },
    },
  });

  await processor.enqueue('run-1');

  assert.deepEqual(connected, ['R-1:BCB:tok-1']);
  assert.equal(db.banks.get('run-1:BCB'), true);
  assert.equal(run.status, 'ENDED');
  assert.equal(run.starts_at, '2027-01-01T23:00:00+06:00');
  assert.equal(Number(run.seconds_per_minute), 9);
  assert.equal(db.caseMessages.length, 1);
  assert.equal(db.caseMessages[0][1], 'MSG-1');
  assert.deepEqual(seen, ['message:MSG-1', 'event:ACTION_RESULT']);
  assert.ok(events.every((e) => e.processed_at !== null));
});

test('a failing event keeps its error, retries with backoff and does not block later events', async () => {
  const run = makeRun({ status: 'RUNNING' });
  const events = [
    makeEvent('run-1', 1, 'ACTION_RESULT', { action_id: 'A-1' }),
    makeEvent('run-1', 2, 'ACTION_RESULT', { action_id: 'A-2' }),
  ];
  const db = new FakeDb([run], events);
  const city = {} as unknown as CityClient;
  let firstAttempt = true;
  const seen: number[] = [];
  const processor = createProcessor({
    db: db as unknown as Db,
    city,
    log: createLogger(() => {}),
    retryBaseMs: 5,
    handlers: {
      onEvent: (event) => {
        seen.push(event.n);
        if (event.n === 1 && firstAttempt) {
          firstAttempt = false;
          throw new Error('temporary failure');
        }
      },
    },
  });

  await processor.enqueue('run-1');
  assert.deepEqual(seen, [1, 2]);
  assert.equal(events[0].processed_at, null);
  assert.equal(events[0].attempts, 1);
  assert.equal(events[0].last_error, 'temporary failure');
  assert.notEqual(events[1].processed_at, null);

  for (let i = 0; i < 100 && events[0].processed_at === null; i++) await delay(5);
  assert.notEqual(events[0].processed_at, null);
  assert.equal(events[0].last_error, null);
  assert.deepEqual(seen, [1, 2, 1]);
  processor.stop();
});

/** One event whose handler fails until `works` is set. Only timers are faked: a retry must not need the clock. */
function failingEvent(t: TestContext, attempts = 0) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const run = makeRun({ status: 'RUNNING' });
  const event = makeEvent('run-1', 1, 'ACTION_RESULT', { action_id: 'A-1' });
  event.attempts = attempts;
  const db = new FakeDb([run], [event]);
  const state = { tries: 0, works: false };
  const processor = createProcessor({
    db: db as unknown as Db,
    city: {} as unknown as CityClient,
    log: createLogger(() => {}),
    handlers: {
      onEvent: () => {
        state.tries += 1;
        if (!state.works) throw new Error('still failing');
      },
    },
  });
  const wait = async (ms: number) => {
    t.mock.timers.tick(ms);
    await flush();
  };
  return { run, event, db, state, processor, wait };
}

test('an event is retried for as long as its run lasts, at most 15 s apart', async (t) => {
  const { event, state, processor, wait } = failingEvent(t);
  await processor.enqueue('run-1');
  for (const pause of [1_000, 2_000, 4_000, 8_000, 15_000, 15_000, 15_000]) {
    const before = state.tries;
    await wait(pause - 1);
    assert.equal(state.tries, before);
    await wait(1);
    assert.equal(state.tries, before + 1);
  }
  state.works = true;
  await wait(15_000);
  assert.notEqual(event.processed_at, null);
  const tries = state.tries;
  await wait(60_000);
  assert.equal(state.tries, tries);
});

test('a restart tries an unprocessed event again, however often it failed before', async (t) => {
  const { event, state, processor, wait } = failingEvent(t, 5_000);
  await processor.enqueue('run-1');
  assert.equal(state.tries, 1);
  state.works = true;
  await wait(15_000);
  assert.notEqual(event.processed_at, null);
});

test('the retries stop once the run has ended', async (t) => {
  const { run, state, processor, wait } = failingEvent(t);
  await processor.enqueue('run-1');
  run.status = 'ENDED';
  await wait(15_000);
  const tries = state.tries;
  await wait(60_000);
  assert.equal(state.tries, tries);
});

test('a database that is away during a retry does not end the retries', async (t) => {
  const { event, db, state, processor, wait } = failingEvent(t);
  await processor.enqueue('run-1');
  state.works = true;
  db.down = true;
  await wait(1_000);
  await wait(15_000);
  db.down = false;
  await wait(15_000);
  assert.notEqual(event.processed_at, null);
});
