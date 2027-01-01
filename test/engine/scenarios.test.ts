import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Brain } from '../../src/shared/brain-api';
import type {
  Account, ActionRequest, BankId, CityEvent, Llm, MessageEvent, Policy, Transfer,
} from '../../src/shared/types';
import { brain as realBrain } from '../../src/brain';
import type { CloseCaseInput, CityClient } from '../../src/platform/city';
import type { Db } from '../../src/platform/db';
import { createEngine } from '../../src/platform/engine';
import { understandByCode } from '../../src/platform/engine/intake';
import { loadPolicies } from '../../src/platform/engine/knowledge';
import type { Engine } from '../../src/platform/engine/types';
import type { LlmFactory } from '../../src/platform/llm';
import type { Logger } from '../../src/platform/log';
import type { ActionRow } from '../../src/platform/repo/actions';
import type { CaseRow } from '../../src/platform/repo/cases';
import { saveCaseMessage } from '../../src/platform/repo/cases';
import { cleanEvent, markProcessed, saveEvent } from '../../src/platform/repo/events';
import type { FreezeRow } from '../../src/platform/repo/freezes';
import { getRun as loadRun, markRunStarted, type RunRow } from '../../src/platform/repo/runs';
import { createScheduler, type Scheduler } from '../../src/platform/scheduler';
import { FakeCity } from './fake-city';
import { createTestDb } from './test-db';

const CITY_URL = 'http://city.test';
const RUN_ID = 'R-1';
const MAX_CITY_MINUTES = 60;
const QUIET_MINUTES = 10;
const QUESTION_REPLY = 'Our branches are open from 10 am to 4 pm on weekdays.';

interface Scenario {
  db: Db;
  city: FakeCity;
  engine: Engine;
  scheduler: Scheduler;
  run: RunRow;
  runId: string;
  events: CityEvent[];
  errors: string[];
}

interface CityCaseView {
  case_id: string;
  status: string;
  message_ids: string[];
  outcome: string | null;
  actions: Array<{ action_id: string; type: string; status: string; result: unknown }>;
  freezes: Array<{
    freeze_id: string;
    status: string;
    kind: string;
    account_id: string;
    bank: string;
    amount: number;
    basis: string | null;
    evidence: string[];
  }>;
}

function unusedLlm(): LlmFactory {
  return {
    forCase: (): Llm => ({
      json: async <T,>(): Promise<T> => {
        throw new Error('the engine scenarios do not call the language model');
      },
    }),
  };
}

function testBrain(): Brain {
  const replaced: Pick<
    Brain,
    'understand' | 'readReport' | 'takeSecondLook' | 'judgeRelease' | 'readRuleChange' | 'answerQuestion' | 'writeClosing'
  > = {
    understand: async (_llm, message) => understandByCode(message),
    readReport: async () => ({
      amount: null, transfer_refs: [], account_ids: [], date: null, victim_name: null, readable: false,
    }),
    takeSecondLook: async (_llm, _lookup, ask) => ({ assessment: ask.assessment, arguments: [] }),
    judgeRelease: async () => ({
      decision: 'KEEP', signals: [], unsure: [], reason: 'these tests do not ask for a release',
    }),
    readRuleChange: async () => null,
    answerQuestion: async () => ({ reply: QUESTION_REPLY, used: [], unsure: [] }),
    writeClosing: async (_llm, facts) => ({
      message_to_caller: `Your report is closed as ${facts.outcome}.`,
      report_to_bank: `The report is closed as ${facts.outcome}.`,
    }),
  };
  return { ...realBrain, ...replaced };
}

async function setup(start: string, end: string, policies: Policy[] = loadPolicies()): Promise<Scenario> {
  const db = await createTestDb();
  const { rows } = await db.query<{ id: string }>(
    'insert into runs (city_url, run_id) values ($1, $2) returning id',
    [CITY_URL, RUN_ID],
  );
  const runId = rows[0].id;
  await markRunStarted(db, runId, { starts_at: start, ends_at: end, seconds_per_minute: 9 });
  const run = await loadRun(db, runId);
  if (!run) throw new Error('the run row was not saved');

  const errors: string[] = [];
  const log: Logger = {
    info: () => {},
    warn: () => {},
    error: (msg, meta) => {
      const detail = meta && typeof meta === 'object' && 'error' in meta
        ? String((meta as { error: unknown }).error)
        : '';
      errors.push(detail ? `${msg}: ${detail}` : msg);
    },
  };
  const scheduler = createScheduler();
  const events: CityEvent[] = [];
  let engine: Engine | undefined;

  const city = new FakeCity({
    startsAt: start,
    endsAt: end,
    policies,
    deliver: async (event) => {
      events.push(event);
      await saveEvent(db, runId, cleanEvent(event));
      if (!engine) throw new Error('the engine is not ready');
      if (event.kind === 'MESSAGE') {
        const message = event as unknown as MessageEvent;
        await saveCaseMessage(db, runId, message);
        await engine.onMessage(message, { run });
      } else {
        await engine.onEvent(event, { run });
      }
      await markProcessed(db, runId, event.n);
      await scheduler.drain();
    },
  });

  engine = createEngine({
    config: { cityUrl: CITY_URL },
    db,
    city: city as unknown as CityClient,
    llm: unusedLlm(),
    scheduler,
    log,
    brain: testBrain(),
  });

  return { db, city, engine, scheduler, run, runId, events, errors };
}

async function finish(sc: Scenario): Promise<void> {
  sc.engine.stop();
  await sc.scheduler.drain();
  await sc.db.end();
}

async function settled(sc: Scenario): Promise<boolean> {
  const cases = await sc.db.query<{ total: number; active: number }>(
    `select count(*)::int as total,
       count(*) filter (where status in ('OPEN', 'WAITING'))::int as active
     from cases where run = $1::uuid`,
    [sc.runId],
  );
  const actions = await sc.db.query<{ open: number }>(
    `select count(*)::int as open
     from actions a join cases c on c.id = a.case_id
     where c.run = $1::uuid and a.status in ('SENDING', 'PENDING')`,
    [sc.runId],
  );
  const total = cases.rows[0]?.total ?? 0;
  const active = cases.rows[0]?.active ?? 0;
  const open = actions.rows[0]?.open ?? 0;
  const stats = sc.scheduler.stats();
  return total > 0 && active === 0 && open === 0 && stats.running === 0 && stats.waiting === 0;
}

async function runToEnd(sc: Scenario): Promise<void> {
  for (let minute = 0; minute <= MAX_CITY_MINUTES; minute++) {
    if (await settled(sc)) {
      // A late second reply or freeze request would only show up after the cases are finished.
      await sc.city.advance(QUIET_MINUTES);
      await sc.scheduler.drain();
      assert.deepEqual(sc.errors, []);
      return;
    }
    if (minute === MAX_CITY_MINUTES) break;
    await sc.city.advance(1);
    await sc.scheduler.drain();
  }
  assert.fail(
    `the cases did not finish within ${MAX_CITY_MINUTES} city minutes (${sc.errors.join(' | ')})`,
  );
}

function fullAccount(
  id: string,
  bank: BankId,
  type: string,
  opened: string,
  overrides: Partial<Account> = {},
): Account {
  return { account_id: id, bank, view: 'FULL', type, opened, monthly: [], balance: 0, freezes: [], ...overrides };
}

function payment(
  ref: string,
  amount: number,
  from: string,
  fromBank: BankId,
  to: string,
  toBank: BankId,
  at: string,
): Transfer {
  return {
    ref, at, amount, memo: '', from_account: from, from_bank: fromBank, to_account: to, to_bank: toBank,
  };
}

function freezeRequests(city: FakeCity): Array<Extract<ActionRequest, { type: 'REQUEST_FREEZE' }>> {
  const requests: Array<Extract<ActionRequest, { type: 'REQUEST_FREEZE' }>> = [];
  for (const call of city.calls) {
    if (call.method !== 'startAction') continue;
    const request = call.args[2] as ActionRequest;
    if (request.type === 'REQUEST_FREEZE') requests.push(request);
  }
  return requests;
}

function closedAtCity(city: FakeCity): CloseCaseInput[] {
  return city.calls
    .filter((call) => call.method === 'closeCase')
    .map((call) => call.args[2] as CloseCaseInput);
}

async function cityCasesOf(sc: Scenario): Promise<CityCaseView[]> {
  const run = await sc.city.getRun(RUN_ID);
  return (run.cases ?? []) as CityCaseView[];
}

async function casesOf(sc: Scenario): Promise<CaseRow[]> {
  const { rows } = await sc.db.query<CaseRow>(
    'select * from cases where run = $1::uuid order by opened_at, id',
    [sc.runId],
  );
  return rows;
}

async function actionsOf(sc: Scenario): Promise<ActionRow[]> {
  const { rows } = await sc.db.query<ActionRow>(
    `select a.* from actions a join cases c on c.id = a.case_id
     where c.run = $1::uuid order by a.created_at, a.id`,
    [sc.runId],
  );
  return rows;
}

async function freezesOf(sc: Scenario): Promise<FreezeRow[]> {
  const { rows } = await sc.db.query<FreezeRow>(
    'select * from freezes where run = $1::uuid order by freeze_id',
    [sc.runId],
  );
  return rows;
}

test('a theft with clear signs is frozen at BCB and the case closes RECOVERED', async () => {
  const sc = await setup('2027-01-01T10:00:00+06:00', '2027-01-01T12:00:00+06:00');
  try {
    sc.city.addAccount(fullAccount('BC-7101', 'BCB', 'PERSONAL', '2024-06-01', { balance: 100000 }));
    sc.city.addAccount(fullAccount('BC-7402', 'BCB', 'PERSONAL', '2026-12-15', {
      sim_changed: '2026-12-31T18:00:00+06:00',
    }));
    sc.city.addTransfer(payment('TX-88421', 42000, 'BC-7101', 'BCB', 'BC-7402', 'BCB', '2027-01-01T10:00:00+06:00'));
    sc.city.addTransfer(payment('TX-88422', 9000, 'BC-7198', 'BCB', 'BC-7402', 'BCB', '2027-01-01T10:00:00+06:00'));
    await sc.city.send({
      id: 'MSG-1101',
      bank: 'BCB',
      customer: { id: 'CUS-7110', name: 'Farhana Yesmin', accounts: ['BC-7101'] },
      text: 'Someone took 42000 taka from my account without my permission.',
      transfer_ref: 'TX-88421',
      attachments: [],
    });
    await runToEnd(sc);

    const requests = freezeRequests(sc.city);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].basis, 'BC-M04');
    assert.deepEqual(requests[0].evidence, ['TX-88421']);
    assert.equal(requests[0].amount, 42000);
    assert.equal(requests[0].account_id, 'BC-7402');

    const cityCases = await cityCasesOf(sc);
    assert.equal(cityCases.length, 1);
    assert.equal(cityCases[0].status, 'CLOSED');
    assert.equal(cityCases[0].outcome, 'RECOVERED');
    assert.equal(cityCases[0].freezes.length, 1);
    const cityFreeze = cityCases[0].freezes[0];
    assert.equal(cityFreeze.freeze_id, 'FZ-1');
    assert.equal(cityFreeze.status, 'ACTIVE');
    assert.equal(cityFreeze.kind, 'PERMANENT');
    assert.equal(cityFreeze.account_id, 'BC-7402');
    assert.equal(cityFreeze.bank, 'BCB');
    assert.equal(cityFreeze.amount, 42000);
    assert.equal(cityFreeze.basis, 'BC-M04');
    assert.deepEqual(cityFreeze.evidence, ['TX-88421']);
    const cityFreezeAction = cityCases[0].actions.find((action) => action.type === 'REQUEST_FREEZE');
    assert.equal(cityFreezeAction?.status, 'DONE');
    assert.deepEqual(cityFreezeAction?.result, { status: 'ACCEPTED', freeze_id: 'FZ-1', kind: 'PERMANENT' });
    const closed = closedAtCity(sc.city);
    assert.equal(closed.length, 1);
    assert.equal(closed[0].outcome, 'RECOVERED');
    assert.deepEqual(closed[0].evidence, ['TX-88421']);

    const cases = await casesOf(sc);
    assert.equal(cases.length, 1);
    const kase = cases[0];
    assert.equal(kase.status, 'CLOSED');
    assert.equal(kase.outcome, 'RECOVERED');
    assert.equal(kase.city_case_id, 'K-1');
    assert.equal(kase.stolen_amount, 42000);
    assert.equal(kase.frozen_amount, 42000);

    const freezes = await freezesOf(sc);
    assert.equal(freezes.length, 1);
    assert.equal(freezes[0].freeze_id, 'FZ-1');
    assert.equal(freezes[0].case_id, kase.id);
    assert.equal(freezes[0].account_id, 'BC-7402');
    assert.equal(freezes[0].bank, 'BCB');
    assert.equal(freezes[0].amount, 42000);
    assert.equal(freezes[0].kind, 'PERMANENT');
    assert.equal(freezes[0].status, 'ACTIVE');
    assert.equal(freezes[0].basis, 'BC-M04');
    assert.deepEqual(freezes[0].evidence, ['TX-88421']);

    const actions = await actionsOf(sc);
    const freezeActions = actions.filter((action) => action.type === 'REQUEST_FREEZE');
    assert.equal(freezeActions.length, 1);
    assert.equal(freezeActions[0].status, 'DONE');
    assert.deepEqual(freezeActions[0].result, { status: 'ACCEPTED', freeze_id: 'FZ-1', kind: 'PERMANENT' });
    assert.equal(freezeActions[0].request.type, 'REQUEST_FREEZE');
    const storedRequest = freezeActions[0].request as Extract<ActionRequest, { type: 'REQUEST_FREEZE' }>;
    assert.equal(storedRequest.basis, 'BC-M04');
    assert.deepEqual(storedRequest.evidence, ['TX-88421']);

    const hops = await sc.db.query<{ ref: string; from_account: string | null; to_account: string | null; stolen_part: number }>(
      'select ref, from_account, to_account, stolen_part from case_transfers where case_id = $1::uuid',
      [kase.id],
    );
    assert.deepEqual(hops.rows, [
      { ref: 'TX-88421', from_account: 'BC-7101', to_account: 'BC-7402', stolen_part: 42000 },
    ]);

    const savedEvents = await sc.db.query<{ n: number }>(
      'select n from events where run = $1::uuid order by n',
      [sc.runId],
    );
    assert.equal(savedEvents.rows.length, sc.events.length);
    assert.ok(savedEvents.rows.length >= 4);
  } finally {
    await finish(sc);
  }
});

test('a claim against an established shop paid before closes REJECTED without a freeze request', async () => {
  const sc = await setup('2027-01-01T10:00:00+06:00', '2027-01-01T12:00:00+06:00');
  try {
    const shopMonths = ['2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12'].map((month) => ({
      month, in: 210000, out: 160000, count: 24,
    }));
    sc.city.addAccount(fullAccount('BC-7501', 'BCB', 'PERSONAL', '2023-05-10', { balance: 120000 }));
    sc.city.addAccount(fullAccount('BC-7602', 'BCB', 'BUSINESS', '2022-03-01', {
      balance: 300000,
      monthly: shopMonths,
    }));
    sc.city.addTransfer(payment('TX-71001', 15000, 'BC-7501', 'BCB', 'BC-7602', 'BCB', '2026-11-04T12:00:00+06:00'));
    sc.city.addTransfer(payment('TX-71002', 15000, 'BC-7501', 'BCB', 'BC-7602', 'BCB', '2026-11-18T12:00:00+06:00'));
    sc.city.addTransfer(payment('TX-71010', 15000, 'BC-7501', 'BCB', 'BC-7602', 'BCB', '2027-01-01T09:55:00+06:00'));
    sc.city.setAnswer('MSG-2101', 'HOW_IT_HAPPENED', {
      status: 'AVAILABLE',
      evidence_id: 'ST-2101',
      text: 'I paid for goods at the shop but the delivery never came.',
    });
    await sc.city.send({
      id: 'MSG-2101',
      bank: 'BCB',
      customer: { id: 'CUS-7510', name: 'Kamrul Hasan', accounts: ['BC-7501'] },
      text: 'The shop took 15000 taka from my account and never sent the goods.',
      transfer_ref: 'TX-71010',
      attachments: [],
    });
    await runToEnd(sc);

    assert.equal(freezeRequests(sc.city).length, 0);
    const cityCases = await cityCasesOf(sc);
    assert.equal(cityCases.length, 1);
    assert.equal(cityCases[0].status, 'CLOSED');
    assert.equal(cityCases[0].outcome, 'REJECTED');
    assert.equal(cityCases[0].freezes.length, 0);
    assert.equal(cityCases[0].actions.some((action) => action.type === 'REQUEST_FREEZE'), false);
    const closed = closedAtCity(sc.city);
    assert.equal(closed.length, 1);
    assert.equal(closed[0].outcome, 'REJECTED');
    assert.deepEqual(closed[0].evidence, ['TX-71010', 'ST-2101']);

    const cases = await casesOf(sc);
    assert.equal(cases.length, 1);
    assert.equal(cases[0].status, 'CLOSED');
    assert.equal(cases[0].outcome, 'REJECTED');
    assert.equal(cases[0].stolen_amount, 15000);
    assert.equal(cases[0].frozen_amount, 0);
    assert.equal((await freezesOf(sc)).length, 0);
    const actions = await actionsOf(sc);
    assert.equal(actions.some((action) => action.type === 'REQUEST_FREEZE'), false);
    const steps = await sc.db.query<{ kind: string; title: string }>(
      'select kind, title from steps where case_id = $1::uuid order by id',
      [cases[0].id],
    );
    assert.ok(steps.rows.some((step) => step.kind === 'ASSESS' && step.title === 'The report does not look like a theft'));
    assert.ok(steps.rows.some((step) => step.kind === 'CLOSE'));
  } finally {
    await finish(sc);
  }
});

test('the same payment reported by a second caller ends in one case with one freeze request', async () => {
  const sc = await setup('2027-01-01T10:00:00+06:00', '2027-01-01T12:00:00+06:00');
  try {
    sc.city.addAccount(fullAccount('BC-7201', 'BCB', 'PERSONAL', '2024-02-01', { balance: 100000 }));
    sc.city.addAccount(fullAccount('NB-7999', 'NEON', 'PERSONAL', '2023-01-01', { balance: 90000 }));
    sc.city.addAccount(fullAccount('DW-7302', 'DOEL', 'PERSONAL', '2026-12-10', {
      sim_changed: '2026-12-31T09:00:00+06:00',
    }));
    sc.city.addTransfer(payment('TX-30201', 38000, 'BC-7201', 'BCB', 'DW-7302', 'DOEL', '2027-01-01T10:00:00+06:00'));
    sc.city.addTransfer(payment('TX-30202', 7000, 'NB-7999', 'NEON', 'DW-7302', 'DOEL', '2027-01-01T10:00:00+06:00'));
    await sc.city.send({
      id: 'MSG-3101',
      bank: 'BCB',
      customer: { id: 'CUS-301', name: 'Rumana Haque', accounts: ['BC-7201'] },
      text: 'Someone took 38000 taka from my account without my permission.',
      transfer_ref: 'TX-30201',
      attachments: [],
    });
    await sc.city.send({
      id: 'MSG-3102',
      bank: 'BCB',
      customer: { id: 'CUS-302', name: 'Tanvir Ahmed', accounts: ['BC-7099'] },
      text: 'That payment of 38000 taka from my sister was a theft.',
      transfer_ref: 'TX-30201',
      attachments: [],
    });
    await runToEnd(sc);

    const openCalls = sc.city.calls.filter((call) => call.method === 'openCase');
    const addCalls = sc.city.calls.filter((call) => call.method === 'addMessage');
    const closes = closedAtCity(sc.city);
    const cityCases = await cityCasesOf(sc);
    if (closes.some((call) => call.outcome === 'DUPLICATE')) {
      assert.equal(openCalls.length, 2);
      assert.equal(cityCases.length, 2);
      assert.deepEqual(cityCases.map((cityCase) => cityCase.outcome).sort(), ['DUPLICATE', 'RECOVERED']);
    } else {
      assert.equal(openCalls.length, 1);
      assert.deepEqual(openCalls[0].args[1], ['MSG-3101']);
      assert.equal(addCalls.length, 1);
      assert.equal(addCalls[0].args[1], cityCases[0].case_id);
      assert.equal(addCalls[0].args[2], 'MSG-3102');
      assert.equal(cityCases.length, 1);
      assert.equal(cityCases[0].status, 'CLOSED');
      assert.equal(cityCases[0].outcome, 'RECOVERED');
      assert.deepEqual(cityCases[0].message_ids, ['MSG-3101', 'MSG-3102']);
    }
    assert.equal(closes.filter((call) => call.outcome === 'RECOVERED').length, 1);
    const requests = freezeRequests(sc.city);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].basis, 'DW-C11');
    assert.equal(requests[0].account_id, 'DW-7302');
    assert.equal(requests[0].amount, 38000);
    assert.deepEqual(requests[0].evidence, ['TX-30201']);

    const cases = await casesOf(sc);
    assert.ok(cases.length === 1 || cases.length === 2);
    assert.ok(cases.every((kase) => kase.status === 'CLOSED'));
    assert.ok(cases.some((kase) => kase.outcome === 'RECOVERED'));
    if (cases.length === 2) {
      assert.ok(cases.some((kase) => kase.outcome === 'DUPLICATE'));
    } else {
      const messages = await sc.db.query<{ message_id: string; case_id: string | null }>(
        'select message_id, case_id from case_messages where run = $1::uuid order by message_id',
        [sc.runId],
      );
      assert.deepEqual(messages.rows.map((row) => row.message_id), ['MSG-3101', 'MSG-3102']);
      assert.equal(messages.rows[0].case_id, cases[0].id);
      assert.equal(messages.rows[1].case_id, cases[0].id);
    }
    const freezes = await freezesOf(sc);
    assert.equal(freezes.length, 1);
    assert.equal(freezes[0].account_id, 'DW-7302');
    assert.equal(freezes[0].bank, 'DOEL');
    assert.equal(freezes[0].amount, 38000);
    assert.equal(freezes[0].kind, 'PERMANENT');
    assert.equal(freezes[0].status, 'ACTIVE');
    assert.equal(freezes[0].basis, 'DW-C11');
    const actions = await actionsOf(sc);
    assert.equal(actions.filter((action) => action.type === 'REQUEST_FREEZE').length, 1);
  } finally {
    await finish(sc);
  }
});

test('a general question gets one reply and opens no case', async () => {
  const sc = await setup('2027-01-01T10:00:00+06:00', '2027-01-01T12:00:00+06:00');
  try {
    await sc.city.send({
      id: 'MSG-4101',
      bank: 'BCB',
      customer: { id: 'CUS-410', name: 'Jannatul Ferdous', accounts: ['BC-7701'] },
      text: 'What are the branch opening hours on weekdays?',
      transfer_ref: null,
      attachments: [],
    });
    await runToEnd(sc);

    const replies = sc.city.calls.filter((call) => call.method === 'reply');
    assert.equal(replies.length, 1);
    assert.equal(replies[0].args[1], 'MSG-4101');
    assert.equal(replies[0].args[2], QUESTION_REPLY);
    assert.equal(sc.city.calls.some((call) => call.method === 'openCase'), false);
    assert.equal(sc.city.calls.some((call) => call.method === 'startAction'), false);
    assert.equal(closedAtCity(sc.city).length, 0);
    assert.equal((await cityCasesOf(sc)).length, 0);

    const cases = await casesOf(sc);
    assert.equal(cases.length, 1);
    assert.equal(cases[0].status, 'REPLIED');
    assert.equal(cases[0].city_case_id, null);
    assert.equal(cases[0].outcome, null);
    assert.equal(cases[0].message_to_caller, QUESTION_REPLY);
    assert.equal((await actionsOf(sc)).length, 0);
    assert.equal((await freezesOf(sc)).length, 0);
    const messages = await sc.db.query<{ message_id: string; case_id: string | null }>(
      'select message_id, case_id from case_messages where run = $1::uuid',
      [sc.runId],
    );
    assert.equal(messages.rows.length, 1);
    assert.equal(messages.rows[0].message_id, 'MSG-4101');
    assert.equal(messages.rows[0].case_id, cases[0].id);
    const steps = await sc.db.query<{ kind: string }>(
      'select kind from steps where case_id = $1::uuid order by id',
      [cases[0].id],
    );
    assert.ok(steps.rows.some((step) => step.kind === 'REPLY'));
  } finally {
    await finish(sc);
  }
});
