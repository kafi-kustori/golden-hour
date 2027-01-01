// What the brain offers the platform. src/brain/index.ts exports `brain: Brain`.
import type {
  Account, AccountTransfer, ActionRequest, Assessment, BankId, EvidenceKind, Llm, Lookup, MessageEvent, Policy,
  ReportFacts, Signal, TraceResult, Transfer, Understanding,
} from './types';

/** `candidates`: the transfers that fit equally well when the search can't decide. Empty when it decided or found nothing. */
export interface TheftSearch { transfers: Transfer[]; candidates: Transfer[]; unsure: string[] }
export interface ClaimJudgement { credible: boolean; confidence: number; signals: Signal[]; unsure: string[] }
export interface Investigation { trace: TraceResult; assessments: Assessment[]; unsure: string[] }
export interface EvidenceOnHand {
  trace_refs: string[]; account_checked: boolean; statement_ids: string[]; approval_id: string | null;
  police_report: { file_id: string; facts: ReportFacts } | null;
}
export type Need = Extract<EvidenceKind, 'STATEMENT' | 'APPROVAL' | 'POLICE_REPORT'>;
export type FreezeRequest = Extract<ActionRequest, { type: 'REQUEST_FREEZE' }>;
export type ConfirmRequest = Extract<ActionRequest, { type: 'CONFIRM_FREEZE' }>;
export interface FreezePlan { requests: FreezeRequest[]; needs: Need[]; reason: string }
export interface ConfirmPlan { request: ConfirmRequest | null; needs: Need[]; reason: string }
export interface ReleaseJudgement { decision: 'RELEASE' | 'KEEP'; signals: Signal[]; unsure: string[]; reason: string }
export interface IdentityFacts {
  customer_accounts: string[]; account: Account; code_sent: string | null; code_given: string | null;
  recent_activity_claim: string | null; recent_transfers: AccountTransfer[]; now: string;
}
export interface KnowledgeItem { id: string; issuer: string; title: string; body: string; kind: 'DOCUMENT' | 'NOTICE' }
export interface CheckedArgument { side: 'THEFT' | 'INNOCENCE'; reason: string; ids: string[] }
export interface SecondLook { assessment: Assessment; arguments: CheckedArgument[] }
type OrdinaryOf = (bank: BankId) => Policy['ordinary'];

export interface Brain {
  understand(llm: Llm, message: MessageEvent, pages: Buffer[]): Promise<Understanding>;
  readReport(llm: Llm, pages: Buffer[]): Promise<ReportFacts>;
  /** Which bank records are the reported theft? `hints` are facts the caller gave later. Never invents a transfer. */
  findTheft(lookup: Lookup, message: MessageEvent, u: Understanding, hints: { refs: string[]; amount: number | null }, now: string): Promise<TheftSearch>;
  /** Is it believable that these transfers were theft, or is the caller after an honest receiver? */
  judgeClaim(lookup: Lookup, transfers: Transfer[], u: Understanding, statement: string | null, ordinary: OrdinaryOf, now: string): Promise<ClaimJudgement>;
  /** Follow the money and judge every account it reached. Does not follow money past an honest receiver. */
  investigate(lookup: Lookup, starts: Transfer[], ctx: { now: string; flagged: Set<string>; ordinary: OrdinaryOf }): Promise<Investigation>;
  /** Ask the model for both sides of an unclear account; only checked arguments move the score. */
  takeSecondLook(llm: Llm, lookup: Lookup, ask: { assessment: Assessment; arrived_by: string[]; story: string }): Promise<SecondLook>;
  /** City Notice 1 applied to the rules in force at `now`. */
  choosePolicy(bank: BankId, policies: Policy[], withdrawn: Set<string>, now: string): Policy | null;
  planFreeze(policy: Policy, ask: { account_id: string; amount: number; evidence: EvidenceOnHand; victim_transfers: Transfer[]; now: string }): FreezePlan;
  planConfirm(policy: Policy, ask: { freeze_id: string; account_id: string; amount: number; evidence: EvidenceOnHand; victim_transfers: Transfer[] }): ConfirmPlan;
  judgeIdentity(facts: IdentityFacts): { owner: boolean; verified: boolean; reason: string };
  /** `reported`: refs of the transfers that somebody reported as stolen in this run. For those a right name and amount prove nothing. */
  judgeRelease(llm: Llm, lookup: Lookup, ask: { account_id: string; frozen_refs: string[]; reported: Set<string>; statement: string; ordinary: Policy['ordinary']; flagged: Set<string>; now: string }): Promise<ReleaseJudgement>;
  /** Turn a changed bank document (text, or PDF pages when it has no text) into a Policy; null when it holds no freeze rule. Throws if the result is not valid. */
  readRuleChange(llm: Llm, bank: BankId, documentId: string, effective: string, content: { body: string | null; pages: Buffer[] }, previous: Policy | null): Promise<Policy | null>;
  /**
   * Pick the few library items that can answer, without the LLM. The caller must leave out replaced and withdrawn
   * documents and those of other issuers than the customer's bank and CITY, and mark the ones that begin later.
   */
  selectKnowledge(question: string, bank: BankId, items: KnowledgeItem[]): KnowledgeItem[];
  answerQuestion(llm: Llm, message: MessageEvent, u: Understanding, knowledge: KnowledgeItem[], now: string): Promise<{ reply: string; used: string[]; unsure: string[] }>;
  writeClosing(llm: Llm, facts: { language: Understanding['language']; outcome: string; caller_owns_account: boolean; what_happened: string[]; next_steps: string[] }): Promise<{ message_to_caller: string; report_to_bank: string }>;
}
