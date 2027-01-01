import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { removeCorrection, saveCorrection } from '../platform/repo/corrections.ts';
import { redactPhones, roleInCase, textFilter, type Caller, type CaseBankRow, type Viewer } from './access.ts';
import { currentUser, viewerOf } from './auth.ts';
import { loadCaseBanks, mapCorrection } from './cases.ts';
import { firstIssue, isUuid } from './util.ts';

const verdictSchema = z.enum(['FREEZE', 'WATCH', 'LEAVE'], 'Choose FREEZE, WATCH or LEAVE');

const correctionSchema = z.object({
  account_id: z.string().trim().min(1, 'Account is required').max(100, 'Account is too long'),
  should_be: verdictSchema,
  reason: z.string().trim().min(1, 'A reason is required').max(500, 'The reason is too long'),
});

/** What the case engine saves with an ASSESS step. */
const decisionSchema = z.object({
  bank: z.string(),
  data: z.object({
    verdict: verdictSchema,
    account_type: z.string(),
    signals: z.array(z.object({ name: z.string(), weight: z.number() })),
    // Present when an earlier correction already changed this verdict.
    correction: z.object({ decided: verdictSchema }).nullish(),
  }),
});

type Decision = z.infer<typeof decisionSchema>;

/** The newest decision about an account, or null when there is none that this viewer may correct. */
async function newestDecision(db: pg.Pool, caseId: string, accountId: string, viewer: Viewer): Promise<Decision | null> {
  const { rows } = await db.query(
    `select bank, data from steps
     where case_id = $1 and kind = 'ASSESS' and data->>'account_id' = $2 and ($3::boolean or bank = $4)
     order by id desc limit 1`,
    [caseId, accountId, viewer.role === 'ADMIN', viewer.bank],
  );
  const parsed = decisionSchema.safeParse(rows[0]);
  return parsed.success ? parsed.data : null;
}

/** That bank's officers read the reason, here and in later cases, and an admin may know more than they may. */
function readableAt(bank: string, caseBanks: CaseBankRow[], caller: Caller, reason: string): string {
  const reader: Viewer = { role: 'OFFICER', bank, name: '' };
  return textFilter(reader, roleInCase(caseBanks, reader) ?? 'HOLDER', caller)(reason);
}

export async function registerCorrections(portal: FastifyInstance, db: pg.Pool): Promise<void> {
  portal.post('/api/cases/:id/corrections', async (req, reply) => {
    const user = currentUser(req);
    const viewer = viewerOf(user);
    const id = (req.params as { id?: string }).id;
    if (!isUuid(id)) return reply.code(404).send({ error: 'Case not found.' });
    const parsed = correctionSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: firstIssue(parsed.error) });
    const { account_id, should_be, reason } = parsed.data;

    const { rows } = await db.query<{ customer_id: string | null; customer_name: string | null }>(
      'select customer_id, customer_name from cases where id = $1',
      [id],
    );
    const caseBanks = (await loadCaseBanks(db, [id])).get(id) ?? [];
    if (!rows[0] || !roleInCase(caseBanks, viewer)) return reply.code(404).send({ error: 'Case not found.' });

    const decision = await newestDecision(db, id, account_id, viewer);
    if (!decision) return reply.code(409).send({ error: 'There is no decision about this account that you can correct.' });
    const { verdict, account_type, signals, correction } = decision.data;
    if (should_be === verdict) return reply.code(400).send({ error: `The decision already is ${verdict}.` });

    const caller = { customerId: rows[0].customer_id, customerName: rows[0].customer_name };
    const saved = await saveCorrection(db, {
      case_id: id,
      bank: decision.bank,
      account_id,
      account_type,
      // Later cases compare this with what the system says on its own, so a corrected verdict would never match.
      decided: correction?.decided ?? verdict,
      should_be,
      signals,
      reason: readableAt(decision.bank, caseBanks, caller, reason),
      created_by: user.id,
    });
    return reply.code(201).send(redactPhones(mapCorrection({ ...saved, created_by_name: user.name })));
  });

  portal.delete('/api/corrections/:id', async (req, reply) => {
    const user = currentUser(req);
    const id = (req.params as { id?: string }).id;
    const removed = isUuid(id) && (await removeCorrection(db, id, { admin: user.role === 'ADMIN', bank: user.bank }));
    if (!removed) return reply.code(404).send({ error: 'Correction not found.' });
    return reply.send({ ok: true });
  });
}
