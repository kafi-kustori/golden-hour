// The contract between platform (I/O), brain (decisions) and portal (people). Change it only together.

export type BankId = 'BCB' | 'DOEL' | 'NEON' | 'OHB' | 'SKY';

// ---------- what the city sends ----------
export interface FileRef { id: string; name: string; content_type: string; url: string }
export interface MessageEvent {
  run_id: string; n: number; kind: 'MESSAGE'; at: string; id: string; bank: BankId;
  customer: { id: string; name: string; accounts: string[] };
  text: string; transfer_ref: string | null; attachments: FileRef[];
}
export interface CityEvent { run_id: string; n: number; kind: string; at: string; [field: string]: unknown }

export interface Transfer {
  ref: string; at: string; amount: number; memo: string;
  from_account: string; from_bank: string; to_account: string; to_bank: string;
}
export interface MonthTotal { month: string; in: number; out: number; count: number }
export interface AccountFreeze {
  freeze_id: string; account_id: string; amount: number; kind: 'TEMPORARY' | 'PERMANENT'; basis: string | null;
  status: 'STARTING' | 'ACTIVE' | 'UNDER_REVIEW' | 'LAPSED' | 'RELEASED';
}
export interface Account {
  account_id: string; bank: BankId; view: 'FULL' | 'LIMITED'; type: string; opened: string; monthly: MonthTotal[];
  customer_id?: string; owner?: string; phone?: string; sim_changed?: string | null; balance?: number;
  freezes?: AccountFreeze[]; own_freezes?: AccountFreeze[];
}
/** `other`/`memo` are missing at a bank that isn't connected; `dealt_before` replaces them. */
export interface AccountTransfer {
  ref: string; at: string; dir: 'IN' | 'OUT'; amount: number; other_bank: string;
  other?: string; memo?: string; dealt_before?: boolean;
}

export type AskInfo = 'TRANSACTION_ID' | 'AMOUNT_AND_TIME' | 'RECIPIENT' | 'PAYMENT_PROOF' | 'ONE_TIME_CODE'
  | 'RECENT_ACTIVITY' | 'POLICE_REPORT' | 'HOW_IT_HAPPENED' | 'SOURCE_OF_MONEY';
export type ActionRequest =
  | { type: 'WATCH_ACCOUNT'; account_id: string; minutes: number }
  | { type: 'ASK_CALLER'; info: AskInfo; message_id?: string }
  | { type: 'SEND_CODE'; account_id: string }
  | { type: 'REQUEST_FREEZE'; account_id: string; amount: number; basis: string; evidence: string[]; channel?: 'NIGHT' }
  | { type: 'CONFIRM_FREEZE'; freeze_id: string; basis: string; evidence: string[] }
  | { type: 'RELEASE_FREEZE'; freeze_id: string; reason: string; evidence: string[] }
  | { type: 'ESCALATE'; account_id: string; amount: number; evidence: string[] }
  | { type: 'LIST_REQUESTS' };
export type Outcome = 'RECOVERED' | 'PARTIAL' | 'LOST' | 'REJECTED' | 'DUPLICATE' | 'RELEASED' | 'RELEASE_REFUSED';

// ---------- bank rules as data (data/policies.json, run_policies.policy) ----------
export type EvidenceKind = 'TRACE' | 'ACCOUNT_CHECK' | 'STATEMENT' | 'APPROVAL' | 'POLICE_REPORT';
export interface ActivityRange { monthly_in: number; largest_payment: number }
export interface Policy {
  bank: BankId;
  basis: string;                          // document id to cite
  effective: string;                      // YYYY-MM-DD
  freeze: {
    evidence: EvidenceKind[];
    max_per_request: number | null;       // null = no limit
    may_split: boolean;                   // several requests for one account in one case
    approval_above: number | null;        // ESCALATE first when amount > this
    police_report_above: number | null;   // needed on the REQUEST when amount > this
    temporary_minutes: number | null;     // null = permanent at once
    night_channel: { from: string; to: string } | null; // city-local HH:MM, [from, to)
  };
  confirm: { evidence: EvidenceKind[]; police_report_above: number | null } | null;
  release: { evidence: EvidenceKind[] };
  ordinary: Record<string, ActivityRange>; // key = account type, upper case
}

// ---------- the audit trail ----------
export type StepKind = 'UNDERSTAND' | 'LOOKUP' | 'TRACE' | 'ASSESS' | 'RULE' | 'DECIDE' | 'ACTION' | 'RESULT' | 'ERROR' | 'CLOSE' | 'REPLY' | 'LINK';
export interface Step {
  kind: StepKind; title: string; detail?: string; result?: 'OK' | 'FAILED' | 'PENDING' | 'REJECTED';
  bank?: BankId | null; documents?: string[]; evidence?: string[]; data?: Record<string, unknown>;
}

// ---------- brain: LLM understanding ----------
export type Intent = 'THEFT_REPORT' | 'FREEZE_COMPLAINT' | 'ACCOUNT_QUESTION' | 'GENERAL_QUESTION' | 'DISPUTE' | 'SPAM' | 'OTHER';
export interface Understanding {
  intent: Intent; language: 'bn' | 'banglish' | 'en';
  amount: number | null; transfer_refs: string[]; account_ids: string[]; time_hint: string | null;
  about_own_account: boolean;             // false when they write for someone else
  story: string;                          // one neutral English sentence
  tries_to_instruct_system: boolean; confidence: number;
}
export interface ReportFacts { amount: number | null; transfer_refs: string[]; account_ids: string[]; date: string | null; victim_name: string | null; readable: boolean }

// ---------- brain: deterministic fraud reasoning ----------
export interface Hop { transfer: Transfer; stolen: number; depth: number }
export interface Holding { account_id: string; bank: BankId; stolen_here: number; freezable: number; arrived_by: string[]; depth: number }
export interface TraceResult { hops: Hop[]; holdings: Holding[]; cashed_out: number; spent_at_honest: number }
export interface Signal { name: string; weight: number; note: string } // weight > 0 suspicious, < 0 honest
export interface Assessment { account_id: string; score: number; verdict: 'FREEZE' | 'WATCH' | 'LEAVE'; signals: Signal[]; unsure: string[] }

/** Read access to the city. Platform implements it, with caching, rate limit, retry and LOOKUP steps. */
export interface Lookup {
  transfer(ref: string): Promise<Transfer | null>;
  account(id: string): Promise<Account | null>;
  transfers(id: string, range?: { from?: string; to?: string }): Promise<AccountTransfer[]>;
}
/** LLM access bound to one case, so that every call is costed against it. */
export interface Llm {
  json<T>(args: { purpose: string; system: string; user: string; images?: Buffer[]; parse: (value: unknown) => T }): Promise<T>;
}
