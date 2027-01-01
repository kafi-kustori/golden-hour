import type { Llm } from '../shared/types';
import type { FetchLike } from './city';
import type { Config } from './config';
import type { Queryable } from './db';
import { log as defaultLog, type Logger } from './log';

export interface ModelPrice {
  inputPerMillion: number;
  outputPerMillion: number;
}

export const MODEL_PRICES: Record<string, ModelPrice> = {
  'gpt-6-luna': { inputPerMillion: 0.10, outputPerMillion: 0.50 },
  'gpt-5.6-luna': { inputPerMillion: 0.20, outputPerMillion: 1.20 },
};

export function costUsd(model: string, inputTokens: number, outputTokens: number): number {
  const price = MODEL_PRICES[model];
  if (!price) return 0;
  return (inputTokens * price.inputPerMillion + outputTokens * price.outputPerMillion) / 1_000_000;
}

export function stripFences(text: string): string {
  const trimmed = text.trim();
  const fenced = /```[a-zA-Z0-9_-]*\s*([\s\S]*?)```/.exec(trimmed);
  return (fenced ? fenced[1] : trimmed).trim();
}

export interface LlmDeps {
  config: Pick<Config, 'llmBaseUrl' | 'llmApiKey' | 'llmModel' | 'llmFallbackModel'>;
  db: Queryable;
  fetch?: FetchLike;
  log?: Logger;
  timeoutMs?: number;
}

export interface LlmFactory {
  forCase(caseId: string | null, priority: number): Llm;
}

interface RawCall {
  ok: boolean;
  content?: string;
  error?: string;
  inputTokens: number;
  outputTokens: number;
  ms: number;
}

interface ChatCompletionResponse {
  choices?: Array<{ message?: { content?: unknown } }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    input_tokens?: number;
    output_tokens?: number;
  };
}

class LlmTimeout extends Error {
  constructor() {
    super('LLM request timed out');
    this.name = 'LlmTimeout';
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function tokenCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
}

const MAX_CONCURRENT = 6;
const RESERVED_FOR_HIGH_PRIORITY = 2;
const HIGH_PRIORITY_MAX = 1;

/** Six slots total, two of them kept free for priorities 0 and 1. */
class CallGate {
  private active = 0;
  private activeLow = 0;
  private seq = 0;
  private readonly queue: Array<{ priority: number; high: boolean; seq: number; grant: () => void }> = [];

  private canStart(high: boolean): boolean {
    if (this.active >= MAX_CONCURRENT) return false;
    if (!high && this.activeLow >= MAX_CONCURRENT - RESERVED_FOR_HIGH_PRIORITY) return false;
    return true;
  }

  acquire(priority: number): Promise<() => void> {
    const high = priority <= HIGH_PRIORITY_MAX;
    return new Promise<() => void>((resolve) => {
      const grant = () => {
        this.active += 1;
        if (!high) this.activeLow += 1;
        let released = false;
        resolve(() => {
          if (released) return;
          released = true;
          this.active -= 1;
          if (!high) this.activeLow -= 1;
          this.dispatch();
        });
      };
      if (this.queue.length === 0 && this.canStart(high)) {
        grant();
        return;
      }
      this.queue.push({ priority, high, seq: this.seq++, grant });
      this.dispatch();
    });
  }

  private dispatch(): void {
    while (this.active < MAX_CONCURRENT) {
      let best = -1;
      for (let i = 0; i < this.queue.length; i++) {
        const waiter = this.queue[i];
        if (!this.canStart(waiter.high)) continue;
        if (
          best === -1 ||
          waiter.priority < this.queue[best].priority ||
          (waiter.priority === this.queue[best].priority && waiter.seq < this.queue[best].seq)
        ) {
          best = i;
        }
      }
      if (best === -1) break;
      const [waiter] = this.queue.splice(best, 1);
      waiter.grant();
    }
  }
}

export function createLlm(deps: LlmDeps): LlmFactory {
  const { config, db } = deps;
  const logger = deps.log ?? defaultLog;
  const fetchImpl: FetchLike = deps.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const timeoutMs = deps.timeoutMs ?? 20_000;
  const gate = new CallGate();
  const warnedModels = new Set<string>();

  /** Reads the body inside the time limit too, so a stalled answer cannot hold an LLM slot. */
  async function fetchWithTimeout(
    url: string,
    init: RequestInit,
  ): Promise<{ ok: boolean; status: number; text: string }> {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new LlmTimeout());
      }, timeoutMs);
    });
    const exchange = async () => {
      const res = await fetchImpl(url, { ...init, signal: controller.signal });
      return { ok: res.ok, status: res.status, text: await res.text() };
    };
    try {
      return await Promise.race([exchange(), timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function callModel(
    model: string,
    system: string,
    user: string,
    images?: Buffer[],
  ): Promise<RawCall> {
    const started = Date.now();
    const base = config.llmBaseUrl.trim().replace(/\/+$/, '');
    if (base === '') {
      return { ok: false, error: 'LLM_BASE_URL is not set', inputTokens: 0, outputTokens: 0, ms: 0 };
    }
    try {
      const userContent = images && images.length > 0
        ? [
            { type: 'text', text: user },
            ...images.map((image) => ({
              type: 'image_url',
              image_url: { url: `data:image/png;base64,${image.toString('base64')}` },
            })),
          ]
        : user;
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (config.llmApiKey) headers.Authorization = `Bearer ${config.llmApiKey}`;

      const res = await fetchWithTimeout(`${base}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: userContent },
          ],
          response_format: { type: 'json_object' },
        }),
      });
      if (!res.ok) throw new Error(`LLM HTTP ${res.status}: ${res.text.slice(0, 300)}`);
      const body = JSON.parse(res.text) as ChatCompletionResponse;
      // An answer without text is paid for too, so its tokens count.
      const usage = body?.usage ?? {};
      const spent = {
        inputTokens: tokenCount(usage.prompt_tokens ?? usage.input_tokens),
        outputTokens: tokenCount(usage.completion_tokens ?? usage.output_tokens),
        ms: Date.now() - started,
      };
      const content = body?.choices?.[0]?.message?.content;
      if (typeof content !== 'string') return { ok: false, error: 'LLM response has no message content', ...spent };
      return { ok: true, content, ...spent };
    } catch (error) {
      return {
        ok: false,
        error: messageOf(error),
        inputTokens: 0,
        outputTokens: 0,
        ms: Date.now() - started,
      };
    }
  }

  async function saveCall(
    caseId: string | null,
    purpose: string,
    model: string,
    call: RawCall,
    ok: boolean,
    error: string | null,
  ): Promise<void> {
    if (!MODEL_PRICES[model] && !warnedModels.has(model)) {
      warnedModels.add(model);
      logger.warn('unknown LLM model; cost recorded as 0', { model });
    }
    const cost = costUsd(model, call.inputTokens, call.outputTokens);
    try {
      await db.query(
        `insert into llm_calls
           (case_id, purpose, model, input_tokens, output_tokens, cost_usd, ms, ok, error)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [caseId, purpose, model, call.inputTokens, call.outputTokens, cost, call.ms, ok, error],
      );
    } catch (saveError) {
      logger.warn('failed to save llm call', {
        error: messageOf(saveError),
        purpose,
        model,
      });
    }
  }

  function attemptParse<T>(content: string, parse: (value: unknown) => T): { value: T } | { error: string } {
    try {
      const value = JSON.parse(stripFences(content)) as unknown;
      return { value: parse(value) };
    } catch (error) {
      return { error: messageOf(error) };
    }
  }

  return {
    forCase(caseId: string | null, priority: number): Llm {
      return {
        async json<T>(args: {
          purpose: string;
          system: string;
          user: string;
          images?: Buffer[];
          parse: (value: unknown) => T;
        }): Promise<T> {
          const release = await gate.acquire(priority);
          try {
            const primary = config.llmModel;
            const fallback = config.llmFallbackModel;
            let lastError = 'LLM call failed';
            let userText = args.user;

            for (let attempt = 0; attempt < 2; attempt++) {
              const call = await callModel(primary, args.system, userText, args.images);
              if (call.ok) {
                const parsed = attemptParse(call.content ?? '', args.parse);
                const ok = 'value' in parsed;
                await saveCall(caseId, args.purpose, primary, call, ok, ok ? null : parsed.error);
                if (ok) return parsed.value;
                lastError = parsed.error;
                userText = `${args.user}\n\nYour previous answer could not be parsed: ${parsed.error}. Return only valid JSON.`;
                continue;
              }
              await saveCall(caseId, args.purpose, primary, call, false, call.error ?? 'unknown error');
              lastError = call.error ?? lastError;
              break;
            }

            if (fallback && fallback !== primary) {
              const call = await callModel(fallback, args.system, args.user, args.images);
              if (call.ok) {
                const parsed = attemptParse(call.content ?? '', args.parse);
                const ok = 'value' in parsed;
                await saveCall(caseId, args.purpose, fallback, call, ok, ok ? null : parsed.error);
                if (ok) return parsed.value;
                lastError = parsed.error;
              } else {
                await saveCall(caseId, args.purpose, fallback, call, false, call.error ?? 'unknown error');
                lastError = call.error ?? lastError;
              }
            }

            throw new Error(`LLM call failed: ${lastError}`);
          } finally {
            release();
          }
        },
      };
    },
  };
}
