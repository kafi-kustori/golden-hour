import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decideRunIdentity } from '../../src/platform/repo/runs';

test('creates a run when none exists', () => {
  assert.equal(decideRunIdentity({ existing: null, kind: 'BANK_JOINED', bank: 'BCB', token: 't1' }), 'CREATE_NEW');
});

test('a second bank joining uses the same run', () => {
  assert.equal(
    decideRunIdentity({ existing: { status: 'JOINING' }, kind: 'BANK_JOINED', bank: 'NEON', token: 't2', storedToken: null }),
    'USE_EXISTING',
  );
});

test('a repeated BANK_JOINED with the same token uses the same run', () => {
  assert.equal(
    decideRunIdentity({ existing: { status: 'JOINING' }, kind: 'BANK_JOINED', bank: 'BCB', token: 't1', storedToken: 't1' }),
    'USE_EXISTING',
  );
});

test('a BANK_JOINED with a different token for that bank starts a new run', () => {
  assert.equal(
    decideRunIdentity({ existing: { status: 'JOINING' }, kind: 'BANK_JOINED', bank: 'BCB', token: 't2', storedToken: 't1' }),
    'CREATE_NEW',
  );
});

test('a BANK_JOINED after the run ended starts a new run even with the same token', () => {
  assert.equal(
    decideRunIdentity({ existing: { status: 'ENDED' }, kind: 'BANK_JOINED', bank: 'BCB', token: 't1', storedToken: 't1' }),
    'CREATE_NEW',
  );
});

test('non-join events keep using the existing run', () => {
  assert.equal(
    decideRunIdentity({ existing: { status: 'RUNNING' }, kind: 'MESSAGE' }),
    'USE_EXISTING',
  );
  assert.equal(
    decideRunIdentity({ existing: { status: 'ENDED' }, kind: 'MESSAGE' }),
    'USE_EXISTING',
  );
});
