import type {
  Account, AccountTransfer, ActionRequest, CityEvent, FileRef, Outcome, Transfer,
} from '../shared/types';
import { RateLimits, type RateLimitOptions } from './rate-limit';

export class CityError extends Error {
  readonly status: number;
  readonly code: string;
  readonly unknown: boolean;

  constructor(status: number, code: string, message: string, unknown = false) {
    super(message);
    this.name = 'CityError';
    this.status = status;
    this.code = code;
    this.unknown = unknown;
  }
}

export type CityRunStatus = 'JOINING' | 'RUNNING' | 'ENDED';

export interface CityRun {
  run_id?: string;
  status: CityRunStatus;
  starts_at?: string | null;
  ends_at?: string | null;
  seconds_per_minute?: number | null;
  messages?: unknown[];
  cases?: unknown[];
  [key: string]: unknown;
}

export interface CityDocument {
  id: string;
  issuer: string;
  title: string;
  issued: string;
  effective: string;
  replaces: string | null;
  body: string | null;
  attachment: FileRef | null;
  withdrawn_at?: string | null;
  [key: string]: unknown;
}

export interface CityAction {
  action_id: string;
  type?: string;
  status?: string;
  result: unknown;
  ready_at?: string;
  [key: string]: unknown;
}

export interface CityFreeze {
  freeze_id: string;
  status: string;
  [key: string]: unknown;
}

export interface StartActionResult {
  action_id: string;
  ready_at: string;
}

export interface CloseCaseInput {
  outcome: Outcome;
  message_to_caller: string;
  report_to_bank: string;
  evidence: string[];
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface CityClientOptions {
  baseUrl: string;
  key: string;
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  maxTries?: number;
  rateLimits?: RateLimits;
  rateLimitOptions?: RateLimitOptions;
}

interface SendOptions {
  run: string | null;
  body?: unknown;
  priority?: number;
  idempotencyKey?: string;
  /** Action POST: retried after an unknown result with the same Idempotency-Key. */
  action?: boolean;
  allow404?: boolean;
  binary?: boolean;
}

interface DocumentsPage {
  documents?: CityDocument[];
  next?: string | null;
}

interface CityAnswer {
  status: number;
  ok: boolean;
  body: Buffer;
}

class RequestTimeout extends Error {
  constructor() {
    super('City request timed out');
    this.name = 'RequestTimeout';
  }
}

const RETRY_BASE_MS = 200;
const RETRY_CAP_MS = 2_000;
const MAX_TRIES = 5;

function backoffMs(attempt: number): number {
  return Math.min(RETRY_CAP_MS, RETRY_BASE_MS * 2 ** (attempt - 1));
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseErrorBody(text: string, status: number): { code: string; message: string } {
  try {
    const body = JSON.parse(text) as { error?: unknown; message?: unknown } | null;
    if (body && typeof body === 'object') {
      const code = typeof body.error === 'string' ? body.error : `HTTP_${status}`;
      const message = typeof body.message === 'string' ? body.message : text || `HTTP ${status}`;
      return { code, message };
    }
  } catch {
    // Fall through to a plain-text error.
  }
  return { code: `HTTP_${status}`, message: text || `City answered ${status}` };
}

function enc(segment: string): string {
  return encodeURIComponent(segment);
}

export class CityClient {
  private readonly apiBase: string;
  private readonly origin: string;
  private readonly key: string;
  private readonly fetchImpl: FetchLike;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly timeoutMs: number;
  private readonly maxTries: number;
  private readonly rateLimits: RateLimits;

  constructor(options: CityClientOptions) {
    const trimmed = options.baseUrl.trim().replace(/\/+$/, '');
    this.apiBase = trimmed === '' ? '' : trimmed.endsWith('/v1') ? trimmed : `${trimmed}/v1`;
    this.origin = this.apiBase.endsWith('/v1') ? this.apiBase.slice(0, -3) : this.apiBase;
    this.key = options.key;
    this.fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.sleep = options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.maxTries = options.maxTries ?? MAX_TRIES;
    this.rateLimits = options.rateLimits ?? new RateLimits(options.rateLimitOptions);
  }

  stop(): void {
    this.rateLimits.stop();
  }

  async connectBank(run: string, bank: string, token: string, priority = 1): Promise<unknown> {
    return this.send('POST', `/runs/${enc(run)}/banks/${enc(bank)}/connect`, {
      run,
      body: { token },
      priority,
    });
  }

  async getRun(run: string, priority = 1): Promise<CityRun> {
    return await this.send('GET', `/runs/${enc(run)}`, { run, priority }) as CityRun;
  }

  async inbox(run: string, after: number, priority = 1): Promise<CityEvent[]> {
    const body = await this.send('GET', `/runs/${enc(run)}/inbox?after=${encodeURIComponent(String(after))}`, {
      run,
      priority,
    });
    if (Array.isArray(body)) return body as CityEvent[];
    if (body && typeof body === 'object' && Array.isArray((body as { events?: unknown }).events)) {
      return (body as { events: CityEvent[] }).events;
    }
    return [];
  }

  async documents(run: string | null, priority = 1): Promise<CityDocument[]> {
    const docs: CityDocument[] = [];
    let path: string | null = run === null ? '/documents' : `/runs/${enc(run)}/documents`;
    while (path) {
      const page = await this.send('GET', path, { run, priority }) as DocumentsPage | null;
      if (page?.documents) docs.push(...page.documents);
      path = typeof page?.next === 'string' && page.next !== '' ? page.next : null;
    }
    return docs;
  }

  async file(url: string, priority = 1): Promise<Buffer> {
    const match = /\/runs\/([^/?#]+)/.exec(url);
    const run = match ? decodeURIComponent(match[1]) : null;
    return await this.send('GET', url, { run, binary: true, priority }) as Buffer;
  }

  async transfer(run: string, ref: string, priority = 1): Promise<Transfer | null> {
    return await this.send('GET', `/runs/${enc(run)}/transfers/${enc(ref)}`, {
      run,
      allow404: true,
      priority,
    }) as Transfer | null;
  }

  async account(run: string, id: string, priority = 1): Promise<Account | null> {
    return await this.send('GET', `/runs/${enc(run)}/accounts/${enc(id)}`, {
      run,
      allow404: true,
      priority,
    }) as Account | null;
  }

  async accountTransfers(
    run: string,
    id: string,
    range?: { from?: string; to?: string },
    priority = 1,
  ): Promise<AccountTransfer[]> {
    const params = new URLSearchParams();
    if (range?.from) params.set('from', range.from);
    if (range?.to) params.set('to', range.to);
    const query = params.size > 0 ? `?${params.toString()}` : '';
    const body = await this.send('GET', `/runs/${enc(run)}/accounts/${enc(id)}/transfers${query}`, {
      run,
      priority,
    });
    if (Array.isArray(body)) return body as AccountTransfer[];
    if (body && typeof body === 'object' && Array.isArray((body as { transfers?: unknown }).transfers)) {
      return (body as { transfers: AccountTransfer[] }).transfers;
    }
    return [];
  }

  async reply(run: string, messageId: string, message: string, priority = 1): Promise<unknown> {
    return this.send('POST', `/runs/${enc(run)}/messages/${enc(messageId)}/reply`, {
      run,
      body: { message },
      priority,
    });
  }

  async openCase(run: string, messageIds: string[], priority = 1): Promise<{ case_id: string }> {
    return await this.send('POST', `/runs/${enc(run)}/cases`, {
      run,
      body: { message_ids: messageIds },
      priority,
    }) as { case_id: string };
  }

  async addMessage(run: string, caseId: string, messageId: string, priority = 1): Promise<unknown> {
    return this.send('POST', `/runs/${enc(run)}/cases/${enc(caseId)}/messages`, {
      run,
      body: { message_id: messageId },
      priority,
    });
  }

  async startAction(
    run: string,
    caseId: string,
    request: ActionRequest,
    idempotencyKey: string,
    priority = 0,
  ): Promise<StartActionResult> {
    return await this.send('POST', `/runs/${enc(run)}/cases/${enc(caseId)}/actions`, {
      run,
      body: request,
      idempotencyKey,
      action: true,
      priority,
    }) as StartActionResult;
  }

  async getAction(run: string, actionId: string, priority = 1): Promise<CityAction> {
    return await this.send('GET', `/runs/${enc(run)}/actions/${enc(actionId)}`, {
      run,
      priority,
    }) as CityAction;
  }

  async getFreeze(run: string, freezeId: string, priority = 1): Promise<CityFreeze> {
    return await this.send('GET', `/runs/${enc(run)}/freezes/${enc(freezeId)}`, {
      run,
      priority,
    }) as CityFreeze;
  }

  async closeCase(run: string, caseId: string, input: CloseCaseInput, priority = 1): Promise<unknown> {
    return this.send('POST', `/runs/${enc(run)}/cases/${enc(caseId)}/close`, {
      run,
      body: input,
      priority,
    });
  }

  private resolve(path: string): string {
    if (this.apiBase === '') throw new CityError(0, 'NOT_CONFIGURED', 'CITY_URL is not set');
    if (/^https?:\/\//i.test(path)) {
      // Every request carries our key, so a link to any other server is refused.
      if (new URL(path).origin !== new URL(this.apiBase).origin) {
        throw new CityError(0, 'FOREIGN_URL', 'The link does not point to the city server');
      }
      return path;
    }
    if (path === '/v1' || path.startsWith('/v1/') || path.startsWith('/v1?')) return this.origin + path;
    return this.apiBase + path;
  }

  /** Reads the body inside the time limit too, so a connection that stalls halfway cannot hang a case. */
  private async fetchWithTimeout(url: string, init: RequestInit): Promise<CityAnswer> {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new RequestTimeout());
      }, this.timeoutMs);
    });
    const exchange = async (): Promise<CityAnswer> => {
      const res = await this.fetchImpl(url, { ...init, signal: controller.signal });
      return { status: res.status, ok: res.ok, body: Buffer.from(await res.arrayBuffer()) };
    };
    try {
      return await Promise.race([exchange(), timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async send(method: 'GET' | 'POST', path: string, opts: SendOptions): Promise<unknown> {
    const url = this.resolve(path);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.key}`,
      Accept: opts.binary ? '*/*' : 'application/json',
    };
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    if (opts.idempotencyKey) headers['Idempotency-Key'] = opts.idempotencyKey;

    const init: RequestInit = { method, headers };
    if (opts.body !== undefined) init.body = JSON.stringify(opts.body);

    const retryUnknown = method === 'GET' || opts.action === true;
    // A try that got no answer may have worked, and a refusal of a later try does not change that.
    let maybeDone = false;

    for (let attempt = 1; attempt <= this.maxTries; attempt++) {
      await this.rateLimits.forRun(opts.run).acquire(opts.priority ?? 1);

      let res: CityAnswer;
      try {
        res = await this.fetchWithTimeout(url, init);
      } catch (error) {
        maybeDone = true;
        const timedOut = error instanceof RequestTimeout;
        const cityError = new CityError(
          0,
          timedOut ? 'TIMEOUT' : 'NETWORK',
          timedOut ? 'City request timed out' : `City request failed: ${messageOf(error)}`,
          maybeDone,
        );
        if (retryUnknown && attempt < this.maxTries) {
          await this.sleep(backoffMs(attempt));
          continue;
        }
        throw cityError;
      }

      if (res.status === 404 && opts.allow404) return null;
      const text = opts.binary && res.ok ? '' : res.body.toString('utf8');

      if (res.ok) {
        if (opts.binary) return res.body;
        if (text === '') return null;
        try {
          return JSON.parse(text) as unknown;
        } catch {
          return text;
        }
      }

      if (res.status === 504) maybeDone = true;
      const { code, message } = parseErrorBody(text, res.status);
      const retryable = res.status === 429 || res.status === 503 || (res.status === 504 && retryUnknown);
      if (retryable && attempt < this.maxTries) {
        await this.sleep(backoffMs(attempt));
        continue;
      }
      throw new CityError(res.status, code, message, maybeDone);
    }

    throw new CityError(0, 'NETWORK', 'City request failed', maybeDone);
  }
}
