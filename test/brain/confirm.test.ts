import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planConfirm } from '../../src/brain/plan-freeze';
import type { Policy } from '../../src/shared/types';
import { loadPolicies } from './fakes';

test('a changed rule that wants an account check for confirming gets the account id', () => {
  const neon = loadPolicies().find((policy) => policy.bank === 'NEON');
  assert.ok(neon);
  const changed: Policy = { ...neon, confirm: { evidence: ['TRACE', 'ACCOUNT_CHECK'], police_report_above: null } };
  const plan = planConfirm(changed, {
    freeze_id: 'FZ-1',
    account_id: 'NB-7',
    amount: 90000,
    evidence: { trace_refs: ['TX-1'], account_checked: true, statement_ids: [], approval_id: null, police_report: null },
    victim_transfers: [],
  });
  assert.deepEqual(plan.request?.evidence, ['TX-1', 'NB-7']);
});

test('a freeze under review at a bank without a confirmation step must meet the new freeze rule', () => {
  const doel = loadPolicies().find((policy) => policy.bank === 'DOEL');
  assert.ok(doel);
  assert.equal(doel.confirm, null);
  const changed: Policy = { ...doel, basis: 'DW-C99', freeze: { ...doel.freeze, evidence: ['TRACE', 'STATEMENT'] } };
  const ask = { freeze_id: 'FZ-2', account_id: 'DW-5', amount: 30000, victim_transfers: [] };
  const evidence = { trace_refs: ['TX-1'], account_checked: true, statement_ids: [], approval_id: null, police_report: null };

  assert.deepEqual(planConfirm(changed, { ...ask, evidence }).needs, ['STATEMENT']);
  const ready = planConfirm(changed, { ...ask, evidence: { ...evidence, statement_ids: ['ST-4'] } });
  assert.deepEqual(ready.request, {
    type: 'CONFIRM_FREEZE', freeze_id: 'FZ-2', basis: 'DW-C99', evidence: ['TX-1', 'ST-4'],
  });
});
