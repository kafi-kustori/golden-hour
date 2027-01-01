import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { registerAdmin } from './admin.ts';
import {
  accessDeniedMessage,
  canAccessApi,
  loadSessionUser,
  originAllowed,
  RateLimiter,
  registerAuth,
} from './auth.ts';
import { registerCases } from './cases.ts';
import { registerCorrections } from './corrections.ts';
import { registerDocuments } from './documents.ts';
import { registerNotices } from './notices.ts';
import { seedPortal } from './seed.ts';

const WEB_DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../web/dist');

async function registerWeb(app: FastifyInstance): Promise<void> {
  const hasDist = existsSync(path.join(WEB_DIST, 'index.html'));
  if (hasDist) await app.register(fastifyStatic, { root: WEB_DIST, wildcard: false });

  app.setNotFoundHandler((req, reply) => {
    const urlPath = req.url.split('?')[0];
    const isApi = urlPath === '/api' || urlPath.startsWith('/api/');
    if (!isApi && req.method === 'GET' && hasDist) {
      return reply.code(200).type('text/html').sendFile('index.html');
    }
    return reply.code(404).send({ error: 'Not found.' });
  });
}

export async function registerPortal(app: FastifyInstance, db: pg.Pool): Promise<void> {
  await seedPortal(db);
  const limiter = new RateLimiter(10, 60_000);
  // 100 is ten addresses at their full rate, so no single address can use up the tries of an email.
  const emailLimiter = new RateLimiter(100, 60_000);

  await app.register(async (portal) => {
    if (!portal.hasReplyDecorator('setCookie')) await portal.register(cookie);
    if (!portal.hasRequestDecorator('portalUser')) portal.decorateRequest('portalUser', null);

    portal.addHook('onRequest', async (req, reply) => {
      if (!originAllowed(req.method, req.headers.origin, req.headers.host)) {
        return reply.code(403).send({ error: 'Origin not allowed.' });
      }
      // The router decodes the address (/%61pi is /api), so only the matched route is trusted here.
      const route = req.routeOptions.url ?? '';
      req.portalUser = await loadSessionUser(req, db);
      if (!canAccessApi(req.portalUser, req.method, route)) {
        if (!req.portalUser) return reply.code(401).send({ error: 'Sign in required.' });
        return reply.code(403).send({ error: accessDeniedMessage(req.portalUser) });
      }
    });

    portal.setErrorHandler((error, request, reply) => {
      const details = error as { statusCode?: unknown; message?: unknown };
      const statusCode =
        typeof details.statusCode === 'number' && details.statusCode >= 400 && details.statusCode < 500
          ? details.statusCode
          : 500;
      if (statusCode === 500) {
        request.log.error(error);
        return reply.code(500).send({ error: 'Something went wrong.' });
      }
      const message = typeof details.message === 'string' ? details.message : 'Bad request';
      return reply.code(statusCode).send({ error: message });
    });

    await registerAuth(portal, db, limiter, emailLimiter);
    await registerCases(portal, db);
    await registerCorrections(portal, db);
    await portal.register(async (adminOnly) => {
      adminOnly.addHook('onRequest', async (req, reply) => {
        if (req.portalUser?.role !== 'ADMIN' || req.portalUser.status !== 'APPROVED') {
          return reply.code(403).send({ error: 'Administrators only.' });
        }
      });
      await registerAdmin(adminOnly, db);
    });
    await registerNotices(portal, db);
    await registerDocuments(portal);
  });

  await registerWeb(app);
}
