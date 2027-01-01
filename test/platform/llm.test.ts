import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Queryable } from '../../src/platform/db';
import { createLlm, costUsd, stripFences } from '../../src/platform/llm';
import type { FetchLike } from '../../src/platform/city';
import { createLogger } from '../../src/platform/log';

const config = {
  llmBaseUrl: 'http://llm.test/v1',
  llmApiKey: 'llm-key',
  llmModel: 'gpt-6-luna',
  llmFallbackModel: 'gpt-5.6-luna',
};

function fakeDb(rows: unknown[][] = [], fail = false): Queryable {
  return {
    async query(_text: string, params?: unknown[]) {
      if (fail) throw new Error('db down');
      rows.push(params ?? []);
      return { rows: [], rowCount: 1 } as any;
    },
  };
}

function completion(content: string, usage = { prompt_tokens: 10, completion_tokens: 5 }): Response {
  return new Response(JSON.stringify({ choices: [{ message: { content } }], usage }), { status: 200 });
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

test('strips code fences', () => {
  assert.equal(stripFences('```json\n{"a":1}\n```'), '{"a":1}');
  assert.equal(stripFences('```\n{"a":1}\n```'), '{"a":1}');
  assert.equal(stripFences('{"a":1}'), '{"a":1}');
});

test('parses fenced JSON and records tokens and cost', async () => {
  const rows: unknown[][] = [];
  const fetch: FetchLike = async () => completion('```json\n{"answer":42}\n```');
  const llm = createLlm({ config, db: fakeDb(rows), fetch });
  const result = await llm.forCase('case-1', 1).json({
    purpose: 'understand',
    system: 'sys',
    user: 'hello',
    parse: (value) => value as { answer: number },
  });
  assert.equal(result.answer, 42);
  assert.equal(rows.length, 1);
  const [caseId, purpose, model, inputTokens, outputTokens, cost, , ok] = rows[0];
  assert.equal(caseId, 'case-1');
  assert.equal(purpose, 'understand');
  assert.equal(model, 'gpt-6-luna');
  assert.equal(inputTokens, 10);
  assert.equal(outputTokens, 5);
  assert.equal(ok, true);
  assert.ok(Math.abs((cost as number) - costUsd('gpt-6-luna', 10, 5)) < 1e-12);
  assert.equal(costUsd('unknown-model', 100, 100), 0);
});

test('asks once more with the parse error text, then succeeds', async () => {
  const rows: unknown[][] = [];
  const bodies: any[] = [];
  const fetch: FetchLike = async (_url, init = {}) => {
    bodies.push(JSON.parse(String(init.body)));
    if (bodies.length === 1) return completion('{"broken":');
    return completion('{"ok":true}');
  };
  const llm = createLlm({ config, db: fakeDb(rows), fetch });
  const result = await llm.forCase(null, 1).json({
    purpose: 'test',
    system: 'sys',
    user: 'question',
    parse: (value) => value as { ok: boolean },
  });
  assert.equal(result.ok, true);
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0].model, 'gpt-6-luna');
  assert.equal(bodies[1].model, 'gpt-6-luna');
  assert.ok(String(bodies[1].messages[1].content).includes('could not be parsed'));
  assert.equal(rows.length, 2);
  assert.equal(rows[0][7], false);
  assert.equal(rows[1][7], true);
});

test('falls back to the second model after a failure or parse failure', async () => {
  const rows: unknown[][] = [];
  const models: string[] = [];
  const fetch: FetchLike = async (_url, init = {}) => {
    const body = JSON.parse(String(init.body));
    models.push(body.model);
    if (models.length <= 2) return completion('not json');
    return completion('{"ok":true}');
  };
  const llm = createLlm({ config, db: fakeDb(rows), fetch });
  const result = await llm.forCase(null, 1).json({
    purpose: 'test',
    system: 'sys',
    user: 'question',
    parse: (value) => value as { ok: boolean },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(models, ['gpt-6-luna', 'gpt-6-luna', 'gpt-5.6-luna']);
  assert.equal(rows.length, 3);
  assert.equal(rows[2][2], 'gpt-5.6-luna');
  assert.equal(rows[2][7], true);
});

test('falls back after an HTTP failure', async () => {
  const models: string[] = [];
  const fetch: FetchLike = async (_url, init = {}) => {
    const body = JSON.parse(String(init.body));
    models.push(body.model);
    if (models.length === 1) return new Response('nope', { status: 500 });
    return completion('{"ok":true}');
  };
  const llm = createLlm({ config, db: fakeDb(), fetch });
  const result = await llm.forCase(null, 1).json({
    purpose: 'test',
    system: 'sys',
    user: 'question',
    parse: (value) => value as { ok: boolean },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(models, ['gpt-6-luna', 'gpt-5.6-luna']);
});

test('an answer without text is a failed call, but its tokens are still paid for', async () => {
  const rows: unknown[][] = [];
  const usage = { prompt_tokens: 1_000, completion_tokens: 400 };
  const fetch: FetchLike = async (_url, init = {}) => {
    if (JSON.parse(String(init.body)).model === 'gpt-5.6-luna') return completion('{"ok":true}');
    return new Response(JSON.stringify({ choices: [{ message: { content: null } }], usage }), { status: 200 });
  };
  const llm = createLlm({ config, db: fakeDb(rows), fetch });
  const result = await llm.forCase(null, 1).json({
    purpose: 'test',
    system: 'sys',
    user: 'question',
    parse: (value) => value as { ok: boolean },
  });
  assert.equal(result.ok, true);
  const [, , model, inputTokens, outputTokens, cost, , ok] = rows[0];
  assert.deepEqual([model, inputTokens, outputTokens, ok], ['gpt-6-luna', 1_000, 400, false]);
  assert.equal(cost, costUsd('gpt-6-luna', 1_000, 400));
});

test('a failure to save a cost row does not fail the call', async () => {
  const lines: string[] = [];
  const llm = createLlm({
    config,
    db: fakeDb([], true),
    fetch: async () => completion('{"ok":true}'),
    log: createLogger((line) => lines.push(line)),
  });
  const result = await llm.forCase(null, 1).json({
    purpose: 'test',
    system: 'sys',
    user: 'question',
    parse: (value) => value as { ok: boolean },
  });
  assert.equal(result.ok, true);
  assert.equal(lines.length, 1);
});

test('keeps two of the six slots reserved for priority 0 and 1', async () => {
  let started = 0;
  const pending: Array<() => void> = [];
  const fetch: FetchLike = () => {
    started += 1;
    return new Promise<Response>((resolve) => {
      pending.push(() => resolve(completion('{"ok":true}')));
    });
  };
  const llm = createLlm({ config, db: fakeDb(), fetch, timeoutMs: 60_000 });
  const call = (priority: number) => llm.forCase(null, priority).json({
    purpose: 'slot',
    system: 'sys',
    user: 'question',
    parse: (value) => value as { ok: boolean },
  });

  const lows = [2, 2, 2, 2, 2, 2].map((priority) => call(priority));
  await flush();
  assert.equal(started, 4);

  const high1 = call(0);
  const high2 = call(1);
  await flush();
  assert.equal(started, 6);

  const high3 = call(0);
  await flush();
  assert.equal(started, 6);

  while (pending.length > 0) {
    pending.shift()!();
    await flush();
  }
  await Promise.all([...lows, high1, high2, high3]);
  assert.equal(started, 9);
});
