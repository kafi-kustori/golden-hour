// Shapes returned by the portal API. Kept in step with src/portal/*.ts.

export type Role = 'ADMIN' | 'OFFICER';
export type UserStatus = 'PENDING' | 'APPROVED' | 'SUSPENDED';

export interface User {
  id: string;
  name: string;
  email: string;
  role: Role;
  bank: string | null;
  bankName: string | null;
  status: UserStatus;
}

export interface Bank {
  id: string;
  name: string;
}

export interface Run {
  id: string;
  runId: string;
  cityUrl: string;
  status: string;
  startsAt: string | null;
  endsAt: string | null;
  createdAt: string;
}

export type CaseRole = 'HOME' | 'HOLDER' | 'ADMIN';

export interface CaseHeader {
  id: string;
  run: string;
  cityCaseId: string | null;
  status: string;
  intent: string | null;
  outcome: string | null;
  summary: string | null;
  customerId: string | null;
  customerName: string | null;
  homeBank: string | null;
  claimedAmount: number | null;
  stolenAmount: number | null;
  frozenAmount: number;
  confidence: number | null;
  urgent: boolean;
  unsure: string[];
  messageToCaller: string | null;
  reportToBank: string | null;
  openedAt: string;
  updatedAt: string;
  closedAt: string | null;
}

export interface CaseSummary extends CaseHeader {
  role: CaseRole;
  visibility: string;
}

export interface VisibleStep {
  id: string;
  at: string;
  cityAt: string | null;
  kind: string;
  title: string;
  result: string | null;
  bank: string | null;
  detail?: string;
  documents?: unknown[];
  evidence?: unknown[];
  data?: Record<string, unknown>;
}

export interface Transfer {
  ref: string;
  at: string | null;
  amount: number;
  stolenPart: number;
  hop: number;
  fromAccount: string | null;
  toAccount: string | null;
  fromBank: string | null;
  toBank: string | null;
  /** Same number = same account of this case, also when the account id is masked. */
  fromNode: number | null;
  toNode: number | null;
}

export interface FreezeFull {
  freezeId: string;
  caseId: string | null;
  accountId: string;
  bank: string;
  amount: number;
  kind: string | null;
  status: string;
  basis: string | null;
  evidence: unknown[];
  expiresAt: string | null;
  updatedAt: string;
}

export interface FreezeLimited {
  bank: string;
  amount: number;
  status: string;
}

export type Freeze = FreezeFull | FreezeLimited;

export function isFullFreeze(freeze: Freeze): freeze is FreezeFull {
  return 'accountId' in freeze;
}

export interface LinkedCase {
  id: string;
  cityCaseId: string | null;
  status: string;
  outcome: string | null;
  openedAt: string;
  accountId: string | null;
}

export type Verdict = 'FREEZE' | 'WATCH' | 'LEAVE';

export interface Correction {
  id: string;
  bank: string;
  accountId: string;
  decided: Verdict;
  shouldBe: Verdict;
  reason: string;
  createdByName: string | null;
  createdAt: string;
}

export interface CaseDetail extends CaseSummary {
  steps: VisibleStep[];
  transfers: Transfer[];
  freezes: Freeze[];
  linkedCases: LinkedCase[];
  linkedHiddenCount: number;
  llm: { costUsd: number; calls: number };
  corrections: Correction[];
}

export interface Notice {
  id: string;
  bank: string;
  title: string;
  body: string;
  updatedBy: string | null;
  updatedByName: string | null;
  updatedAt: string;
}

export interface LibraryDocument {
  id: string;
  issuer: string;
  title: string;
  effective: string;
  body: string;
}

export interface Officer {
  id: string;
  name: string;
  email: string;
  bank: string | null;
  bankName: string | null;
  status: UserStatus;
  createdAt: string;
}

export type BankPortalStatus = 'APPROVED' | 'SUSPENDED';

export interface AdminBank {
  id: string;
  name: string;
  status: BankPortalStatus;
  officers: { pending: number; approved: number; suspended: number };
  cases: number;
  activeFreezes: number;
}

export interface Failures {
  steps: {
    id: string;
    caseId: string | null;
    cityCaseId: string | null;
    runId: string | null;
    cityRunId: string | null;
    at: string;
    cityAt: string | null;
    kind: string;
    title: string;
    detail: string | null;
    result: string | null;
    bank: string | null;
  }[];
  events: {
    runId: string;
    cityRunId: string | null;
    n: number;
    kind: string;
    at: string | null;
    receivedAt: string;
    processedAt: string | null;
    attempts: number;
    lastError: string | null;
  }[];
  llmCalls: {
    id: string;
    caseId: string | null;
    cityCaseId: string | null;
    purpose: string;
    model: string;
    error: string | null;
    at: string;
    inputTokens: number;
    outputTokens: number;
    costUsd: number;
  }[];
}

export interface LlmByRun {
  runId: string | null;
  cityRunId: string | null;
  status: string | null;
  costUsd: number;
  calls: number;
}

export interface Overview {
  casesByStatus: { status: string; count: number }[];
  casesByOutcome: { outcome: string; count: number }[];
  frozenTotal: number;
  lastRun: {
    id: string;
    runId: string;
    failures: { steps: number; events: number; llmCalls: number; total: number };
  } | null;
  llm: {
    totalUsd: number;
    calls: number;
    byModel: { model: string; costUsd: number; calls: number; inputTokens: number; outputTokens: number }[];
    byRun: LlmByRun[];
  };
}

export interface LiveRun {
  id: string;
  runId: string;
  status: string;
  startsAt: string | null;
  endsAt: string | null;
  secondsPerMinute: number | null;
  cityTime: string | null;
  eventsSaved: number;
  eventsDone: number;
  eventsWaiting: number;
  eventsFailing: number;
  oldestWaitingSeconds: number | null;
  casesOpen: number;
  casesClosed: number;
  casesReplied: number;
  actionsPending: number;
  actionsOverdue: number;
  freezesActive: number;
  frozenAmount: number;
  llmCalls: number;
  llmFailed: number;
  llmCostUsd: number;
  llmAverageMs: number | null;
}

export interface LiveStep {
  id: string;
  at: string;
  cityAt: string | null;
  caseId: string;
  cityCaseId: string | null;
  kind: string;
  title: string;
  result: string | null;
  bank: string | null;
}

export interface Live {
  runs: LiveRun[];
  latestSteps: LiveStep[];
}
