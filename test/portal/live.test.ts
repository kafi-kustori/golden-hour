import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';
import type pg from 'pg';
import { SESSION_COOKIE, hashToken, newSessionToken } from '../../src/portal/auth.ts';
import { registerPortal } from '../../src/portal/routes.ts';

interface FakeResult {
  rows: Record<string, unknown>[];
  rowCount: number;
}

type Handler = (sql: string, params: unknown[]) => FakeResult | undefined;

function fakePool(handlers: Handler[]) {
  const queries: { sql: string; params: unknown[] }[] = [];
  const pool = {
    queries,
    async query(sql: string, params: unknown[] = []) {
      queries.push({ sql, params });
      for (const handler of handlers) {
        const result = handler(sql, params);
        if (result) return result;
      }
      return { rows: [], rowCount: 0 };
    },
  };
  return { pool: pool as unknown as pg.Pool, queries };
}

function signedIn(users: Record<string, Record<string, unknown>>): Handler {
  return (sql, params) => {
    const token = Object.keys(users).find((key) => sql.includes('from sessions s') && params[0] === hashToken(key));
    return token ? { rows: [users[token]], rowCount: 1 } : undefined;
  };
}

const isRunsQuery = (sql: string) => sql.includes('cross join lateral');
const isStepsQuery = (sql: string) =>
  sql.includes('from steps s') && sql.includes('(select id from runs order by created_at desc, id desc limit 1)');
const isLiveQuery = (sql: string) => isRunsQuery(sql) || isStepsQuery(sql);

const ADMIN_USER = {
  id: '22222222-2222-4222-8222-222222222222',
  email: 'admin@goldenhour.example',
  name: 'Administrator',
  role: 'ADMIN',
  bank: null,
  bank_name: null,
  status: 'APPROVED',
};

const OFFICER_USER = {
  id: '11111111-1111-4111-8111-111111111111',
  email: 'officer@neon.example',
  name: 'Neon Officer',
  role: 'OFFICER',
  bank: 'NEON',
  bank_name: 'Neon Bank',
  status: 'APPROVED',
};

const BUSY_RUN_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const EMPTY_RUN_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CASE_ONE = '33333333-3333-4333-8333-333333333333';
const CASE_TWO = '44444444-4444-4444-8444-444444444444';

const runRows = [
  {
    id: BUSY_RUN_ID,
    run_id: 'R-1',
    status: 'RUNNING',
    starts_at: new Date('2027-01-01T10:00:00Z'),
    ends_at: null,
    seconds_per_minute: '60',
    city_time: new Date('2027-01-01T12:30:00Z'),
    events_saved: 120,
    events_done: 118,
    events_waiting: 2,
    events_failing: 1,
    oldest_waiting_seconds: 4,
    cases_open: 3,
    cases_closed: 5,
    cases_replied: 2,
    actions_pending: 4,
    actions_overdue: 1,
    freezes_active: 2,
    frozen_amount: 125000,
    llm_calls: 9,
    llm_failed: 1,
    llm_cost_usd: 0.1234,
    llm_average_ms: 412,
  },
  {
    id: EMPTY_RUN_ID,
    run_id: 'R-2',
    status: 'ENDED',
    starts_at: new Date('2027-01-01T09:00:00Z'),
    ends_at: new Date('2027-01-01T09:45:00Z'),
    seconds_per_minute: null,
    city_time: null,
    events_saved: 0,
    events_done: 0,
    events_waiting: 0,
    events_failing: 0,
    oldest_waiting_seconds: null,
    cases_open: 0,
    cases_closed: 0,
    cases_replied: 0,
    actions_pending: 0,
    actions_overdue: 0,
    freezes_active: 0,
    frozen_amount: 0,
    llm_calls: 0,
    llm_failed: 0,
    llm_cost_usd: 0,
    llm_average_ms: null,
  },
];

const stepRows = [
  {
    id: '15',
    at: new Date('2027-01-01T12:29:00Z'),
    city_at: new Date('2027-01-01T12:40:00Z'),
    case_id: CASE_ONE,
    city_case_id: 'K-1',
    kind: 'DECIDE',
    title: 'Called +8801712345678 about the transfer',
    result: 'OK',
    bank: 'BCB',
  },
  {
    id: '14',
    at: new Date('2027-01-01T12:28:00Z'),
    city_at: null,
    case_id: CASE_TWO,
    city_case_id: null,
    kind: 'UNDERSTAND',
    title: 'Understood the message',
    result: null,
    bank: null,
  },
];

test('the live page is admin-only and returns run counters and steps in order without phone numbers', async () => {
  const adminToken = newSessionToken();
  const officerToken = newSessionToken();
  const { pool, queries } = fakePool([
    signedIn({ [adminToken]: ADMIN_USER, [officerToken]: OFFICER_USER }),
    (sql) => (isRunsQuery(sql) ? { rows: runRows, rowCount: runRows.length } : undefined),
    (sql) => (isStepsQuery(sql) ? { rows: stepRows, rowCount: stepRows.length } : undefined),
  ]);

  const app = Fastify();
  await registerPortal(app, pool);
  await app.ready();
  const liveQueries = () => queries.filter((q) => isLiveQuery(q.sql));
  try {
    const before = liveQueries().length;

    const visitor = await app.inject({ method: 'GET', url: '/api/admin/live' });
    assert.equal(visitor.statusCode, 401);

    const officer = await app.inject({
      method: 'GET',
      url: '/api/admin/live',
      cookies: { [SESSION_COOKIE]: officerToken },
    });
    assert.equal(officer.statusCode, 403);
    assert.equal(liveQueries().length, before, 'refused callers never run the live queries');

    const admin = await app.inject({
      method: 'GET',
      url: '/api/admin/live',
      cookies: { [SESSION_COOKIE]: adminToken },
    });
    assert.equal(admin.statusCode, 200);
    assert.equal(liveQueries().length, before + 2, 'one runs query and one steps query run together');

    const runsQuery = queries.find((q) => isRunsQuery(q.sql));
    assert.ok(runsQuery);
    assert.match(runsQuery.sql, /order by r\.created_at desc, r\.id desc/);
    assert.match(runsQuery.sql, /limit 5\b/);
    assert.match(runsQuery.sql, /a\.ready_at < ev\.city_time/);

    const stepsQuery = queries.find((q) => isStepsQuery(q.sql));
    assert.ok(stepsQuery);
    assert.match(stepsQuery.sql, /order by s\.id desc/);
    assert.match(stepsQuery.sql, /limit 15\b/);

    const body = admin.json() as { runs: Record<string, unknown>[]; latestSteps: Record<string, unknown>[] };
    assert.deepEqual(body.runs, [
      {
        id: BUSY_RUN_ID,
        runId: 'R-1',
        status: 'RUNNING',
        startsAt: '2027-01-01T10:00:00.000Z',
        endsAt: null,
        secondsPerMinute: 60,
        cityTime: '2027-01-01T12:30:00.000Z',
        eventsSaved: 120,
        eventsDone: 118,
        eventsWaiting: 2,
        eventsFailing: 1,
        oldestWaitingSeconds: 4,
        casesOpen: 3,
        casesClosed: 5,
        casesReplied: 2,
        actionsPending: 4,
        actionsOverdue: 1,
        freezesActive: 2,
        frozenAmount: 125000,
        llmCalls: 9,
        llmFailed: 1,
        llmCostUsd: 0.1234,
        llmAverageMs: 412,
      },
      {
        id: EMPTY_RUN_ID,
        runId: 'R-2',
        status: 'ENDED',
        startsAt: '2027-01-01T09:00:00.000Z',
        endsAt: '2027-01-01T09:45:00.000Z',
        secondsPerMinute: null,
        cityTime: null,
        eventsSaved: 0,
        eventsDone: 0,
        eventsWaiting: 0,
        eventsFailing: 0,
        oldestWaitingSeconds: null,
        casesOpen: 0,
        casesClosed: 0,
        casesReplied: 0,
        actionsPending: 0,
        actionsOverdue: 0,
        freezesActive: 0,
        frozenAmount: 0,
        llmCalls: 0,
        llmFailed: 0,
        llmCostUsd: 0,
        llmAverageMs: null,
      },
    ]);

    assert.deepEqual(body.latestSteps, [
      {
        id: '15',
        at: '2027-01-01T12:29:00.000Z',
        cityAt: '2027-01-01T12:40:00.000Z',
        caseId: CASE_ONE,
        cityCaseId: 'K-1',
        kind: 'DECIDE',
        title: 'Called [redacted] about the transfer',
        result: 'OK',
        bank: 'BCB',
      },
      {
        id: '14',
        at: '2027-01-01T12:28:00.000Z',
        cityAt: null,
        caseId: CASE_TWO,
        cityCaseId: null,
        kind: 'UNDERSTAND',
        title: 'Understood the message',
        result: null,
        bank: null,
      },
    ]);
    assert.equal(admin.body.includes('1712345678'), false);
    assert.equal(admin.body.includes('+880'), false);
  } finally {
    await app.close();
  }
});
