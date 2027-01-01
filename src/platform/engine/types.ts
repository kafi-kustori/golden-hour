import type { Brain } from '../../shared/brain-api';
import type {
  ActionRequest, Assessment, BankId, CityEvent, FileRef, MessageEvent, Policy, ReportFacts, Understanding,
} from '../../shared/types';
import type { CityClient } from '../city';
import type { Config } from '../config';
import type { Db } from '../db';
import type { LlmFactory } from '../llm';
import type { Logger } from '../log';
import type { EventContext } from '../processor';
import type { ActionRow } from '../repo/actions';
import type { RunRow } from '../repo/runs';
import type { Scheduler } from '../scheduler';
import type { LibraryDocument } from './knowledge';
import type { RunRecords } from './lookup';

export interface EngineDeps {
  config: Pick<Config, 'cityUrl'>;
  db: Db;
  city: CityClient;
  llm: LlmFactory;
  scheduler: Scheduler;
  log: Logger;
  /** Tests bring their own. */
  brain?: Brain;
}

export interface Engine {
  onMessage(event: MessageEvent, ctx: EventContext): Promise<void>;
  onEvent(event: CityEvent, ctx: EventContext): Promise<void>;
  boot(): Promise<void>;
  stop(): void;
}

/** What all cases share. */
export interface Core extends Pick<EngineDeps, 'db' | 'city' | 'llm' | 'log'> {
  brain: Brain;
  basePolicies: Policy[];
  library: LibraryDocument[];
  /** Results that came before we had saved the action they belong to, by run and city action id. */
  earlyResults: Map<string, unknown>;
  recordsOf(run: RunRow): RunRecords;
  /** Runs the jobs of one run one after another, so that two messages can't both open a case for one matter. */
  inOrder<T>(runUuid: string, job: () => Promise<T>): Promise<T>;
  /** 0 is the most urgent. */
  schedule(caseId: string, priority?: number): void;
}

/** cases.state: what a case must remember and no other table holds. */
export interface CaseState {
  understandings?: Record<string, Understanding>;
  /** The reported payments, once they were found in the bank records. */
  theft_refs?: string[];
  claim?: { credible: boolean; with_statement: boolean };
  verdicts?: Record<string, Assessment['verdict']>;
  second_looks?: Record<string, Assessment>;
  /** The saved money trail in short, so that an unchanged one is not saved again. */
  trail?: string;
  /** Facts read from files that callers sent, by file id. */
  reports?: Record<string, ReportFacts>;
  looked_up?: string[];
  /** Actions whose result has been worked into the case. */
  applied?: string[];
  release?: ReleaseState;
}

export interface ReleaseState {
  account_id: string;
  freezes: Array<{ freeze_id: string; amount: number; refs: string[]; decision?: 'RELEASE' | 'KEEP'; reason?: string }>;
}

export interface CallerUpdate {
  message_id: string;
  info: string;
  evidence_id: string | null;
  text: string | null;
  attachments?: FileRef[] | null;
}

export interface Answer {
  info: string;
  evidence_id: string | null;
  text: string;
  files: FileRef[];
}

/** A RULE_CHANGE of this run. `read` is false until its document was turned into a policy. */
export interface RuleChange {
  bank: BankId;
  withdrawn: string | null;
  document_id: string;
  freezes: string[];
  read: boolean;
  policy: Policy | null;
}

export type ActionOf<T extends ActionRequest['type']> = ActionRow & { request: Extract<ActionRequest, { type: T }> };

/** DONE: nothing left to do. WAITING: an answer or result will come. STUCK: nothing more can be done. */
export type Progress = 'DONE' | 'WAITING' | 'STUCK';
