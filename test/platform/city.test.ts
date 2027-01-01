import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CityClient, CityError, type FetchLike } from '../../src/platform/city';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('action POST reuses the same Idempotency-Key after a 504', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  let count = 0;
  const fetch: FetchLike = async (url, init = {}) => {
    calls.push({ url, init });
    count += 1;
    if (count === 1) {
      return json({ error: 'BANK_TIMEOUT', message: 'The bank did not answer.' }, 504);
    }
    return json({ action_id: 'A-1', ready_at: '2027-01-01T23:15:00+06:00' }, 202);
  };
  const city = new CityClient({
    baseUrl: 'http://city.test/',
    key: 'city-key',
    fetch,
    sleep: async () => {},
  });

  const result = await city.startAction('R-1', 'K-1', { type: 'LIST_REQUESTS' }, 'action-uuid');
  assert.equal(result.action_id, 'A-1');
  assert.equal(calls.length, 2);
  for (const call of calls) {
    const headers = call.init.headers as Record<string, string>;
    assert.equal(call.url, 'http://city.test/v1/runs/R-1/cases/K-1/actions');
    assert.equal(call.init.method, 'POST');
    assert.equal(headers.Authorization, 'Bearer city-key');
    assert.equal(headers['Idempotency-Key'], 'action-uuid');
  }
  assert.equal(calls[0].init.body, calls[1].init.body);
});

test('GET retries after a 504 and succeeds', async () => {
  let count = 0;
  const fetch: FetchLike = async () => {
    count += 1;
    if (count === 1) return json({ error: 'BANK_TIMEOUT', message: 'timeout' }, 504);
    return json({ status: 'RUNNING', run_id: 'R-1' });
  };
  const city = new CityClient({ baseUrl: 'http://city.test', key: 'k', fetch, sleep: async () => {} });
  const run = await city.getRun('R-1');
  assert.equal(run.status, 'RUNNING');
  assert.equal(count, 2);
});

test('non-action POST is not retried after a 504 and reports unknown', async () => {
  let count = 0;
  const fetch: FetchLike = async () => {
    count += 1;
    return json({ error: 'BANK_TIMEOUT', message: 'may have worked' }, 504);
  };
  const city = new CityClient({ baseUrl: 'http://city.test', key: 'k', fetch, sleep: async () => {} });
  await assert.rejects(
    () => city.reply('R-1', 'MSG-1', 'hello'),
    (error: unknown) => {
      assert.ok(error instanceof CityError);
      assert.equal(error.status, 504);
      assert.equal(error.code, 'BANK_TIMEOUT');
      assert.equal(error.unknown, true);
      return true;
    },
  );
  assert.equal(count, 1);
});

test('transfer and account return null on 404', async () => {
  const fetch: FetchLike = async (url) => {
    if (url.includes('/transfers/')) return json({ error: 'TRANSFER_NOT_FOUND', message: 'no' }, 404);
    return json({ error: 'ACCOUNT_NOT_FOUND', message: 'no' }, 404);
  };
  const city = new CityClient({ baseUrl: 'http://city.test', key: 'k', fetch, sleep: async () => {} });
  assert.equal(await city.transfer('R-1', 'TX-1'), null);
  assert.equal(await city.account('R-1', 'BC-1'), null);
});

test('documents follows next pages', async () => {
  const urls: string[] = [];
  const fetch: FetchLike = async (url) => {
    urls.push(url);
    if (url.includes('offset=2')) {
      return json({ documents: [{ id: 'D-3' }], next: null });
    }
    return json({ documents: [{ id: 'D-1' }, { id: 'D-2' }], next: '/v1/documents?limit=2&offset=2' });
  };
  const city = new CityClient({ baseUrl: 'http://city.test', key: 'k', fetch, sleep: async () => {} });
  const docs = await city.documents(null);
  assert.deepEqual(docs.map((d) => d.id), ['D-1', 'D-2', 'D-3']);
  assert.deepEqual(urls, [
    'http://city.test/v1/documents',
    'http://city.test/v1/documents?limit=2&offset=2',
  ]);
});

test('refuses a file link to another server, so our key never leaves the city', async () => {
  let calls = 0;
  const city = new CityClient({
    baseUrl: 'http://city.test',
    key: 'city-key',
    fetch: async () => {
      calls += 1;
      return json({});
    },
  });
  await assert.rejects(city.file('http://elsewhere.test/v1/runs/R-1/files/F-1'), /city server/);
  assert.equal(calls, 0);
});

test('a body that never arrives times out instead of hanging the case', async () => {
  const city = new CityClient({
    baseUrl: 'http://city.test',
    key: 'city-key',
    timeoutMs: 20,
    maxTries: 1,
    fetch: async () => new Response(new ReadableStream()),
  });
  await assert.rejects(city.getRun('R-1'), (error: unknown) => error instanceof CityError && error.code === 'TIMEOUT');
});

test('a refusal after an unanswered try is still unknown, because the first try may have worked', async () => {
  const unanswered: FetchLike[] = [
    async () => json({ error: 'BANK_TIMEOUT', message: 'may have worked' }, 504),
    async () => { throw new TypeError('fetch failed'); },
    () => new Promise<Response>(() => {}),
  ];
  for (const firstTry of unanswered) {
    for (const status of [400, 409, 429, 503]) {
      let count = 0;
      const city = new CityClient({
        baseUrl: 'http://city.test',
        key: 'k',
        timeoutMs: 20,
        maxTries: 3,
        rateLimitOptions: { burst: 3 },
        sleep: async () => {},
        fetch: (url, init) => {
          count += 1;
          return count === 1 ? firstTry(url, init) : Promise.resolve(json({ error: 'REFUSED', message: 'no' }, status));
        },
      });
      await assert.rejects(
        () => city.startAction('R-1', 'K-1', { type: 'LIST_REQUESTS' }, 'action-uuid'),
        (error: unknown) => {
          assert.ok(error instanceof CityError);
          assert.deepEqual([error.status, error.code, error.unknown], [status, 'REFUSED', true]);
          return true;
        },
      );
    }
  }
});

test('a refusal of every try is definite', async () => {
  for (const status of [400, 409, 429, 503]) {
    const city = new CityClient({
      baseUrl: 'http://city.test',
      key: 'k',
      maxTries: 3,
      rateLimitOptions: { burst: 3 },
      sleep: async () => {},
      fetch: async () => json({ error: 'REFUSED', message: 'no' }, status),
    });
    await assert.rejects(
      () => city.startAction('R-1', 'K-1', { type: 'LIST_REQUESTS' }, 'action-uuid'),
      (error: unknown) => error instanceof CityError && error.status === status && error.unknown === false,
    );
  }
});
