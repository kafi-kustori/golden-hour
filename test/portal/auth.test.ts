import assert from 'node:assert/strict';
import test from 'node:test';
import {
  RateLimiter,
  accessDeniedMessage,
  canAccessApi,
  hashPassword,
  hashToken,
  newSessionToken,
  originAllowed,
  verifyPassword,
  type SessionUser,
} from '../../src/portal/auth.ts';

function user(overrides: Partial<SessionUser> = {}): SessionUser {
  return {
    id: 'user-1',
    email: 'officer@bcb.example',
    name: 'BCB Officer',
    role: 'OFFICER',
    bank: 'BCB',
    bankName: 'Byte City Bank',
    status: 'APPROVED',
    ...overrides,
  };
}

test('hashPassword produces a salted scrypt hash that verifies', async () => {
  const first = await hashPassword('correct horse battery');
  const second = await hashPassword('correct horse battery');

  assert.match(first, /^scrypt\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
  assert.notEqual(first, second, 'each hash uses a fresh salt');
  assert.equal(first.includes('correct horse battery'), false);
  assert.equal(await verifyPassword('correct horse battery', first), true);
  assert.equal(await verifyPassword('correct horse battery', second), true);
});

test('verifyPassword rejects wrong passwords and malformed stored values', async () => {
  const stored = await hashPassword('s3cret-password');

  assert.equal(await verifyPassword('wrong-password', stored), false);
  assert.equal(await verifyPassword('S3cret-password', stored), false);
  assert.equal(await verifyPassword('', stored), false);

  for (const malformed of ['', 'plain-text', 'bcrypt$aa$bb', 'scrypt$aa', 'scrypt$zz$zz', 'scrypt$$']) {
    assert.equal(await verifyPassword('s3cret-password', malformed), false, malformed);
  }
});

test('session tokens are random 32-byte values stored only as sha256', () => {
  const a = newSessionToken();
  const b = newSessionToken();

  assert.notEqual(a, b);
  assert.equal(Buffer.from(a, 'base64url').length, 32);

  const hash = hashToken(a);
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(hashToken(a), hash);
  assert.notEqual(hash, a);
  assert.notEqual(hashToken(a), hashToken(b));
});

test('status gate: PENDING and SUSPENDED officers can only read /api/me and sign out', () => {
  for (const status of ['PENDING', 'SUSPENDED'] as const) {
    const officer = user({ status });
    assert.equal(canAccessApi(officer, 'GET', '/api/me'), true, status);
    assert.equal(canAccessApi(officer, 'GET', '/api/me?ts=1'), true, status);
    assert.equal(canAccessApi(officer, 'POST', '/api/auth/signout'), true, status);

    for (const [method, path] of [
      ['GET', '/api/runs'],
      ['GET', '/api/cases'],
      ['GET', '/api/cases/case-1'],
      ['GET', '/api/freezes'],
      ['GET', '/api/notices'],
      ['POST', '/api/notices'],
      ['GET', '/api/documents'],
      ['GET', '/api/admin/overview'],
    ] as const) {
      assert.equal(canAccessApi(officer, method, path), false, `${status} ${method} ${path}`);
    }
  }
});

test('status gate: approved officers reach officer routes but not admin routes', () => {
  const officer = user();
  assert.equal(canAccessApi(officer, 'GET', '/api/cases'), true);
  assert.equal(canAccessApi(officer, 'GET', '/api/cases/case-1'), true);
  assert.equal(canAccessApi(officer, 'GET', '/api/runs'), true);
  assert.equal(canAccessApi(officer, 'GET', '/api/freezes'), true);
  assert.equal(canAccessApi(officer, 'POST', '/api/notices'), true);
  assert.equal(canAccessApi(officer, 'PUT', '/api/notices/notice-1'), true);
  assert.equal(canAccessApi(officer, 'DELETE', '/api/notices/notice-1'), true);
  assert.equal(canAccessApi(officer, 'GET', '/api/documents'), true);

  assert.equal(canAccessApi(officer, 'GET', '/api/admin/overview'), false);
  assert.equal(canAccessApi(officer, 'GET', '/api/admin/officers'), false);
  assert.equal(canAccessApi(officer, 'POST', '/api/admin/officers/user-2/status'), false);
  assert.equal(canAccessApi(officer, 'GET', '/api/admin'), false);
});

test('status gate: admin reaches admin and shared routes', () => {
  const admin = user({ role: 'ADMIN', bank: null, bankName: null, email: 'admin@goldenhour.example' });
  assert.equal(canAccessApi(admin, 'GET', '/api/admin/overview'), true);
  assert.equal(canAccessApi(admin, 'GET', '/api/admin/banks'), true);
  assert.equal(canAccessApi(admin, 'GET', '/api/admin/failures'), true);
  assert.equal(canAccessApi(admin, 'POST', '/api/admin/officers/user-2/status'), true);
  assert.equal(canAccessApi(admin, 'GET', '/api/cases'), true);
  assert.equal(canAccessApi(admin, 'GET', '/api/runs'), true);
  assert.equal(canAccessApi(admin, 'GET', '/api/me'), true);
});

test('status gate: anonymous users only reach public endpoints', () => {
  assert.equal(canAccessApi(null, 'POST', '/api/auth/signin'), true);
  assert.equal(canAccessApi(null, 'POST', '/api/auth/signup'), true);
  assert.equal(canAccessApi(null, 'POST', '/api/auth/signout'), true);
  assert.equal(canAccessApi(null, 'GET', '/api/banks'), true);

  assert.equal(canAccessApi(null, 'GET', '/api/me'), false);
  assert.equal(canAccessApi(null, 'GET', '/api/cases'), false);
  assert.equal(canAccessApi(null, 'GET', '/api/banks/extra'), false);
  assert.equal(canAccessApi(null, 'GET', '/api/auth/signin'), false);
});

test('accessDeniedMessage explains pending and suspended states', () => {
  assert.match(accessDeniedMessage(user({ status: 'PENDING' })), /waiting/i);
  assert.match(accessDeniedMessage(user({ status: 'SUSPENDED' })), /suspended/i);
  assert.match(accessDeniedMessage(user()), /access/i);
});

test('originAllowed rejects mismatched Origins on state-changing requests only', () => {
  assert.equal(originAllowed('POST', 'http://localhost:9000', 'localhost:9000'), true);
  assert.equal(originAllowed('PUT', 'https://portal.example', 'PORTAL.example'), true);
  assert.equal(originAllowed('DELETE', undefined, 'localhost:9000'), true);
  assert.equal(originAllowed('GET', 'https://evil.example', 'localhost:9000'), true);
  assert.equal(originAllowed('HEAD', 'https://evil.example', 'localhost:9000'), true);

  assert.equal(originAllowed('POST', 'https://evil.example', 'localhost:9000'), false);
  assert.equal(originAllowed('POST', 'http://localhost:9001', 'localhost:9000'), false);
  assert.equal(originAllowed('PATCH', 'http://localhost:9000', 'localhost:9000'), true);
  assert.equal(originAllowed('POST', 'null', 'localhost:9000'), false);
  assert.equal(originAllowed('POST', 'http://localhost:9000', undefined), false);
  assert.equal(originAllowed('POST', 'not a url', 'localhost:9000'), false);
});

test('RateLimiter allows ten attempts per window and blocks the eleventh', () => {
  let now = 1_000_000;
  const limiter = new RateLimiter(10, 60_000, () => now);

  for (let i = 0; i < 10; i += 1) {
    assert.equal(limiter.hit(['signin:ip:1.2.3.4']), true, `attempt ${i + 1}`);
  }
  assert.equal(limiter.hit(['signin:ip:1.2.3.4']), false);
  assert.equal(limiter.hit(['signin:ip:5.6.7.8']), true, 'other IPs are independent');

  now += 59_999;
  assert.equal(limiter.hit(['signin:ip:1.2.3.4']), false);

  now += 2;
  assert.equal(limiter.hit(['signin:ip:1.2.3.4']), true, 'window slides past old attempts');
});

test('RateLimiter applies sign-in limits by email as well as by IP and does not consume a key when blocked', () => {
  const limiter = new RateLimiter(3, 60_000, () => 5_000);

  for (let i = 0; i < 3; i += 1) {
    assert.equal(limiter.hit(['ip:1', 'email:a@x.test']), true);
  }
  // The IP is exhausted, so the attempt is rejected without counting email:b@x.test.
  assert.equal(limiter.hit(['ip:1', 'email:b@x.test']), false);
  assert.equal(limiter.hit(['email:b@x.test']), true);
  // The email is exhausted even from another IP.
  assert.equal(limiter.hit(['ip:2', 'email:a@x.test']), false);
});
