import type { Account, AccountFreeze, AccountTransfer, EvidenceKind } from '../../shared/types';
import { findFreeze } from '../repo/freezes';
import { closeCase } from './closing';
import { bankOfAccount, isOpen, isTransferRef, refusalOf, resultOf, unique, wasAccepted, type CaseContext } from './context';
import { answerQuestion } from './questions';
import type { ReleaseState } from './types';

const HOLDING = new Set<AccountFreeze['status']>(['STARTING', 'ACTIVE', 'UNDER_REVIEW']);
const MAX_RELEASE_TRIES = 2;
const MAX_REASON_CHARS = 400;
const BANGLA_ZERO = '০'.codePointAt(0) as number;

type FrozenMoney = ReleaseState['freezes'][number];

export async function advanceRelease(c: CaseContext): Promise<void> {
  const release = (c.state.release ??= await findFrozenMoney(c) ?? undefined);
  if (!release) return answerQuestion(c);
  await c.openAtCity();
  c.set({ status: 'WAITING' });
  if (c.mustClose()) return closeRelease(c, release, 'There was no time left to check the request.');

  const account = await c.lookup.account(release.account_id);
  if (!account) return closeRelease(c, release, 'The account could not be looked up.');
  // Both checks take city minutes, so they run side by side.
  const [identity] = await Promise.all([checkIdentity(c, account), c.ask('SOURCE_OF_MONEY')]);
  if (identity === 'FAILED') return closeRelease(c, release, 'The caller could not show that the account is theirs.');
  if (identity === 'WAITING' || (c.answers('SOURCE_OF_MONEY').length === 0 && c.mayStillAnswer('SOURCE_OF_MONEY'))) return;

  for (const frozen of release.freezes) await decide(c, release.account_id, frozen);
  const isWaiting = (await Promise.all(release.freezes.map((frozen) => lift(c, release.account_id, frozen)))).includes(true);
  if (!isWaiting) await closeRelease(c, release, release.freezes.map((frozen) => frozen.reason).join(' '));
}

// ---------- what is frozen ----------

/** The first account with a live freeze: one that the caller names, else one of the caller's own. */
async function findFrozenMoney(c: CaseContext): Promise<ReleaseState | null> {
  const candidates = unique([...c.understanding.account_ids, ...c.messages[0].customer.accounts]);
  for (const id of candidates) {
    const account = await c.lookup.account(id);
    const live = (account?.freezes ?? account?.own_freezes ?? []).filter((freeze) => HOLDING.has(freeze.status));
    if (live.length === 0) continue;
    const history = await c.lookup.transfers(id);
    const freezes = await Promise.all(live.map(async (freeze): Promise<FrozenMoney> => ({
      freeze_id: freeze.freeze_id, amount: freeze.amount, refs: await frozenPayments(c, freeze, history),
    })));
    return { account_id: id, freezes };
  }
  return null;
}

/** The payments that a freeze holds: known for our own freezes, else the newest payment that fits the amount. */
async function frozenPayments(c: CaseContext, freeze: AccountFreeze, history: AccountTransfer[]): Promise<string[]> {
  const ours = await findFreeze(c.core.db, c.run.id, freeze.freeze_id);
  const refs = ours?.evidence.filter(isTransferRef) ?? [];
  if (refs.length > 0) return refs;
  const incoming = history.filter((item) => item.dir === 'IN').sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  const payment = incoming.find((item) => item.amount === freeze.amount)
    ?? incoming.find((item) => item.amount > freeze.amount)
    ?? incoming[0];
  return payment ? [payment.ref] : [];
}

// ---------- who is asking ----------

function codeIn(text: string): string | null {
  const ascii = text.replace(/[০-৯]/g, (digit) => String((digit.codePointAt(0) as number) - BANGLA_ZERO));
  return /(?<!\d)\d{4,8}(?!\d)/.exec(ascii)?.[0] ?? null;
}

async function checkIdentity(c: CaseContext, account: Account): Promise<'VERIFIED' | 'WAITING' | 'FAILED'> {
  const { customer } = c.messages[0];
  const isOwner = customer.accounts.includes(account.account_id);
  if (!isOwner) {
    await Promise.all([c.act('code', { type: 'SEND_CODE', account_id: account.account_id }), c.ask('RECENT_ACTIVITY')]);
    const [sent] = c.actionsOf('SEND_CODE');
    if (isOpen(sent)) return 'WAITING';
    if (!refusalOf(sent)) await c.ask('ONE_TIME_CODE');
    if (c.isWaitingFor('ONE_TIME_CODE') || c.isWaitingFor('RECENT_ACTIVITY')) return 'WAITING';
  }
  const code = c.actionsOf('SEND_CODE').map((action) => resultOf(action).code).find((value) => typeof value === 'string');
  const verdict = c.brain.judgeIdentity({
    customer_accounts: customer.accounts,
    account,
    code_sent: typeof code === 'string' ? code : null,
    code_given: c.answers('ONE_TIME_CODE').map((answer) => codeIn(answer.text)).find((given) => given !== null) ?? null,
    recent_activity_claim: c.answers('RECENT_ACTIVITY').map((answer) => answer.text).join('\n') || null,
    recent_transfers: await c.lookup.transfers(account.account_id),
    now: c.now(),
  });
  if (!isOwner) {
    c.step({
      kind: 'DECIDE', title: verdict.verified ? 'The caller passed the full identity check' : 'The caller failed the full identity check',
      detail: verdict.reason, result: verdict.verified ? 'OK' : 'REJECTED', bank: account.bank,
    });
  }
  return verdict.verified ? 'VERIFIED' : 'FAILED';
}

// ---------- the decision ----------

async function decide(c: CaseContext, accountId: string, frozen: FrozenMoney): Promise<void> {
  if (frozen.decision) return;
  const account = await c.lookup.account(accountId);
  // Kept in a variable because an older judgeRelease does not ask for `reported`.
  const question = {
    account_id: accountId,
    frozen_refs: frozen.refs,
    reported: c.reported,
    statement: c.answers('SOURCE_OF_MONEY').map((answer) => answer.text).join('\n'),
    ordinary: account ? c.ordinaryOf(account.bank) : {},
    flagged: c.flagged,
    now: c.now(),
  };
  const judgement = await c.brain.judgeRelease(c.llm, c.lookup, question);
  frozen.decision = judgement.decision;
  frozen.reason = judgement.reason;
  c.addUnsure(judgement.unsure);
  c.step({
    kind: 'DECIDE', title: judgement.decision === 'RELEASE' ? 'Decided to lift the freeze' : 'Decided to keep the freeze',
    detail: judgement.reason, result: 'OK', bank: account?.bank ?? null, evidence: [accountId, ...frozen.refs],
    data: { signals: judgement.signals },
  });
}

/** True while the bank's answer is on its way. */
async function lift(c: CaseContext, accountId: string, frozen: FrozenMoney): Promise<boolean> {
  if (frozen.decision !== 'RELEASE') return false;
  const tries = c.actionsOf('RELEASE_FREEZE').filter((action) => action.request.freeze_id === frozen.freeze_id);
  if (tries.some(isOpen)) return true;
  if (isLifted(c, frozen) || tries.length >= MAX_RELEASE_TRIES) return false;
  const evidence = evidenceFor(c, accountId, frozen, tries.length > 0);
  await c.act(`release:${frozen.freeze_id}:${tries.length + 1}`, {
    type: 'RELEASE_FREEZE', freeze_id: frozen.freeze_id, reason: (frozen.reason ?? '').slice(0, MAX_REASON_CHARS), evidence,
  });
  return true;
}

function evidenceFor(c: CaseContext, accountId: string, frozen: FrozenMoney, sendAll: boolean): string[] {
  const bank = bankOfAccount(accountId);
  const wanted = new Set<EvidenceKind>(bank ? c.policyFor(bank)?.release.evidence : []);
  const source = c.answers('SOURCE_OF_MONEY').flatMap((answer) => answer.evidence_id ?? []);
  if (sendAll || wanted.size === 0) return unique([accountId, ...frozen.refs, ...source, ...c.statementIds()]);
  return [
    ...(wanted.has('ACCOUNT_CHECK') ? [accountId] : []),
    ...(wanted.has('TRACE') ? frozen.refs : []),
    ...(wanted.has('STATEMENT') ? source : []),
  ];
}

function isLifted(c: CaseContext, frozen: FrozenMoney): boolean {
  return c.actionsOf('RELEASE_FREEZE').some((action) => (
    action.request.freeze_id === frozen.freeze_id && (wasAccepted(action) || refusalOf(action) === 'FREEZE_ENDED')
  ));
}

async function closeRelease(c: CaseContext, release: ReleaseState, reason: string): Promise<void> {
  const lifted = release.freezes.filter((frozen) => isLifted(c, frozen));
  const isOwner = c.messages.every((message) => message.customer.accounts.includes(release.account_id));
  const amount = (freezes: FrozenMoney[]) => freezes.reduce((total, frozen) => total + frozen.amount, 0);
  await closeCase(c, {
    outcome: lifted.length > 0 ? 'RELEASED' : 'RELEASE_REFUSED',
    caller_owns_account: isOwner,
    what_happened: lifted.length > 0
      ? [`The explanation fits the bank records, so the freeze on ${amount(lifted)} Tk was lifted.`]
      : ['The bank records do not support the request, so the freeze stays.'],
    next_steps: lifted.length > 0
      ? ['The money can be used again.']
      : ['Bring papers that show where the money came from to the bank.', 'Never share a PIN or one-time code.'],
    details: [
      `Account ${release.account_id}: ${release.freezes.map((frozen) => `${frozen.freeze_id} (${frozen.amount} Tk) ${isLifted(c, frozen) ? 'lifted' : 'kept'}`).join(', ')}.`,
      reason,
    ],
    evidence: [release.account_id, ...release.freezes.flatMap((frozen) => frozen.refs), ...c.statementIds()],
  });
}
