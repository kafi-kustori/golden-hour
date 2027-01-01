import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLogger, redact, redactString } from '../../src/platform/log';

test('redacts phone numbers in all shapes inside a longer string', () => {
  const text = 'call 01XXX-220871, 01712345678 or +8801712345678 today';
  const out = redactString(text);
  assert.ok(!out.includes('220871'));
  assert.ok(!out.includes('01712345678'));
  assert.ok(!out.includes('1712345678'));
  assert.ok(out.startsWith('call '));
  assert.ok(out.endsWith(' today'));
});

test('redacts bearer keys, tokens and one-time codes in text', () => {
  const out = redactString('Authorization: Bearer secret-key-123; OTP: 569847; code is 123456');
  assert.ok(!out.includes('secret-key-123'));
  assert.ok(!out.includes('569847'));
  assert.ok(!out.includes('123456'));
  assert.ok(out.includes('Bearer [REDACTED]'));
});

test('redacts nested objects and omits event payloads', () => {
  const out = redact({
    user: { phone: '01712345678', note: 'reach +8801712345678' },
    token: 'abc',
    nested: [{ otp: '123456' }],
    payload: { text: 'customer message' },
  }) as Record<string, any>;
  assert.equal(out.user.phone, '[REDACTED_PHONE]');
  assert.ok(!String(out.user.note).includes('1712345678'));
  assert.equal(out.token, '[REDACTED]');
  assert.equal(out.nested[0].otp, '[REDACTED]');
  assert.equal(out.payload, '[OMITTED]');
});

test('logger writes one JSON line and never leaks secrets', () => {
  const lines: string[] = [];
  const logger = createLogger((line) => lines.push(line));
  logger.info('user 01712345678 called with Bearer topsecret', {
    token: 'tok',
    phone: '01XXX-220871',
    nested: { code: '123456' },
    input_tokens: 12,
  });
  assert.equal(lines.length, 1);
  const entry = JSON.parse(lines[0]);
  assert.equal(entry.level, 'info');
  assert.ok(!lines[0].includes('01712345678'));
  assert.ok(!lines[0].includes('topsecret'));
  assert.ok(!lines[0].includes('220871'));
  assert.equal(entry.token, '[REDACTED]');
  assert.equal(entry.phone, '[REDACTED_PHONE]');
  assert.equal(entry.nested.code, '[REDACTED]');
  assert.equal(entry.input_tokens, 12);
});
