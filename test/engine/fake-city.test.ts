import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CityError, type CityDocument } from '../../src/platform/city';
import type { Account, BankId, CityEvent, Policy, Transfer } from '../../src/shared/types';
import { FakeCity } from './fake-city';

function makePolicy(overrides: Partial<Policy>): Policy {
  return {
    bank: 'BCB', basis: 'DOC-1', effective: '2026-01-01',
    freeze: {
      evidence: ['TRACE'], max_per_request: null, may_split: true,
      approval_above: null, police_report_above: null, temporary_minutes: null, night_channel: null,
    },
    confirm: null,
    release: { evidence: ['ACCOUNT_CHECK'] },
    ordinary: {},
    ...overrides,
  };
}

function makeAccount(id: string, bank: BankId = 'BCB'): Account {
  return { account_id: id, bank, view: 'FULL', type: 'PERSONAL', opened: '2024-01-01', monthly: [], balance: 0, freezes: [] };
}

function incoming(ref: string, to: string, amount: number, at: string, bank: BankId = 'BCB'): Transfer {
  return { ref, at, amount, memo: '', from_account: 'CASH', from_bank: bank, to_account: to, to_bank: bank };
}

function setup(policies: Policy[]): { city: FakeCity; events: CityEvent[] } {
  const events: CityEvent[] = [];
  const city = new FakeCity({
    startsAt: '2027-01-01T10:00:00+06:00',
    endsAt: '2027-01-01T12:00:00+06:00',
    policies,
    deliver: (event) => { events.push(event); },
  });
  return { city, events };
}

async function openCaseFor(city: FakeCity, id: string, bank: BankId, accounts: string[]): Promise<string> {
  await city.send({
    id, bank, customer: { id: `C-${id}`, name: 'Test Caller', accounts },
    text: 'Something happened on my account', transfer_ref: null, attachments: [],
  });
  const opened = await city.openCase('R-1', [id]);
  return opened.case_id;
}

test('a freeze needs its evidence', async () => {
  const { city, events } = setup([makePolicy({})]);
  city.addAccount(makeAccount('BC-1001'));
  city.addTransfer(incoming('TX-1', 'BC-1001', 60000, '2027-01-01T10:00:00+06:00'));
  const caseId = await openCaseFor(city, 'MSG-1', 'BCB', ['BC-1001']);
  await assert.rejects(
    () => city.openCase('R-1', ['MSG-1']),
    (error: unknown) => error instanceof CityError && error.status === 409 && error.code === 'MESSAGE_IN_CASE',
  );

  const without = await city.startAction(
    'R-1', caseId,
    { type: 'REQUEST_FREEZE', account_id: 'BC-1001', amount: 20000, basis: 'DOC-1', evidence: [] },
    'key-without',
  );
  await city.advance(6);
  const rejected = await city.getAction('R-1', without.action_id);
  assert.deepEqual(rejected.result, { status: 'REJECTED', reason: 'EVIDENCE_MISSING' });

  const withEvidence = await city.startAction(
    'R-1', caseId,
    { type: 'REQUEST_FREEZE', account_id: 'BC-1001', amount: 20000, basis: 'DOC-1', evidence: ['TX-1'] },
    'key-with',
  );
  await city.advance(6);
  const accepted = await city.getAction('R-1', withEvidence.action_id);
  const acceptedResult = accepted.result as { status: string; freeze_id: string; kind: string };
  assert.equal(acceptedResult.status, 'ACCEPTED');
  assert.equal(acceptedResult.kind, 'PERMANENT');
  const freeze = await city.getFreeze('R-1', acceptedResult.freeze_id);
  assert.equal(freeze.status, 'ACTIVE');
  assert.equal(events.filter((event) => event.kind === 'ACTION_RESULT').length, 2);
});

test('a temporary freeze lapses unless confirmed', async () => {
  const policy = makePolicy({
    bank: 'NEON', basis: 'TMP-1',
    freeze: {
      evidence: ['TRACE'], max_per_request: null, may_split: true,
      approval_above: null, police_report_above: null, temporary_minutes: 30, night_channel: null,
    },
    confirm: { evidence: ['TRACE'], police_report_above: null },
  });

  const confirmedRun = setup([policy]);
  confirmedRun.city.addAccount(makeAccount('NB-1001', 'NEON'));
  confirmedRun.city.addTransfer(incoming('TX-T1', 'NB-1001', 50000, '2027-01-01T10:00:00+06:00', 'NEON'));
  const keptCase = await openCaseFor(confirmedRun.city, 'MSG-T1', 'NEON', ['NB-1001']);
  const keptRequest = await confirmedRun.city.startAction(
    'R-1', keptCase,
    { type: 'REQUEST_FREEZE', account_id: 'NB-1001', amount: 15000, basis: 'TMP-1', evidence: ['TX-T1'] },
    'keep-1',
  );
  await confirmedRun.city.advance(6);
  const keptResult = (await confirmedRun.city.getAction('R-1', keptRequest.action_id)).result as { freeze_id: string; kind: string };
  assert.equal(keptResult.kind, 'TEMPORARY');
  await confirmedRun.city.startAction(
    'R-1', keptCase,
    { type: 'CONFIRM_FREEZE', freeze_id: keptResult.freeze_id, basis: 'TMP-1', evidence: ['TX-T1'] },
    'confirm-1',
  );
  await confirmedRun.city.advance(3);
  const confirmed = await confirmedRun.city.getFreeze('R-1', keptResult.freeze_id);
  assert.equal(confirmed.status, 'ACTIVE');
  assert.equal(confirmed.kind, 'PERMANENT');
  await confirmedRun.city.advance(40);
  assert.equal((await confirmedRun.city.getFreeze('R-1', keptResult.freeze_id)).status, 'ACTIVE');
  assert.ok(!confirmedRun.events.some((event) => event.kind === 'FREEZE_LAPSED'));

  const lapsedRun = setup([policy]);
  lapsedRun.city.addAccount(makeAccount('NB-2001', 'NEON'));
  lapsedRun.city.addTransfer(incoming('TX-T2', 'NB-2001', 50000, '2027-01-01T10:00:00+06:00', 'NEON'));
  const lapsedCase = await openCaseFor(lapsedRun.city, 'MSG-T2', 'NEON', ['NB-2001']);
  const lapsedRequest = await lapsedRun.city.startAction(
    'R-1', lapsedCase,
    { type: 'REQUEST_FREEZE', account_id: 'NB-2001', amount: 15000, basis: 'TMP-1', evidence: ['TX-T2'] },
    'lapse-1',
  );
  await lapsedRun.city.advance(6);
  const lapsedResult = (await lapsedRun.city.getAction('R-1', lapsedRequest.action_id)).result as { freeze_id: string };
  await lapsedRun.city.advance(30);
  assert.equal((await lapsedRun.city.getFreeze('R-1', lapsedResult.freeze_id)).status, 'LAPSED');
  assert.ok(lapsedRun.events.some((event) => event.kind === 'FREEZE_LAPSED' && event.freeze_id === lapsedResult.freeze_id));
});

test('a transfer is invisible until its time', async () => {
  const { city } = setup([makePolicy({})]);
  city.addAccount(makeAccount('BC-2001'));
  city.addTransfer(
    incoming('TX-9', 'BC-2001', 25000, '2027-01-01T10:10:00+06:00'),
    '2027-01-01T10:10:00+06:00',
  );
  assert.equal(await city.transfer('R-1', 'TX-9'), null);
  assert.equal(await city.transfer('R-1', 'TX-404'), null);
  assert.equal(await city.account('R-1', 'BC-404'), null);
  assert.equal((await city.account('R-1', 'BC-2001'))?.balance, 0);
  assert.deepEqual(await city.accountTransfers('R-1', 'BC-2001'), []);

  await city.advance(9);
  assert.equal(await city.transfer('R-1', 'TX-9'), null);
  await city.advance(1);
  assert.equal((await city.transfer('R-1', 'TX-9'))?.amount, 25000);
  const account = await city.account('R-1', 'BC-2001');
  assert.equal(account?.balance, 25000);
  assert.deepEqual(account?.monthly, [{ month: '2027-01', in: 25000, out: 0, count: 1 }]);
  const history = await city.accountTransfers('R-1', 'BC-2001');
  assert.equal(history.length, 1);
  assert.equal(history[0].dir, 'IN');
  assert.equal(history[0].ref, 'TX-9');
});

test('a repeated idempotency key returns the first action', async () => {
  const { city, events } = setup([makePolicy({})]);
  city.addAccount(makeAccount('BC-3001'));
  const caseId = await openCaseFor(city, 'MSG-3', 'BCB', ['BC-3001']);
  const first = await city.startAction('R-1', caseId, { type: 'LIST_REQUESTS' }, 'repeat-key');
  const second = await city.startAction('R-1', caseId, { type: 'LIST_REQUESTS' }, 'repeat-key');
  assert.deepEqual(second, first);
  await assert.rejects(
    () => city.startAction('R-1', caseId, { type: 'ASK_CALLER', info: 'HOW_IT_HAPPENED' }, 'repeat-key'),
    (error: unknown) => error instanceof CityError && error.status === 409 && error.code === 'KEY_REUSED',
  );
  await city.advance(1);
  const action = await city.getAction('R-1', first.action_id);
  assert.equal(action.status, 'DONE');
  assert.deepEqual(action.result, { requests: [] });
  assert.equal(events.filter((event) => event.kind === 'ACTION_RESULT').length, 1);
  assert.ok(city.calls.some((call) => call.method === 'startAction' && call.args[3] === 'repeat-key'));

  await city.closeCase('R-1', caseId, { outcome: 'REJECTED', message_to_caller: '', report_to_bank: '', evidence: [] });
  await assert.rejects(
    () => city.startAction('R-1', caseId, { type: 'LIST_REQUESTS' }, 'after-close'),
    (error: unknown) => error instanceof CityError && error.status === 409 && error.code === 'CASE_CLOSED',
  );
});

test('a rule change puts freezes of the withdrawn basis under review', async () => {
  const { city, events } = setup([makePolicy({ bank: 'NEON', basis: 'OLD-1' })]);
  city.addAccount(makeAccount('NB-4001', 'NEON'));
  city.addTransfer(incoming('TX-4', 'NB-4001', 50000, '2027-01-01T10:00:00+06:00', 'NEON'));
  const caseId = await openCaseFor(city, 'MSG-4', 'NEON', ['NB-4001']);
  const started = await city.startAction(
    'R-1', caseId,
    { type: 'REQUEST_FREEZE', account_id: 'NB-4001', amount: 10000, basis: 'OLD-1', evidence: ['TX-4'] },
    'rule-key',
  );
  await city.advance(6);
  const freezeId = (await city.getAction('R-1', started.action_id)).result as { freeze_id: string };
  await city.changeRule(
    'NEON', 'OLD-1',
    {
      id: 'NEW-1', issuer: 'NEON', title: 'Updated rule', issued: '2027-01-01',
      effective: '2027-01-01', replaces: 'OLD-1', body: 'New text', attachment: null,
    } satisfies CityDocument,
    makePolicy({ bank: 'NEON', basis: 'NEW-1' }),
  );
  const change = events.at(-1);
  assert.equal(change?.kind, 'RULE_CHANGE');
  assert.equal(change?.bank, 'NEON');
  assert.equal(change?.withdrawn, 'OLD-1');
  assert.equal(change?.document, 'NEW-1');
  assert.deepEqual(change?.freezes_under_review, [freezeId.freeze_id]);
  assert.equal((await city.getFreeze('R-1', freezeId.freeze_id)).status, 'UNDER_REVIEW');
  assert.equal((await city.documents(null))[0].id, 'NEW-1');

  const oldBasis = await city.startAction(
    'R-1', caseId,
    { type: 'REQUEST_FREEZE', account_id: 'NB-4001', amount: 5000, basis: 'OLD-1', evidence: ['TX-4'] },
    'old-basis-key',
  );
  await city.advance(6);
  assert.deepEqual(
    (await city.getAction('R-1', oldBasis.action_id)).result,
    { status: 'REJECTED', reason: 'BASIS_INVALID' },
  );
});

test('addAccount keeps its monthly rows and earlier freezes', async () => {
  const { city } = setup([makePolicy({})]);
  city.addAccount({
    ...makeAccount('BC-5001'),
    monthly: [{ month: '2027-01', in: 100, out: 0, count: 1 }],
    freezes: [{
      freeze_id: 'FZ-1', account_id: 'BC-5001', amount: 40000, kind: 'TEMPORARY', basis: 'OLD', status: 'ACTIVE',
    }],
  });
  city.addTransfer(incoming('TX-5', 'BC-5001', 50000, '2027-01-01T10:00:00+06:00'));
  const account = await city.account('R-1', 'BC-5001');
  assert.equal(account?.balance, 50000);
  assert.deepEqual(account?.monthly, [{ month: '2027-01', in: 50100, out: 0, count: 2 }]);
  assert.equal(account?.freezes?.[0].freeze_id, 'FZ-1');
  assert.equal((await city.getFreeze('R-1', 'FZ-1')).status, 'ACTIVE');
  await city.advance(30);
  assert.equal((await city.getFreeze('R-1', 'FZ-1')).status, 'ACTIVE');

  const caseId = await openCaseFor(city, 'MSG-5', 'BCB', ['BC-5001']);
  const tooMuch = await city.startAction(
    'R-1', caseId,
    { type: 'REQUEST_FREEZE', account_id: 'BC-5001', amount: 20000, basis: 'DOC-1', evidence: ['TX-5'] },
    'old-freeze-counts',
  );
  await city.advance(6);
  assert.deepEqual(
    (await city.getAction('R-1', tooMuch.action_id)).result,
    { status: 'REJECTED', reason: 'INSUFFICIENT_BALANCE' },
  );
  const release = await city.startAction(
    'R-1', caseId,
    { type: 'RELEASE_FREEZE', freeze_id: 'FZ-1', reason: 'old', evidence: ['BC-5001'] },
    'release-old',
  );
  await city.advance(2);
  assert.equal(
    ((await city.getAction('R-1', release.action_id)).result as { status: string }).status,
    'ACCEPTED',
  );
  assert.equal((await city.getFreeze('R-1', 'FZ-1')).status, 'RELEASED');
  const fresh = await city.startAction(
    'R-1', caseId,
    { type: 'REQUEST_FREEZE', account_id: 'BC-5001', amount: 10000, basis: 'DOC-1', evidence: ['TX-5'] },
    'fresh-freeze',
  );
  await city.advance(6);
  const freshResult = (await city.getAction('R-1', fresh.action_id)).result as {
    freeze_id: string;
    status: string;
  };
  assert.equal(freshResult.status, 'ACCEPTED');
  assert.notEqual(freshResult.freeze_id, 'FZ-1');
});

test('renewing a temporary freeze does not count its own amount as frozen', async () => {
  const policy = makePolicy({
    bank: 'NEON', basis: 'TMP-1',
    freeze: {
      evidence: ['TRACE'], max_per_request: null, may_split: true,
      approval_above: null, police_report_above: null, temporary_minutes: 30, night_channel: null,
    },
  });
  const { city } = setup([policy]);
  city.addAccount(makeAccount('NB-6001', 'NEON'));
  city.addTransfer(incoming('TX-6', 'NB-6001', 50000, '2027-01-01T10:00:00+06:00', 'NEON'));
  const caseId = await openCaseFor(city, 'MSG-6', 'NEON', ['NB-6001']);
  const first = await city.startAction(
    'R-1', caseId,
    { type: 'REQUEST_FREEZE', account_id: 'NB-6001', amount: 45000, basis: 'TMP-1', evidence: ['TX-6'] },
    'renew-first',
  );
  await city.advance(6);
  const freezeId = ((await city.getAction('R-1', first.action_id)).result as { freeze_id: string }).freeze_id;
  const renewal = await city.startAction(
    'R-1', caseId,
    { type: 'REQUEST_FREEZE', account_id: 'NB-6001', amount: 48000, basis: 'TMP-1', evidence: ['TX-6'] },
    'renew-second',
  );
  await city.advance(6);
  const result = (await city.getAction('R-1', renewal.action_id)).result as { status: string; renewed?: boolean };
  assert.equal(result.status, 'ACCEPTED');
  assert.equal(result.renewed, true);
  assert.equal((await city.getFreeze('R-1', freezeId)).amount, 48000);
});

test('confirm under review works without a confirm rule but not before review', async () => {
  const freezeRules = {
    evidence: ['TRACE'] as ['TRACE'],
    max_per_request: null, may_split: true,
    approval_above: null, police_report_above: null, temporary_minutes: 30, night_channel: null,
  };
  const policy = makePolicy({ bank: 'NEON', basis: 'OLD-2', freeze: freezeRules });
  const { city } = setup([policy]);
  city.addAccount(makeAccount('NB-7001', 'NEON'));
  city.addTransfer(incoming('TX-7', 'NB-7001', 50000, '2027-01-01T10:00:00+06:00', 'NEON'));
  const caseId = await openCaseFor(city, 'MSG-7', 'NEON', ['NB-7001']);
  const started = await city.startAction(
    'R-1', caseId,
    { type: 'REQUEST_FREEZE', account_id: 'NB-7001', amount: 15000, basis: 'OLD-2', evidence: ['TX-7'] },
    'confirm-start',
  );
  await city.advance(6);
  const freezeId = ((await city.getAction('R-1', started.action_id)).result as { freeze_id: string }).freeze_id;
  const early = await city.startAction(
    'R-1', caseId,
    { type: 'CONFIRM_FREEZE', freeze_id: freezeId, basis: 'OLD-2', evidence: ['TX-7'] },
    'confirm-early',
  );
  await city.advance(3);
  assert.deepEqual(
    (await city.getAction('R-1', early.action_id)).result,
    { status: 'REJECTED', reason: 'BASIS_INVALID' },
  );
  await city.changeRule(
    'NEON', 'OLD-2',
    {
      id: 'NEW-2', issuer: 'NEON', title: 'Updated rule', issued: '2027-01-01',
      effective: '2027-01-01', replaces: 'OLD-2', body: 'New text', attachment: null,
    } satisfies CityDocument,
    makePolicy({ bank: 'NEON', basis: 'NEW-2', freeze: freezeRules }),
  );
  const confirmed = await city.startAction(
    'R-1', caseId,
    { type: 'CONFIRM_FREEZE', freeze_id: freezeId, basis: 'NEW-2', evidence: ['TX-7'] },
    'confirm-after-review',
  );
  await city.advance(3);
  assert.equal(
    ((await city.getAction('R-1', confirmed.action_id)).result as { status: string }).status,
    'ACCEPTED',
  );
  assert.equal((await city.getFreeze('R-1', freezeId)).kind, 'PERMANENT');
});

test('a police report must be a file of this case', async () => {
  const policy = makePolicy({
    bank: 'NEON', basis: 'POL-1',
    freeze: {
      evidence: ['TRACE'], max_per_request: null, may_split: true,
      approval_above: null, police_report_above: 1000, temporary_minutes: null, night_channel: null,
    },
  });
  const { city } = setup([policy]);
  city.addAccount(makeAccount('NB-8001', 'NEON'));
  city.addTransfer(incoming('TX-8', 'NB-8001', 50000, '2027-01-01T10:00:00+06:00', 'NEON'));
  const file = (id: string) => ({
    id, name: `${id}.pdf`, content_type: 'application/pdf', url: `http://city/files/${id}`,
  });
  const customer = { id: 'C-8', name: 'Test Caller', accounts: ['NB-8001'] };
  await city.send({
    id: 'MSG-8', bank: 'NEON', customer, text: 'Here is the report',
    transfer_ref: null, attachments: [file('F-8')],
  });
  await city.send({
    id: 'MSG-8X', bank: 'NEON', customer, text: 'Other case',
    transfer_ref: null, attachments: [file('F-9')],
  });
  const caseId = (await city.openCase('R-1', ['MSG-8'])).case_id;
  const tryFreeze = async (evidence: string[], key: string) => {
    const action = await city.startAction(
      'R-1', caseId,
      { type: 'REQUEST_FREEZE', account_id: 'NB-8001', amount: 5000, basis: 'POL-1', evidence },
      key,
    );
    await city.advance(6);
    return (await city.getAction('R-1', action.action_id)).result;
  };
  assert.deepEqual(await tryFreeze(['TX-8', 'F-999'], 'pol-invented'), {
    status: 'REJECTED', reason: 'POLICE_REPORT_REQUIRED',
  });
  assert.deepEqual(await tryFreeze(['TX-8', 'F-9'], 'pol-other-case'), {
    status: 'REJECTED', reason: 'POLICE_REPORT_REQUIRED',
  });
  assert.equal(((await tryFreeze(['TX-8', 'F-8'], 'pol-own-file')) as { status: string }).status, 'ACCEPTED');
});

test('a later answer waits and only then counts as evidence', async () => {
  const { city, events } = setup([makePolicy({
    freeze: {
      evidence: ['STATEMENT'], max_per_request: null, may_split: true,
      approval_above: null, police_report_above: null, temporary_minutes: null, night_channel: null,
    },
  })]);
  const account = makeAccount('BC-9001');
  account.balance = 100000;
  city.addAccount(account);
  const customer = { id: 'C-9', name: 'Test Caller', accounts: ['BC-9001'] };
  await city.send({
    id: 'MSG-9', bank: 'BCB', customer, text: 'Something happened',
    transfer_ref: null, attachments: [],
  });
  const caseId = (await city.openCase('R-1', ['MSG-9'])).case_id;
  const fileRef = {
    id: 'F-90', name: 'story.pdf', content_type: 'application/pdf', url: 'http://city/files/F-90',
  };
  city.setAnswer('MSG-9', 'HOW_IT_HAPPENED', {
    status: 'LATER', evidence_id: 'ST-9', text: 'later', attachments: [fileRef],
  });
  await city.startAction('R-1', caseId, { type: 'ASK_CALLER', info: 'HOW_IT_HAPPENED' }, 'ask-9');
  const early = await city.startAction(
    'R-1', caseId,
    { type: 'REQUEST_FREEZE', account_id: 'BC-9001', amount: 1000, basis: 'DOC-1', evidence: ['ST-9'] },
    'freeze-before-update',
  );
  await city.advance(5);
  assert.equal((await city.getAction('R-1', early.action_id)).status, 'PENDING');
  await city.advance(1);
  assert.deepEqual(
    (await city.getAction('R-1', early.action_id)).result,
    { status: 'REJECTED', reason: 'EVIDENCE_MISSING' },
  );
  await assert.rejects(
    () => city.file(fileRef.url),
    (error: unknown) => error instanceof CityError && error.status === 404,
  );
  await city.advance(3);
  assert.ok(!events.some((event) => event.kind === 'CALLER_UPDATE'));
  await assert.rejects(
    () => city.file(fileRef.url),
    (error: unknown) => error instanceof CityError && error.status === 404,
  );
  await city.advance(1);
  const update = events.find((event) => event.kind === 'CALLER_UPDATE');
  assert.equal(update?.at, '2027-01-01T10:10:00+06:00');
  assert.equal((await city.file(fileRef.url)).toString(), 'story.pdf');
  const later = await city.startAction(
    'R-1', caseId,
    { type: 'REQUEST_FREEZE', account_id: 'BC-9001', amount: 1000, basis: 'DOC-1', evidence: ['ST-9'] },
    'freeze-after-update',
  );
  await city.advance(6);
  assert.equal(
    ((await city.getAction('R-1', later.action_id)).result as { status: string }).status,
    'ACCEPTED',
  );
});

test('a LIMITED account hides other and memo and refuses SEND_CODE', async () => {
  const { city } = setup([makePolicy({})]);
  city.addAccount({ ...makeAccount('BC-6101'), view: 'LIMITED' });
  city.addTransfer({
    ...incoming('TX-OLD', 'BC-6101', 100, '2026-12-31T23:00:00+06:00'),
    from_account: 'OLD-1',
  });
  city.addTransfer(incoming('TX-L1', 'BC-6101', 11000, '2027-01-01T01:00:00+06:00'));
  city.addTransfer(incoming('TX-L2', 'BC-6101', 12000, '2027-01-01T02:00:00+06:00'));
  const history = await city.accountTransfers('R-1', 'BC-6101');
  assert.deepEqual(history.map((row) => row.ref), ['TX-L2', 'TX-L1']);
  assert.equal(history[0].dealt_before, true);
  assert.equal(history[1].dealt_before, false);
  assert.equal('other' in history[0], false);
  assert.equal('memo' in history[0], false);
  const caseId = await openCaseFor(city, 'MSG-10', 'BCB', ['BC-6101']);
  await assert.rejects(
    () => city.startAction('R-1', caseId, { type: 'SEND_CODE', account_id: 'BC-6101' }, 'limited-code'),
    (error: unknown) =>
      error instanceof CityError && error.status === 403 && error.code === 'BANK_NOT_CONNECTED',
  );
});
