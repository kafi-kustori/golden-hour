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

const BANKS = new Map<string, string>([
  ['BCB', 'APPROVED'],
  ['NEON', 'APPROVED'],
]);

const NEON_OFFICER = {
  id: '11111111-1111-4111-8111-111111111111',
  email: 'neon@bank.example',
  name: 'Neon Officer',
  role: 'OFFICER',
  bank: 'NEON',
  bank_name: 'Neon Bank',
  status: 'APPROVED',
};

const BCB_OFFICER = {
  id: '22222222-2222-4222-8222-222222222222',
  email: 'bcb@bank.example',
  name: 'BCB Officer',
  role: 'OFFICER',
  bank: 'BCB',
  bank_name: 'Byte City Bank',
  status: 'APPROVED',
};

const ADMIN_USER = {
  id: '33333333-3333-4333-8333-333333333333',
  email: 'admin@goldenhour.example',
  name: 'Administrator',
  role: 'ADMIN',
  bank: null,
  bank_name: null,
  status: 'APPROVED',
};

function fakePool(users: Map<string, Record<string, unknown>>) {
  const pool = {
    async query(sql: string, params: unknown[] = []): Promise<FakeResult> {
      if (sql.includes('from sessions s')) {
        const user = users.get(String(params[0]));
        if (!user) return { rows: [], rowCount: 0 };
        const bank = user.bank ? BANKS.get(String(user.bank)) : null;
        return { rows: [{ ...user, portal_status: bank ?? null }], rowCount: 1 };
      }
      if (sql.includes('update banks set portal_status')) {
        const id = String(params[1]);
        if (!BANKS.has(id)) return { rows: [], rowCount: 0 };
        BANKS.set(id, String(params[0]));
        return {
          rows: [{ id, name: id === 'NEON' ? 'Neon Bank' : 'Byte City Bank', portal_status: params[0] }],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 0 };
    },
  };
  return pool as unknown as pg.Pool;
}

function portalWithTokens() {
  const userTokens = new Map<string, Record<string, unknown>>();
  const tokens = {
    neon: newSessionToken(),
    bcb: newSessionToken(),
    admin: newSessionToken(),
  };
  userTokens.set(hashToken(tokens.neon), NEON_OFFICER);
  userTokens.set(hashToken(tokens.bcb), BCB_OFFICER);
  userTokens.set(hashToken(tokens.admin), ADMIN_USER);
  return { pool: fakePool(userTokens), tokens };
}

test('suspending a bank closes its officers only, and approving it restores access', async () => {
  BANKS.set('NEON', 'APPROVED');
  BANKS.set('BCB', 'APPROVED');
  const { pool, tokens } = portalWithTokens();
  const app = Fastify();
  await registerPortal(app, pool);
  await app.ready();
  try {
    const suspend = await app.inject({
      method: 'POST',
      url: '/api/admin/banks/NEON/status',
      cookies: { [SESSION_COOKIE]: tokens.admin },
      payload: { status: 'SUSPENDED' },
    });
    assert.equal(suspend.statusCode, 200);
    assert.deepEqual(suspend.json(), { id: 'NEON', name: 'Neon Bank', status: 'SUSPENDED' });

    const neonBlocked = await app.inject({
      method: 'GET',
      url: '/api/cases',
      cookies: { [SESSION_COOKIE]: tokens.neon },
    });
    assert.equal(neonBlocked.statusCode, 403);

    const bcbAllowed = await app.inject({
      method: 'GET',
      url: '/api/cases',
      cookies: { [SESSION_COOKIE]: tokens.bcb },
    });
    assert.equal(bcbAllowed.statusCode, 200);

    const approve = await app.inject({
      method: 'POST',
      url: '/api/admin/banks/NEON/status',
      cookies: { [SESSION_COOKIE]: tokens.admin },
      payload: { status: 'APPROVED' },
    });
    assert.equal(approve.statusCode, 200);

    const neonBack = await app.inject({
      method: 'GET',
      url: '/api/cases',
      cookies: { [SESSION_COOKIE]: tokens.neon },
    });
    assert.equal(neonBack.statusCode, 200);
  } finally {
    await app.close();
  }
});

test('an officer cannot change a bank status, a wrong status is rejected and an unknown bank is not found', async () => {
  BANKS.set('NEON', 'APPROVED');
  const { pool, tokens } = portalWithTokens();
  const app = Fastify();
  await registerPortal(app, pool);
  await app.ready();
  try {
    const officer = await app.inject({
      method: 'POST',
      url: '/api/admin/banks/NEON/status',
      cookies: { [SESSION_COOKIE]: tokens.neon },
      payload: { status: 'SUSPENDED' },
    });
    assert.equal(officer.statusCode, 403);

    const wrong = await app.inject({
      method: 'POST',
      url: '/api/admin/banks/NEON/status',
      cookies: { [SESSION_COOKIE]: tokens.admin },
      payload: { status: 'PENDING' },
    });
    assert.equal(wrong.statusCode, 400);

    const unknown = await app.inject({
      method: 'POST',
      url: '/api/admin/banks/UNKNOWN/status',
      cookies: { [SESSION_COOKIE]: tokens.admin },
      payload: { status: 'SUSPENDED' },
    });
    assert.equal(unknown.statusCode, 404);
    assert.equal(BANKS.get('NEON'), 'APPROVED');
  } finally {
    await app.close();
  }
});
