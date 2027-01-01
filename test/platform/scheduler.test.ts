import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createScheduler } from '../../src/platform/scheduler';

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

test('jobs with the same key run one after another', async () => {
  const scheduler = createScheduler();
  const events: string[] = [];
  const gate = deferred();
  const p1 = scheduler.schedule('case-1', 1, async () => {
    events.push('a-start');
    await gate.promise;
    events.push('a-end');
  });
  const p2 = scheduler.schedule('case-1', 1, async () => {
    events.push('b');
  });
  await tick();
  assert.deepEqual(events, ['a-start']);
  gate.resolve();
  await Promise.all([p1, p2]);
  assert.deepEqual(events, ['a-start', 'a-end', 'b']);
});

test('jobs with different keys run in parallel up to the concurrency limit', async () => {
  const scheduler = createScheduler({ concurrency: 2 });
  const gate = deferred();
  const started: string[] = [];
  const p1 = scheduler.schedule('a', 1, async () => { started.push('a'); await gate.promise; });
  const p2 = scheduler.schedule('b', 1, async () => { started.push('b'); await gate.promise; });
  const p3 = scheduler.schedule('c', 1, async () => { started.push('c'); });
  await tick();
  assert.deepEqual(started.sort(), ['a', 'b']);
  assert.deepEqual(scheduler.stats(), { running: 2, waiting: 1 });
  gate.resolve();
  await Promise.all([p1, p2, p3]);
  assert.ok(started.includes('c'));
});

test('waiting jobs run in priority order', async () => {
  const scheduler = createScheduler({ concurrency: 1 });
  const gate = deferred();
  const order: string[] = [];
  const blocker = scheduler.schedule('block', 0, () => gate.promise);
  const p3 = scheduler.schedule('c', 3, () => { order.push('p3'); });
  const p1 = scheduler.schedule('a', 1, () => { order.push('p1'); });
  const p2 = scheduler.schedule('b', 2, () => { order.push('p2'); });
  gate.resolve();
  await Promise.all([blocker, p3, p1, p2]);
  assert.deepEqual(order, ['p1', 'p2', 'p3']);
});

test('a waiting job gains one priority level every 10 seconds', async () => {
  let now = 0;
  const scheduler = createScheduler({ concurrency: 1, now: () => now });
  const gate = deferred();
  const order: string[] = [];
  const blocker = scheduler.schedule('block', 0, () => gate.promise);
  const low = scheduler.schedule('low', 3, () => { order.push('low'); });
  now = 30_000; // priority 3 aged down to 0
  const mid = scheduler.schedule('mid', 1, () => { order.push('mid'); });
  gate.resolve();
  await Promise.all([blocker, low, mid]);
  assert.deepEqual(order, ['low', 'mid']);
});

test('a waiting job for the same key merges into one run at the higher priority', async () => {
  const scheduler = createScheduler({ concurrency: 1 });
  const gate = deferred();
  const order: string[] = [];
  const blocker = scheduler.schedule('block', 0, () => gate.promise);
  const first = scheduler.schedule('case-1', 3, () => { order.push('first'); });
  const merged = scheduler.schedule('case-1', 0, () => { order.push('second'); });
  const other = scheduler.schedule('case-2', 1, () => { order.push('other'); });
  assert.deepEqual(scheduler.stats(), { running: 1, waiting: 2 });
  gate.resolve();
  await Promise.all([blocker, first, merged, other]);
  assert.deepEqual(order, ['first', 'second', 'other']);
});

test('a job error goes to onError and does not stop the queue', async () => {
  const errors: Array<{ message: string; key: string }> = [];
  const scheduler = createScheduler({
    onError: (error, key) => errors.push({ message: (error as Error).message, key }),
  });
  const failed = scheduler.schedule('bad', 1, () => { throw new Error('boom'); });
  const after = scheduler.schedule('bad', 1, () => 'ok');
  await Promise.all([failed, after]);
  assert.deepEqual(errors, [{ message: 'boom', key: 'bad' }]);
});
