import type { Brain, EvidenceOnHand } from '../../shared/brain-api';
import type {
  Account, ActionRequest, AskInfo, BankId, FileRef, Llm, Lookup, MessageEvent, Policy, ReportFacts, Step, Transfer, Understanding,
} from '../../shared/types';
import { CityError } from '../city';
import { isoDhaka } from '../clock';
import type { Queryable } from '../db';
import { pdfToPages } from '../pdf';
import { beginAction, finishAction, markActionPending, type ActionRow } from '../repo/actions';
import { updateCase, type CasePatch, type CaseRow } from '../repo/cases';
import { saveFreeze, type FreezeRow } from '../repo/freezes';
import type { RunRow } from '../repo/runs';
import type { RunRecords } from './lookup';
import type { ActionOf, Answer, CallerUpdate, CaseState, Core, RuleChange } from './types';

const MINUTE_MS = 60_000;
/** The closing itself needs a little time before the run ends. */
const CLOSE_BEFORE_END_MINUTES = 4;
/** A result this late has probably been lost on its way to us. */
const RESULT_LATE_MINUTES = 0.7;
const HEARTBEAT_MINUTES = 10;
const RESEND_AFTER_MS = 4_000;
const MAX_UNSURE_NOTES = 12;
const DEFAULT_TEMPORARY_MINUTES = 30;
/** An account id starts with the mark of its bank (city API, section 1). */
const BANK_BY_PREFIX: Record<string, BankId> = { BC: 'BCB', DW: 'DOEL', NB: 'NEON', OH: 'OHB', SK: 'SKY' };
/** Answers to these are no statement about what happened. */
const NO_STATEMENT = new Set(['ONE_TIME_CODE', 'POLICE_REPORT']);
const LIVE_FREEZE = new Set(['STARTING', 'ACTIVE', 'UNDER_REVIEW']);

export function bankOfAccount(accountId: string): BankId | null {
  return BANK_BY_PREFIX[accountId.slice(0, 2).toUpperCase()] ?? null;
}

export const isTransferRef = (id: string): boolean => id.startsWith('TX-');
export const isLive = (freeze: FreezeRow): boolean => LIVE_FREEZE.has(freeze.status);
export const isOpen = (action: ActionRow): boolean => action.status === 'SENDING' || action.status === 'PENDING';
export const sum = (values: number[]): number => values.reduce((total, value) => total + value, 0);
export const unique = <T>(values: T[]): T[] => [...new Set(values)];

export function resultOf(action: ActionRow): Record<string, unknown> {
  return (action.result ?? {}) as Record<string, unknown>;
}

export const wasAccepted = (action: ActionRow): boolean => action.status === 'DONE' && resultOf(action).status === 'ACCEPTED';

/** Why the bank or the city said no; null when nobody did. */
export function refusalOf(action: ActionRow): string | null {
  if (action.status === 'FAILED') return String(resultOf(action).error ?? 'FAILED');
  if (action.status === 'DONE' && resultOf(action).status === 'REJECTED') return String(resultOf(action).reason ?? 'REJECTED');
  return null;
}

/** The phone number of a SEND_CODE is of no use to us, so it is never saved. */
export function withoutPhone(result: unknown): unknown {
  if (result === null || typeof result !== 'object' || Array.isArray(result)) return result;
  const { phone: _phone, ...rest } = result as Record<string, unknown>;
  return rest;
}

/** The request may have worked, or did not happen only because the city was busy: send it again with the same key. */
function isWorthResending(error: CityError): boolean {
  return error.unknown || [429, 500, 503].includes(error.status);
}

const ADD_STEPS = `
  insert into steps (case_id, city_at, kind, title, detail, result, bank, documents, evidence, data)
  select $1, city_at, kind, title, detail, result, bank, coalesce(documents, '[]'), coalesce(evidence, '[]'), coalesce(data, '{}')
  from jsonb_to_recordset($2::jsonb) as s(
    city_at timestamptz, kind text, title text, detail text, result text, bank text, documents jsonb, evidence jsonb, data jsonb)`;

async function addSteps(db: Queryable, caseId: string, steps: Array<Step & { city_at: string }>): Promise<void> {
  if (steps.length > 0) await db.query(ADD_STEPS, [caseId, JSON.stringify(steps)]);
}

function actionTitle(request: ActionRequest): string {
  switch (request.type) {
    case 'WATCH_ACCOUNT': return `Watch the account for ${request.minutes} minutes`;
    case 'ASK_CALLER': return `Ask the caller for ${request.info}`;
    case 'SEND_CODE': return 'Send a one-time code to the registered phone';
    case 'REQUEST_FREEZE': return `Ask the bank to freeze ${request.amount} Tk`;
    case 'CONFIRM_FREEZE': return 'Ask the bank to make the freeze permanent';
    case 'RELEASE_FREEZE': return 'Ask the bank to lift the freeze';
    case 'ESCALATE': return `Ask for approval to freeze ${request.amount} Tk`;
    case 'LIST_REQUESTS': return 'List the freeze requests of this case';
  }
}

interface Snapshot {
  case: CaseRow;
  run: RunRow;
  actions: ActionRow[];
  freezes: FreezeRow[];
  messages: MessageEvent[];
  updates: CallerUpdate[];
  rules: RuleChange[];
  flagged: string[];
  reported: string[];
  released: string[];
  city_ms: string | number | null;
}

// One query, because a round trip to the database can cost a quarter of a second.
const LOAD_CASE = `
  select to_jsonb(c) as "case", to_jsonb(r) as run,
    coalesce((select jsonb_agg(to_jsonb(a) order by a.created_at, a.id) from actions a where a.case_id = c.id), '[]') as actions,
    coalesce((select jsonb_agg(to_jsonb(f) order by f.updated_at, f.freeze_id) from freezes f
      where f.run = c.run and f.case_id = c.id), '[]') as freezes,
    coalesce((select jsonb_agg(m.payload order by m.at, m.message_id) from case_messages m where m.case_id = c.id), '[]') as messages,
    coalesce((select jsonb_agg(e.payload order by e.n) from events e
      where e.run = c.run and e.kind = 'CALLER_UPDATE'
        and e.payload->>'message_id' in (select m.message_id from case_messages m where m.case_id = c.id)), '[]') as updates,
    coalesce((select jsonb_agg(jsonb_build_object(
        'bank', e.payload->>'bank', 'withdrawn', e.payload->>'withdrawn', 'document_id', e.payload->'document'->>'id',
        'freezes', coalesce(e.payload->'freezes_under_review', '[]'), 'read', p.document_id is not null, 'policy', p.policy) order by e.n)
      from events e left join run_policies p on p.run = e.run and p.document_id = e.payload->'document'->>'id'
      where e.run = c.run and e.kind = 'RULE_CHANGE'), '[]') as rules,
    coalesce((select jsonb_agg(distinct v.key) from cases o, jsonb_each_text(coalesce(o.state->'verdicts', '{}')) v
      where o.run = c.run and o.id <> c.id and v.value = 'FREEZE'), '[]') as flagged,
    coalesce((select jsonb_agg(stolen.ref) from (
        select t.ref from cases o, jsonb_array_elements_text(coalesce(o.state->'theft_refs', '[]')) t(ref) where o.run = c.run
        union
        select h.ref from case_transfers h join cases o on o.id = h.case_id
        where o.run = c.run and o.state->'claim'->>'credible' = 'true') as stolen), '[]') as reported,
    coalesce((select jsonb_agg(distinct f.account_id) from freezes f where f.run = c.run and f.status = 'RELEASED'), '[]') as released,
    (select max(extract(epoch from e.at) + extract(epoch from now() - e.received_at) * 60 / coalesce(r.seconds_per_minute, 60)) * 1000
      from events e where e.run = c.run and e.kind <> 'BANK_JOINED') as city_ms
  from cases c join runs r on r.id = c.run
  where c.id = $1`;

export async function loadCase(core: Core, caseId: string): Promise<CaseContext | null> {
  const { rows } = await core.db.query<Snapshot>(LOAD_CASE, [caseId]);
  return rows[0] ? new CaseContext(core, rows[0]) : null;
}

/** One pass over one case: what is known about it, and the ways to change it. */
export class CaseContext {
  readonly id: string;
  readonly case: CaseRow;
  readonly run: RunRow;
  readonly state: CaseState;
  readonly messages: MessageEvent[];
  readonly actions: ActionRow[];
  readonly freezes: FreezeRow[];
  readonly rules: RuleChange[];
  /** Accounts that other cases of this run judged to hold stolen money. */
  readonly flagged: Set<string>;
  /** Payments that somebody reported as stolen in this run, and those that passed the money on. */
  readonly reported: Set<string>;
  /** Accounts whose freeze was lifted in this run; they are not frozen again. */
  readonly released: Set<string>;
  readonly llm: Llm;
  readonly lookup: Lookup;
  /** The accounts that the reported money left, so that their owner is asked first. */
  victimAccounts: string[] = [];

  private readonly updates: CallerUpdate[];
  private readonly loadedAt = Date.now();
  private readonly cityMs: number;
  private readonly realMsPerMinute: number;
  private readonly steps: Array<Step & { city_at: string }> = [];
  private patch: CasePatch = {};
  private savedState: string;
  private writing: Promise<void> = Promise.resolve();

  constructor(readonly core: Core, snapshot: Snapshot) {
    this.id = snapshot.case.id;
    this.case = snapshot.case;
    this.run = snapshot.run;
    this.state = snapshot.case.state as CaseState;
    this.savedState = JSON.stringify(this.state);
    this.messages = snapshot.messages;
    this.actions = snapshot.actions;
    this.freezes = snapshot.freezes;
    this.updates = snapshot.updates;
    this.rules = snapshot.rules;
    this.flagged = new Set(snapshot.flagged);
    this.reported = new Set(snapshot.reported);
    this.released = new Set(snapshot.released);
    this.realMsPerMinute = (Number(snapshot.run.seconds_per_minute) || 60) * 1_000;
    this.cityMs = snapshot.city_ms === null ? Date.now() : Number(snapshot.city_ms);
    this.llm = core.llm.forCase(this.id, 1);
    this.lookup = {
      transfer: (ref) => this.records.transfer(ref),
      account: async (id) => {
        const account = await this.records.account(id);
        if (account) this.noteLookup(account);
        return account;
      },
      transfers: (id, range) => this.records.transfers(id, range),
    };
  }

  get brain(): Brain {
    return this.core.brain;
  }

  get records(): RunRecords {
    return this.core.recordsOf(this.run);
  }

  // ---------- time ----------

  nowMs(): number {
    return this.cityMs + ((Date.now() - this.loadedAt) / this.realMsPerMinute) * MINUTE_MS;
  }

  now(): string {
    return isoDhaka(this.nowMs());
  }

  minutesUntil(time: string | Date | null): number {
    return time === null ? Infinity : (new Date(time).getTime() - this.nowMs()) / MINUTE_MS;
  }

  mustClose(): boolean {
    return this.minutesUntil(this.run.ends_at) <= CLOSE_BEFORE_END_MINUTES;
  }

  /** Real milliseconds until this case needs another look even if nothing happens. */
  nextWakeMs(): number {
    const waits = [HEARTBEAT_MINUTES, this.minutesUntil(this.run.ends_at) - CLOSE_BEFORE_END_MINUTES];
    for (const action of this.actions) {
      if (action.status === 'SENDING') return RESEND_AFTER_MS;
      if (action.status === 'PENDING') waits.push(this.minutesUntil(action.ready_at) + RESULT_LATE_MINUTES);
      const endsAt = resultOf(action).ends_at;
      if (action.type === 'WATCH_ACCOUNT' && typeof endsAt === 'string') waits.push(this.minutesUntil(endsAt));
    }
    const expiring = this.freezes.filter((freeze) => isLive(freeze) && freeze.expires_at !== null);
    waits.push(...expiring.map((freeze) => this.minutesUntil(freeze.expires_at) - RENEW_BEFORE_MINUTES));
    const next = Math.min(...waits.filter((minutes) => minutes > 0));
    return Math.max(1_000, next * this.realMsPerMinute);
  }

  // ---------- what the callers said ----------

  /** What the first message says; the other messages of a case are about the same matter. */
  get understanding(): Understanding {
    const first = this.state.understandings?.[this.messages[0].id];
    if (!first) throw new Error('the message has not been understood yet');
    return first;
  }

  answers(info?: AskInfo): Answer[] {
    const asked = this.actionsOf('ASK_CALLER')
      .filter((action) => action.status === 'DONE' && resultOf(action).status === 'AVAILABLE')
      .map((action) => ({ ...(action.result as CallerUpdate), info: action.request.info as string }));
    return [...asked, ...this.updates]
      .filter((answer) => info === undefined || answer.info === info)
      .map((answer) => ({
        info: answer.info, evidence_id: answer.evidence_id ?? null, text: answer.text ?? '', files: answer.attachments ?? [],
      }));
  }

  /** Ids of the callers' statements, the story first. */
  statementIds(): string[] {
    const statements = this.answers().filter((answer) => answer.evidence_id && !NO_STATEMENT.has(answer.info));
    const story = statements.filter((answer) => answer.info === 'HOW_IT_HAPPENED');
    return unique([...story, ...statements].map((answer) => answer.evidence_id as string));
  }

  /** Somebody is being asked, or promised the answer for later. */
  isWaitingFor(info: AskInfo): boolean {
    return this.askedFor(info).some((action) => isOpen(action) || (
      resultOf(action).status === 'LATER'
      && !this.updates.some((update) => update.info === info && update.message_id === action.request.message_id)
    ));
  }

  mayStillAnswer(info: AskInfo): boolean {
    return this.isWaitingFor(info) || this.notAskedYet(info) !== undefined;
  }

  /** Asks the callers of the case one after another until one of them has the answer. */
  async ask(info: AskInfo): Promise<void> {
    if (this.answers(info).length > 0 || this.isWaitingFor(info)) return;
    const message = this.notAskedYet(info);
    if (message) await this.act(`ask:${info}:${message.id}`, { type: 'ASK_CALLER', info, message_id: message.id });
  }

  private askedFor(info: AskInfo): ActionOf<'ASK_CALLER'>[] {
    return this.actionsOf('ASK_CALLER').filter((action) => action.request.info === info);
  }

  private notAskedYet(info: AskInfo): MessageEvent | undefined {
    const asked = new Set(this.askedFor(info).map((action) => action.request.message_id));
    const isVictim = (message: MessageEvent) => message.customer.accounts.some((id) => this.victimAccounts.includes(id));
    const callers = [...this.messages].sort((a, b) => Number(isVictim(b)) - Number(isVictim(a)));
    return callers.find((message) => !asked.has(message.id));
  }

  // ---------- files and evidence ----------

  async pagesOf(files: FileRef[]): Promise<Buffer[]> {
    const pages = await Promise.all(files.map(async (file) => {
      try {
        return await pdfToPages(await this.core.city.file(file.url));
      } catch (error) {
        this.core.log.warn('a caller file could not be opened', { case: this.id, file: file.id, error });
        return [];
      }
    }));
    return pages.flat();
  }

  /** The facts on a file that a caller sent. Each file is read once. */
  async factsOf(file: FileRef): Promise<ReportFacts | null> {
    const known = (this.state.reports ??= {});
    if (known[file.id]) return known[file.id];
    const pages = await this.pagesOf([file]);
    if (pages.length === 0) return null;
    try {
      known[file.id] = await this.brain.readReport(this.llm, pages);
      return known[file.id];
    } catch (error) {
      this.core.log.warn('a caller file could not be read', { case: this.id, file: file.id, error });
      return null;
    }
  }

  /** The police report that fits these payments best, or null when no caller sent a readable file. */
  async policeReport(payments: Transfer[]): Promise<EvidenceOnHand['police_report']> {
    const files = [
      ...this.answers('POLICE_REPORT').flatMap((answer) => answer.files),
      ...this.messages.flatMap((message) => message.attachments ?? []),
    ];
    const read = await Promise.all(files.map(async (file) => ({ file_id: file.id, facts: await this.factsOf(file) })));
    const readable = read.flatMap(({ file_id, facts }) => (facts?.readable ? [{ file_id, facts }] : []));
    const fits = readable.find(({ facts }) => payments.some((payment) => facts.transfer_refs.includes(payment.ref)));
    return fits ?? readable[0] ?? null;
  }

  /** The approval for freezing at least this much on the account. */
  approvalFor(accountId: string, amount: number): string | null {
    const approval = this.actionsOf('ESCALATE').find((action) => (
      action.request.account_id === accountId && action.request.amount >= amount && resultOf(action).status === 'APPROVED'
    ));
    return approval ? String(resultOf(approval).evidence_id) : null;
  }

  evidenceOnHand(accountId: string, amount: number, traceRefs: string[]): EvidenceOnHand {
    return {
      trace_refs: traceRefs,
      account_checked: true, // every account is looked up before money on it is judged
      statement_ids: this.statementIds().slice(0, 1),
      approval_id: this.approvalFor(accountId, amount),
      police_report: null,
    };
  }

  // ---------- rules ----------

  /** A new rule of this bank is still being read, so nobody knows yet what to send. */
  isRulePending(bank: BankId): boolean {
    return this.rules.some((rule) => rule.bank === bank && !rule.read);
  }

  policyFor(bank: BankId): Policy | null {
    const withdrawn = new Set(this.rules.flatMap((rule) => (rule.withdrawn ? [rule.withdrawn] : [])));
    const all = [...this.core.basePolicies, ...this.rules.flatMap((rule) => (rule.policy ? [rule.policy] : []))];
    const policy = this.brain.choosePolicy(bank, all, withdrawn, this.now());
    const refused = this.refusedBases(bank);
    if (!policy || !refused.has(policy.basis)) return policy;

    // A new circular may leave the older document as the one to cite, or the other way round.
    const changed = this.rules.find((rule) => rule.policy === policy);
    const older = this.brain.choosePolicy(bank, this.core.basePolicies, withdrawn, this.now());
    const other = changed && [changed.document_id, older?.basis].find((id) => id !== undefined && !refused.has(id));
    return other ? { ...policy, basis: other } : this.brain.choosePolicy(bank, all, new Set([...withdrawn, ...refused]), this.now());
  }

  ordinaryOf(bank: BankId): Policy['ordinary'] {
    return this.policyFor(bank)?.ordinary ?? {};
  }

  private refusedBases(bank: BankId): Set<string> {
    const requests = [...this.actionsOf('REQUEST_FREEZE'), ...this.actionsOf('CONFIRM_FREEZE')]
      .filter((action) => refusalOf(action) === 'BASIS_INVALID' && this.bankOf(action.request) === bank);
    return new Set(requests.map((action) => action.request.basis));
  }

  // ---------- actions ----------

  actionsOf<T extends ActionRequest['type']>(type: T): ActionOf<T>[] {
    return this.actions.filter((action): action is ActionOf<T> => action.request.type === type);
  }

  /** Starts an action once: the same purpose never sends a second request. The reasons are saved first. */
  async act(purpose: string, request: ActionRequest): Promise<void> {
    await this.flush();
    const action = await beginAction(this.core.db, this.id, purpose, request);
    if (!this.actions.some((known) => known.id === action.id)) this.actions.push(action);
    if (action.status === 'SENDING') await this.send(action);
  }

  private async send(action: ActionRow): Promise<void> {
    const { core, run } = this;
    const title = actionTitle(action.request);
    const bank = this.bankOf(action.request);
    try {
      const started = await core.city.startAction(run.run_id, this.cityCaseId(), action.request, action.id);
      await markActionPending(core.db, action.id, started.action_id, started.ready_at);
      Object.assign(action, { status: 'PENDING', city_action_id: started.action_id, ready_at: started.ready_at });
      this.step({ kind: 'ACTION', title, result: 'PENDING', bank, evidence: evidenceOf(action.request), documents: basisOf(action.request) });
      const key = `${run.id}:${started.action_id}`;
      const early = core.earlyResults.get(key);
      if (early !== undefined && core.earlyResults.delete(key)) {
        await this.finish(action, early);
        core.schedule(this.id, 0);
      }
    } catch (error) {
      if (!(error instanceof CityError)) throw error;
      if (isWorthResending(error)) {
        this.step({ kind: 'ERROR', title: `No answer yet: ${title}`, detail: `${error.code}. It is sent again.`, result: 'PENDING', bank });
        return;
      }
      await finishAction(core.db, action.id, 'FAILED', { error: error.code });
      Object.assign(action, { status: 'FAILED', result: { error: error.code } });
      this.step({ kind: 'ERROR', title: `Not accepted: ${title}`, detail: error.code, result: 'FAILED', bank });
      if (error.code === 'RUN_FINISHED') throw error;
    }
  }

  private async finish(action: ActionRow, result: unknown): Promise<void> {
    const saved = withoutPhone(result);
    await finishAction(this.core.db, action.id, 'DONE', saved);
    Object.assign(action, { status: 'DONE', result: saved });
  }

  /** Sends what never got an answer, asks for results that did not arrive, and works the new results into the case. */
  async catchUp(): Promise<void> {
    for (const action of this.actions.filter(isOpen)) {
      if (action.status === 'SENDING') {
        await this.send(action);
      } else if (action.city_action_id && this.minutesUntil(action.ready_at) < -RESULT_LATE_MINUTES) {
        const answer = await this.core.city.getAction(this.run.run_id, action.city_action_id);
        if (answer.result !== null && answer.result !== undefined) await this.finish(action, answer.result);
      }
    }
    const applied = (this.state.applied ??= []);
    for (const action of this.actions) {
      if (action.status !== 'DONE' || applied.includes(action.id)) continue;
      await this.applyResult(action);
      applied.push(action.id);
    }
  }

  private async applyResult(action: ActionRow): Promise<void> {
    const { request } = action;
    const result = resultOf(action);
    const refusal = refusalOf(action);
    if (request.type === 'REQUEST_FREEZE') {
      this.records.forget([request.account_id]);
      if (!refusal) await this.saveAcceptedFreeze(action, request);
    }
    if (request.type === 'CONFIRM_FREEZE' || request.type === 'RELEASE_FREEZE') await this.updateFreeze(request, refusal);

    const isAnswer = request.type === 'ASK_CALLER';
    const status = String(result.status ?? 'DONE');
    this.step({
      kind: 'RESULT',
      title: isAnswer ? `The caller's answer on ${request.info}: ${status}` : `${actionTitle(request)}: ${refusal ?? status}`,
      detail: isAnswer && request.info !== 'ONE_TIME_CODE' && typeof result.text === 'string' ? result.text : undefined,
      result: refusal || status === 'REFUSED' ? 'REJECTED' : 'OK',
      // What a caller says is for the caller's own bank.
      bank: isAnswer ? this.case.home_bank as BankId : this.bankOf(request),
      evidence: [result.evidence_id, result.freeze_id].filter((id): id is string => typeof id === 'string'),
    }, action.ready_at);
  }

  private async saveAcceptedFreeze(action: ActionRow, request: Extract<ActionRequest, { type: 'REQUEST_FREEZE' }>): Promise<void> {
    const result = resultOf(action);
    const freezeId = String(result.freeze_id);
    const known = this.freezes.find((freeze) => freeze.freeze_id === freezeId);
    const isReviewed = this.rules.some((rule) => rule.freezes.includes(freezeId) && rule.withdrawn === request.basis);
    const isTemporary = result.kind === 'TEMPORARY';
    const startedAt = new Date(action.ready_at ?? this.nowMs()).getTime();
    await this.saveFreeze({
      freeze_id: freezeId,
      account_id: request.account_id,
      bank: bankOfAccount(request.account_id) ?? '',
      amount: known?.amount ?? request.amount,
      kind: isTemporary ? 'TEMPORARY' : 'PERMANENT',
      status: isReviewed ? 'UNDER_REVIEW' : 'ACTIVE',
      basis: request.basis,
      evidence: request.evidence,
      expires_at: isTemporary ? new Date(startedAt + this.temporaryMinutes(request.basis) * MINUTE_MS).toISOString() : null,
    });
  }

  private async updateFreeze(
    request: Extract<ActionRequest, { type: 'CONFIRM_FREEZE' | 'RELEASE_FREEZE' }>,
    refusal: string | null,
  ): Promise<void> {
    const known = this.freezes.find((freeze) => freeze.freeze_id === request.freeze_id);
    if (request.type === 'CONFIRM_FREEZE') {
      if (!known) return;
      if (refusal === 'FREEZE_ENDED') await this.saveFreeze({ ...known, status: 'LAPSED' });
      if (!refusal) {
        await this.saveFreeze({ ...known, kind: 'PERMANENT', status: 'ACTIVE', basis: request.basis, expires_at: null });
      }
      return;
    }
    const release = this.state.release;
    const lifted = release?.freezes.find((freeze) => freeze.freeze_id === request.freeze_id);
    if (refusal || !release || !lifted) return;
    this.records.forget([release.account_id]);
    const saved = await this.saveFreeze({
      freeze_id: request.freeze_id, account_id: release.account_id, bank: bankOfAccount(release.account_id) ?? '',
      amount: lifted.amount, kind: known?.kind ?? null, status: 'RELEASED', basis: known?.basis ?? null,
      evidence: request.evidence, expires_at: null,
    });
    // The case that froze the money must learn that it no longer holds it.
    if (saved.case_id && saved.case_id !== this.id) this.core.schedule(saved.case_id);
  }

  private async saveFreeze(freeze: Omit<FreezeRow, 'run' | 'case_id' | 'updated_at'>): Promise<FreezeRow> {
    const saved = await saveFreeze(this.core.db, { ...freeze, run: this.run.id, case_id: this.id });
    const index = this.freezes.findIndex((known) => known.freeze_id === saved.freeze_id);
    if (index >= 0) this.freezes[index] = saved;
    else if (saved.case_id === this.id) this.freezes.push(saved);
    return saved;
  }

  private temporaryMinutes(basis: string): number {
    const policies = [...this.rules.flatMap((rule) => (rule.policy ? [rule.policy] : [])), ...this.core.basePolicies];
    return policies.find((policy) => policy.basis === basis)?.freeze.temporary_minutes ?? DEFAULT_TEMPORARY_MINUTES;
  }

  private bankOf(request: ActionRequest): BankId | null {
    if ('account_id' in request) return bankOfAccount(request.account_id);
    if ('freeze_id' in request) {
      const freeze = this.freezes.find((known) => known.freeze_id === request.freeze_id);
      return bankOfAccount(freeze?.account_id ?? this.state.release?.account_id ?? '');
    }
    return null;
  }

  // ---------- the case at the city ----------

  cityCaseId(): string {
    if (!this.case.city_case_id) throw new Error('the case has not been opened at the city');
    return this.case.city_case_id;
  }

  async openAtCity(): Promise<void> {
    if (this.case.city_case_id) return;
    const messageIds = this.messages.map((message) => message.id);
    let cityCaseId: string;
    try {
      cityCaseId = (await this.core.city.openCase(this.run.run_id, messageIds, 0)).case_id;
    } catch (error) {
      // An earlier try worked, but its answer never reached us.
      const opened = error instanceof CityError && error.code === 'MESSAGE_IN_CASE' ? /K-\d+/.exec(error.message) : null;
      if (!opened) throw error;
      cityCaseId = opened[0];
    }
    this.set({ city_case_id: cityCaseId });
    this.step({ kind: 'ACTION', title: `Opened case ${cityCaseId}`, result: 'OK', evidence: messageIds });
    await this.flush();
  }

  // ---------- writing ----------

  /** Steps without a bank are shown to every bank on the case: no names, message texts or account ids in them. */
  step(step: Step, at: string | Date | null = null): void {
    this.steps.push({ ...step, city_at: at ? isoDhaka(at) : this.now() });
  }

  set(patch: CasePatch): void {
    for (const key of Object.keys(patch) as Array<keyof CasePatch>) {
      if (JSON.stringify(patch[key]) === JSON.stringify(this.case[key])) continue;
      Object.assign(this.patch, { [key]: patch[key] });
      Object.assign(this.case, { [key]: patch[key] });
    }
  }

  addUnsure(notes: string[]): void {
    this.set({ unsure: unique([...this.case.unsure, ...notes]).slice(0, MAX_UNSURE_NOTES) });
  }

  /** Writes one after another, so that whoever waits for a flush knows that all earlier steps are saved. */
  flush(): Promise<void> {
    this.writing = this.writing.then(async () => {
      const steps = this.steps.splice(0);
      const patch = this.patch;
      this.patch = {};
      const state = JSON.stringify(this.state);
      if (state !== this.savedState) {
        patch.state = this.state as Record<string, unknown>;
        this.savedState = state;
      }
      await Promise.all([
        addSteps(this.core.db, this.id, steps),
        Object.keys(patch).length > 0 ? updateCase(this.core.db, this.id, patch) : null,
      ]);
    });
    return this.writing;
  }

  private noteLookup(account: Account): void {
    const known = (this.state.looked_up ??= []);
    if (known.includes(account.account_id)) return;
    known.push(account.account_id);
    this.step({
      kind: 'LOOKUP',
      title: 'Looked up an account',
      detail: `${account.account_id}: ${account.type}, opened ${account.opened}${account.view === 'LIMITED' ? ', limited view' : ''}`,
      result: 'OK',
      bank: account.bank,
      evidence: [account.account_id],
    });
  }
}

/**
 * A renewal is sent this long before a temporary freeze should end. It takes about 6 minutes, and the city
 * has ended a freeze after 20 minutes that the bank's rule gives 30, so there is room for both.
 */
export const RENEW_BEFORE_MINUTES = 18;

function evidenceOf(request: ActionRequest): string[] {
  return 'evidence' in request ? request.evidence : [];
}

function basisOf(request: ActionRequest): string[] {
  return 'basis' in request ? [request.basis] : [];
}
