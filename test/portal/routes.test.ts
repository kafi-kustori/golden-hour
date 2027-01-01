import assert from 'node:assert/strict';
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
