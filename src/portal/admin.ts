import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { redactPhones } from './access.ts';
import { firstIssue, isUuid, isoDate } from './util.ts';

const CASE_STATUSES = ['OPEN', 'WAITING', 'CLOSED', 'REPLIED', 'FAILED'];
const OUTCOMES = ['RECOVERED', 'PARTIAL', 'LOST', 'REJECTED', 'DUPLICATE', 'RELEASED', 'RELEASE_REFUSED'];
const FAILURE_STEP_SQL = `(s.kind = 'ERROR' or s.result in ('FAILED', 'REJECTED'))`;
// Any freeze not in a terminal state still holds money.
const ACTIVE_FREEZE_SQL = `lower(f.status) not in ('released', 'lapsed', 'rejected', 'failed', 'expired', 'cancelled')`;
const FAILURE_LIMIT = 100;
const LIVE_RUN_LIMIT = 5;
const LIVE_STEP_LIMIT = 15;

// The page asks every few seconds during a run, so the runs are limited before anything is counted.
const LIVE_RUNS_SQL = `
  select r.id, r.run_id, r.status, r.starts_at, r.ends_at, r.seconds_per_minute::float8 as seconds_per_minute,
         ev.city_time,
         ev.events_saved, ev.events_done, ev.events_waiting, ev.events_failing, ev.oldest_waiting_seconds,
         cs.cases_open, cs.cases_closed, cs.cases_replied,
         ac.actions_pending, ac.actions_overdue,
         fz.freezes_active, fz.frozen_amount,
         ll.llm_calls, ll.llm_failed, ll.llm_cost_usd, ll.llm_average_ms
  from (select * from runs order by created_at desc, id desc limit ${LIVE_RUN_LIMIT}) r
  cross join lateral (
    select max(e.at) as city_time,
           count(*)::int as events_saved,
           count(*) filter (where e.processed_at is not null)::int as events_done,
           count(*) filter (where e.processed_at is null)::int as events_waiting,
           count(*) filter (where e.attempts > 0 and e.processed_at is null)::int as events_failing,
           extract(epoch from now() - min(e.received_at) filter (where e.processed_at is null))::int
             as oldest_waiting_seconds
    from events e
    where e.run = r.id
  ) ev
  cross join lateral (
    select count(*) filter (where c.status not in ('CLOSED', 'REPLIED'))::int as cases_open,
           count(*) filter (where c.status = 'CLOSED')::int as cases_closed,
           count(*) filter (where c.status = 'REPLIED')::int as cases_replied
    from cases c
    where c.run = r.id
  ) cs
  cross join lateral (
    -- ready_at is city time, and the city's clock runs faster than ours, so now() would be wrong here.
    select count(*) filter (where a.status = 'PENDING')::int as actions_pending,
           count(*) filter (where a.status = 'PENDING' and a.ready_at < ev.city_time)::int as actions_overdue
    from actions a
    join cases c on c.id = a.case_id
    where c.run = r.id
  ) ac
  cross join lateral (
    select count(*) filter (where f.status = 'ACTIVE')::int as freezes_active,
           coalesce(sum(f.amount) filter (where f.status = 'ACTIVE'), 0)::float8 as frozen_amount
    from freezes f
    where f.run = r.id
  ) fz
  cross join lateral (
    select count(*)::int as llm_calls,
           count(*) filter (where l.ok = false)::int as llm_failed,
           coalesce(sum(l.cost_usd), 0)::float8 as llm_cost_usd,
           round(avg(l.ms))::int as llm_average_ms
    from llm_calls l
    join cases c on c.id = l.case_id
    where c.run = r.id
  ) ll
  order by r.created_at desc, r.id desc
`;

const LIVE_STEPS_SQL = `
  select s.id, s.at, s.city_at, s.case_id, c.city_case_id, s.kind, s.title, s.result, s.bank
  from steps s
  join cases c on c.id = s.case_id
  where c.run = (select id from runs order by created_at desc, id desc limit 1)
  order by s.id desc
  limit ${LIVE_STEP_LIMIT}
`;

type CountRow = { key: string; count: number };

function mergeCounts(known: string[], rows: CountRow[]): { key: string; count: number }[] {
  const counts = new Map(rows.map((row) => [row.key, row.count]));
  const merged = known.map((key) => ({ key, count: counts.get(key) ?? 0 }));
  for (const [key, count] of counts) {
    if (!known.includes(key)) merged.push({ key, count });
  }
  return merged;
}

function mapOfficer(row: Record<string, unknown>) {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    bank: row.bank,
    bankName: row.bank_name ?? null,
    status: row.status,
    createdAt: isoDate(row.created_at as Date),
  };
}

function mapLiveRun(row: Record<string, unknown>) {
  return {
    id: row.id,
    runId: row.run_id,
    status: row.status,
    startsAt: isoDate(row.starts_at as Date | null),
    endsAt: isoDate(row.ends_at as Date | null),
    secondsPerMinute: row.seconds_per_minute == null ? null : Number(row.seconds_per_minute),
    cityTime: isoDate(row.city_time as Date | null),
    eventsSaved: Number(row.events_saved),
    eventsDone: Number(row.events_done),
    eventsWaiting: Number(row.events_waiting),
    eventsFailing: Number(row.events_failing),
    oldestWaitingSeconds: row.oldest_waiting_seconds == null ? null : Number(row.oldest_waiting_seconds),
    casesOpen: Number(row.cases_open),
    casesClosed: Number(row.cases_closed),
    casesReplied: Number(row.cases_replied),
    actionsPending: Number(row.actions_pending),
    actionsOverdue: Number(row.actions_overdue),
    freezesActive: Number(row.freezes_active),
    frozenAmount: Number(row.frozen_amount),
    llmCalls: Number(row.llm_calls),
    llmFailed: Number(row.llm_failed),
    llmCostUsd: Number(row.llm_cost_usd),
    llmAverageMs: row.llm_average_ms == null ? null : Number(row.llm_average_ms),
  };
}

function mapLiveStep(row: Record<string, unknown>) {
  return {
    id: String(row.id),
    at: isoDate(row.at as Date | string),
    cityAt: isoDate(row.city_at as Date | string | null),
    caseId: row.case_id,
    cityCaseId: row.city_case_id,
    kind: row.kind,
    title: row.title,
    result: row.result,
    bank: row.bank,
  };
}

const statusSchema = z.object({
  status: z.enum(['APPROVED', 'SUSPENDED']),
});

export async function registerAdmin(portal: FastifyInstance, db: pg.Pool): Promise<void> {
  portal.get('/api/admin/overview', async (_req, reply) => {
    const [statusRes, outcomeRes, frozenRes, lastRunRes, llmTotalRes, llmModelRes, llmRunRes] = await Promise.all([
      db.query<CountRow>('select status as key, count(*)::int as count from cases group by status'),
      db.query<CountRow>('select outcome as key, count(*)::int as count from cases where outcome is not null group by outcome'),
      db.query<{ total: number }>('select coalesce(sum(frozen_amount), 0)::float8 as total from cases'),
      db.query<{ id: string; run_id: string }>('select id, run_id from runs order by created_at desc limit 1'),
      db.query<{ total: number; calls: number }>(
        'select coalesce(sum(cost_usd), 0)::float8 as total, count(*)::int as calls from llm_calls',
      ),
      db.query(
        `select model, coalesce(sum(cost_usd), 0)::float8 as cost_usd, count(*)::int as calls,
                coalesce(sum(input_tokens), 0)::bigint as input_tokens,
                coalesce(sum(output_tokens), 0)::bigint as output_tokens
         from llm_calls group by model order by cost_usd desc, model asc`,
      ),
      db.query(
        `select r.id as run_id, r.run_id as city_run_id, r.status, r.created_at,
                coalesce(sum(l.cost_usd), 0)::float8 as cost_usd, count(l.id)::int as calls
         from runs r
         left join cases c on c.run = r.id
         left join llm_calls l on l.case_id = c.id
         group by r.id, r.run_id, r.status, r.created_at
         order by r.created_at desc`,
      ),
    ]);
    const unattributedRes = await db.query<{ cost_usd: number; calls: number }>(
      'select coalesce(sum(cost_usd), 0)::float8 as cost_usd, count(*)::int as calls from llm_calls where case_id is null',
    );

    let lastRun: {
      id: string;
      runId: string;
      failures: { steps: number; events: number; llmCalls: number; total: number };
    } | null = null;
    const lastRunRow = lastRunRes.rows[0];
    if (lastRunRow) {
      const [failSteps, failEvents, failLlm] = await Promise.all([
        db.query<{ count: number }>(
          `select count(*)::int as count from steps s join cases c on c.id = s.case_id
           where c.run = $1 and ${FAILURE_STEP_SQL}`,
          [lastRunRow.id],
        ),
        db.query<{ count: number }>(
          'select count(*)::int as count from events where run = $1 and last_error is not null',
          [lastRunRow.id],
        ),
        db.query<{ count: number }>(
          `select count(*)::int as count from llm_calls l join cases c on c.id = l.case_id
           where c.run = $1 and l.ok = false`,
          [lastRunRow.id],
        ),
      ]);
      const steps = failSteps.rows[0]?.count ?? 0;
      const events = failEvents.rows[0]?.count ?? 0;
      const llmCalls = failLlm.rows[0]?.count ?? 0;
      lastRun = {
        id: lastRunRow.id,
        runId: lastRunRow.run_id,
        failures: { steps, events, llmCalls, total: steps + events + llmCalls },
      };
    }

    const byRun: {
      runId: string | null;
      cityRunId: string | null;
      status: string | null;
      costUsd: number;
      calls: number;
    }[] = llmRunRes.rows.map((row) => ({
      runId: row.run_id,
      cityRunId: row.city_run_id,
      status: row.status,
      costUsd: Number(row.cost_usd),
      calls: Number(row.calls),
    }));
    const unattributed = unattributedRes.rows[0];
    if (unattributed && unattributed.calls > 0) {
      byRun.push({
        runId: null,
        cityRunId: null,
        status: null,
        costUsd: Number(unattributed.cost_usd),
        calls: Number(unattributed.calls),
      });
    }

    return reply.send({
      casesByStatus: mergeCounts(CASE_STATUSES, statusRes.rows).map(({ key, count }) => ({ status: key, count })),
      casesByOutcome: mergeCounts(OUTCOMES, outcomeRes.rows).map(({ key, count }) => ({ outcome: key, count })),
      frozenTotal: Number(frozenRes.rows[0]?.total ?? 0),
      lastRun,
      llm: {
        totalUsd: Number(llmTotalRes.rows[0]?.total ?? 0),
        calls: Number(llmTotalRes.rows[0]?.calls ?? 0),
        byModel: llmModelRes.rows.map((row) => ({
          model: row.model,
          costUsd: Number(row.cost_usd),
          calls: Number(row.calls),
          inputTokens: Number(row.input_tokens),
          outputTokens: Number(row.output_tokens),
        })),
        byRun,
      },
    });
  });

  portal.get('/api/admin/officers', async (_req, reply) => {
    const { rows } = await db.query(
      `select u.id, u.name, u.email, u.bank, b.name as bank_name, u.status, u.created_at
       from users u
       left join banks b on b.id = u.bank
       where u.role = 'OFFICER'
       order by case u.status when 'PENDING' then 0 when 'APPROVED' then 1 else 2 end, u.created_at desc`,
    );
    return reply.send(rows.map(mapOfficer));
  });

  portal.post('/api/admin/officers/:id/status', async (req, reply) => {
    const id = (req.params as { id?: string }).id;
    if (!isUuid(id)) return reply.code(404).send({ error: 'Officer not found.' });
    const parsed = statusSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: firstIssue(parsed.error) });

    const { rows } = await db.query(
      `with updated as (
         update users set status = $1
         where id = $2 and role = 'OFFICER'
         returning id, name, email, bank, status, created_at
       )
       select updated.*, b.name as bank_name
       from updated left join banks b on b.id = updated.bank`,
      [parsed.data.status, id],
    );
    if (rows.length === 0) return reply.code(404).send({ error: 'Officer not found.' });
    return reply.send(mapOfficer(rows[0]));
  });

  portal.post('/api/admin/banks/:id/status', async (req, reply) => {
    const id = (req.params as { id?: string }).id;
    const parsed = statusSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: firstIssue(parsed.error) });

    const { rows } = await db.query(
      `update banks set portal_status = $1
       where id = $2
       returning id, name, portal_status`,
      [parsed.data.status, id],
    );
    if (rows.length === 0) return reply.code(404).send({ error: 'Bank not found.' });
    return reply.send({ id: rows[0].id, name: rows[0].name, status: rows[0].portal_status });
  });

  portal.get('/api/admin/banks', async (_req, reply) => {
    const [banksRes, officersRes, casesRes, freezesRes] = await Promise.all([
      db.query<{ id: string; name: string; portal_status: string }>('select id, name, portal_status from banks order by name'),
      db.query<{ bank: string; status: string; count: number }>(
        `select bank, status, count(*)::int as count from users
         where role = 'OFFICER' and bank is not null group by bank, status`,
      ),
      db.query<{ bank: string; count: number }>(
        'select bank, count(distinct case_id)::int as count from case_banks group by bank',
      ),
      db.query<{ bank: string; count: number }>(
        `select f.bank, count(*)::int as count from freezes f where ${ACTIVE_FREEZE_SQL} group by f.bank`,
      ),
    ]);

    const officersByBank = new Map<string, { pending: number; approved: number; suspended: number }>();
    for (const row of officersRes.rows) {
      const entry = officersByBank.get(row.bank) ?? { pending: 0, approved: 0, suspended: 0 };
      if (row.status === 'PENDING') entry.pending = row.count;
      else if (row.status === 'APPROVED') entry.approved = row.count;
      else if (row.status === 'SUSPENDED') entry.suspended = row.count;
      officersByBank.set(row.bank, entry);
    }
    const casesByBank = new Map(casesRes.rows.map((row) => [row.bank, row.count]));
    const freezesByBank = new Map(freezesRes.rows.map((row) => [row.bank, row.count]));

    return reply.send(
      banksRes.rows.map((bank) => ({
        id: bank.id,
        name: bank.name,
        status: bank.portal_status,
        officers: officersByBank.get(bank.id) ?? { pending: 0, approved: 0, suspended: 0 },
        cases: casesByBank.get(bank.id) ?? 0,
        activeFreezes: freezesByBank.get(bank.id) ?? 0,
      })),
    );
  });

  portal.get('/api/admin/failures', async (_req, reply) => {
    const [stepsRes, eventsRes, llmRes] = await Promise.all([
      db.query(
        `select s.id, s.case_id, c.city_case_id, c.run, r.run_id, s.at, s.city_at, s.kind, s.title, s.detail,
                s.result, s.bank
         from steps s
         join cases c on c.id = s.case_id
         left join runs r on r.id = c.run
         where ${FAILURE_STEP_SQL}
         order by s.at desc, s.id desc limit ${FAILURE_LIMIT}`,
      ),
      db.query(
        `select e.run, r.run_id, e.n, e.kind, e.at, e.received_at, e.processed_at, e.attempts, e.last_error
         from events e
         left join runs r on r.id = e.run
         where e.last_error is not null
         order by e.received_at desc, e.n desc limit ${FAILURE_LIMIT}`,
      ),
      db.query(
        `select l.id, l.case_id, c.city_case_id, l.purpose, l.model, l.error, l.at, l.input_tokens, l.output_tokens,
                l.cost_usd
         from llm_calls l
         left join cases c on c.id = l.case_id
         where l.ok = false
         order by l.at desc, l.id desc limit ${FAILURE_LIMIT}`,
      ),
    ]);

    const body = {
      steps: stepsRes.rows.map((row) => ({
        id: String(row.id),
        caseId: row.case_id,
        cityCaseId: row.city_case_id,
        runId: row.run,
        cityRunId: row.run_id,
        at: isoDate(row.at),
        cityAt: isoDate(row.city_at),
        kind: row.kind,
        title: row.title,
        detail: row.detail,
        result: row.result,
        bank: row.bank,
      })),
      events: eventsRes.rows.map((row) => ({
        runId: row.run,
        cityRunId: row.run_id,
        n: row.n,
        kind: row.kind,
        at: isoDate(row.at),
        receivedAt: isoDate(row.received_at),
        processedAt: isoDate(row.processed_at),
        attempts: row.attempts,
        lastError: row.last_error,
      })),
      llmCalls: llmRes.rows.map((row) => ({
        id: String(row.id),
        caseId: row.case_id,
        cityCaseId: row.city_case_id,
        purpose: row.purpose,
        model: row.model,
        error: row.error,
        at: isoDate(row.at),
        inputTokens: row.input_tokens,
        outputTokens: row.output_tokens,
        costUsd: Number(row.cost_usd),
      })),
    };
    return reply.send(redactPhones(body));
  });

  portal.get('/api/admin/live', async (_req, reply) => {
    const [runsRes, stepsRes] = await Promise.all([db.query(LIVE_RUNS_SQL), db.query(LIVE_STEPS_SQL)]);
    const body = {
      runs: runsRes.rows.map(mapLiveRun),
      latestSteps: stepsRes.rows.map(mapLiveStep),
    };
    return reply.send(redactPhones(body));
  });
}
