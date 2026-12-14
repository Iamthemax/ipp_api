import { z } from 'zod';
import { pool, rows } from '../../db/pool';
import type { PanelUser } from '../../http/auth';
import { listQuery, offset, pageMeta } from '../../lib/paging';
import { uuid } from '../../lib/text';
import type { NotificationKind } from '../../program/chain';
import { centreSql } from '../../program/scope';
import { isOfficer } from './officer.access';

/*
 * The bell of the panel (final_approved.view): a centre's users are told of the officers' decisions on the forms of their
 * batches (program/chain.ts notify): the final approval (from the last officer level that is on, or by a chain switch), an
 * approval that sends forms on to the next level, and a rejection that sends them back. Officers and the Super Admin see only
 * the final approvals. Read or not per user.
 */
export const notificationsQuery = listQuery(['updatedAt'] as const);
export const readBody = z
  .object({ ids: z.array(uuid('Notification').transform((v) => v.toLowerCase())).max(500).optional() })
  .strict();

/* How the deciding role is named in a notification. */
const NAMED: Record<string, string> = { 'Head Officer': 'Head Office', 'Super Admin': 'Super Admin' };

/*
 * FROM and WHERE of the user's notifications (their centres; `r` = their read mark). Officers and the Super Admin are told
 * only of final approvals: the list, the unread count and "mark read" all go by this.
 */
function scope(user: PanelUser, params: unknown[]): string {
  params.push(user.id);
  const kinds = isOfficer(user) ? ` AND n.kind = 'FINAL_APPROVED'` : '';
  return `FROM panel_notifications n
    LEFT JOIN batches b ON b.id = n.batch_id
    LEFT JOIN panel_notification_reads r ON r.notification_id = n.id AND r.user_id = $${params.length}::uuid
    WHERE (b.id IS NULL OR b.deleted_at IS NULL)${kinds}${centreSql(user.centres, 'n.centre_id', params)}`;
}

/* The title and the text of a notification. */
function wording(kind: NotificationKind, count: number, byRole: string | null, code: string | null, batchName: string | null) {
  const by = NAMED[byRole ?? ''] ?? byRole ?? 'the officers';
  const forms = `${count} form${count === 1 ? '' : 's'} of batch ${batchName ?? ''} ${count === 1 ? 'was' : 'were'}`;
  const of = code ? ` — ${code}` : '';
  const [title, body] =
    kind === 'OFFICER_APPROVED'
      ? [`Approved by ${by}${of}`, `${forms} approved by ${by} and sent on for the next approval.`]
      : kind === 'OFFICER_REJECTED'
        ? [`Rejected by ${by}${of}`, `${forms} rejected by ${by} and sent back.`]
        : [`Final approval received${of}`, `${forms} finally approved by ${by}.`];
  return { title, body: body.replace(/\s+/g, ' ') };
}

const unreadOf = async (user: PanelUser): Promise<{ total: number; unread: number }> => {
  const params: unknown[] = [];
  const [counts] = await rows<{ total: number; unread: number }>(
    `SELECT count(*)::int AS total, count(*) FILTER (WHERE r.user_id IS NULL)::int AS unread ${scope(user, params)}`,
    params,
  );
  return counts;
};

export async function notifications(user: PanelUser, q: z.infer<typeof notificationsQuery>) {
  const counts = await unreadOf(user);
  const params: unknown[] = [];
  const found = await rows<{
    id: string;
    kind: NotificationKind;
    count: number;
    by_role: string | null;
    batch_id: string | null;
    batch_code: string | null;
    batch_name: string | null;
    updated_at: Date;
    read: boolean;
  }>(
    `SELECT n.id, n.kind, n.count, n.by_role, b.id AS batch_id, b.code AS batch_code, b.name AS batch_name, n.updated_at,
            r.user_id IS NOT NULL AS read
       ${scope(user, params)} ORDER BY n.updated_at DESC, n.id DESC LIMIT ${q.limit} OFFSET ${offset(q)}`,
    params,
  );
  const items = found.map((n) => ({
    id: n.id,
    kind: n.kind,
    ...wording(n.kind, n.count, n.by_role, n.batch_code, n.batch_name),
    batch: n.batch_id ? { id: n.batch_id, code: n.batch_code, name: n.batch_name } : null,
    createdAt: n.updated_at.toISOString(),
    read: n.read,
  }));
  return { items, meta: { ...pageMeta(q, counts.total), unread: counts.unread } };
}

/* Marks the given notifications (or all of the user's) read; answers how many are unread now. */
export async function markRead(user: PanelUser, ids: string[] | null): Promise<{ unread: number }> {
  const params: unknown[] = [];
  const from = scope(user, params);
  const only = ids ? ` AND n.id = ANY($${params.push(ids)}::uuid[])` : '';
  const me = `$${params.push(user.id)}::uuid`;
  await pool.query(
    `INSERT INTO panel_notification_reads (notification_id, user_id)
     SELECT n.id, ${me} ${from}${only} AND r.user_id IS NULL ON CONFLICT DO NOTHING`,
    params,
  );
  return { unread: (await unreadOf(user)).unread };
}
