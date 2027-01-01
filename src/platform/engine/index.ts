import { brain as realBrain } from '../../brain';
import type { CityEvent, MessageEvent } from '../../shared/types';
import { CityError } from '../city';
import type { EventContext } from '../processor';
import { findActionByCityId, finishAction } from '../repo/actions';
import { markFreezes } from '../repo/freezes';
import { unreadRuleChanges } from '../repo/policies';
import type { RunRow } from '../repo/runs';
import { isLive, loadCase, sum, withoutPhone, type CaseContext } from './context';
import { takeMessage, understandMessages } from './intake';
import { loadLibrary, loadPolicies } from './knowledge';
import { RunRecords } from './lookup';
import { answerQuestion } from './questions';
import { advanceRelease } from './release';
import { noteRuleChange, readRuleChange } from './rules';
import { advanceTheft, keepFreezes } from './theft';
import type { Core, Engine, EngineDeps } from './types';

const PRIORITY = { FREEZE: 0, THEFT: 1 } as const;
const RETRY_BASE_MS = 2_000;
const RETRY_CAP_MS = 30_000;
/** Bank records are trusted for one city minute, within these limits. */
const RECORD_AGE_MS = { min: 3_000, max: 20_000 };

const UNFINISHED_CASES = `
  select c.id from cases c join runs r on r.id = c.run
  where r.city_url = $1 and r.status <> 'ENDED' and (
    c.status in ('OPEN', 'WAITING')
    or exists (select 1 from freezes f where f.run = c.run and f.case_id = c.id and f.status = 'UNDER_REVIEW'))
  order by c.opened_at`;

const UNTAKEN_MESSAGES = `
  select m.run, m.payload from case_messages m join runs r on r.id = m.run
  where r.city_url = $1 and r.status <> 'ENDED' and m.case_id is null
  order by m.at`;

export function createEngine(deps: EngineDeps): Engine {
  const { db, city, llm, log, scheduler, config } = deps;
  const records = new Map<string, RunRecords>();
  const turns = new Map<string, Promise<unknown>>();
  const queued = new Set<string>();
  const wakeTimers = new Map<string, NodeJS.Timeout>();
  const failures = new Map<string, number>();
  let stopped = false;

  const core: Core = {
    db, city, llm, log,
    brain: deps.brain ?? realBrain,
    basePolicies: loadPolicies(),
    library: loadLibrary(log),
    earlyResults: new Map(),
    recordsOf(run) {
      let known = records.get(run.id);
      if (!known) {
        const cityMinuteMs = (Number(run.seconds_per_minute) || 60) * 1_000;
        known = new RunRecords(city, run.run_id, Math.min(RECORD_AGE_MS.max, Math.max(RECORD_AGE_MS.min, cityMinuteMs)));
        records.set(run.id, known);
      }
      return known;
    },
    inOrder(runUuid, job) {
      const turn = (turns.get(runUuid) ?? Promise.resolve()).then(job, job);
      turns.set(runUuid, turn.catch(() => undefined));
      return turn;
    },
    schedule,
  };

  function schedule(caseId: string, priority: number = PRIORITY.THEFT): void {
    if (stopped) return;
    // A waiting pass will read the new facts as well; the empty job only lifts its priority.
    const job = queued.has(caseId) ? () => undefined : () => {
      queued.delete(caseId);
      return advance(caseId);
    };
    queued.add(caseId);
    void scheduler.schedule(`case:${caseId}`, priority, job);
  }

  function wakeAfter(caseId: string, ms: number): void {
    clearTimeout(wakeTimers.get(caseId));
    if (stopped) return;
    const timer = setTimeout(() => {
      wakeTimers.delete(caseId);
      schedule(caseId);
    }, ms);
    timer.unref();
    wakeTimers.set(caseId, timer);
  }

  /** Looks at everything that is saved about a case and does the next useful thing. Safe to repeat at any time. */
  async function advance(caseId: string): Promise<void> {
    try {
      const c = await loadCase(core, caseId);
      if (!c || c.run.status === 'ENDED') return;
      await work(c);
      failures.delete(caseId);
      if (needsMoreWork(c)) wakeAfter(caseId, c.nextWakeMs());
    } catch (error) {
      const count = (failures.get(caseId) ?? 0) + 1;
      failures.set(caseId, count);
      log.error('a step of a case failed', { case: caseId, count, error });
      const isOver = error instanceof CityError && error.code === 'RUN_FINISHED';
      if (!isOver) wakeAfter(caseId, Math.min(RETRY_CAP_MS, RETRY_BASE_MS * 2 ** (count - 1)));
    }
  }

  async function work(c: CaseContext): Promise<void> {
    try {
      await c.catchUp();
      await takeNextStep(c);
    } catch (error) {
      const code = error instanceof CityError ? error.code : 'An internal step failed';
      c.step({ kind: 'ERROR', title: 'This step did not work and is tried again', detail: code, result: 'FAILED' });
      throw error;
    } finally {
      await c.flush();
    }
  }

  async function takeNextStep(c: CaseContext): Promise<void> {
    if (c.case.status === 'REPLIED') return;
    if (c.case.status === 'CLOSED') {
      const reported = await Promise.all((c.state.theft_refs ?? []).map((ref) => c.lookup.transfer(ref)));
      await keepFreezes(c, reported.filter((payment) => payment !== null));
      c.set({ frozen_amount: sum(c.freezes.filter(isLive).map((freeze) => freeze.amount)) });
      return;
    }
    await understandMessages(c);
    await c.flush();
    switch (c.understanding.intent) {
      case 'THEFT_REPORT':
      case 'DISPUTE':
        return advanceTheft(c);
      case 'FREEZE_COMPLAINT':
        return advanceRelease(c);
      default:
        return answerQuestion(c);
    }
  }

  function needsMoreWork(c: CaseContext): boolean {
    return ['OPEN', 'WAITING'].includes(c.case.status) || c.freezes.some((freeze) => freeze.status === 'UNDER_REVIEW');
  }

  // ---------- events ----------

  async function onMessage(event: MessageEvent, { run }: EventContext): Promise<void> {
    schedule(await takeMessage(db, run.id, event));
  }

  async function onEvent(event: CityEvent, { run }: EventContext): Promise<void> {
    switch (event.kind) {
      case 'ACTION_RESULT': return onActionResult(event, run);
      case 'CALLER_UPDATE': return onCallerUpdate(event, run);
      case 'TRANSFER_SEEN': return onTransferSeen(event, run);
      case 'FREEZE_LAPSED': {
        core.recordsOf(run).forget([String(event.account_id)]);
        for (const id of await markFreezes(db, run.id, [String(event.freeze_id)], 'LAPSED')) schedule(id, PRIORITY.FREEZE);
        return;
      }
      case 'RULE_CHANGE': {
        await noteRuleChange(core, run, event);
        scheduleRule(run, event);
      }
    }
  }

  async function onActionResult(event: CityEvent, run: RunRow): Promise<void> {
    // Kept in memory first: whoever takes it out again, we or the sender of the action, saves it.
    const key = `${run.id}:${String(event.action_id)}`;
    core.earlyResults.set(key, event.result);
    const action = await findActionByCityId(db, run.id, String(event.action_id));
    if (!action || !core.earlyResults.delete(key)) return;
    if (action.status !== 'DONE') await finishAction(db, action.id, 'DONE', withoutPhone(event.result));
    schedule(action.case_id, PRIORITY.FREEZE);
  }

  async function onCallerUpdate(event: CityEvent, run: RunRow): Promise<void> {
    const { rows } = await db.query<{ case_id: string | null }>(
      'select case_id from case_messages where run = $1 and message_id = $2',
      [run.id, event.message_id],
    );
    if (rows[0]?.case_id) schedule(rows[0].case_id);
  }

  async function onTransferSeen(event: CityEvent, run: RunRow): Promise<void> {
    const transfer = event.transfer as { other?: string } | undefined;
    core.recordsOf(run).forget([String(event.account_id), transfer?.other]);
    const action = await findActionByCityId(db, run.id, String(event.action_id));
    if (action) schedule(action.case_id, PRIORITY.FREEZE);
  }

  function scheduleRule(run: RunRow, event: CityEvent): void {
    void scheduler.schedule(`rule:${run.id}:${event.n}`, PRIORITY.FREEZE, () => readRuleChange(core, run, event));
  }

  async function boot(): Promise<void> {
    const messages = await db.query<{ run: string; payload: MessageEvent }>(UNTAKEN_MESSAGES, [config.cityUrl]);
    for (const { run, payload } of messages.rows) schedule(await takeMessage(db, run, payload));
    const cases = await db.query<{ id: string }>(UNFINISHED_CASES, [config.cityUrl]);
    for (const { id } of cases.rows) schedule(id);
    for (const { run, event } of await unreadRuleChanges(db, config.cityUrl)) scheduleRule(run, event);
    log.info('case engine ready', { cases: cases.rows.length, documents: core.library.length });
  }

  function stop(): void {
    stopped = true;
    for (const timer of wakeTimers.values()) clearTimeout(timer);
    wakeTimers.clear();
  }

  return { onMessage, onEvent, boot, stop };
}
