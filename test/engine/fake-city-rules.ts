import { isoDhaka } from '../../src/platform/clock';
import type {
  AccountTransfer, ActionRequest, BankId, CityEvent, EvidenceKind, FileRef, MessageEvent,
  MonthTotal, Outcome, Policy, Transfer,
} from '../../src/shared/types';

export const MINUTE_MS = 60_000;
const DHAKA_OFFSET_MS = 6 * 60 * 60 * 1000;
export const BANK_IDS: BankId[] = ['BCB', 'DOEL', 'NEON', 'OHB', 'SKY'];
export const ACTION_MINUTES: Record<ActionRequest['type'], number> = {
  WATCH_ACCOUNT: 1,
  ASK_CALLER: 5,
  SEND_CODE: 1,
  REQUEST_FREEZE: 6,
  CONFIRM_FREEZE: 3,
  RELEASE_FREEZE: 2,
  ESCALATE: 8,
  LIST_REQUESTS: 1,
};

export interface FakeCityOptions {
  startsAt: string;
  endsAt: string;
  policies: Policy[];
  deliver: (event: CityEvent) => void | Promise<void>;
}

export interface CallerAnswer {
  status: 'AVAILABLE' | 'LATER' | 'NONE';
  evidence_id?: string;
  text?: string;
  attachments?: FileRef[];
  later_minutes?: number;
}

export interface MessageInput {
  id: string;
  bank: BankId;
  customer: MessageEvent['customer'];
  text: string;
  transfer_ref?: string | null;
  attachments?: FileRef[];
  at?: string;
  kind?: 'MESSAGE';
  run_id?: string;
  n?: number;
}

export interface StoredTransfer {
  transfer: Transfer;
  atMs: number;
  processed: boolean;
  order: number;
}

export interface StoredFreeze {
  freeze_id: string;
  account_id: string;
  bank: BankId;
  amount: number;
  kind: 'TEMPORARY' | 'PERMANENT';
  status: 'STARTING' | 'ACTIVE' | 'UNDER_REVIEW' | 'LAPSED' | 'RELEASED';
  basis: string | null;
  evidence: string[];
  case_id: string | null;
  expires_at: string | null;
  expiresMs: number | null;
}

export interface StoredAction {
  action_id: string;
  case_id: string;
  request: ActionRequest;
  startedMs: number;
  readyMs: number;
  finished: boolean;
  result: unknown;
}

export interface StoredCase {
  case_id: string;
  status: 'OPEN' | 'CLOSED';
  messageIds: string[];
  outcome: Outcome | null;
  message_to_caller: string | null;
  report_to_bank: string | null;
  evidence: string[];
}

export interface Watch {
  action_id: string;
  case_id: string;
  account_id: string;
  startMs: number;
  endMs: number;
  active: boolean;
}

export interface FreezeRecord {
  actionId: string;
  caseId: string;
  sent_at: string;
  account_id: string;
  amount: number;
  basis: string;
  status: string;
}

interface Approval {
  evidence_id: string;
  account_id: string;
  amount: number;
}

interface CallerUpdateInput {
  caseId: string;
  evidenceId: string;
  attachments: FileRef[];
  delayMinutes: number;
  payload: Record<string, unknown>;
}

export interface PendingUpdate extends CallerUpdateInput {
  dueMs: number;
}

export interface ActionOutcome {
  result: unknown;
  callerUpdate?: CallerUpdateInput;
}

export interface EvidenceContext {
  now: number;
  transfers: Map<string, StoredTransfer>;
  lookedUp: Set<string>;
  statements: Map<string, Set<string>>;
  approvals: Approval[];
  inCaseFile: (caseId: string, fileId: string) => boolean;
}

export function rejected(reason: string): ActionOutcome {
  return { result: { status: 'REJECTED', reason } };
}

function failReason(checks: Array<[boolean, string]>): string | null {
  return checks.find(([bad]) => bad)?.[1] ?? null;
}

export function minuteOfDay(ms: number): number {
  const clock = new Date(ms + DHAKA_OFFSET_MS);
  return clock.getUTCHours() * 60 + clock.getUTCMinutes();
}

function inNightWindow(window: { from: string; to: string }, minute: number): boolean {
  const [fromHour, fromMinute] = window.from.split(':').map(Number);
  const [toHour, toMinute] = window.to.split(':').map(Number);
  const from = fromHour * 60 + fromMinute;
  const to = toHour * 60 + toMinute;
  return from <= to ? minute >= from && minute < to : minute >= from || minute < to;
}

function channelOk(
  window: { from: string; to: string } | null,
  minute: number,
  channel?: 'NIGHT',
): boolean {
  if (!window) return channel !== 'NIGHT';
  return inNightWindow(window, minute) ? channel === 'NIGHT' : channel !== 'NIGHT';
}

export function selectPolicy(
  policies: Policy[],
  withdrawn: Set<string>,
  basis: string,
  bank: BankId,
  today: string,
): Policy | null {
  if (withdrawn.has(basis)) return null;
  const policy = policies.find((p) => p.basis === basis && p.bank === bank);
  return policy && policy.effective <= today ? policy : null;
}

export function selectReleasePolicy(
  policies: Policy[],
  withdrawn: Set<string>,
  freeze: StoredFreeze,
  today: string,
): Policy | null {
  const direct = freeze.basis
    ? selectPolicy(policies, withdrawn, freeze.basis, freeze.bank, today)
    : null;
  if (direct) return direct;
  const candidates = policies
    .filter((p) => p.bank === freeze.bank && !withdrawn.has(p.basis) && p.effective <= today)
    .sort((a, b) => b.effective.localeCompare(a.effective) || a.basis.localeCompare(b.basis));
  return candidates[0] ?? null;
}

function hasApproval(
  approvals: Approval[],
  evidence: string[],
  accountId: string,
  amount: number,
): boolean {
  return approvals.some(
    (approval) =>
      evidence.includes(approval.evidence_id) &&
      approval.account_id === accountId &&
      approval.amount >= amount,
  );
}

function hasPoliceReport(ctx: EvidenceContext, caseId: string, evidence: string[]): boolean {
  return evidence.some((id) => ctx.inCaseFile(caseId, id));
}

function evidenceOk(
  ctx: EvidenceContext,
  kind: EvidenceKind,
  evidence: string[],
  accountId: string,
  caseId: string,
  amount: number,
): boolean {
  switch (kind) {
    case 'TRACE':
      return evidence.some((id) => {
        const stored = ctx.transfers.get(id);
        return Boolean(stored && stored.atMs <= ctx.now && stored.transfer.to_account === accountId);
      });
    case 'ACCOUNT_CHECK':
      return ctx.lookedUp.has(accountId) && evidence.includes(accountId);
    case 'STATEMENT':
      return evidence.some((id) => ctx.statements.get(caseId)?.has(id) === true);
    case 'APPROVAL':
      return hasApproval(ctx.approvals, evidence, accountId, amount);
    case 'POLICE_REPORT':
      return hasPoliceReport(ctx, caseId, evidence);
  }
}

function missingEvidence(
  ctx: EvidenceContext,
  kinds: EvidenceKind[],
  evidence: string[],
  accountId: string,
  caseId: string,
  amount: number,
): boolean {
  return kinds.some((kind) => !evidenceOk(ctx, kind, evidence, accountId, caseId, amount));
}

export function freezeRequestReason(
  ctx: EvidenceContext,
  policy: Policy,
  request: Extract<ActionRequest, { type: 'REQUEST_FREEZE' }>,
  caseId: string,
  hasFreezeInCase: boolean,
  minute: number,
  frozen: number,
  balance: number,
): string | null {
  const rules = policy.freeze;
  const evidence = request.evidence;
  const approvalDue =
    rules.approval_above !== null &&
    request.amount > rules.approval_above &&
    !hasApproval(ctx.approvals, evidence, request.account_id, request.amount);
  const policeDue =
    rules.police_report_above !== null &&
    request.amount > rules.police_report_above &&
    !hasPoliceReport(ctx, caseId, evidence);
  return failReason([
    [
      missingEvidence(ctx, rules.evidence, evidence, request.account_id, caseId, request.amount),
      'EVIDENCE_MISSING',
    ],
    [approvalDue, 'EVIDENCE_MISSING'],
    [policeDue, 'POLICE_REPORT_REQUIRED'],
    [rules.max_per_request !== null && request.amount > rules.max_per_request, 'OVER_LIMIT'],
    [!rules.may_split && hasFreezeInCase, 'DUPLICATE_REQUEST'],
    [!channelOk(rules.night_channel, minute, request.channel), 'WRONG_CHANNEL'],
    [request.amount > balance - frozen, 'INSUFFICIENT_BALANCE'],
  ]);
}

export function confirmReason(
  ctx: EvidenceContext,
  policy: Policy,
  freeze: StoredFreeze,
  evidence: string[],
): string | null {
  const caseId = freeze.case_id ?? '';
  if (policy.confirm) {
    const policeDue =
      policy.confirm.police_report_above !== null &&
      freeze.amount > policy.confirm.police_report_above &&
      !hasPoliceReport(ctx, caseId, evidence);
    return failReason([
      [
        missingEvidence(ctx, policy.confirm.evidence, evidence, freeze.account_id, caseId, freeze.amount),
        'EVIDENCE_MISSING',
      ],
      [policeDue, 'POLICE_REPORT_REQUIRED'],
    ]);
  }
  const rules = policy.freeze;
  const approvalDue =
    rules.approval_above !== null &&
    freeze.amount > rules.approval_above &&
    !hasApproval(ctx.approvals, evidence, freeze.account_id, freeze.amount);
  const policeDue =
    rules.police_report_above !== null &&
    freeze.amount > rules.police_report_above &&
    !hasPoliceReport(ctx, caseId, evidence);
  return failReason([
    [
      missingEvidence(ctx, rules.evidence, evidence, freeze.account_id, caseId, freeze.amount),
      'EVIDENCE_MISSING',
    ],
    [approvalDue, 'EVIDENCE_MISSING'],
    [policeDue, 'POLICE_REPORT_REQUIRED'],
  ]);
}

export function releaseReason(
  ctx: EvidenceContext,
  policy: Policy,
  freeze: StoredFreeze,
  caseId: string,
  evidence: string[],
): string | null {
  const missing = missingEvidence(
    ctx,
    policy.release.evidence,
    evidence,
    freeze.account_id,
    caseId,
    freeze.amount,
  );
  return missing ? 'EVIDENCE_MISSING' : null;
}

export function buildMonthly(
  opening: MonthTotal[],
  transfers: Iterable<StoredTransfer>,
  accountId: string,
  now: number,
): MonthTotal[] {
  const totals = new Map<string, MonthTotal>();
  for (const row of opening) totals.set(row.month, { ...row });
  for (const stored of transfers) {
    if (stored.atMs > now) continue;
    const transfer = stored.transfer;
    const incoming = transfer.to_account === accountId;
    const outgoing = transfer.from_account === accountId;
    if (!incoming && !outgoing) continue;
    const month = isoDhaka(stored.atMs).slice(0, 7);
    const row = totals.get(month) ?? { month, in: 0, out: 0, count: 0 };
    if (incoming) row.in += transfer.amount;
    if (outgoing) row.out += transfer.amount;
    row.count += 1;
    totals.set(month, row);
  }
  return [...totals.values()].sort((a, b) => a.month.localeCompare(b.month)).slice(-7);
}

export function buildAccountTransfers(
  visible: StoredTransfer[],
  accountId: string,
  range: { from?: string; to?: string } | undefined,
  limited: boolean,
  limitedFromMs: number,
): AccountTransfer[] {
  const sorted = [...visible].sort((a, b) => a.atMs - b.atMs || a.order - b.order);
  const seenPairs = new Set<string>();
  const dealt = new Map<StoredTransfer, boolean>();
  for (const stored of sorted) {
    const pair = [stored.transfer.from_account, stored.transfer.to_account].sort().join('|');
    dealt.set(stored, seenPairs.has(pair));
    seenPairs.add(pair);
  }
  const fromMs = range?.from ? Date.parse(range.from) : null;
  const toMs = range?.to ? Date.parse(range.to) : null;
  const list: AccountTransfer[] = [];
  for (const stored of [...sorted].reverse()) {
    if (limited && stored.atMs < limitedFromMs) continue;
    if ((fromMs !== null && stored.atMs < fromMs) || (toMs !== null && stored.atMs > toMs)) continue;
    const transfer = stored.transfer;
    const base = { ref: transfer.ref, at: transfer.at, amount: transfer.amount };
    if (transfer.from_account === accountId) {
      const row = limited
        ? { ...base, dir: 'OUT' as const, other_bank: transfer.to_bank, dealt_before: dealt.get(stored) === true }
        : { ...base, dir: 'OUT' as const, other_bank: transfer.to_bank, other: transfer.to_account, memo: transfer.memo };
      list.push(row);
    }
    if (transfer.to_account === accountId) {
      const row = limited
        ? { ...base, dir: 'IN' as const, other_bank: transfer.from_bank, dealt_before: dealt.get(stored) === true }
        : { ...base, dir: 'IN' as const, other_bank: transfer.from_bank, other: transfer.from_account, memo: transfer.memo };
      list.push(row);
    }
    if (list.length >= 200) break;
  }
  return list;
}
