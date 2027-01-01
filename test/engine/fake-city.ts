import {
  CityError,
  type CityAction,
  type CityDocument,
  type CityFreeze,
  type CityRun,
  type CloseCaseInput,
  type StartActionResult,
} from '../../src/platform/city';
import { isoDhaka } from '../../src/platform/clock';
import type {
  Account, AccountFreeze, AccountTransfer, ActionRequest, AskInfo, BankId, CityEvent, FileRef,
  MessageEvent, MonthTotal, Policy, Transfer,
} from '../../src/shared/types';
import {
  ACTION_MINUTES,
  BANK_IDS,
  MINUTE_MS,
  buildAccountTransfers,
  buildMonthly,
  confirmReason,
  freezeRequestReason,
  minuteOfDay,
  releaseReason,
  rejected,
  selectPolicy,
  selectReleasePolicy,
  type ActionOutcome,
  type CallerAnswer,
  type EvidenceContext,
  type FakeCityOptions,
  type FreezeRecord,
  type MessageInput,
  type PendingUpdate,
  type StoredAction,
  type StoredCase,
  type StoredFreeze,
  type StoredTransfer,
  type Watch,
} from './fake-city-rules';

export class FakeCity {
  calls: Array<{ method: string; args: unknown[] }> = [];
  private readonly deliver: FakeCityOptions['deliver'];
  private readonly startMs: number;
  private readonly endsMs: number;
  private readonly limitedFromMs: number;
  private readonly policies: Policy[];
  private readonly runId = 'R-1';
  private now: number;
  private eventN = 0;
  private actionSeq = 0;
  private freezeSeq = 0;
  private caseSeq = 0;
  private statementSeq = 0;
  private approvalSeq = 0;
  private transferSeq = 0;
  private readonly withdrawn = new Set<string>();
  private readonly lookedUp = new Set<string>();
  private readonly events: CityEvent[] = [];
  private readonly messages = new Map<string, MessageEvent>();
  private readonly cases = new Map<string, StoredCase>();
  private readonly messageCase = new Map<string, string>();
  private readonly accounts = new Map<string, Account>();
  private readonly transfers = new Map<string, StoredTransfer>();
  private readonly files = new Map<string, FileRef>();
  private readonly answerFileCases = new Map<string, Set<string>>();
  private readonly docs: CityDocument[] = [];
  private readonly actions = new Map<string, StoredAction>();
  private readonly actionKeys = new Map<string, { signature: string; action: StoredAction }>();
  private readonly freezes = new Map<string, StoredFreeze>();
  private readonly watches: Watch[] = [];
  private readonly freezeRequests: FreezeRecord[] = [];
  private readonly approvals: Array<{ evidence_id: string; account_id: string; amount: number }> = [];
  private readonly statements = new Map<string, Set<string>>();
  private readonly answers = new Map<string, CallerAnswer>();
  private readonly pendingUpdates: PendingUpdate[] = [];
  private readonly refusedApprovals = new Map<string, string>();

  constructor(options: FakeCityOptions) {
    this.startMs = Date.parse(options.startsAt);
    this.now = this.startMs;
    this.endsMs = Date.parse(options.endsAt);
    const startDay = isoDhaka(this.startMs).slice(0, 10);
    this.limitedFromMs = Date.parse(`${startDay}T00:00:00+06:00`);
    this.policies = [...options.policies];
    this.deliver = options.deliver;
  }

  private log(method: string, args: unknown[]): void {
    this.calls.push({ method, args });
  }

  private async emit(kind: string, fields: Record<string, unknown>, atMs = this.now): Promise<void> {
    const event: CityEvent = { run_id: this.runId, n: ++this.eventN, kind, at: isoDhaka(atMs), ...fields };
    this.events.push(event);
    await this.deliver(event);
  }

  private requireCase(caseId: string): StoredCase {
    const kase = this.cases.get(caseId);
    if (!kase) throw new CityError(404, 'CASE_NOT_FOUND', 'You have no case with this id in this run.');
    return kase;
  }

  private requireMessage(messageId: string): MessageEvent {
    const message = this.messages.get(messageId);
    if (!message) {
      throw new CityError(404, 'MESSAGE_NOT_FOUND', 'No message with this id has reached you in this run.');
    }
    return message;
  }

  async connectBank(run: string, bank: string, token: string, _priority = 1): Promise<unknown> {
    this.log('connectBank', [run, bank, token]);
    if (!BANK_IDS.includes(bank as BankId)) {
      throw new CityError(404, 'BANK_NOT_FOUND', `No bank ${bank}.`);
    }
    return { bank, connected: true };
  }

  async getRun(run: string, _priority = 1): Promise<CityRun> {
    this.log('getRun', [run]);
    return {
      run_id: run,
      status: this.now >= this.endsMs ? 'ENDED' : 'RUNNING',
      starts_at: isoDhaka(this.startMs),
      ends_at: isoDhaka(this.endsMs),
      seconds_per_minute: 9,
      messages: [...this.messages.values()],
      cases: [...this.cases.values()].map((kase) => this.caseView(kase)),
    };
  }

  async inbox(run: string, after: number, _priority = 1): Promise<CityEvent[]> {
    this.log('inbox', [run, after]);
    return this.events.filter((event) => event.n > after).map((event) => ({ ...event }));
  }

  async documents(run: string | null, _priority = 1): Promise<CityDocument[]> {
    this.log('documents', [run]);
    return this.docs.map((document) => ({ ...document }));
  }

  async file(url: string, _priority = 1): Promise<Buffer> {
    this.log('file', [url]);
    const byRef = [...this.files.values()].find((file) => file.url === url || file.id === url);
    const ref = byRef ?? this.files.get(url.split('/').pop() ?? '');
    if (!ref) throw new CityError(404, 'FILE_NOT_FOUND', 'There is no file with this id.');
    return Buffer.from(ref.name);
  }

  async transfer(run: string, ref: string, _priority = 1): Promise<Transfer | null> {
    this.log('transfer', [run, ref]);
    const stored = this.transfers.get(ref);
    return stored && stored.atMs <= this.now ? { ...stored.transfer } : null;
  }

  async account(run: string, id: string, _priority = 1): Promise<Account | null> {
    this.log('account', [run, id]);
    const account = this.accounts.get(id);
    if (!account) return null;
    this.lookedUp.add(id);
    if (account.view === 'LIMITED') {
      return {
        account_id: account.account_id,
        bank: account.bank,
        view: 'LIMITED',
        type: account.type,
        opened: account.opened,
        monthly: this.monthlyOf(id),
        own_freezes: this.freezesOf(id),
      };
    }
    return {
      ...account,
      monthly: this.monthlyOf(id),
      balance: this.balanceOf(id),
      freezes: this.freezesOf(id),
    };
  }

  async accountTransfers(
    run: string,
    id: string,
    range?: { from?: string; to?: string },
    _priority = 1,
  ): Promise<AccountTransfer[]> {
    this.log('accountTransfers', [run, id, range]);
    const account = this.accounts.get(id);
    if (!account) throw new CityError(404, 'ACCOUNT_NOT_FOUND', 'There is no account with this id.');
    const visible = [...this.transfers.values()].filter((stored) => stored.atMs <= this.now);
    return buildAccountTransfers(visible, id, range, account.view === 'LIMITED', this.limitedFromMs);
  }

  async reply(run: string, messageId: string, message: string, _priority = 1): Promise<unknown> {
    this.log('reply', [run, messageId, message]);
    this.requireMessage(messageId);
    return { status: 'SENT', message_id: messageId };
  }

  async openCase(run: string, messageIds: string[], _priority = 1): Promise<{ case_id: string }> {
    this.log('openCase', [run, messageIds]);
    for (const id of messageIds) {
      this.requireMessage(id);
      const existing = this.messageCase.get(id);
      if (existing) {
        throw new CityError(409, 'MESSAGE_IN_CASE', `This message already belongs to case ${existing}.`);
      }
    }
    const caseId = `K-${++this.caseSeq}`;
    this.cases.set(caseId, {
      case_id: caseId,
      status: 'OPEN',
      messageIds: [...messageIds],
      outcome: null,
      message_to_caller: null,
      report_to_bank: null,
      evidence: [],
    });
    for (const id of messageIds) this.messageCase.set(id, caseId);
    return { case_id: caseId };
  }

  async addMessage(run: string, caseId: string, messageId: string, _priority = 1): Promise<unknown> {
    this.log('addMessage', [run, caseId, messageId]);
    const kase = this.requireCase(caseId);
    this.requireMessage(messageId);
    const existing = this.messageCase.get(messageId);
    if (existing) {
      throw new CityError(409, 'MESSAGE_IN_CASE', `This message already belongs to case ${existing}.`);
    }
    if (kase.status === 'CLOSED') throw new CityError(409, 'CASE_CLOSED', 'This case is closed.');
    kase.messageIds.push(messageId);
    this.messageCase.set(messageId, caseId);
    return { case_id: caseId, message_id: messageId };
  }

  async startAction(
    run: string,
    caseId: string,
    request: ActionRequest,
    idempotencyKey: string,
    _priority = 1,
  ): Promise<StartActionResult> {
    this.log('startAction', [run, caseId, request, idempotencyKey]);
    const signature = JSON.stringify([caseId, request]);
    const known = this.actionKeys.get(idempotencyKey);
    if (known) {
      if (known.signature !== signature) {
        throw new CityError(409, 'KEY_REUSED', 'Key reused for a different request.');
      }
      return { action_id: known.action.action_id, ready_at: isoDhaka(known.action.readyMs) };
    }
    const kase = this.requireCase(caseId);
    if (kase.status === 'CLOSED' && !this.hasUnderReviewFreeze(caseId)) {
      throw new CityError(409, 'CASE_CLOSED', 'This case is closed.');
    }
    if (request.type === 'CONFIRM_FREEZE' || request.type === 'RELEASE_FREEZE') {
      if (!this.freezes.has(request.freeze_id)) {
        throw new CityError(404, 'FREEZE_NOT_FOUND', 'There is no freeze with this id in this run.');
      }
    }
    if (request.type === 'ASK_CALLER' && request.message_id && !kase.messageIds.includes(request.message_id)) {
      throw new CityError(404, 'MESSAGE_NOT_IN_CASE', 'That message is not in this case.');
    }
    if (request.type === 'WATCH_ACCOUNT' && (request.minutes < 5 || request.minutes > 30)) {
      throw new CityError(400, 'INVALID_VALUE', "The field 'minutes' must be between 5 and 30.");
    }
    if (request.type === 'SEND_CODE') this.requireConnectedBank(request.account_id);
    const action: StoredAction = {
      action_id: `A-${++this.actionSeq}`,
      case_id: caseId,
      request,
      startedMs: this.now,
      readyMs: this.now + ACTION_MINUTES[request.type] * MINUTE_MS,
      finished: false,
      result: null,
    };
    this.actions.set(action.action_id, action);
    this.actionKeys.set(idempotencyKey, { signature, action });
    if (request.type === 'REQUEST_FREEZE') {
      this.freezeRequests.push({
        actionId: action.action_id,
        caseId,
        sent_at: isoDhaka(action.startedMs),
        account_id: request.account_id,
        amount: request.amount,
        basis: request.basis,
        status: 'PENDING',
      });
    }
    return { action_id: action.action_id, ready_at: isoDhaka(action.readyMs) };
  }

  private requireConnectedBank(accountId: string): void {
    const account = this.accounts.get(accountId);
    if (account?.view === 'LIMITED') {
      throw new CityError(403, 'BANK_NOT_CONNECTED', 'This bank is not connected to the city.');
    }
  }

  async getAction(run: string, actionId: string, _priority = 1): Promise<CityAction> {
    this.log('getAction', [run, actionId]);
    const action = this.actions.get(actionId);
    if (!action) throw new CityError(404, 'ACTION_NOT_FOUND', 'You have no action with this id in this run.');
    return this.actionView(action);
  }

  async getFreeze(run: string, freezeId: string, _priority = 1): Promise<CityFreeze> {
    this.log('getFreeze', [run, freezeId]);
    const freeze = this.freezes.get(freezeId);
    if (!freeze) throw new CityError(404, 'FREEZE_NOT_FOUND', 'There is no freeze with this id in this run.');
    return this.freezeView(freeze);
  }

  async closeCase(run: string, caseId: string, input: CloseCaseInput, _priority = 1): Promise<unknown> {
    this.log('closeCase', [run, caseId, input]);
    const kase = this.requireCase(caseId);
    if (kase.status === 'CLOSED') throw new CityError(409, 'CASE_CLOSED', 'This case is closed.');
    kase.status = 'CLOSED';
    kase.outcome = input.outcome;
    kase.message_to_caller = input.message_to_caller;
    kase.report_to_bank = input.report_to_bank;
    kase.evidence = [...input.evidence];
    for (const watch of this.watches) {
      if (watch.case_id === caseId) watch.active = false;
    }
    return { case_id: caseId, status: 'CLOSED' };
  }

  stop(): void {
    this.log('stop', []);
  }

  addAccount(account: Account): void {
    const stored: Account = {
      ...account,
      monthly: account.monthly.map((row) => ({ ...row })),
      freezes: (account.freezes ?? []).map((freeze) => ({ ...freeze })),
      own_freezes: (account.own_freezes ?? []).map((freeze) => ({ ...freeze })),
    };
    this.accounts.set(account.account_id, stored);
    for (const freeze of account.freezes ?? []) this.registerStoredFreeze(account, freeze);
    for (const freeze of account.own_freezes ?? []) this.registerStoredFreeze(account, freeze);
  }

  private registerStoredFreeze(account: Account, freeze: AccountFreeze): void {
    if (this.freezes.has(freeze.freeze_id)) return;
    this.freezes.set(freeze.freeze_id, {
      freeze_id: freeze.freeze_id,
      account_id: freeze.account_id,
      bank: account.bank,
      amount: freeze.amount,
      kind: freeze.kind,
      status: freeze.status,
      basis: freeze.basis,
      evidence: [],
      case_id: null,
      expires_at: null,
      expiresMs: null,
    });
  }

  addTransfer(transfer: Transfer, at?: string): void {
    const occurredAt = at ?? transfer.at;
    const atMs = Date.parse(occurredAt);
    const stored: StoredTransfer = {
      transfer: { ...transfer, at: occurredAt },
      atMs,
      processed: atMs <= this.now,
      order: ++this.transferSeq,
    };
    this.transfers.set(transfer.ref, stored);
  }

  setAnswer(messageId: string, info: AskInfo, answer: CallerAnswer): void {
    this.answers.set(`${messageId}:${info}`, answer);
  }

  refuseApproval(accountId: string, reason: string): void {
    this.refusedApprovals.set(accountId, reason);
  }

  async send(message: MessageInput): Promise<MessageEvent> {
    const event: MessageEvent = {
      run_id: message.run_id ?? this.runId,
      n: ++this.eventN,
      kind: 'MESSAGE',
      at: message.at ?? isoDhaka(this.now),
      id: message.id,
      bank: message.bank,
      customer: message.customer,
      text: message.text,
      transfer_ref: message.transfer_ref ?? null,
      attachments: message.attachments ?? [],
    };
    const wire = event as unknown as CityEvent;
    this.messages.set(event.id, event);
    this.rememberFiles(event.attachments);
    this.events.push(wire);
    await this.deliver(wire);
    return event;
  }

  async advance(minutes: number): Promise<void> {
    for (let i = 0; i < minutes; i++) {
      this.now += MINUTE_MS;
      await this.processTransfers();
      await this.finishDueActions();
      await this.deliverDueUpdates();
      await this.lapseFreezes();
    }
  }

  async changeRule(
    bank: BankId,
    withdrawn: string,
    document: CityDocument,
    policy: Policy,
  ): Promise<void> {
    this.withdrawn.add(withdrawn);
    const oldDocument = this.docs.find((d) => d.id === withdrawn);
    if (oldDocument) oldDocument.withdrawn_at = isoDhaka(this.now);
    const index = this.docs.findIndex((d) => d.id === document.id);
    if (index >= 0) this.docs[index] = { ...document };
    else this.docs.push({ ...document });
    const policyIndex = this.policies.findIndex((p) => p.basis === policy.basis);
    if (policyIndex >= 0) this.policies[policyIndex] = policy;
    else this.policies.push(policy);
    const underReview: string[] = [];
    for (const freeze of this.freezes.values()) {
      const ended = freeze.status === 'LAPSED' || freeze.status === 'RELEASED';
      if (freeze.bank === bank && freeze.basis === withdrawn && !ended) {
        freeze.status = 'UNDER_REVIEW';
        underReview.push(freeze.freeze_id);
      }
    }
    await this.emit('RULE_CHANGE', {
      bank,
      withdrawn,
      document: document.id,
      freezes_under_review: underReview,
    });
  }

  private caseView(kase: StoredCase): Record<string, unknown> {
    const actions = [...this.actions.values()]
      .filter((action) => action.case_id === kase.case_id)
      .map((action) => this.actionView(action));
    const freezes = [...this.freezes.values()]
      .filter((freeze) => freeze.case_id === kase.case_id)
      .map((freeze) => this.freezeView(freeze));
    return {
      case_id: kase.case_id,
      status: kase.status,
      message_ids: [...kase.messageIds],
      outcome: kase.outcome,
      message_to_caller: kase.message_to_caller,
      report_to_bank: kase.report_to_bank,
      evidence: [...kase.evidence],
      actions,
      freezes,
    };
  }

  private actionView(action: StoredAction): CityAction {
    return {
      action_id: action.action_id,
      type: action.request.type,
      ready_at: isoDhaka(action.readyMs),
      status: action.finished ? 'DONE' : 'PENDING',
      result: action.finished ? action.result : null,
    };
  }

  private freezeView(freeze: StoredFreeze): CityFreeze {
    return {
      freeze_id: freeze.freeze_id,
      status: freeze.status,
      kind: freeze.kind,
      account_id: freeze.account_id,
      bank: freeze.bank,
      amount: freeze.amount,
      basis: freeze.basis,
      evidence: [...freeze.evidence],
      expires_at: freeze.expires_at,
    };
  }

  private rememberFiles(files?: FileRef[]): void {
    for (const file of files ?? []) this.files.set(file.id, file);
  }

  private rememberAnswerFiles(caseId: string, files: FileRef[]): void {
    if (files.length === 0) return;
    const known = this.answerFileCases.get(caseId) ?? new Set<string>();
    for (const file of files) known.add(file.id);
    this.answerFileCases.set(caseId, known);
  }

  private fileCameInCase(caseId: string, fileId: string): boolean {
    if (!this.files.has(fileId)) return false;
    for (const message of this.messages.values()) {
      if (this.messageCase.get(message.id) !== caseId) continue;
      if (message.attachments.some((file) => file.id === fileId)) return true;
    }
    return this.answerFileCases.get(caseId)?.has(fileId) === true;
  }

  private hasUnderReviewFreeze(caseId: string): boolean {
    for (const freeze of this.freezes.values()) {
      if (freeze.case_id === caseId && freeze.status === 'UNDER_REVIEW') return true;
    }
    return false;
  }

  private balanceOf(accountId: string): number {
    let balance = this.accounts.get(accountId)?.balance ?? 0;
    for (const stored of this.transfers.values()) {
      if (stored.atMs > this.now) continue;
      if (stored.transfer.to_account === accountId) balance += stored.transfer.amount;
      if (stored.transfer.from_account === accountId) balance -= stored.transfer.amount;
    }
    return balance;
  }

  private frozenOf(accountId: string): number {
    let total = 0;
    for (const freeze of this.freezes.values()) {
      if (freeze.account_id !== accountId) continue;
      if (freeze.status === 'ACTIVE' || freeze.status === 'UNDER_REVIEW' || freeze.status === 'STARTING') {
        total += freeze.amount;
      }
    }
    return total;
  }

  private monthlyOf(accountId: string): MonthTotal[] {
    const opening = this.accounts.get(accountId)?.monthly ?? [];
    return buildMonthly(opening, this.transfers.values(), accountId, this.now);
  }

  private freezesOf(accountId: string): AccountFreeze[] {
    return [...this.freezes.values()]
      .filter((freeze) => freeze.account_id === accountId)
      .map((freeze) => ({
        freeze_id: freeze.freeze_id,
        account_id: freeze.account_id,
        amount: freeze.amount,
        kind: freeze.kind,
        basis: freeze.basis,
        status: freeze.status,
      }));
  }

  private today(): string {
    return isoDhaka(this.now).slice(0, 10);
  }

  private policyFor(basis: string, bank: BankId): Policy | null {
    return selectPolicy(this.policies, this.withdrawn, basis, bank, this.today());
  }

  private releasePolicy(freeze: StoredFreeze): Policy | null {
    return selectReleasePolicy(this.policies, this.withdrawn, freeze, this.today());
  }

  private evidenceContext(): EvidenceContext {
    return {
      now: this.now,
      transfers: this.transfers,
      lookedUp: this.lookedUp,
      statements: this.statements,
      approvals: this.approvals,
      inCaseFile: (caseId, fileId) => this.fileCameInCase(caseId, fileId),
    };
  }

  private recordStatement(caseId: string, evidenceId: string): void {
    const known = this.statements.get(caseId) ?? new Set<string>();
    known.add(evidenceId);
    this.statements.set(caseId, known);
  }

  private async processTransfers(): Promise<void> {
    const due = [...this.transfers.values()]
      .filter((stored) => !stored.processed && stored.atMs <= this.now)
      .sort((a, b) => a.atMs - b.atMs || a.order - b.order);
    for (const stored of due) {
      stored.processed = true;
      for (const watch of this.watches) {
        if (!watch.active) continue;
        const transfer = stored.transfer;
        if (transfer.from_account !== watch.account_id && transfer.to_account !== watch.account_id) {
          continue;
        }
        if (stored.atMs < watch.startMs || stored.atMs >= watch.endMs) continue;
        await this.emit('TRANSFER_SEEN', {
          action_id: watch.action_id,
          account_id: watch.account_id,
          transfer: { ...transfer },
        });
      }
    }
  }

  private async finishDueActions(): Promise<void> {
    const due = [...this.actions.values()]
      .filter((action) => !action.finished && action.readyMs <= this.now)
      .sort((a, b) => a.readyMs - b.readyMs);
    for (const action of due) {
      const outcome = this.resolveAction(action);
      action.result = outcome.result;
      action.finished = true;
      if (action.request.type === 'REQUEST_FREEZE') {
        const record = this.freezeRequests.find((r) => r.actionId === action.action_id);
        if (record) record.status = (outcome.result as { status?: string }).status ?? 'REJECTED';
      }
      await this.emit('ACTION_RESULT', { action_id: action.action_id, result: action.result }, action.readyMs);
      if (outcome.callerUpdate) {
        const update = outcome.callerUpdate;
        this.pendingUpdates.push({ ...update, dueMs: action.readyMs + update.delayMinutes * MINUTE_MS });
      }
    }
  }

  private async deliverDueUpdates(): Promise<void> {
    const due = this.pendingUpdates.filter((update) => update.dueMs <= this.now);
    const remaining = this.pendingUpdates.filter((update) => update.dueMs > this.now);
    this.pendingUpdates.length = 0;
    this.pendingUpdates.push(...remaining);
    due.sort((a, b) => a.dueMs - b.dueMs);
    for (const update of due) {
      this.recordStatement(update.caseId, update.evidenceId);
      this.rememberFiles(update.attachments);
      this.rememberAnswerFiles(update.caseId, update.attachments);
      await this.emit('CALLER_UPDATE', update.payload, update.dueMs);
    }
  }

  private async lapseFreezes(): Promise<void> {
    for (const freeze of this.freezes.values()) {
      if (freeze.kind !== 'TEMPORARY' || freeze.status !== 'ACTIVE') continue;
      if (freeze.expiresMs === null || freeze.expiresMs > this.now || freeze.expiresMs >= this.endsMs) {
        continue;
      }
      freeze.status = 'LAPSED';
      await this.emit('FREEZE_LAPSED', {
        freeze_id: freeze.freeze_id,
        account_id: freeze.account_id,
        amount: freeze.amount,
      });
    }
  }

  private resolveAction(action: StoredAction): ActionOutcome {
    const request = action.request;
    switch (request.type) {
      case 'WATCH_ACCOUNT': {
        const endMs = action.readyMs + request.minutes * MINUTE_MS;
        this.watches.push({
          action_id: action.action_id,
          case_id: action.case_id,
          account_id: request.account_id,
          startMs: action.readyMs,
          endMs,
          active: true,
        });
        return { result: { account_id: request.account_id, ends_at: isoDhaka(endMs) } };
      }
      case 'ASK_CALLER':
        return this.resolveAsk(action, request);
      case 'SEND_CODE': {
        const account = this.accounts.get(request.account_id);
        if (!account) return { result: { status: 'REJECTED', reason: 'ACCOUNT_NOT_FOUND' } };
        return { result: { phone: account.phone ?? '01XXX-000000', code: '569847' } };
      }
      case 'REQUEST_FREEZE':
        return this.resolveFreezeRequest(action, request);
      case 'CONFIRM_FREEZE':
        return this.resolveConfirm(request);
      case 'RELEASE_FREEZE':
        return this.resolveRelease(action, request);
      case 'ESCALATE': {
        if (!this.accounts.has(request.account_id)) {
          return { result: { status: 'REFUSED', reason: 'ACCOUNT_NOT_FOUND' } };
        }
        const refusal = this.refusedApprovals.get(request.account_id);
        if (refusal !== undefined) return { result: { status: 'REFUSED', reason: refusal } };
        const evidence_id = `AP-${++this.approvalSeq}`;
        this.approvals.push({ evidence_id, account_id: request.account_id, amount: request.amount });
        return {
          result: { status: 'APPROVED', evidence_id, account_id: request.account_id, amount: request.amount },
        };
      }
      case 'LIST_REQUESTS': {
        const requests = this.freezeRequests
          .filter((record) => record.caseId === action.case_id)
          .map((record) => ({
            sent_at: record.sent_at,
            account_id: record.account_id,
            amount: record.amount,
            basis: record.basis,
            status: record.status,
          }));
        return { result: { requests } };
      }
    }
  }

  private resolveAsk(
    action: StoredAction,
    request: Extract<ActionRequest, { type: 'ASK_CALLER' }>,
  ): ActionOutcome {
    const messageId = request.message_id ?? this.cases.get(action.case_id)?.messageIds[0];
    const answer = messageId ? this.answers.get(`${messageId}:${request.info}`) : undefined;
    if (!messageId || !answer || answer.status === 'NONE') return { result: { status: 'NONE' } };
    const evidence_id = answer.evidence_id ?? `ST-${++this.statementSeq}`;
    const attachments = answer.attachments ?? [];
    const text = answer.text ?? '';
    if (answer.status === 'AVAILABLE') {
      this.recordStatement(action.case_id, evidence_id);
      this.rememberFiles(attachments);
      this.rememberAnswerFiles(action.case_id, attachments);
      return { result: { status: 'AVAILABLE', evidence_id, text, attachments } };
    }
    return {
      result: { status: 'LATER' },
      callerUpdate: {
        caseId: action.case_id,
        evidenceId: evidence_id,
        attachments,
        delayMinutes: answer.later_minutes ?? 5,
        payload: { message_id: messageId, info: request.info, evidence_id, text, attachments },
      },
    };
  }

  private resolveFreezeRequest(
    action: StoredAction,
    request: Extract<ActionRequest, { type: 'REQUEST_FREEZE' }>,
  ): ActionOutcome {
    const account = this.accounts.get(request.account_id);
    if (!account) return rejected('BASIS_INVALID');
    const policy = this.policyFor(request.basis, account.bank);
    if (!policy) return rejected('BASIS_INVALID');
    const minutes = policy.freeze.temporary_minutes;
    const renewable = minutes !== null ? this.findRenewableFreeze(action.case_id, request.account_id) : undefined;
    const frozen = this.frozenOf(request.account_id) - (renewable?.amount ?? 0);
    const reason = freezeRequestReason(
      this.evidenceContext(),
      policy,
      request,
      action.case_id,
      this.hasFreezeForAccountInCase(action.case_id, request.account_id),
      minuteOfDay(this.now),
      frozen,
      this.balanceOf(request.account_id),
    );
    if (reason) return rejected(reason);
    const kind = minutes !== null ? 'TEMPORARY' : 'PERMANENT';
    if (renewable) {
      renewable.amount = Math.max(renewable.amount, request.amount);
      renewable.expiresMs = this.now + (minutes ?? 0) * MINUTE_MS;
      renewable.expires_at = isoDhaka(renewable.expiresMs);
      renewable.basis = request.basis;
      renewable.evidence = [...request.evidence];
      return { result: { status: 'ACCEPTED', freeze_id: renewable.freeze_id, kind, renewed: true } };
    }
    const expiresMs = minutes !== null ? this.now + minutes * MINUTE_MS : null;
    const freeze: StoredFreeze = {
      freeze_id: this.nextFreezeId(),
      account_id: request.account_id,
      bank: account.bank,
      amount: request.amount,
      kind,
      status: 'ACTIVE',
      basis: request.basis,
      evidence: [...request.evidence],
      case_id: action.case_id,
      expires_at: expiresMs !== null ? isoDhaka(expiresMs) : null,
      expiresMs,
    };
    this.freezes.set(freeze.freeze_id, freeze);
    return { result: { status: 'ACCEPTED', freeze_id: freeze.freeze_id, kind } };
  }

  private findRenewableFreeze(caseId: string, accountId: string): StoredFreeze | undefined {
    return [...this.freezes.values()].find(
      (freeze) =>
        freeze.case_id === caseId &&
        freeze.account_id === accountId &&
        freeze.kind === 'TEMPORARY' &&
        freeze.status === 'ACTIVE',
    );
  }

  private resolveConfirm(
    request: Extract<ActionRequest, { type: 'CONFIRM_FREEZE' }>,
  ): ActionOutcome {
    const freeze = this.freezes.get(request.freeze_id);
    if (!freeze || freeze.status === 'LAPSED' || freeze.status === 'RELEASED') {
      return rejected('FREEZE_ENDED');
    }
    const policy = this.policyFor(request.basis, freeze.bank);
    if (!policy) return rejected('BASIS_INVALID');
    if (!policy.confirm && freeze.status !== 'UNDER_REVIEW') return rejected('BASIS_INVALID');
    const reason = confirmReason(this.evidenceContext(), policy, freeze, request.evidence);
    if (reason) return rejected(reason);
    freeze.status = 'ACTIVE';
    freeze.kind = 'PERMANENT';
    freeze.expiresMs = null;
    freeze.expires_at = null;
    freeze.basis = request.basis;
    freeze.evidence = [...request.evidence];
    return { result: { status: 'ACCEPTED', freeze_id: freeze.freeze_id, kind: freeze.kind } };
  }

  private resolveRelease(
    action: StoredAction,
    request: Extract<ActionRequest, { type: 'RELEASE_FREEZE' }>,
  ): ActionOutcome {
    const freeze = this.freezes.get(request.freeze_id);
    if (!freeze || freeze.status === 'LAPSED' || freeze.status === 'RELEASED') {
      return rejected('FREEZE_ENDED');
    }
    const policy = this.releasePolicy(freeze);
    if (!policy) return rejected('BASIS_INVALID');
    const reason = releaseReason(this.evidenceContext(), policy, freeze, action.case_id, request.evidence);
    if (reason) return rejected(reason);
    freeze.status = 'RELEASED';
    freeze.expiresMs = null;
    freeze.expires_at = null;
    return { result: { status: 'ACCEPTED', freeze_id: freeze.freeze_id } };
  }

  private hasFreezeForAccountInCase(caseId: string, accountId: string): boolean {
    return [...this.freezes.values()].some(
      (freeze) => freeze.case_id === caseId && freeze.account_id === accountId,
    );
  }

  private nextFreezeId(): string {
    let id = `FZ-${++this.freezeSeq}`;
    while (this.freezes.has(id)) id = `FZ-${++this.freezeSeq}`;
    return id;
  }
}
