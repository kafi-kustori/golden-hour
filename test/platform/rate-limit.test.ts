import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RateLimiter, RateLimits } from '../../src/platform/rate-limit';

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function fakeClock() {
  let now = 0;
  let timer: { fn: () => void; ms: number } | null = null;
  return {
    now: () => now,
    advance: (ms: number) => { now += ms; },
    setTimer: (fn: () => void, ms: number) => { timer = { fn, ms }; return timer; },
    clearTimer: () => { timer = null; },
    timer: () => timer,
  };
}

test('by default no second sees more than the 10 requests that the city allows', async () => {
  const clock = fakeClock();
  const limiter = new RateLimiter({ now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  const sentAt: number[] = [];
  for (let i = 0; i < 40; i++) void limiter.acquire().then(() => sentAt.push(clock.now()));
  await flush();
  while (sentAt.length < 40) {
    const timer = clock.timer()!;
    clock.advance(timer.ms);
    timer.fn();
    await flush();
  }
  const busiest = Math.max(...sentAt.map((start) => (
    sentAt.filter((at) => at >= start && at <= start + 1000).length
  )));
  assert.equal(busiest, 10);
});

test('allows a burst of 8 and refills at 8 per second', async () => {
  const clock = fakeClock();
  const limiter = new RateLimiter({ rate: 8, burst: 8, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  for (let i = 0; i < 8; i++) await limiter.acquire();
  let ninth = false;
  const pending = limiter.acquire().then(() => { ninth = true; });
  await flush();
  assert.equal(ninth, false);
  assert.equal(clock.timer()?.ms, 125);
  clock.advance(125);
  clock.timer()!.fn();
  await pending;
  assert.equal(ninth, true);
});

test('serves waiting requests by priority then FIFO', async () => {
  const clock = fakeClock();
  const limiter = new RateLimiter({ rate: 8, burst: 8, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  for (let i = 0; i < 8; i++) await limiter.acquire();

  const order: string[] = [];
  const queued = [
    limiter.acquire(3).then(() => order.push('p3')),
    limiter.acquire(1).then(() => order.push('p1-first')),
    limiter.acquire(2).then(() => order.push('p2')),
    limiter.acquire(1).then(() => order.push('p1-second')),
  ];
  clock.advance(1000);
  limiter.tick();
  await Promise.all(queued);
  assert.deepEqual(order, ['p1-first', 'p1-second', 'p2', 'p3']);
});

test('each run has its own bucket plus one for calls outside runs', async () => {
  const clock = fakeClock();
  const limits = new RateLimits({ rate: 8, burst: 8, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  for (let i = 0; i < 8; i++) await limits.acquire('R-1');

  let ninth = false;
  const pending = limits.acquire('R-1').then(() => { ninth = true; });
  await flush();
  assert.equal(ninth, false);

  await limits.acquire('R-2');
  await limits.acquire(null);
  assert.equal(ninth, false);
});
