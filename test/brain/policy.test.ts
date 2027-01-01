import { test } from 'node:test';
import assert from 'node:assert/strict';
import { brain } from '../../src/brain/index';
import type { EvidenceOnHand } from '../../src/shared/brain-api';
import type { Policy, ReportFacts } from '../../src/shared/types';
import { FakeLlm, loadPolicies, makeTransfer } from './fakes';

const NOON = '2027-01-01T12:00:00+06:00';

function evidence(overrides: Partial<EvidenceOnHand> = {}): EvidenceOnHand {
  return {
    trace_refs: ['TX-V'],
    account_checked: false,
    statement_ids: [],
    approval_id: null,
    police_report: null,
    ...overrides,
  };
}

function victimTransfer(amount = 85000) {
  return makeTransfer({
    ref: 'TX-V',
    at: '2027-01-01T11:00:00+06:00',
    amount,
    from_account: 'BC-999',
    to_account: 'NB-220',
  });
}

function requestPolicy(bank: Policy['bank'], policies: Policy[], now = NOON): Policy {
  const policy = brain.choosePolicy(bank, policies, new Set<string>(), now);
  if (!policy) {
    throw new Error(`Expected a policy for ${bank}`);
  }
  return policy;
}

test('choosePolicy picks NB-C14 over NB-M03 and falls back when withdrawn', () => {
  const policies = loadPolicies();
  assert.equal(brain.choosePolicy('NEON', policies, new Set<string>(), NOON)?.basis, 'NB-C14');
  assert.equal(
    brain.choosePolicy('NEON', policies, new Set<string>(['NB-C14']), NOON)?.basis,
    'NB-M03',
  );
  assert.equal(
    brain.choosePolicy('NEON', policies, new Set<string>(), '2026-11-30T12:00:00+06:00')?.basis,
    'NB-M03',
  );
});

test('BCB freeze: 100000 needs no approval, 100001 needs approval', () => {
  const policies = loadPolicies();
  const bcb = requestPolicy('BCB', policies);
  const victim = victimTransfer();

  const atLimit = brain.planFreeze(bcb, {
    account_id: 'BC-900',
    amount: 100000,
    evidence: evidence(),
    victim_transfers: [victim],
    now: NOON,
  });
  assert.equal(atLimit.needs.length, 0);
  assert.equal(atLimit.requests.length, 1);
  assert.equal(atLimit.requests[0].amount, 100000);
  assert.equal(atLimit.requests[0].basis, 'BC-M04');
  assert.deepEqual(atLimit.requests[0].evidence, ['TX-V']);

  const aboveLimit = brain.planFreeze(bcb, {
    account_id: 'BC-900',
    amount: 100001,
    evidence: evidence(),
    victim_transfers: [victim],
    now: NOON,
  });
  assert.deepEqual(aboveLimit.needs, ['APPROVAL']);
  assert.equal(aboveLimit.requests.length, 0);

  const approved = brain.planFreeze(bcb, {
    account_id: 'BC-900',
    amount: 100001,
    evidence: evidence({ approval_id: 'AP-1' }),
    victim_transfers: [victim],
    now: NOON,
  });
  assert.equal(approved.needs.length, 0);
  assert.equal(approved.requests.length, 1);
  assert.equal(approved.requests[0].amount, 100001);
  assert.equal(approved.requests[0].evidence.includes('AP-1'), true);
});

test('DOEL freeze splits 120000 into 50000 + 50000 + 20000', () => {
  const policies = loadPolicies();
  const doel = requestPolicy('DOEL', policies);
  const plan = brain.planFreeze(doel, {
    account_id: 'DW-1',
    amount: 120000,
    evidence: evidence(),
    victim_transfers: [victimTransfer(120000)],
    now: NOON,
  });
  assert.equal(plan.needs.length, 0);
  assert.deepEqual(plan.requests.map((request) => request.amount), [50000, 50000, 20000]);
  assert.equal(plan.requests.every((request) => request.basis === 'DW-C11'), true);
  assert.equal(plan.requests.every((request) => request.account_id === 'DW-1'), true);
});

test('NEON freeze needs a statement and confirm needs police report only above 25000', () => {
  const policies = loadPolicies();
  const neon = requestPolicy('NEON', policies);
  const victim = victimTransfer(85000);

  const missingStatement = brain.planFreeze(neon, {
    account_id: 'NB-1',
    amount: 20000,
    evidence: evidence(),
    victim_transfers: [victim],
    now: NOON,
  });
  assert.deepEqual(missingStatement.needs, ['STATEMENT']);
  assert.equal(missingStatement.requests.length, 0);

  const withStatement = brain.planFreeze(neon, {
    account_id: 'NB-1',
    amount: 20000,
    evidence: evidence({ statement_ids: ['ST-1'] }),
    victim_transfers: [victim],
    now: NOON,
  });
  assert.equal(withStatement.needs.length, 0);
  assert.equal(withStatement.requests.length, 1);
  assert.equal(withStatement.requests[0].basis, 'NB-C14');
  assert.equal(withStatement.requests[0].evidence.includes('ST-1'), true);
  assert.equal(withStatement.requests[0].evidence.includes('TX-V'), true);

  const confirmAt25000 = brain.planConfirm(neon, {
    freeze_id: 'FZ-1',
    account_id: 'NB-1',
    amount: 25000,
    evidence: evidence(),
    victim_transfers: [victim],
  });
  assert.equal(confirmAt25000.request?.type, 'CONFIRM_FREEZE');
  assert.equal(confirmAt25000.needs.length, 0);
  assert.deepEqual(confirmAt25000.request?.evidence, ['TX-V']);
  assert.equal(confirmAt25000.request?.basis, 'NB-C14');

  const confirmAt25001 = brain.planConfirm(neon, {
    freeze_id: 'FZ-1',
    account_id: 'NB-1',
    amount: 25001,
    evidence: evidence(),
    victim_transfers: [victim],
  });
  assert.equal(confirmAt25001.request, null);
  assert.deepEqual(confirmAt25001.needs, ['POLICE_REPORT']);

  const facts: ReportFacts = {
    amount: 85000,
    transfer_refs: ['TX-V'],
    account_ids: ['NB-1'],
    date: '2027-01-01',
    victim_name: 'Victim Name',
    readable: true,
  };
  const confirmWithReport = brain.planConfirm(neon, {
    freeze_id: 'FZ-1',
    account_id: 'NB-1',
    amount: 25001,
    evidence: evidence({ police_report: { file_id: 'F-1', facts } }),
    victim_transfers: [victim],
  });
  assert.equal(confirmWithReport.needs.length, 0);
  assert.equal(confirmWithReport.request !== null, true);
  assert.equal(confirmWithReport.request?.evidence.includes('F-1'), true);

  const mismatchedFacts: ReportFacts = {
    ...facts,
    amount: 90000,
    transfer_refs: ['TX-OTHER'],
  };
  const confirmMismatch = brain.planConfirm(neon, {
    freeze_id: 'FZ-1',
    account_id: 'NB-1',
    amount: 25001,
    evidence: evidence({ police_report: { file_id: 'F-2', facts: mismatchedFacts } }),
    victim_transfers: [victim],
  });
  assert.equal(confirmMismatch.request, null);
  assert.deepEqual(confirmMismatch.needs, ['POLICE_REPORT']);
  assert.equal(confirmMismatch.reason.includes('does not match'), true);
});

test('OHB night channel is used only inside [23:30, 06:00) city time', () => {
  const policies = loadPolicies();
  const ohb = requestPolicy('OHB', policies);
  const victim = victimTransfer();
  const cases: Array<{ now: string; night: boolean }> = [
    { now: '2027-01-01T23:29:00+06:00', night: false },
    { now: '2027-01-01T23:30:00+06:00', night: true },
    { now: '2027-01-02T05:59:00+06:00', night: true },
    { now: '2027-01-02T06:00:00+06:00', night: false },
  ];
  for (const entry of cases) {
    const plan = brain.planFreeze(ohb, {
      account_id: 'OH-9',
      amount: 60000,
      evidence: evidence({ account_checked: true }),
      victim_transfers: [victim],
      now: entry.now,
    });
    assert.equal(plan.requests.length, 1);
    assert.equal(plan.requests[0].channel, entry.night ? 'NIGHT' : undefined);
    assert.equal(plan.requests[0].basis, 'OH-M05');
    assert.equal(plan.requests[0].evidence.includes('OH-9'), true);
    assert.equal(plan.requests[0].evidence.includes('TX-V'), true);
  }
});

test('SKY freeze needs trace and statement', () => {
  const policies = loadPolicies();
  const sky = requestPolicy('SKY', policies);
  const victim = victimTransfer();
  const missing = brain.planFreeze(sky, {
    account_id: 'SK-1',
    amount: 30000,
    evidence: evidence(),
    victim_transfers: [victim],
    now: NOON,
  });
  assert.deepEqual(missing.needs, ['STATEMENT']);
  const complete = brain.planFreeze(sky, {
    account_id: 'SK-1',
    amount: 30000,
    evidence: evidence({ statement_ids: ['ST-9'] }),
    victim_transfers: [victim],
    now: NOON,
  });
  assert.equal(complete.requests.length, 1);
  assert.equal(complete.requests[0].basis, 'SK-M01');
  assert.equal(complete.requests[0].evidence.includes('ST-9'), true);
});

test('a bank that forbids splitting gets one request at its maximum, explained', () => {
  const policies = loadPolicies();
  const base = requestPolicy('BCB', policies);
  const capped: Policy = {
    ...base,
    basis: 'BC-M99',
    freeze: {
      ...base.freeze,
      max_per_request: 50000,
      may_split: false,
      approval_above: null,
    },
  };
  const plan = brain.planFreeze(capped, {
    account_id: 'BC-900',
    amount: 120000,
    evidence: evidence(),
    victim_transfers: [victimTransfer(120000)],
    now: NOON,
  });
  assert.equal(plan.requests.length, 1);
  assert.equal(plan.requests[0].amount, 50000);
  assert.equal(plan.reason.includes('does not allow splitting'), true);
});

test('readRuleChange inherits unmentioned parts and returns null without a freeze rule', async () => {
  const policies = loadPolicies();
  const ohb = requestPolicy('OHB', policies);
  const llm = new FakeLlm(() => ({
    freeze: { temporary_minutes: 45 },
  }));
  const changed = await brain.readRuleChange(
    llm,
    'OHB',
    'OH-C08',
    '2027-01-01',
    { body: 'A new circular changes only the temporary freeze duration to 45 minutes.', pages: [] },
    ohb,
  );
  assert.ok(changed);
  assert.equal(changed.bank, 'OHB');
  assert.equal(changed.basis, 'OH-C08');
  assert.equal(changed.effective, '2027-01-01');
  assert.equal(changed.freeze.temporary_minutes, 45);
  assert.deepEqual(changed.freeze.evidence, ohb.freeze.evidence);
  assert.deepEqual(changed.release, ohb.release);
  assert.deepEqual(changed.ordinary, ohb.ordinary);

  const noFreezeLlm = new FakeLlm(() => ({ has_freeze_rule: false }));
  const none = await brain.readRuleChange(
    noFreezeLlm,
    'OHB',
    'OH-NEW',
    '2027-01-01',
    { body: 'This notice is only about branch decoration.', pages: [] },
    ohb,
  );
  assert.equal(none, null);
});

test('a circular can leave the manual as the document to cite', async () => {
  const previous = requestPolicy('OHB', loadPolicies());
  const read = (cite: string | null) => brain.readRuleChange(
    new FakeLlm(() => ({ freeze: { temporary_minutes: 45 }, cite })),
    'OHB',
    'OH-C08',
    '2027-01-01',
    { body: 'Temporary freezes last 45 minutes.', pages: [] },
    previous,
  );
  const kept = await read(` ${previous.basis.toLowerCase()} `);
  assert.equal(kept?.basis, previous.basis);
  assert.equal(kept?.freeze.temporary_minutes, 45);
  for (const cite of ['OH-C08', 'XX-99', null]) {
    assert.equal((await read(cite))?.basis, 'OH-C08');
  }
});
