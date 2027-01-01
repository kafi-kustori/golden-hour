import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import {
  DEFAULT_BANK_NAMES,
  redactCaseHeader,
  redactFreeze,
  redactLinkedCases,
  redactPhones,
  redactStep,
  redactTransfer,
  roleInCase,
  visibilityNote,
  type CaseBankRow,
  type CaseHeader,
  type FreezeRecord,
  type LinkedCaseCandidate,
  type StepRecord,
  type TransferRecord,
  type Viewer,
  type VisibleFreeze,
} from './access.ts';
import { currentUser, viewerOf } from './auth.ts';
import { isUuid, isoDate, likeContains, queryString } from './util.ts';

type CaseRow = {
  id: string;
  run: string;
  city_case_id: string | null;
  status: string;
  intent: string | null;
  outcome: string | null;
  summary: string | null;
  customer_id: string | null;
  customer_name: string | null;
  home_bank: string | null;
  claimed_amount: number | null;
  stolen_amount: number | null;
  frozen_amount: number;
  confidence: string | null;
  urgent: boolean;
  unsure: unknown;
  message_to_caller: string | null;
  report_to_bank: string | null;
  opened_at: Date;
  updated_at: Date;
  closed_at: Date | null;
};

type StepRow = {
  id: string;
  at: Date;
  city_at: Date | null;
  kind: string;
  title: string;
  detail: string | null;
  result: string | null;
  bank: string | null;
  documents: unknown;
  evidence: unknown;
  data: unknown;
};

type TransferRow = {
  ref: string;
  at: Date | null;
  amount: number;
  stolen_part: number;
  hop: number;
  from_account: string | null;
  to_account: string | null;
  from_bank: string | null;
  to_bank: string | null;
};

type FreezeRow = {
  freeze_id: string;
  case_id: string | null;
  account_id: string;
  bank: string;
  amount: number;
  kind: string | null;
  status: string;
  basis: string | null;
  evidence: unknown;
  expires_at: Date | null;
  updated_at: Date;
};

type LinkRow = {
  account_id: string;
  id: string;
  city_case_id: string | null;
  status: string;
  outcome: string | null;
  opened_at: Date;
};

type CorrectionRow = {
  id: string;
  bank: string;
  account_id: string;
  decided: string;
  should_be: string;
  reason: string;
  created_by_name: string | null;
  created_at: Date | string;
};

function mapHeader(row: CaseRow): CaseHeader {
  return {
    id: row.id,
    run: row.run,
    cityCaseId: row.city_case_id,
    status: row.status,
    intent: row.intent,
    outcome: row.outcome,
    summary: row.summary,
    customerId: row.customer_id,
    customerName: row.customer_name,
    homeBank: row.home_bank,
    claimedAmount: row.claimed_amount,
    stolenAmount: row.stolen_amount,
    frozenAmount: row.frozen_amount,
    confidence: row.confidence === null ? null : Number(row.confidence),
    urgent: row.urgent,
    unsure: Array.isArray(row.unsure) ? row.unsure.filter((item): item is string => typeof item === 'string') : [],
    messageToCaller: row.message_to_caller,
    reportToBank: row.report_to_bank,
    openedAt: isoDate(row.opened_at),
    updatedAt: isoDate(row.updated_at),
    closedAt: isoDate(row.closed_at),
  };
}

function mapStep(row: StepRow): StepRecord {
  return {
    id: String(row.id),
    at: isoDate(row.at),
    cityAt: isoDate(row.city_at),
    kind: row.kind,
    title: row.title,
    detail: row.detail,
    result: row.result,
    bank: row.bank,
    documents: Array.isArray(row.documents) ? row.documents : [],
    evidence: Array.isArray(row.evidence) ? row.evidence : [],
    data: row.data && typeof row.data === 'object' && !Array.isArray(row.data) ? (row.data as Record<string, unknown>) : {},
  };
}

function mapTransfer(row: TransferRow): TransferRecord {
  return {
    ref: row.ref,
    at: isoDate(row.at),
    amount: row.amount,
    stolenPart: row.stolen_part,
    hop: row.hop,
    fromAccount: row.from_account,
    toAccount: row.to_account,
    fromBank: row.from_bank,
    toBank: row.to_bank,
  };
}

function mapFreeze(row: FreezeRow): FreezeRecord {
  return {
    freezeId: row.freeze_id,
    caseId: row.case_id,
    accountId: row.account_id,
    bank: row.bank,
    amount: row.amount,
    kind: row.kind,
    status: row.status,
    basis: row.basis,
    evidence: Array.isArray(row.evidence) ? row.evidence : [],
    expiresAt: isoDate(row.expires_at),
    updatedAt: isoDate(row.updated_at),
  };
}

export function mapCorrection(row: CorrectionRow) {
  return {
    id: row.id,
    bank: row.bank,
    accountId: row.account_id,
    decided: row.decided,
    shouldBe: row.should_be,
    reason: row.reason,
    createdByName: row.created_by_name,
    createdAt: isoDate(row.created_at),
  };
}

export async function loadCaseBanks(db: pg.Pool, caseIds: string[]): Promise<Map<string, CaseBankRow[]>> {
  const byCase = new Map<string, CaseBankRow[]>();
  if (caseIds.length === 0) return byCase;
  const { rows } = await db.query<{ case_id: string; bank: string; role: string }>(
    'select case_id, bank, role from case_banks where case_id = any($1::uuid[])',
    [caseIds],
  );
  for (const row of rows) {
    const list = byCase.get(row.case_id) ?? [];
    list.push({ bank: row.bank, role: row.role });
    byCase.set(row.case_id, list);
  }
  return byCase;
}

async function loadBankNames(db: pg.Pool): Promise<Record<string, string>> {
  const { rows } = await db.query<{ id: string; name: string }>('select id, name from banks');
  const names: Record<string, string> = { ...DEFAULT_BANK_NAMES };
  for (const row of rows) names[row.id] = row.name;
  return names;
}

function caseVisibility(viewer: Viewer, caseBanks: CaseBankRow[], header: CaseHeader) {
  const role = roleInCase(caseBanks, viewer);
  if (!role) return null;
  const redacted = redactCaseHeader(header, viewer, role);
  return {
    ...redacted,
    role,
    visibility: visibilityNote(viewer, role, header.homeBank),
  };
}

export async function registerCases(portal: FastifyInstance, db: pg.Pool): Promise<void> {
  portal.get('/api/runs', async (_req, reply) => {
    const { rows } = await db.query(
      `select id, run_id, city_url, status, starts_at, ends_at, created_at
       from runs order by created_at desc`,
    );
    return reply.send(
      rows.map((row) => ({
        id: row.id,
        runId: row.run_id,
        cityUrl: row.city_url,
        status: row.status,
        startsAt: isoDate(row.starts_at),
        endsAt: isoDate(row.ends_at),
        createdAt: isoDate(row.created_at),
      })),
    );
  });

  portal.get('/api/cases', async (req, reply) => {
    const user = currentUser(req);
    const viewer = viewerOf(user);
    const query = req.query as Record<string, unknown>;
    const run = queryString(query.run);
    if (run !== null && !isUuid(run)) return reply.code(400).send({ error: 'Invalid run id.' });
    const status = queryString(query.status);
    const text = queryString(query.q);
    const like = text === null ? null : likeContains(text);
    const isAdmin = user.role === 'ADMIN';

    const { rows } = await db.query<CaseRow>(
      `select c.id, c.run, c.city_case_id, c.status, c.intent, c.outcome, c.summary,
              c.customer_id, c.customer_name, c.home_bank, c.claimed_amount, c.stolen_amount,
              c.frozen_amount, c.confidence, c.urgent, c.unsure, c.message_to_caller, c.report_to_bank,
              c.opened_at, c.updated_at, c.closed_at
       from cases c
       where ($1::uuid is null or c.run = $1)
         and ($2::text is null or c.status = $2)
         and ($3::text is null or coalesce(c.city_case_id, '') ilike $3 escape '\\'
              or (($4::boolean or exists (select 1 from case_banks cb
                                          where cb.case_id = c.id and cb.bank = $5 and cb.role = 'HOME'))
                  and (c.customer_name ilike $3 escape '\\'
                       or c.customer_id ilike $3 escape '\\'
                       or coalesce(c.summary, '') ilike $3 escape '\\')))
         and ($4::boolean or exists (select 1 from case_banks cb where cb.case_id = c.id and cb.bank = $5))
       order by c.urgent desc,
                (case when jsonb_typeof(c.unsure) = 'array' then jsonb_array_length(c.unsure) else 0 end > 0) desc,
                c.opened_at desc`,
      [run, status, like, isAdmin, user.bank],
    );

    const banksByCase = await loadCaseBanks(db, rows.map((row) => row.id));
    const cases = [];
    for (const row of rows) {
      const visible = caseVisibility(viewer, banksByCase.get(row.id) ?? [], mapHeader(row));
      if (visible) cases.push(visible);
    }
    return reply.send(redactPhones(cases));
  });

  portal.get('/api/cases/:id', async (req, reply) => {
    const user = currentUser(req);
    const viewer = viewerOf(user);
    const id = (req.params as { id?: string }).id;
    if (!isUuid(id)) return reply.code(404).send({ error: 'Case not found.' });

    const caseResult = await db.query<CaseRow>('select * from cases where id = $1', [id]);
    const row = caseResult.rows[0];
    if (!row) return reply.code(404).send({ error: 'Case not found.' });

    const caseBanks = (await loadCaseBanks(db, [id])).get(id) ?? [];
    const role = roleInCase(caseBanks, viewer);
    if (!role) return reply.code(404).send({ error: 'Case not found.' });

    const [
      stepsResult, transfersResult, freezesResult, linksResult, llmResult, correctionsResult, names,
    ] = await Promise.all([
      db.query<StepRow>(
        `select id, at, city_at, kind, title, detail, result, bank, documents, evidence, data
         from steps where case_id = $1 order by id asc`,
        [id],
      ),
      db.query<TransferRow>(
        `select ref, at, amount, stolen_part, hop, from_account, to_account, from_bank, to_bank
         from case_transfers where case_id = $1 order by hop asc, at asc, ref asc`,
        [id],
      ),
      db.query<FreezeRow>(
        `select freeze_id, case_id, account_id, bank, amount, kind, status, basis, evidence, expires_at, updated_at
         from freezes where case_id = $1 order by updated_at desc, freeze_id asc`,
        [id],
      ),
      db.query<LinkRow>(
        `select cl.account_id, c.id, c.city_case_id, c.status, c.outcome, c.opened_at
         from case_links cl
         join cases c on c.id = case when cl.a = $1 then cl.b else cl.a end
         where (cl.a = $1 or cl.b = $1) and c.id <> $1`,
        [id],
      ),
      db.query<{ cost: number; calls: number }>(
        `select coalesce(sum(cost_usd), 0)::float8 as cost, count(*)::int as calls
         from llm_calls where case_id = $1`,
        [id],
      ),
      db.query<CorrectionRow>(
        `select c.id, c.bank, c.account_id, c.decided, c.should_be, c.reason, u.name as created_by_name, c.created_at
         from corrections c
         left join users u on u.id = c.created_by
         where c.case_id = $1 and ($2::boolean or c.bank = $3)
         order by c.created_at desc`,
        [id, user.role === 'ADMIN', user.bank],
      ),
      loadBankNames(db),
    ]);

    const transferRecords = transfersResult.rows.map(mapTransfer);
    const freezeRecords = freezesResult.rows.map(mapFreeze);

    // Two masked ids can look the same, so each account of the case also gets a number.
    const accounts = [...new Set(transferRecords.flatMap((transfer) => [transfer.fromAccount, transfer.toAccount]))];
    const nodeOf = (account: string | null) => (account === null ? null : accounts.indexOf(account) + 1);

    // Linked cases: only those this viewer may open; the rest are a count.
    const seenLinks = new Set<string>();
    const linkCandidates: LinkedCaseCandidate[] = [];
    for (const link of linksResult.rows) {
      const key = `${link.id}|${link.account_id}`;
      if (seenLinks.has(key)) continue;
      seenLinks.add(key);
      const accountBank =
        transferRecords.find((t) => t.fromAccount === link.account_id)?.fromBank ??
        transferRecords.find((t) => t.toAccount === link.account_id)?.toBank ??
        null;
      linkCandidates.push({
        id: link.id,
        cityCaseId: link.city_case_id,
        status: link.status,
        outcome: link.outcome,
        openedAt: isoDate(link.opened_at),
        accountId: link.account_id,
        accountBank,
        caseBanks: [],
      });
    }
    const linkedBanks = await loadCaseBanks(db, linkCandidates.map((candidate) => candidate.id));
    for (const candidate of linkCandidates) candidate.caseBanks = linkedBanks.get(candidate.id) ?? [];
    const links = redactLinkedCases(linkCandidates, viewer);

    const caseHeader = mapHeader(row);
    const header = redactCaseHeader(caseHeader, viewer, role);
    const body = {
      ...header,
      role,
      visibility: visibilityNote(viewer, role, header.homeBank),
      steps: stepsResult.rows.map((step) => redactStep(mapStep(step), viewer, role, names, caseHeader)),
      transfers: transferRecords.map((transfer) => ({
        ...redactTransfer(transfer, viewer),
        fromNode: nodeOf(transfer.fromAccount),
        toNode: nodeOf(transfer.toAccount),
      })),
      freezes: freezeRecords.map((freeze) => redactFreeze(freeze, viewer)),
      linkedCases: links.visible,
      linkedHiddenCount: links.hiddenCount,
      llm: {
        costUsd: Number(llmResult.rows[0]?.cost ?? 0),
        calls: Number(llmResult.rows[0]?.calls ?? 0),
      },
      corrections: correctionsResult.rows.map(mapCorrection),
    };
    return reply.send(redactPhones(body));
  });

  portal.get('/api/freezes', async (req, reply) => {
    const user = currentUser(req);
    const viewer = viewerOf(user);
    const run = queryString((req.query as Record<string, unknown>).run);
    if (run !== null && !isUuid(run)) return reply.code(400).send({ error: 'Invalid run id.' });

    const { rows } = await db.query<FreezeRow>(
      `select freeze_id, case_id, account_id, bank, amount, kind, status, basis, evidence, expires_at, updated_at
       from freezes
       where ($1::uuid is null or run = $1)
         and ($2::boolean or bank = $3
              or exists (select 1 from case_banks cb where cb.case_id = freezes.case_id and cb.bank = $3))
       order by updated_at desc, freeze_id asc`,
      [run, user.role === 'ADMIN', user.bank],
    );
    const freezes: VisibleFreeze[] = rows.map(mapFreeze).map((freeze) => redactFreeze(freeze, viewer));
    return reply.send(redactPhones(freezes));
  });
}
