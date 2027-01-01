import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cityNow, isoDhaka, minutesBetween } from '../../src/platform/clock';

test('isoDhaka formats time with +06:00 to the second', () => {
  assert.equal(isoDhaka('2027-01-01T17:10:00.000Z'), '2027-01-01T23:10:00+06:00');
  assert.equal(isoDhaka(new Date('2027-01-01T23:10:00+06:00')), '2027-01-01T23:10:00+06:00');
});

test('cityNow moves forward from the latest event', () => {
  const received = new Date('2027-01-01T17:00:00Z');
  const realNow = new Date(received.getTime() + 9_000); // 9 real s = 1 city min at 9 s/min
  const out = cityNow({
    starts_at: '2027-01-01T23:00:00+06:00',
    seconds_per_minute: '9',
    lastEventAt: '2027-01-01T23:10:00+06:00',
    lastEventReceivedAt: received,
  }, realNow);
  assert.equal(out, '2027-01-01T23:11:00+06:00');
});

test('cityNow never goes back before the latest event', () => {
  const received = new Date('2027-01-01T17:00:00Z');
  const out = cityNow({
    starts_at: '2027-01-01T23:00:00+06:00',
    seconds_per_minute: 9,
    lastEventAt: '2027-01-01T23:10:00+06:00',
    lastEventReceivedAt: received,
  }, new Date(received.getTime() - 5_000));
  assert.equal(out, '2027-01-01T23:10:00+06:00');
});

test('cityNow falls back to starts_at when no event was seen', () => {
  const out = cityNow({
    starts_at: '2027-01-01T23:00:00+06:00',
    seconds_per_minute: 9,
    lastEventAt: null,
    lastEventReceivedAt: null,
  }, new Date('2027-01-01T17:30:00Z'));
  assert.equal(out, '2027-01-01T23:00:00+06:00');
});

test('minutesBetween counts city minutes', () => {
  assert.equal(minutesBetween('2027-01-01T23:00:00+06:00', '2027-01-01T23:15:00+06:00'), 15);
  assert.equal(minutesBetween('2027-01-01T23:15:00+06:00', '2027-01-01T23:00:00+06:00'), -15);
});
