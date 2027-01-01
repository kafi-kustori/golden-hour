import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Db } from '../../src/platform/db';
import { registerEvents } from '../../src/platform/events';
import { createLogger } from '../../src/platform/log';

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

interface FakeRun {
  id: string;
  city_url: string;
  run_id: string;
  status: string;
  created_at: number;
}

/** PostgreSQL refuses a NUL, and in jsonb also the escapes of a NUL or of half a surrogate pair. */
const UNSTORABLE = /\u0000|\\u0000|\\ud[89a-f]/;

class FakeDb {
  runs: FakeRun[] = [];
  runBanks: Array<{ run: string; bank: string; token: string }> = [];
  events: Array<{ run: string; n: number; kind: string; at: string; payload: unknown }> = [];
  failOnSave = false;
  failOnRollback = false;
  released: unknown[] = [];
  locksTaken = 0;
  private nextRun = 1;
  private nextTime = 1;

  async connect() {
    return this.client;
  }

  async end() {}

  private client = {
    query: async (sql: string, params: unknown[] = []) => this.query(sql, params),
    release: (destroy?: unknown) => { this.released.push(destroy); },
  };

  async query(sql: string, params: unknown[] = []) {
    const text = sql.trim().toLowerCase();
    const ok = (rows: unknown[], rowCount = rows.length) => ({ rows, rowCount });

    if (params.some((param) => typeof param === 'string' && UNSTORABLE.test(param))) {
      throw new Error('unsupported Unicode escape sequence');
    }
    if (text === 'rollback' && this.failOnRollback) throw new Error('Query read timeout');
    if (text === 'begin' || text === 'commit' || text === 'rollback') return ok([]);
    if (text.startsWith('select pg_advisory_xact_lock')) {
      this.locksTaken += 1;
      return ok([]);
    }

    if (text.startsWith("update runs set status = 'ended'")) {
      const [cityUrl, runId] = params as [string, string];
      for (const run of this.runs) {
        if (run.city_url === cityUrl && run.run_id === runId) run.status = 'ENDED';
      }
      return ok([]);
    }

    if (text.startsWith('with latest as')) {
      const [cityUrl, runId, n, kind, at, payload] = params as [string, string, number, string, string, string];
      const run = this.runs.filter((r) => r.city_url === cityUrl && r.run_id === runId).at(-1);
      if (!run) return ok([]);
      const isNew = !this.events.some((e) => e.run === run.id && e.n === n);
      if (isNew) this.events.push({ run: run.id, n, kind, at, payload: JSON.parse(payload) });
      return ok([{ run: run.id, is_new: isNew }]);
    }

    if (text.startsWith('select * from runs')) {
      const [cityUrl, runId] = params as [string, string];
      const rows = this.runs
        .filter((r) => r.city_url === cityUrl && r.run_id === runId)
        .sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? 1 : -1));
      return ok(rows.slice(0, 1));
    }

    if (text.startsWith('select (select token from run_banks')) {
      const [run, bank, n, token] = params as [string, string, number, string];
      const stored = this.runBanks.find((b) => b.run === run && b.bank === bank);
      const taken = this.events.some((e) => (
        e.run === run && e.n === n && (e.payload as { token?: string }).token !== token
      ));
      return ok([{ token: stored?.token ?? null, number_taken: taken }]);
    }

    if (text.startsWith('insert into runs')) {
      const [cityUrl, runId] = params as [string, string];
      const id = `run-${this.nextRun++}`;
      this.runs.push({ id, city_url: cityUrl, run_id: runId, status: 'JOINING', created_at: this.nextTime++ });
      return ok([{ id }], 1);
    }

    if (text.startsWith('insert into run_banks')) {
      const [run, bank, token] = params as [string, string, string];
      if (!this.runBanks.some((b) => b.run === run && b.bank === bank)) {
        this.runBanks.push({ run, bank, token });
      }
      return ok([], 1);
    }

    if (text.startsWith('insert into events')) {
      if (this.failOnSave) throw new Error('database is down');
      const [run, n, kind, at, payload] = params as [string, number, string, string, string];
      if (this.events.some((e) => e.run === run && e.n === n)) return ok([], 0);
      this.events.push({ run, n, kind, at, payload: JSON.parse(payload) });
      return ok([{ n }], 1);
    }

    throw new Error(`unexpected sql in fake: ${sql}`);
  }
}

const headers = { authorization: 'Bearer secret-key' };

function event(overrides: Record<string, unknown> = {}) {
  return {
    run_id: 'R-1',
    n: 1,
    kind: 'BANK_JOINED',
    at: '2027-01-01T23:00:00+06:00',
    bank: 'BCB',
    name: 'Byte City Bank',
    token: 'token-bcb',
    ...overrides,
  };
}

function buildApp(
  db: FakeDb,
  onSaved?: (runUuid: string) => void | Promise<void>,
  cityKey = 'secret-key',
): FastifyInstance {
  const app = Fastify({ logger: false });
  registerEvents(app, {
    config: { cityUrl: 'http://city.test', cityKey },
    db: db as unknown as Db,
    onSaved,
    log: createLogger(() => {}),
  });
  return app;
}

test('rejects a missing or wrong key with 401', async () => {
  const db = new FakeDb();
  const app = buildApp(db);
  const noAuth = await app.inject({ method: 'POST', url: '/events', payload: event() });
  assert.equal(noAuth.statusCode, 401);
  const wrong = await app.inject({
    method: 'POST',
    url: '/events',
    headers: { authorization: 'Bearer wrong-key' },
    payload: event(),
  });
  assert.equal(wrong.statusCode, 401);
  assert.equal(db.events.length, 0);
  await app.close();
});

test('rejects a malformed envelope with 400', async () => {
  const db = new FakeDb();
  const app = buildApp(db);
  const res = await app.inject({
    method: 'POST',
    url: '/events',
    headers,
    payload: { run_id: 'R-1', n: 'one', kind: 'MESSAGE' },
  });
  assert.equal(res.statusCode, 400);
  await app.close();
});

test('CONNECTION_CHECK answers 200 and saves nothing', async () => {
  const db = new FakeDb();
  const app = buildApp(db);
  const res = await app.inject({
    method: 'POST',
    url: '/events',
    headers,
    payload: { run_id: 'R-0', n: 0, kind: 'CONNECTION_CHECK', at: '2027-01-01T23:00:00+06:00' },
  });
  assert.equal(res.statusCode, 200);
  assert.equal(db.runs.length, 0);
  assert.equal(db.events.length, 0);
  await app.close();
});

test('a duplicate event answers 200 and is saved once', async () => {
  const db = new FakeDb();
  const app = buildApp(db);
  const first = await app.inject({ method: 'POST', url: '/events', headers, payload: event() });
  const second = await app.inject({ method: 'POST', url: '/events', headers, payload: event() });
  assert.equal(first.statusCode, 200);
  assert.equal(second.statusCode, 200);
  assert.equal(db.runs.length, 1);
  assert.equal(db.events.length, 1);
  await app.close();
});

test('a BANK_JOINED with a different token starts a new run row', async () => {
  const db = new FakeDb();
  const app = buildApp(db);
  await app.inject({ method: 'POST', url: '/events', headers, payload: event({ n: 1, token: 'token-1' }) });
  await app.inject({ method: 'POST', url: '/events', headers, payload: event({ n: 1, token: 'token-2' }) });
  assert.equal(db.runs.length, 2);
  assert.equal(db.events.length, 2);
  assert.deepEqual(db.runBanks.map((b) => b.token), ['token-1', 'token-2']);
  await app.close();
});

test('answers 200 before onSaved finishes', async () => {
  const db = new FakeDb();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let savedCalls = 0;
  let finished = false;
  const app = buildApp(db, async () => {
    savedCalls += 1;
    await gate;
    finished = true;
  });
  const res = await app.inject({ method: 'POST', url: '/events', headers, payload: event() });
  assert.equal(res.statusCode, 200);
  assert.equal(finished, false);
  await flush();
  assert.equal(savedCalls, 1);
  assert.equal(finished, false);
  release();
  await flush();
  assert.equal(finished, true);
  await app.close();
});

test('answers 500 when saving fails so the city retries', async () => {
  const db = new FakeDb();
  db.failOnSave = true;
  let savedCalls = 0;
  const app = buildApp(db, () => { savedCalls += 1; });
  const res = await app.inject({ method: 'POST', url: '/events', headers, payload: event() });
  assert.equal(res.statusCode, 500);
  await flush();
  assert.equal(savedCalls, 0);
  await app.close();
});

test('a connection whose transaction may still be open is not used again', async () => {
  const db = new FakeDb();
  db.failOnSave = true;
  const app = buildApp(db);
  await app.inject({ method: 'POST', url: '/events', headers, payload: event() });
  db.failOnRollback = true;
  await app.inject({ method: 'POST', url: '/events', headers, payload: event() });
  assert.deepEqual(db.released, [false, true]);
  await app.close();
});

test('characters that the database cannot store do not make an event fail for ever', async () => {
  const db = new FakeDb();
  const app = buildApp(db);
  const joined = await app.inject({
    method: 'POST',
    url: '/events',
    headers,
    payload: event({ name: 'Byte\u0000 City Bank' }),
  });
  const message = await app.inject({
    method: 'POST',
    url: '/events',
    headers,
    payload: event({
      n: 2,
      kind: 'MESSAGE',
      text: 'taka\u0000 gese \ud83d',
      customer: { name: 'Rahima \u{1f600}', accounts: ['BC-1029\udc00'] },
      'odd\u0000field': null,
    }),
  });
  assert.deepEqual([joined.statusCode, message.statusCode], [200, 200]);
  const [first, second] = db.events.map((saved) => saved.payload as Record<string, unknown>);
  assert.equal(first.name, 'Byte City Bank');
  assert.equal(second.text, 'taka gese \ufffd');
  assert.deepEqual(second.customer, { name: 'Rahima \u{1f600}', accounts: ['BC-1029\ufffd'] });
  assert.equal(second.oddfield, null);
  await app.close();
});

test('a BANK_JOINED sent again after the run ended changes nothing', async () => {
  const db = new FakeDb();
  const app = buildApp(db);
  await app.inject({ method: 'POST', url: '/events', headers, payload: event() });
  db.runs[0].status = 'ENDED';
  const again = await app.inject({ method: 'POST', url: '/events', headers, payload: event() });
  assert.equal(again.statusCode, 200);
  assert.deepEqual(db.runs.map((run) => run.status), ['ENDED']);
  assert.equal(db.events.length, 1);
  await app.close();
});

test('a reused run id ends the older run, so recovery does not work it twice', async () => {
  const db = new FakeDb();
  const app = buildApp(db);
  await app.inject({ method: 'POST', url: '/events', headers, payload: event({ token: 'token-1' }) });
  await app.inject({ method: 'POST', url: '/events', headers, payload: event({ token: 'token-2' }) });
  assert.deepEqual(db.runs.map((run) => run.status), ['ENDED', 'JOINING']);
  await app.close();
});

test('a new run that starts with another bank is not mixed into the older run', async () => {
  const db = new FakeDb();
  const app = buildApp(db);
  await app.inject({ method: 'POST', url: '/events', headers, payload: event({ n: 1, bank: 'BCB', token: 'token-1' }) });
  await app.inject({ method: 'POST', url: '/events', headers, payload: event({ n: 1, bank: 'NEON', token: 'token-2' }) });
  assert.equal(db.runs.length, 2);
  assert.equal(db.events.length, 2);
  await app.close();
});

test('a burst of messages and repeats is saved once each, without waiting for the run lock', async () => {
  const db = new FakeDb();
  const app = buildApp(db);
  await app.inject({ method: 'POST', url: '/events', headers, payload: event() });
  db.locksTaken = 0;
  const burst = Array.from({ length: 30 }, (_, i) => event({ n: i + 2, kind: 'MESSAGE', id: 'MSG-' + i }));
  const answers = await Promise.all(
    [...burst, ...burst].map((payload) => app.inject({ method: 'POST', url: '/events', headers, payload })),
  );
  assert.ok(answers.every((answer) => answer.statusCode === 200));
  assert.equal(db.events.length, 31);
  assert.equal(db.locksTaken, 0);
  await app.close();
});
