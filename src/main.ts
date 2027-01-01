import Fastify from 'fastify';
import { CityClient } from './platform/city';
import { loadConfig } from './platform/config';
import { createDb, migrate } from './platform/db';
import { registerEvents } from './platform/events';
import { createLlm } from './platform/llm';
import { log } from './platform/log';
import {
  createProcessor, type EventContext, type ProcessorHandlers,
} from './platform/processor';
import { createRecovery } from './platform/recovery';
import { createScheduler } from './platform/scheduler';
import type { CityEvent, MessageEvent } from './shared/types';

interface EngineLike {
  onMessage?: (event: MessageEvent, ctx: EventContext) => void | Promise<void>;
  onEvent?: (event: CityEvent, ctx: EventContext) => void | Promise<void>;
  boot?: () => void | Promise<void>;
}

function isModuleNotFound(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND') return true;
  const message = error instanceof Error ? error.message : '';
  return /Cannot find module|Cannot find package|Failed to resolve import/.test(message);
}

async function loadOptional(paths: string[]): Promise<Record<string, unknown> | null> {
  for (const path of paths) {
    try {
      // Variable path keeps typecheck passing while the optional module is absent.
      return await import(path) as Record<string, unknown>;
    } catch (error) {
      if (!isModuleNotFound(error)) throw error;
    }
  }
  return null;
}

process.on('unhandledRejection', (reason) => {
  log.error('unhandled rejection', { error: reason });
});

const config = loadConfig(process.env);
const cityConfigured = Boolean(config.cityUrl && config.cityKey);
if (!cityConfigured) {
  log.warn('CITY_URL or CITY_KEY is missing; city calls and recovery are disabled, portal still serves');
}

const db = createDb(config.databaseUrl);
await migrate(db);

// The host's proxy reaches us from an internal address. Trusting only those networks lets the
// sign-in limit see each visitor's own address instead of one shared by everybody.
const INTERNAL_NETWORKS = ['loopback', 'uniquelocal', '100.64.0.0/10'];
const app = Fastify({ logger: false, trustProxy: INTERNAL_NETWORKS });
const city = new CityClient({ baseUrl: config.cityUrl, key: config.cityKey });
const llm = createLlm({ config, db });
const scheduler = createScheduler({
  onError: (error, key) => log.error('scheduled job failed', { key, error }),
});

const engineModule = await loadOptional([
  './platform/engine',
  './platform/engine/index',
  './engine',
  './engine/index',
  '../engine',
]);
let engine: EngineLike | null = null;
const handlers: ProcessorHandlers = {};
if (engineModule) {
  const factory = engineModule.createEngine ?? engineModule.default;
  if (typeof factory === 'function') {
    engine = (factory as (deps: Record<string, unknown>) => EngineLike)({
      config,
      db,
      city,
      llm,
      scheduler,
      log,
    });
    if (engine?.onMessage) handlers.onMessage = (event, ctx) => engine!.onMessage!(event, ctx);
    if (engine?.onEvent) handlers.onEvent = (event, ctx) => engine!.onEvent!(event, ctx);
  } else {
    log.warn('engine module found but has no createEngine export');
  }
} else {
  log.warn('case engine not found; running without it');
}

const processor = createProcessor({ db, city, handlers, log });
const recovery = createRecovery({ db, city, processor, cityUrl: config.cityUrl, log });

app.get('/health', async () => ({ status: 'ok' }));
registerEvents(app, {
  config,
  db,
  log,
  onSaved: (runUuid) => {
    void processor.enqueue(runUuid);
  },
});

const portalModule = await loadOptional(['./portal/routes', '../portal/routes']);
if (portalModule) {
  const registerPortal = portalModule.registerPortal;
  if (typeof registerPortal === 'function') {
    await (registerPortal as (instance: typeof app, database: typeof db) => unknown)(app, db);
  } else {
    log.warn('portal module found but has no registerPortal export');
  }
} else {
  log.warn('portal module not found; serving API only');
}

await app.listen({ port: config.port, host: '0.0.0.0' });
log.info('platform listening', { port: config.port });

if (cityConfigured) {
  try {
    await recovery.recover();
  } catch (error) {
    log.error('recovery failed', { error });
  }
  recovery.startPolling();
}

if (engine?.boot) {
  try {
    await engine.boot();
  } catch (error) {
    log.error('engine boot failed', { error });
  }
}

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info('shutting down', { signal });
  recovery.stop();
  processor.stop();
  city.stop();
  try {
    await app.close();
  } catch (error) {
    log.error('error closing server', { error });
  }
  try {
    await db.end();
  } catch (error) {
    log.error('error closing database', { error });
  }
  process.exit(0);
}

process.on('SIGTERM', () => {
  void shutdown('SIGTERM');
});
