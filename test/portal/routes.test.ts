import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import test from 'node:test';
import Fastify from 'fastify';
import type pg from 'pg';
import {
  SESSION_COOKIE,
  hashPassword,
  hashToken,
  newSessionToken,
} from '../../src/portal/auth.ts';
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

const PENDING_USER = {
  id: '11111111-1111-4111-8111-111111111111',
  email: 'pending@neon.example',
  name: 'Pending Officer',
  role: 'OFFICER',
  bank: 'NEON',
  bank_name: 'Neon Bank',
  status: 'PENDING',
};

test('portal registers, enforces origin, session status gate and JSON 404 for unknown API paths', async () => {
  const token = newSessionToken();
  const { pool } = fakePool([
    (sql, params) => {
      if (sql.includes('from sessions s') && params[0] === hashToken(token)) {
        return { rows: [PENDING_USER], rowCount: 1 };
      }
      return undefined;
    },
  ]);

  const app = Fastify();
  await registerPortal(app, pool);
  await app.ready();
  try {
    const unknown = await app.inject({ method: 'GET', url: '/api/does-not-exist' });
    assert.equal(unknown.statusCode, 404);
    assert.deepEqual(unknown.json(), { error: 'Not found.' });

    const noSession = await app.inject({ method: 'GET', url: '/api/cases' });
    assert.equal(noSession.statusCode, 401);

    const badOrigin = await app.inject({
      method: 'POST',
      url: '/api/auth/signin',
      headers: { origin: 'https://evil.example', host: 'localhost:9000' },
      payload: { email: 'a@b.test', password: 'whatever' },
    });
    assert.equal(badOrigin.statusCode, 403);
    assert.equal(badOrigin.json().error, 'Origin not allowed.');

    const pendingMe = await app.inject({
      method: 'GET',
      url: '/api/me',
      cookies: { [SESSION_COOKIE]: token },
    });
    assert.equal(pendingMe.statusCode, 200);
    assert.equal(pendingMe.json().user.status, 'PENDING');
    assert.equal(pendingMe.json().user.bankName, 'Neon Bank');
    assert.equal('password_hash' in pendingMe.json().user, false);

    for (const [method, url] of [
      ['GET', '/api/cases'],
      ['GET', '/api/runs'],
      ['GET', '/api/freezes'],
      ['GET', '/api/notices'],
      ['GET', '/api/admin/overview'],
    ] as const) {
      const blocked = await app.inject({ method, url, cookies: { [SESSION_COOKIE]: token } });
      assert.equal(blocked.statusCode, 403, `${method} ${url}`);
      assert.match(blocked.json().error, /waiting/i);
    }

    const signout = await app.inject({
      method: 'POST',
      url: '/api/auth/signout',
      cookies: { [SESSION_COOKIE]: token },
    });
    assert.equal(signout.statusCode, 200);
    assert.deepEqual(signout.json(), { ok: true });
    const cleared = String(signout.headers['set-cookie']);
    assert.match(cleared, /gh_session=;/);
  } finally {
    await app.close();
  }
});

test('signing in verifies the password, stores only a token hash and sets a 12-hour httpOnly cookie', async () => {
  const password = 'correct horse battery';
  const passwordHash = await hashPassword(password);
  const { pool, queries } = fakePool([
    (sql) => {
      if (sql.includes('where lower(u.email) = $1')) {
        return {
          rows: [
            {
              id: PENDING_USER.id,
              email: PENDING_USER.email,
              name: PENDING_USER.name,
              password_hash: passwordHash,
              role: 'OFFICER',
              bank: 'NEON',
              status: 'APPROVED',
              bank_name: 'Neon Bank',
            },
          ],
          rowCount: 1,
        };
      }
      return undefined;
    },
  ]);

  const app = Fastify();
  await registerPortal(app, pool);
  await app.ready();
  try {
    const wrong = await app.inject({
      method: 'POST',
      url: '/api/auth/signin',
      payload: { email: PENDING_USER.email, password: 'wrong password' },
    });
    assert.equal(wrong.statusCode, 401);

    const ok = await app.inject({
      method: 'POST',
      url: '/api/auth/signin',
      headers: { origin: 'http://localhost:9000', host: 'localhost:9000' },
      payload: { email: PENDING_USER.email, password },
    });
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.json().user.status, 'APPROVED');

    const cookie = String(ok.headers['set-cookie']);
    assert.match(cookie, /^gh_session=[A-Za-z0-9_-]+;/);
    assert.match(cookie, /HttpOnly/i);
    assert.match(cookie, /SameSite=Lax/i);
    assert.match(cookie, /Path=\//i);
    assert.match(cookie, /Max-Age=43200/i);
    assert.equal(/Secure/i.test(cookie), process.env.NODE_ENV === 'production');

    const token = /^gh_session=([^;]+)/.exec(cookie)?.[1];
    assert.ok(token && token.length >= 40);
    const insert = queries.find((q) => q.sql.startsWith('insert into sessions'));
    assert.ok(insert);
    assert.equal(insert.params[0], hashToken(token));
    assert.notEqual(insert.params[0], token);
    assert.equal(
      queries.some((q) => q.params.includes(token)),
      false,
      'the raw session token never reaches the database',
    );
  } finally {
    await app.close();
  }
});

test('officers and admin reach shared case routes; admin-only routes refuse officers', async () => {
  const officerToken = newSessionToken();
  const adminToken = newSessionToken();
  const officer = { ...PENDING_USER, status: 'APPROVED' };
  const admin = {
    id: '22222222-2222-4222-8222-222222222222',
    email: 'admin@goldenhour.example',
    name: 'Administrator',
    role: 'ADMIN',
    bank: null,
    bank_name: null,
    status: 'APPROVED',
  };
  const { pool } = fakePool([
    (sql, params) => {
      if (sql.includes('from sessions s')) {
        if (params[0] === hashToken(officerToken)) return { rows: [officer], rowCount: 1 };
        if (params[0] === hashToken(adminToken)) return { rows: [admin], rowCount: 1 };
      }
      return undefined;
    },
  ]);

  const app = Fastify();
  await registerPortal(app, pool);
  await app.ready();
  try {
    const pendingCases = await app.inject({
      method: 'GET',
      url: '/api/cases',
      cookies: { [SESSION_COOKIE]: officerToken },
    });
    assert.equal(pendingCases.statusCode, 200);
    assert.deepEqual(pendingCases.json(), []);

    const officerAdmin = await app.inject({
      method: 'GET',
      url: '/api/admin/overview',
      cookies: { [SESSION_COOKIE]: officerToken },
    });
    assert.equal(officerAdmin.statusCode, 403);

    const adminCases = await app.inject({
      method: 'GET',
      url: '/api/cases?q=100%25',
      cookies: { [SESSION_COOKIE]: adminToken },
    });
    assert.equal(adminCases.statusCode, 200);

    const adminUnknownOfficer = await app.inject({
      method: 'POST',
      url: '/api/admin/officers/not-a-uuid/status',
      cookies: { [SESSION_COOKIE]: adminToken },
      payload: { status: 'APPROVED' },
    });
    assert.equal(adminUnknownOfficer.statusCode, 404);

    const badStatus = await app.inject({
      method: 'POST',
      url: '/api/admin/officers/11111111-1111-4111-8111-111111111111/status',
      cookies: { [SESSION_COOKIE]: adminToken },
      payload: { status: 'PENDING' },
    });
    assert.equal(badStatus.statusCode, 400);
  } finally {
    await app.close();
  }
});

test('an encoded address cannot skip the sign-in and role checks', async () => {
  const token = newSessionToken();
  const { pool, queries } = fakePool([
    (sql, params) => {
      if (sql.includes('from sessions s') && params[0] === hashToken(token)) {
        return { rows: [{ ...PENDING_USER, status: 'APPROVED' }], rowCount: 1 };
      }
      return undefined;
    },
  ]);
  const app = Fastify();
  await registerPortal(app, pool);
  await app.ready();
  try {
    const before = queries.length;
    for (const url of ['/%61pi/admin/officers', '/api/%61dmin/officers', '/%61pi/cases', '/%61pi/%61dmin/overview']) {
      const visitor = await app.inject({ method: 'GET', url });
      assert.equal(visitor.statusCode, 401, `visitor ${url}`);
    }
    assert.equal(queries.length, before, 'a visitor without a session reads nothing');

    for (const url of ['/%61pi/admin/officers', '/api/%61dmin/officers', '/%61pi/%61dmin/overview']) {
      const officer = await app.inject({ method: 'GET', url, cookies: { [SESSION_COOKIE]: token } });
      assert.equal(officer.statusCode, 403, `officer ${url}`);
    }
    const approve = await app.inject({
      method: 'POST',
      url: '/%61pi/admin/officers/11111111-1111-4111-8111-111111111111/status',
      payload: { status: 'APPROVED' },
    });
    assert.equal(approve.statusCode, 401);
  } finally {
    await app.close();
  }
});

test('one address cannot lock a known officer out, and many addresses together are still limited', async () => {
  const password = 'correct horse battery';
  const row = { ...PENDING_USER, status: 'APPROVED', password_hash: await hashPassword(password) };
  const { pool } = fakePool([
    (sql, params) =>
      sql.includes('where lower(u.email) = $1') && params[0] === row.email ? { rows: [row], rowCount: 1 } : undefined,
  ]);
  const app = Fastify();
  await registerPortal(app, pool);
  await app.ready();
  const signIn = async (remoteAddress: string, email: string, attempt: string) =>
    (await app.inject({ method: 'POST', url: '/api/auth/signin', remoteAddress, payload: { email, password: attempt } })).statusCode;
  try {
    for (let i = 0; i < 10; i += 1) assert.equal(await signIn('203.0.113.1', row.email, 'wrong'), 401);
    assert.equal(await signIn('203.0.113.1', row.email, 'wrong'), 429, 'the guessing address is stopped');
    assert.equal(await signIn('203.0.113.1', 'other@neon.example', 'wrong'), 429, 'for every email');
    assert.equal(await signIn('198.51.100.1', row.email, password), 200, 'the officer still gets in');

    const target = 'target@neon.example';
    for (let i = 0; i < 100; i += 1) assert.equal(await signIn(`192.0.2.${i % 10}`, target, 'wrong'), 401, `attempt ${i + 1}`);
    assert.equal(await signIn('198.51.100.2', target, 'wrong'), 429, 'the email has its own, higher limit');
    assert.equal(await signIn('198.51.100.2', 'someone@neon.example', 'wrong'), 401, 'other emails are not affected');
  } finally {
    await app.close();
  }
});

function signedIn(users: Record<string, Record<string, unknown>>): Handler {
  return (sql, params) => {
    const token = Object.keys(users).find((key) => sql.includes('from sessions s') && params[0] === hashToken(key));
    return token ? { rows: [users[token]], rowCount: 1 } : undefined;
  };
}

function officerOf(bank: string) {
  return { ...PENDING_USER, bank, status: 'APPROVED' };
}

const ADMIN_USER = { ...PENDING_USER, role: 'ADMIN', bank: null, bank_name: null, status: 'APPROVED' };

/** Runs the portal's own query on an in-memory database, so a test checks who gets which rows. */
function runSql(db: DatabaseSync, sql: string, params: unknown[]): FakeResult {
  // SQLite has no casts, and its own like already ignores case.
  const translated = sql
    .replace(/::\w+/g, '')
    .replace(/\bilike\b/g, 'like')
    .replace(/\bjsonb_(typeof|array_length)\b/g, (_, name) => (name === 'typeof' ? 'json_type' : 'json_array_length'));
  const values = params.map((value) => (typeof value === 'boolean' ? Number(value) : value)) as SQLInputValue[];
  const rows = db.prepare(translated).all(Object.fromEntries(values.map((value, index) => [`$${index + 1}`, value])));
  return { rows: rows as Record<string, unknown>[], rowCount: rows.length };
}

const CASE_BANKS = [
  { case_id: 'case-1', bank: 'BCB', role: 'HOME' },
  { case_id: 'case-1', bank: 'NEON', role: 'HOLDER' },
  { case_id: 'case-2', bank: 'SKY', role: 'HOME' },
  { case_id: 'case-2', bank: 'BCB', role: 'HOLDER' },
];

test('officers get only the freezes and search hits that their bank may know about', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    create table case_banks (case_id, bank, role);
    create table freezes (run, freeze_id, case_id, account_id, bank, amount, kind, status, basis, evidence, expires_at, updated_at);
    create table cases (id, run, city_case_id, status, intent, outcome, summary, customer_id, customer_name, home_bank,
      claimed_amount, stolen_amount, frozen_amount default 0, confidence, urgent, unsure default '[]', message_to_caller,
      report_to_bank, opened_at default '2027-01-01', updated_at default '2027-01-01', closed_at);
    insert into cases (id, city_case_id, status, summary, customer_id, customer_name, home_bank) values
      ('case-1', 'K-1', 'OPEN', 'A fake lottery call', 'C-118', 'Rahima Khatun', 'BCB'),
      ('case-2', 'K-2', 'OPEN', 'A fake lottery prize', 'C-204', 'Rahima Begum', 'SKY');
    insert into freezes (freeze_id, case_id, account_id, bank, amount, status, updated_at) values
      ('FZ-1', 'case-1', 'NB-4471', 'NEON', 50000, 'ACTIVE', '2027-01-01'),
      ('FZ-2', 'case-1', 'DW-0090', 'DOEL', 35000, 'ACTIVE', '2027-01-01'),
      ('FZ-3', 'case-2', 'OH-1200', 'OHB', 12345, 'ACTIVE', '2027-01-01'),
      ('FZ-4', null, 'NB-7000', 'NEON', 700, 'ACTIVE', '2027-01-01');
  `);
  const insert = db.prepare('insert into case_banks values (?, ?, ?)');
  for (const row of CASE_BANKS) insert.run(row.case_id, row.bank, row.role);

  const tokens = { neon: newSessionToken(), bcb: newSessionToken(), sky: newSessionToken(), admin: newSessionToken() };
  const { pool } = fakePool([
    signedIn({
      [tokens.neon]: officerOf('NEON'),
      [tokens.bcb]: officerOf('BCB'),
      [tokens.sky]: officerOf('SKY'),
      [tokens.admin]: ADMIN_USER,
    }),
    (sql, params) => {
      if (/from (freezes|cases c)\s/.test(sql)) return runSql(db, sql, params);
      if (sql.includes('from case_banks where')) return { rows: CASE_BANKS, rowCount: CASE_BANKS.length };
      return undefined;
    },
  ]);
  const app = Fastify();
  await registerPortal(app, pool);
  await app.ready();
  const get = async (who: keyof typeof tokens, url: string) => {
    const res = await app.inject({ method: 'GET', url, cookies: { [SESSION_COOKIE]: tokens[who] } });
    assert.equal(res.statusCode, 200, `${who} ${url}`);
    return res.json() as Record<string, unknown>[];
  };
  try {
    const amounts = async (who: keyof typeof tokens) => (await get(who, '/api/freezes')).map((freeze) => freeze.amount);
    assert.deepEqual(await amounts('neon'), [50000, 35000, 700], 'own bank, and other banks on a shared case');
    assert.deepEqual(await amounts('sky'), [12345]);
    assert.deepEqual(await amounts('admin'), [50000, 35000, 12345, 700]);
    assert.deepEqual((await get('neon', '/api/freezes'))[1], { bank: 'DOEL', amount: 35000, status: 'ACTIVE' });

    const found = async (who: keyof typeof tokens, text: string) =>
      (await get(who, `/api/cases?q=${encodeURIComponent(text)}`)).map((item) => item.cityCaseId);
    for (const hidden of ['rahima', 'Khatun', 'C-118', 'lottery']) {
      assert.deepEqual(await found('neon', hidden), [], `NEON holds money on K-1 and must not find it by "${hidden}"`);
      assert.deepEqual(await found('bcb', hidden), ['K-1'], `BCB is the home bank of K-1 only: "${hidden}"`);
    }
    assert.deepEqual(await found('admin', 'rahima'), ['K-1', 'K-2']);
    assert.deepEqual(await found('neon', 'k-1'), ['K-1'], 'the case id is open to every bank on the case');
    assert.deepEqual(await found('bcb', 'k-'), ['K-1', 'K-2']);
    assert.deepEqual(await found('neon', 'K-2'), []);
  } finally {
    await app.close();
    db.close();
  }
});

test('a receiving bank learns neither the caller nor full account ids of other banks from a case', async () => {
  const caseId = '33333333-3333-4333-8333-333333333333';
  const at = new Date('2027-01-01T17:10:00Z');
  const caseRow = {
    id: caseId, run: caseId, city_case_id: 'K-1', status: 'OPEN', intent: 'THEFT_REPORT', outcome: null,
    summary: 'Rahima lost 85,000 Tk from BC-1029 to NB-4471.', customer_id: 'C-118', customer_name: 'Rahima Khatun',
    home_bank: 'BCB', claimed_amount: 85000, stolen_amount: 85000, frozen_amount: 0, confidence: '0.9', urgent: true,
    unsure: ['Khatun (C-118) could not name DW-0390'], message_to_caller: null, report_to_bank: null,
    opened_at: at, updated_at: at, closed_at: null,
  };
  const step = { at, city_at: at, result: 'OK', documents: [], evidence: [], data: {} };
  const steps = [
    { ...step, id: '1', kind: 'TRACE', bank: null, title: 'Followed the money of Rahima Khatun', detail: 'BC-1029 to NB-4471 to DW-0390' },
    { ...step, id: '2', kind: 'DECIDE', bank: null, title: 'Chose DW-0290', detail: 'C-118 never paid DW-0290 before' },
  ];
  const transfer = (ref: string, hop: number, from: string, fromBank: string, to: string, toBank: string) => ({
    ref, hop, at, amount: 50000, stolen_part: 50000, from_account: from, to_account: to, from_bank: fromBank, to_bank: toBank,
  });
  const transfers = [
    transfer('TX-1', 1, 'BC-1029', 'BCB', 'NB-4471', 'NEON'),
    transfer('TX-2', 2, 'NB-4471', 'NEON', 'DW-0390', 'DOEL'),
    transfer('TX-3', 3, 'DW-0390', 'DOEL', 'DW-0290', 'DOEL'),
    transfer('TX-4', 4, 'DW-0290', 'DOEL', 'NB-4471', 'NEON'),
  ];
  const tokens = { neon: newSessionToken(), bcb: newSessionToken(), admin: newSessionToken() };
  const answers: [string, Record<string, unknown>[]][] = [
    ['from cases c\n', [caseRow]],
    ['from cases where id', [caseRow]],
    ['from case_banks where', CASE_BANKS.slice(0, 2).map((row) => ({ ...row, case_id: caseId }))],
    ['from steps where', steps],
    ['from case_transfers where', transfers],
  ];
  const { pool } = fakePool([
    signedIn({ [tokens.neon]: officerOf('NEON'), [tokens.bcb]: officerOf('BCB'), [tokens.admin]: ADMIN_USER }),
    (sql) => {
      const answer = answers.find(([marker]) => sql.includes(marker));
      return answer ? { rows: answer[1], rowCount: answer[1].length } : undefined;
    },
  ]);
  const app = Fastify();
  await registerPortal(app, pool);
  await app.ready();
  const read = async (who: keyof typeof tokens, url: string) => {
    const res = await app.inject({ method: 'GET', url, cookies: { [SESSION_COOKIE]: tokens[who] } });
    assert.equal(res.statusCode, 200);
    return res.body;
  };
  try {
    for (const url of ['/api/cases', `/api/cases/${caseId}`]) {
      const neon = await read('neon', url);
      for (const secret of ['Rahima', 'Khatun', 'C-118', 'BC-1029', 'DW-0390', 'DW-0290']) {
        assert.equal(neon.includes(secret), false, `NEON reads ${secret} in ${url}`);
      }
      assert.ok(neon.includes('NB-4471'), 'its own account stays readable');

      const bcb = await read('bcb', url);
      for (const secret of ['NB-4471', 'DW-0390', 'DW-0290']) assert.equal(bcb.includes(secret), false, `BCB reads ${secret} in ${url}`);
      for (const own of ['Rahima Khatun', 'C-118', 'BC-1029']) assert.ok(bcb.includes(own), `BCB sees its customer: ${own}`);

      const admin = await read('admin', url);
      for (const text of ['Rahima Khatun', 'C-118', 'BC-1029', 'DW-0390']) assert.ok(admin.includes(text));
    }

    for (const who of ['neon', 'bcb', 'admin'] as const) {
      const detail = JSON.parse(await read(who, `/api/cases/${caseId}`)) as { transfers: { fromNode: number; toNode: number }[] };
      assert.deepEqual(
        detail.transfers.map((item) => [item.fromNode, item.toNode]),
        [[1, 2], [2, 3], [3, 4], [4, 2]],
        'DW-0390 and DW-0290 look the same when masked, but have their own numbers',
      );
    }
  } finally {
    await app.close();
  }
});

const CORRECTED_CASE = '33333333-3333-4333-8333-333333333333';
const UNKNOWN_ID = '44444444-4444-4444-8444-444444444444';

/** Case K-1 (caller at BCB, money at NEON and DOEL) with its decisions, on a database that runs the real queries. */
async function correctionsPortal() {
  const db = new DatabaseSync(':memory:');
  db.function('now', () => new Date().toISOString());
  db.function('gen_random_uuid', () => randomUUID());
  db.exec(`
    create table cases (id, customer_id, customer_name, home_bank, opened_at default '2027-01-01', updated_at default '2027-01-01');
    create table steps (id integer primary key, case_id, at default '2027-01-01', city_at, kind, title, detail, result, bank, documents, evidence, data);
    create table users (id, name);
    create table corrections (id default (gen_random_uuid()), case_id, bank, account_id, account_type, decided, should_be,
      signals, reason, created_by, created_at default (now()), unique (case_id, account_id));
    insert into cases (id, customer_id, customer_name, home_bank) values ('${CORRECTED_CASE}', 'C-118', 'Rahima Khatun', 'BCB');
    insert into users values ('${PENDING_USER.id}', '${PENDING_USER.name}');
  `);
  const judge = (bank: string, account_id: string, verdict: string, more = {}) => {
    const signals = [{ name: 'first-time payer tonight', weight: 2, note: 'BC-1029 never paid before.' }];
    db.prepare("insert into steps (case_id, kind, bank, data) values (?, 'ASSESS', ?, ?)")
      .run(CORRECTED_CASE, bank, JSON.stringify({ account_id, verdict, score: 5, signals, account_type: 'PERSONAL', ...more }));
  };
  judge('NEON', 'NB-4471', 'WATCH');
  judge('NEON', 'NB-4471', 'FREEZE');
  judge('NEON', 'NB-7000', 'WATCH', { correction: { decided: 'FREEZE' } });
  judge('DOEL', 'DW-0390', 'FREEZE');

  const tokens = {
    neon: newSessionToken(), bcb: newSessionToken(), sky: newSessionToken(), pending: newSessionToken(), admin: newSessionToken(),
  };
  const caseBanks = [['BCB', 'HOME'], ['NEON', 'HOLDER'], ['DOEL', 'HOLDER']];
  const { pool } = fakePool([
    signedIn({
      [tokens.neon]: officerOf('NEON'),
      [tokens.bcb]: officerOf('BCB'),
      [tokens.sky]: officerOf('SKY'),
      [tokens.pending]: PENDING_USER,
      [tokens.admin]: ADMIN_USER,
    }),
    (sql, params) => {
      if (sql.includes('from case_banks where')) {
        return { rows: caseBanks.map(([bank, role]) => ({ case_id: CORRECTED_CASE, bank, role })), rowCount: 3 };
      }
      if (!/(from|into) (cases|steps|corrections)\s/.test(sql)) return undefined;
      const { rows, rowCount } = runSql(db, sql, params);
      return { rows: rows.map((row) => (typeof row.data === 'string' ? { ...row, data: JSON.parse(row.data) } : row)), rowCount };
    },
  ]);
  const app = Fastify();
  await registerPortal(app, pool);
  await app.ready();

  type Who = keyof typeof tokens;
  const send = async (who: Who, method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object) => {
    const res = await app.inject({ method, url, cookies: { [SESSION_COOKIE]: tokens[who] }, payload });
    return { code: res.statusCode, body: res.json() };
  };
  return {
    correct: (who: Who, account_id: string, change: object = {}, caseId = CORRECTED_CASE) =>
      send(who, 'POST', `/api/cases/${caseId}/corrections`, { account_id, should_be: 'LEAVE', reason: 'Monthly rent', ...change }),
    remove: async (who: Who, id: string) => (await send(who, 'DELETE', `/api/corrections/${id}`)).code,
    seenBy: async (who: Who) =>
      (await send(who, 'GET', `/api/cases/${CORRECTED_CASE}`)).body.corrections.map((item: { accountId: string }) => item.accountId),
    saved: () => db.prepare('select * from corrections order by account_id').all(),
    close: async () => {
      await app.close();
      db.close();
    },
  };
}

test('an officer corrects only decisions about accounts of their own bank, on cases it may open', async () => {
  const portal = await correctionsPortal();
  try {
    assert.equal((await portal.correct('sky', 'NB-4471')).code, 404, 'SKY has no part in this case');
    assert.equal((await portal.correct('admin', 'NB-4471', {}, UNKNOWN_ID)).code, 404);
    assert.equal((await portal.correct('neon', 'NB-4471', {}, 'K-1')).code, 404);
    assert.equal((await portal.correct('pending', 'NB-4471')).code, 403);

    const unknown = await portal.correct('neon', 'NB-9999');
    assert.equal(unknown.code, 409);
    assert.deepEqual(await portal.correct('neon', 'DW-0390'), unknown, 'the account of another bank looks like an unknown one');
    assert.equal((await portal.correct('bcb', 'NB-4471')).code, 409, "not even for the caller's bank");

    for (const bad of [{ reason: '  ' }, { reason: 'x'.repeat(501) }, { should_be: 'FREEZE' }, { should_be: 'CLOSE' }]) {
      assert.equal((await portal.correct('neon', 'NB-4471', bad)).code, 400, JSON.stringify(bad).slice(0, 40));
    }
    assert.deepEqual(portal.saved(), []);

    const made = await portal.correct('neon', 'NB-4471', { decided: 'LEAVE', signals: [], bank: 'DOEL', account_type: 'AGENT' });
    assert.equal(made.code, 201);
    assert.equal(made.body.createdByName, PENDING_USER.name);
    const { id, created_at, ...row } = portal.saved()[0];
    assert.deepEqual(row, {
      case_id: CORRECTED_CASE, bank: 'NEON', account_id: 'NB-4471', account_type: 'PERSONAL', decided: 'FREEZE', should_be: 'LEAVE',
      signals: '[{"name":"first-time payer tonight","weight":2}]', reason: 'Monthly rent', created_by: PENDING_USER.id,
    }, 'everything but the correction itself comes from the newest step');
  } finally {
    await portal.close();
  }
});

test('a correction is seen and removed only by its own bank and an admin', async () => {
  const portal = await correctionsPortal();
  try {
    const { id } = (await portal.correct('neon', 'NB-4471')).body;
    await portal.correct('admin', 'DW-0390');
    assert.deepEqual(await portal.seenBy('neon'), ['NB-4471']);
    assert.deepEqual(await portal.seenBy('bcb'), []);
    assert.deepEqual((await portal.seenBy('admin')).sort(), ['DW-0390', 'NB-4471']);

    assert.equal(await portal.remove('bcb', id), 404);
    assert.equal(await portal.remove('neon', 'not-an-id'), 404);
    assert.equal(await portal.remove('neon', id), 200);
    assert.equal(await portal.remove('neon', id), 404);
    const [left] = portal.saved();
    assert.equal(left.account_id, 'DW-0390');
    assert.equal(await portal.remove('neon', String(left.id)), 404, 'DOEL owns it');
    assert.equal(await portal.remove('admin', String(left.id)), 200);
  } finally {
    await portal.close();
  }
});

test("a second correction replaces the first, keeps the system's own verdict, and tells a bank no more than it may know", async () => {
  const portal = await correctionsPortal();
  try {
    await portal.correct('neon', 'NB-7000');
    const reason = 'Rahima Khatun paid NB-7000 from BC-1029 before, call 01712345678';
    const { body } = await portal.correct('admin', 'NB-7000', { should_be: 'FREEZE', reason });
    assert.equal(body.reason, 'the caller paid NB-7000 from BC-**29 before, call [redacted]');
    const rows = portal.saved();
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0].decided, rows[0].should_be], ['FREEZE', 'FREEZE'], 'WATCH came from an earlier correction');
  } finally {
    await portal.close();
  }
});
