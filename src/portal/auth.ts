import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import type { Viewer } from './access.ts';
import { firstIssue } from './util.ts';

const scrypt = promisify(scryptCallback) as (password: string, salt: Buffer, keylen: number) => Promise<Buffer>;

const SALT_BYTES = 16;
const KEY_BYTES = 64;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const key = await scrypt(password, salt, KEY_BYTES);
  return `scrypt$${salt.toString('hex')}$${key.toString('hex')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  if (!/^[0-9a-f]+$/i.test(parts[1]) || !/^[0-9a-f]+$/i.test(parts[2])) return false;
  const salt = Buffer.from(parts[1], 'hex');
  const expected = Buffer.from(parts[2], 'hex');
  if (salt.length === 0 || expected.length === 0) return false;
  const actual = await scrypt(password, salt, expected.length);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function newSessionToken(): string {
  return randomBytes(32).toString('base64url');
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export const SESSION_COOKIE = 'gh_session';
export const SESSION_HOURS = 12;

function cookieSecure(): boolean {
  return process.env.NODE_ENV === 'production';
}

function sessionCookieOptions() {
  return {
    httpOnly: true,
    sameSite: 'lax' as const,
    secure: cookieSecure(),
    path: '/',
    maxAge: SESSION_HOURS * 60 * 60,
  };
}

export type UserRole = 'ADMIN' | 'OFFICER';
export type UserStatus = 'PENDING' | 'APPROVED' | 'SUSPENDED';

/** A suspended bank closes its officers' portal without changing their stored status. */
export function effectiveStatus(
  role: UserRole,
  status: UserStatus,
  bankPortalStatus: string | null | undefined,
): UserStatus {
  if (role === 'OFFICER' && bankPortalStatus === 'SUSPENDED') return 'SUSPENDED';
  return status;
}

export interface SessionUser {
  id: string;
  email: string;
  name: string;
  role: UserRole;
  bank: string | null;
  bankName: string | null;
  status: UserStatus;
}

export function publicUser(user: SessionUser) {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    bank: user.bank,
    bankName: user.bankName,
    status: user.status,
  };
}

export function viewerOf(user: SessionUser): Viewer {
  return { role: user.role, bank: user.bank, name: user.name };
}

declare module 'fastify' {
  interface FastifyRequest {
    portalUser: SessionUser | null;
  }
}

export function currentUser(req: FastifyRequest): SessionUser {
  if (!req.portalUser) throw new Error('portalUser missing: auth hook did not run');
  return req.portalUser;
}

/** The officer's bank, or null after replying 403 (admins and bankless users are refused). */
export function officerBank(user: SessionUser, reply: FastifyReply): string | null {
  if (user.role !== 'OFFICER' || !user.bank) {
    reply.code(403).send({ error: 'Only bank officers can use this.' });
    return null;
  }
  return user.bank;
}

// ---------- origin check for state-changing requests ----------

const STATE_CHANGING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export function originAllowed(method: string, origin: string | undefined, host: string | undefined): boolean {
  if (!STATE_CHANGING.has(method.toUpperCase())) return true;
  if (!origin) return true;
  if (!host) return false;
  try {
    return new URL(origin).host.toLowerCase() === host.toLowerCase();
  } catch {
    return false;
  }
}

// ---------- status gate ----------

export function isPublicApi(method: string, path: string): boolean {
  const p = path.split('?')[0];
  const m = method.toUpperCase();
  if (p === '/api/banks' && m === 'GET') return true;
  if (p === '/api/auth/signup' && m === 'POST') return true;
  if (p === '/api/auth/signin' && m === 'POST') return true;
  if (p === '/api/auth/signout' && m === 'POST') return true;
  return false;
}

/**
 * Public endpoints are open to anyone. Otherwise a signed-in user needs APPROVED status;
 * PENDING and SUSPENDED users may only read /api/me and sign out. Admin paths need ADMIN.
 */
export function canAccessApi(user: SessionUser | null, method: string, path: string): boolean {
  const p = path.split('?')[0];
  const m = method.toUpperCase();
  if (isPublicApi(m, p)) return true;
  if (!user) return false;
  if (m === 'GET' && p === '/api/me') return true;
  if (user.status !== 'APPROVED') return false;
  if (p === '/api/admin' || p.startsWith('/api/admin/')) return user.role === 'ADMIN';
  return true;
}

export function accessDeniedMessage(user: SessionUser): string {
  if (user.status === 'PENDING') return 'Your account is waiting for administrator approval.';
  if (user.status === 'SUSPENDED') return 'Your account is suspended.';
  return 'You do not have access to this resource.';
}

// ---------- in-memory rate limiter ----------

export class RateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly limit = 10,
    private readonly windowMs = 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  /** Records one attempt under every key if all keys are under their limit. */
  hit(keys: readonly string[]): boolean {
    const at = this.now();
    const cutoff = at - this.windowMs;
    for (const key of keys) {
      const recent = (this.hits.get(key) ?? []).filter((t) => t > cutoff);
      this.hits.set(key, recent);
      if (recent.length >= this.limit) return false;
    }
    for (const key of keys) {
      this.hits.get(key)!.push(at);
    }
    if (this.hits.size > 5000) this.prune(cutoff);
    return true;
  }

  private prune(cutoff: number): void {
    for (const [key, times] of this.hits) {
      if (times.every((t) => t <= cutoff)) this.hits.delete(key);
    }
  }
}

export const RATE_LIMIT_MESSAGE = 'Too many attempts. Please wait a minute and try again.';

// ---------- sessions ----------

function sessionTokenFrom(req: FastifyRequest): string | null {
  const cookies = (req as FastifyRequest & { cookies?: Record<string, string | undefined> }).cookies;
  return cookies?.[SESSION_COOKIE] ?? null;
}

export async function loadSessionUser(req: FastifyRequest, db: pg.Pool): Promise<SessionUser | null> {
  const token = sessionTokenFrom(req);
  if (!token) return null;
  const { rows } = await db.query(
    `select u.id, u.email, u.name, u.role, u.bank, u.status, b.name as bank_name, b.portal_status
     from sessions s
     join users u on u.id = s.user_id
     left join banks b on b.id = u.bank
     where s.token_hash = $1 and s.expires_at > now()`,
    [hashToken(token)],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role,
    bank: row.bank,
    bankName: row.bank_name,
    status: effectiveStatus(row.role, row.status, row.portal_status),
  };
}

async function createSession(db: pg.Pool, userId: string): Promise<string> {
  const token = newSessionToken();
  const expiresAt = new Date(Date.now() + SESSION_HOURS * 60 * 60 * 1000);
  await db.query('insert into sessions (token_hash, user_id, expires_at) values ($1, $2, $3)', [
    hashToken(token),
    userId,
    expiresAt,
  ]);
  return token;
}

// ---------- routes ----------

const emailSchema = z.string().trim().toLowerCase().max(254).pipe(z.email('A valid email is required'));

const signupSchema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(200, 'Name is too long'),
  email: emailSchema,
  password: z.string().min(8, 'Password must be at least 8 characters').max(200, 'Password is too long'),
  bank: z.string().trim().min(1, 'Bank is required').max(20),
});

const signinSchema = z.object({
  email: z.string().trim().toLowerCase().min(1).max(254),
  password: z.string().min(1).max(200),
});

function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === '23505';
}

export async function registerAuth(
  portal: FastifyInstance,
  db: pg.Pool,
  limiter: RateLimiter,
  emailLimiter: RateLimiter,
): Promise<void> {
  portal.post('/api/auth/signup', async (req, reply) => {
    if (!limiter.hit([`signup:ip:${req.ip}`])) return reply.code(429).send({ error: RATE_LIMIT_MESSAGE });

    const parsed = signupSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: firstIssue(parsed.error) });
    const { name, email, password, bank } = parsed.data;

    const bankRow = await db.query('select id, name from banks where id = $1', [bank]);
    if (bankRow.rowCount === 0) return reply.code(400).send({ error: 'Unknown bank' });

    const passwordHash = await hashPassword(password);
    try {
      const { rows } = await db.query(
        `insert into users (name, email, password_hash, role, bank, status)
         values ($1, $2, $3, 'OFFICER', $4, 'PENDING')
         returning id, name, email, role, bank, status`,
        [name, email, passwordHash, bank],
      );
      const row = rows[0];
      return reply.code(201).send({
        user: {
          id: row.id,
          name: row.name,
          email: row.email,
          role: row.role,
          bank: row.bank,
          bankName: bankRow.rows[0].name,
          status: row.status,
        },
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        return reply.code(409).send({ error: 'An account with this email already exists.' });
      }
      throw error;
    }
  });

  portal.post('/api/auth/signin', async (req, reply) => {
    const raw = req.body as { email?: unknown } | null | undefined;
    const emailKey = raw && typeof raw.email === 'string' ? raw.email.trim().toLowerCase() : null;
    const keys = [`signin:ip:${req.ip}`];
    if (emailKey) keys.push(`signin:ip+email:${req.ip}|${emailKey}`);
    // The email alone gets only the high limit, or anybody could lock a known user out.
    if (!limiter.hit(keys) || (emailKey && !emailLimiter.hit([`signin:email:${emailKey}`]))) {
      return reply.code(429).send({ error: RATE_LIMIT_MESSAGE });
    }

    const parsed = signinSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'Email and password are required.' });
    const { email, password } = parsed.data;

    const { rows } = await db.query(
      `select u.id, u.email, u.name, u.password_hash, u.role, u.bank, u.status, b.name as bank_name, b.portal_status
       from users u
       left join banks b on b.id = u.bank
       where lower(u.email) = $1`,
      [email],
    );
    const row = rows[0];
    if (!row || !(await verifyPassword(password, row.password_hash))) {
      return reply.code(401).send({ error: 'Incorrect email or password.' });
    }

    await db.query('delete from sessions where expires_at <= now()');
    const token = await createSession(db, row.id);
    reply.setCookie(SESSION_COOKIE, token, sessionCookieOptions());
    return reply.send({
      user: {
        id: row.id,
        name: row.name,
        email: row.email,
        role: row.role,
        bank: row.bank,
        bankName: row.bank_name,
        status: effectiveStatus(row.role, row.status, row.portal_status),
      },
    });
  });

  portal.post('/api/auth/signout', async (req, reply) => {
    const token = sessionTokenFrom(req);
    if (token) await db.query('delete from sessions where token_hash = $1', [hashToken(token)]);
    reply.clearCookie(SESSION_COOKIE, {
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      secure: cookieSecure(),
    });
    return reply.send({ ok: true });
  });

  portal.get('/api/me', async (req, reply) => {
    const user = req.portalUser;
    if (!user) return reply.code(401).send({ error: 'Sign in required.' });
    return reply.send({ user: publicUser(user) });
  });

  portal.get('/api/banks', async (_req, reply) => {
    const { rows } = await db.query('select id, name from banks order by name');
    return reply.send(rows.map((row) => ({ id: row.id, name: row.name })));
  });
}
