// Pure visibility rules for the portal. No I/O: every function takes rows and a viewer.

export type ViewerRole = 'ADMIN' | 'OFFICER';
export type CaseRole = 'HOME' | 'HOLDER';
export type ResolvedRole = 'ADMIN' | CaseRole;

export interface Viewer {
  role: ViewerRole;
  bank: string | null;
  name: string;
}

export interface CaseBankRow {
  bank: string;
  role: string;
}

export const DEFAULT_BANK_NAMES: Record<string, string> = {
  BCB: 'Byte City Bank',
  DOEL: 'Doel Wallet',
  NEON: 'Neon Bank',
  OHB: 'Old Harbour Bank',
  SKY: 'Skyline Bank',
};

export function bankName(bank: string, names: Record<string, string> = DEFAULT_BANK_NAMES): string {
  return names[bank] ?? bank;
}

/** ADMIN, HOME (caller's bank), HOLDER (money passed through), or null (no access). */
export function roleInCase(caseBanks: readonly CaseBankRow[], viewer: Viewer): ResolvedRole | null {
  if (viewer.role === 'ADMIN') return 'ADMIN';
  if (!viewer.bank) return null;
  const mine = caseBanks.filter((row) => row.bank === viewer.bank);
  if (mine.length === 0) return null;
  return mine.some((row) => row.role === 'HOME') ? 'HOME' : 'HOLDER';
}

export function canViewCase(caseBanks: readonly CaseBankRow[], viewer: Viewer): boolean {
  return roleInCase(caseBanks, viewer) !== null;
}

export function callerAlias(homeBank: string | null): string {
  return homeBank ? `Customer of ${homeBank}` : 'Customer';
}

export function visibilityNote(viewer: Viewer, role: ResolvedRole, homeBank: string | null): string {
  switch (role) {
    case 'ADMIN':
      return 'Admin view: every case detail is shown except phone numbers, which are never returned.';
    case 'HOME':
      return `${viewer.bank} is the caller's bank on this case: you see the caller, the messages, the report, your own bank's steps, transfers and freezes in full. Other banks' step contents and account numbers are hidden or masked.`;
    case 'HOLDER':
      return `${viewer.bank} receives money on this case: the caller is shown as "${callerAlias(homeBank)}"; message text, customer id and customer name are hidden. Your own bank's steps, transfers and freezes are in full; other banks' step contents and account numbers are hidden or masked.`;
  }
}

// ---------- free text may hold any account id and the caller's name ----------

/** Every account id starts with its bank's prefix (city API, section 1). */
const BANK_BY_ACCOUNT_PREFIX: Record<string, string> = { BC: 'BCB', DW: 'DOEL', NB: 'NEON', OH: 'OHB', SK: 'SKY' };
// Callers and the LLM write ids with any kind of dash, and callers also with Bangla digits.
const DASH = '[\\p{Pd}\\u2212]';
// No word boundary in front: masking too much is safe, missing an id that is glued to a word is not.
const ACCOUNT_IN_TEXT = new RegExp(`(${Object.keys(BANK_BY_ACCOUNT_PREFIX).join('|')})${DASH}(\\p{Nd}+)`, 'giu');

export interface Caller {
  customerId: string | null;
  customerName: string | null;
}

/** Matches the caller's customer id and the words of their name; null when there is nothing to match. */
function callerPattern(caller: Caller): RegExp | null {
  const name = caller.customerName ?? '';
  // Shorter words ("Md") say little and match too much, so they count only when the name has no longer one.
  const parts: string[] = name.match(/[\p{L}\p{M}]{3,}/gu) ?? name.match(/[\p{L}\p{M}]+/gu) ?? [];
  const id = caller.customerId?.trim();
  if (id) parts.push(`${id.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&').replaceAll('-', DASH)}(?!\\d)`);
  if (parts.length === 0) return null;
  const part = `(?:${parts.join('|')})`;
  // Only Latin letters end a word here: Bangla joins case endings to the name itself.
  return new RegExp(`(?<![a-z])${part}(?:\\s+${part})*(?![a-z])`, 'giu');
}

/** Masks the account ids of other banks for every officer; a HOLDER also never reads who the caller is. */
export function textFilter(viewer: Viewer, role: ResolvedRole, caller: Caller): (text: string) => string {
  if (role === 'ADMIN') return (text) => text;
  const callerText = role === 'HOLDER' ? callerPattern(caller) : null;
  return (text) => {
    const masked = text.replace(ACCOUNT_IN_TEXT, (account: string, prefix: string, digits: string) =>
      BANK_BY_ACCOUNT_PREFIX[prefix.toUpperCase()] === viewer.bank ? account : maskAccount(`${prefix}-${digits}`)!,
    );
    return callerText ? masked.replace(callerText, 'the caller') : masked;
  };
}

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

export function redactCaseHeader(header: CaseHeader, viewer: Viewer, role: ResolvedRole): CaseHeader {
  const hide = textFilter(viewer, role, header);
  const unsure = header.unsure.map(hide);
  if (role !== 'HOLDER') return { ...header, summary: header.summary && hide(header.summary), unsure };
  const alias = callerAlias(header.homeBank);
  let summary = header.summary;
  if (summary && header.customerName) summary = summary.split(header.customerName).join(alias);
  return {
    ...header,
    customerId: null,
    customerName: alias,
    summary: summary && hide(summary),
    unsure,
    messageToCaller: null,
    reportToBank: null,
  };
}

export interface StepRecord {
  id: string;
  at: string;
  cityAt: string | null;
  kind: string;
  title: string;
  detail: string | null;
  result: string | null;
  bank: string | null;
  documents: unknown[];
  evidence: unknown[];
  data: Record<string, unknown>;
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

function fullStep(step: StepRecord): VisibleStep {
  const visible: VisibleStep = {
    id: step.id,
    at: step.at,
    cityAt: step.cityAt,
    kind: step.kind,
    title: step.title,
    result: step.result,
    bank: step.bank,
    documents: step.documents,
    evidence: step.evidence,
    data: step.data,
  };
  if (step.detail != null) visible.detail = step.detail;
  return visible;
}

export function redactStep(
  step: StepRecord,
  viewer: Viewer,
  role: ResolvedRole,
  names: Record<string, string> = DEFAULT_BANK_NAMES,
  caller: Caller = { customerId: null, customerName: null },
): VisibleStep {
  if (role === 'ADMIN') return fullStep(step);

  // Another bank's records: the step happened, its contents stay hidden.
  if (step.bank !== null && step.bank !== viewer.bank) {
    return {
      id: step.id,
      at: step.at,
      cityAt: step.cityAt,
      kind: step.kind,
      title: `A step at ${bankName(step.bank, names)}`,
      result: step.result,
      bank: step.bank,
    };
  }

  if (step.bank === null) {
    const hide = textFilter(viewer, role, caller);
    step = { ...step, title: hide(step.title), detail: step.detail && hide(step.detail) };
  }

  // Steps with no bank data: a HOLDER bank only learns what happened.
  if (step.bank === null && role === 'HOLDER') {
    const visible: VisibleStep = {
      id: step.id,
      at: step.at,
      cityAt: step.cityAt,
      kind: step.kind,
      title: step.title,
      result: step.result,
      bank: null,
      documents: step.documents,
      evidence: step.evidence,
    };
    if (step.kind !== 'UNDERSTAND' && step.kind !== 'REPLY' && step.detail != null) visible.detail = step.detail;
    return visible;
  }

  return fullStep(step);
}

export interface TransferRecord {
  ref: string;
  at: string | null;
  amount: number;
  stolenPart: number;
  hop: number;
  fromAccount: string | null;
  toAccount: string | null;
  fromBank: string | null;
  toBank: string | null;
}

/** DW-123490 -> DW-**90. */
export function maskAccount(account: string | null): string | null {
  if (account === null) return null;
  const dash = account.indexOf('-');
  const prefix = dash >= 0 ? account.slice(0, dash + 1) : '';
  return `${prefix}**${account.slice(-2)}`;
}

export function redactTransfer(transfer: TransferRecord, viewer: Viewer): TransferRecord {
  if (viewer.role === 'ADMIN') return { ...transfer };
  return {
    ...transfer,
    fromAccount: transfer.fromBank === viewer.bank ? transfer.fromAccount : maskAccount(transfer.fromAccount),
    toAccount: transfer.toBank === viewer.bank ? transfer.toAccount : maskAccount(transfer.toAccount),
  };
}

export interface FreezeRecord {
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

export type VisibleFreeze = FreezeRecord | { bank: string; amount: number; status: string };

export function redactFreeze(freeze: FreezeRecord, viewer: Viewer): VisibleFreeze {
  if (viewer.role === 'ADMIN' || freeze.bank === viewer.bank) return { ...freeze };
  return { bank: freeze.bank, amount: freeze.amount, status: freeze.status };
}

export interface LinkedCaseCandidate {
  id: string;
  cityCaseId: string | null;
  status: string;
  outcome: string | null;
  openedAt: string;
  accountId: string;
  accountBank: string | null;
  caseBanks: CaseBankRow[];
}

export interface VisibleLinkedCase {
  id: string;
  cityCaseId: string | null;
  status: string;
  outcome: string | null;
  openedAt: string;
  accountId: string | null;
}

export function redactLinkedCases(
  candidates: readonly LinkedCaseCandidate[],
  viewer: Viewer,
): { visible: VisibleLinkedCase[]; hiddenCount: number } {
  const visible: VisibleLinkedCase[] = [];
  let hiddenCount = 0;
  for (const candidate of candidates) {
    if (!canViewCase(candidate.caseBanks, viewer)) {
      hiddenCount += 1;
      continue;
    }
    const ownAccount = viewer.role === 'ADMIN' || (candidate.accountBank !== null && candidate.accountBank === viewer.bank);
    visible.push({
      id: candidate.id,
      cityCaseId: candidate.cityCaseId,
      status: candidate.status,
      outcome: candidate.outcome,
      openedAt: candidate.openedAt,
      accountId: ownAccount ? candidate.accountId : maskAccount(candidate.accountId),
    });
  }
  return { visible, hiddenCount };
}

// ---------- phone numbers are never returned to anybody ----------

const PHONE_KEY = /(^|_)(phone|phones|mobile|msisdn|whatsapp)(_?number)?$/i;
const PHONE_TEXT = /(?<!\d)(?:\+?880[\s-]?|0)1[3-9]\d(?:[\s-]?\d){7}(?!\d)/g;

export function isPhoneKey(key: string): boolean {
  return PHONE_KEY.test(key) || key.toLowerCase().endsWith('phone');
}

function scrub(value: unknown): unknown {
  if (typeof value === 'string') return value.replace(PHONE_TEXT, '[redacted]');
  if (Array.isArray(value)) return value.map(scrub);
  if (value instanceof Date) return value.toISOString();
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (isPhoneKey(key)) continue;
      out[key] = scrub(entry);
    }
    return out;
  }
  return value;
}

export function redactPhones<T>(value: T): T {
  return scrub(value) as T;
}
