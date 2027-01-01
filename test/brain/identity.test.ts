import { test } from 'node:test';
import assert from 'node:assert/strict';
import { judgeIdentity } from '../../src/brain/identity';
import type { AccountTransfer } from '../../src/shared/types';
import { makeAccount } from './fakes';

const NOW = '2027-01-01T23:30:00+06:00';

const RECENT: AccountTransfer[] = [
  {
    ref: 'TX-1',
    at: '2027-01-01T23:01:00+06:00',
    dir: 'IN',
    amount: 85000,
    other_bank: 'DOEL',
    other: 'DW-1',
    memo: '',
  },
  {
    ref: 'TX-2',
    at: '2027-01-01T22:00:00+06:00',
    dir: 'OUT',
    amount: 12000,
    other_bank: 'BCB',
    other: 'BC-22',
    memo: '',
  },
];

test('account owner is verified without a code', () => {
  const account = makeAccount({
    account_id: 'NB-1',
    bank: 'NEON',
    sim_changed: '2027-01-01T12:00:00+06:00',
  });
  const result = judgeIdentity({
    customer_accounts: ['NB-1'],
    account,
    code_sent: null,
    code_given: null,
    recent_activity_claim: null,
    recent_transfers: RECENT,
    now: NOW,
  });
  assert.equal(result.owner, true);
  assert.equal(result.verified, true);
});

test('a fresh SIM change ignores the correct code and needs real knowledge of the account', () => {
  const account = makeAccount({
    account_id: 'NB-2',
    bank: 'NEON',
    sim_changed: '2027-01-01T12:00:00+06:00',
  });
  const oneMatch = judgeIdentity({
    customer_accounts: ['BC-1'],
    account,
    code_sent: '123456',
    code_given: '123456',
    recent_activity_claim: 'I received 85000 taka.',
    recent_transfers: RECENT,
    now: NOW,
  });
  assert.equal(oneMatch.owner, false);
  assert.equal(oneMatch.verified, false);
  assert.equal(oneMatch.reason.includes('SIM changed'), true);

  const detailedMatch = judgeIdentity({
    customer_accounts: ['BC-1'],
    account,
    code_sent: null,
    code_given: null,
    recent_activity_claim: 'I received 85000 taka from DW-1.',
    recent_transfers: RECENT,
    now: NOW,
  });
  assert.equal(detailedMatch.verified, true);

  const twoMatches = judgeIdentity({
    customer_accounts: ['BC-1'],
    account,
    code_sent: '123456',
    code_given: '000000',
    recent_activity_claim: 'I received 85000 taka and sent 12000 taka.',
    recent_transfers: RECENT,
    now: NOW,
  });
  assert.equal(twoMatches.owner, false);
  assert.equal(twoMatches.verified, true);
});

test('without a fresh SIM change the correct code plus one matching transfer verifies', () => {
  const account = makeAccount({ account_id: 'NB-2', bank: 'NEON', sim_changed: null });
  const verified = judgeIdentity({
    customer_accounts: ['BC-1'],
    account,
    code_sent: '123456',
    code_given: '123456',
    recent_activity_claim: 'I received 85000 taka from DW-1.',
    recent_transfers: RECENT,
    now: NOW,
  });
  assert.equal(verified.verified, true);

  const wrongCode = judgeIdentity({
    customer_accounts: ['BC-1'],
    account,
    code_sent: '123456',
    code_given: '999999',
    recent_activity_claim: 'I received 85000 taka from DW-1.',
    recent_transfers: RECENT,
    now: NOW,
  });
  assert.equal(wrongCode.verified, false);
});
