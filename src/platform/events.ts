import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { CityEvent } from '../shared/types';
import type { Config } from './config';
import type { Db } from './db';
import { log as defaultLog, type Logger } from './log';
import { persistEvent } from './repo/runs';

const envelopeSchema = z.object({
  run_id: z.string().min(1),
  n: z.number().int().min(0),
  kind: z.string().min(1),
  at: z.string().min(1),
}).passthrough();

export interface EventsDeps {
  config: Pick<Config, 'cityUrl' | 'cityKey'>;
  db: Db;
  onSaved?: (runUuid: string) => void | Promise<void>;
  log?: Logger;
}

function sameSecret(a: string, b: string): boolean {
  // Hashing first keeps the comparison constant-time even for different lengths.
  const left = createHash('sha256').update(a).digest();
  const right = createHash('sha256').update(b).digest();
  return timingSafeEqual(left, right);
}

function isAuthorized(header: string | undefined, cityKey: string): boolean {
  if (!cityKey || typeof header !== 'string') return false;
  return sameSecret(header, `Bearer ${cityKey}`);
}

export function registerEvents(app: FastifyInstance, deps: EventsDeps): void {
  const logger = deps.log ?? defaultLog;

  app.post('/events', async (request, reply) => {
    if (!isAuthorized(request.headers.authorization, deps.config.cityKey)) {
      return reply.code(401).send({ error: 'UNAUTHORIZED' });
    }

    const parsed = envelopeSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_EVENT' });
    }
    const event = parsed.data as unknown as CityEvent;

    if (event.kind === 'CONNECTION_CHECK') {
      return reply.code(200).send({ ok: true });
    }

    let runUuid: string;
    try {
      const saved = await persistEvent(deps.db, deps.config.cityUrl, event);
      runUuid = saved.runId;
    } catch (error) {
      logger.error('failed to save event', {
        error,
        run: event.run_id,
        n: event.n,
        kind: event.kind,
      });
      return reply.code(500).send({ error: 'SAVE_FAILED' });
    }

    reply.raw.once('finish', () => {
      if (!deps.onSaved) return;
      void Promise.resolve()
        .then(() => deps.onSaved?.(runUuid))
        .catch((error) => {
          logger.error('onSaved failed', { error, run: event.run_id });
        });
    });
    return reply.code(200).send({ ok: true });
  });
}
