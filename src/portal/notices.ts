import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { currentUser, officerBank } from './auth.ts';
import { firstIssue, isUuid, isoDate } from './util.ts';

const noticeSchema = z.object({
  title: z.string().trim().min(1, 'Title is required').max(200, 'Title is too long'),
  body: z.string().trim().min(1, 'Body is required').max(5000, 'Body is too long'),
});

type NoticeRow = {
  id: string;
  bank: string;
  title: string;
  body: string;
  updated_by: string | null;
  updated_by_name: string | null;
  updated_at: Date;
};

function mapNotice(row: NoticeRow) {
  return {
    id: row.id,
    bank: row.bank,
    title: row.title,
    body: row.body,
    updatedBy: row.updated_by,
    updatedByName: row.updated_by_name,
    updatedAt: isoDate(row.updated_at),
  };
}

export async function registerNotices(portal: FastifyInstance, db: pg.Pool): Promise<void> {
  portal.get('/api/notices', async (req, reply) => {
    const bank = officerBank(currentUser(req), reply);
    if (!bank) return reply;

    const { rows } = await db.query<NoticeRow>(
      `select n.id, n.bank, n.title, n.body, n.updated_by, u.name as updated_by_name, n.updated_at
       from notices n
       left join users u on u.id = n.updated_by
       where n.bank = $1
       order by n.updated_at desc`,
      [bank],
    );
    return reply.send(rows.map(mapNotice));
  });

  portal.post('/api/notices', async (req, reply) => {
    const user = currentUser(req);
    const bank = officerBank(user, reply);
    if (!bank) return reply;

    const parsed = noticeSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: firstIssue(parsed.error) });

    const { rows } = await db.query<NoticeRow>(
      `insert into notices (bank, title, body, updated_by)
       values ($1, $2, $3, $4)
       returning id, bank, title, body, updated_by, updated_at`,
      [bank, parsed.data.title, parsed.data.body, user.id],
    );
    const note: NoticeRow = { ...rows[0], updated_by_name: user.name };
    return reply.code(201).send(mapNotice(note));
  });

  portal.put('/api/notices/:id', async (req, reply) => {
    const user = currentUser(req);
    const bank = officerBank(user, reply);
    if (!bank) return reply;

    const id = (req.params as { id?: string }).id;
    if (!isUuid(id)) return reply.code(404).send({ error: 'Notice not found.' });
    const parsed = noticeSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: firstIssue(parsed.error) });

    const { rows } = await db.query<NoticeRow>(
      `update notices
       set title = $1, body = $2, updated_by = $3, updated_at = now()
       where id = $4 and bank = $5
       returning id, bank, title, body, updated_by, updated_at`,
      [parsed.data.title, parsed.data.body, user.id, id, bank],
    );
    if (rows.length === 0) return reply.code(404).send({ error: 'Notice not found.' });
    const note: NoticeRow = { ...rows[0], updated_by_name: user.name };
    return reply.send(mapNotice(note));
  });

  portal.delete('/api/notices/:id', async (req, reply) => {
    const bank = officerBank(currentUser(req), reply);
    if (!bank) return reply;

    const id = (req.params as { id?: string }).id;
    if (!isUuid(id)) return reply.code(404).send({ error: 'Notice not found.' });

    const result = await db.query('delete from notices where id = $1 and bank = $2 returning id', [id, bank]);
    if (result.rows.length === 0) return reply.code(404).send({ error: 'Notice not found.' });
    return reply.send({ ok: true });
  });
}
