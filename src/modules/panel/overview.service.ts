import { one, rows } from '../../db/pool';

/* The Super Admin's overview (GET /manage/overview) without its latest activity; also its Excel and PDF (list-exports.service). */
export async function overviewFigures() {
  const [centres, users, roles, byRole, byCentre] = await Promise.all([
    one<{ total: number; active: number; inactive: number }>(
      `SELECT count(*)::int AS total, count(*) FILTER (WHERE is_active)::int AS active,
              count(*) FILTER (WHERE NOT is_active)::int AS inactive
       FROM centres WHERE deleted_at IS NULL`,
    ),
    one<{ total: number; active: number; inactive: number }>(
      `SELECT count(*)::int AS total, count(*) FILTER (WHERE is_active)::int AS active,
              count(*) FILTER (WHERE NOT is_active)::int AS inactive
       FROM panel_users WHERE deleted_at IS NULL`,
    ),
    one<{ total: number; active: number }>(
      `SELECT count(*)::int AS total, count(*) FILTER (WHERE is_active)::int AS active FROM roles WHERE deleted_at IS NULL`,
    ),
    rows<{ id: string; name: string; count: number }>(
      `SELECT r.id, r.name, count(u.id)::int AS count FROM roles r
       LEFT JOIN panel_users u ON u.role_id = r.id AND u.deleted_at IS NULL
       WHERE r.deleted_at IS NULL GROUP BY r.id ORDER BY r.is_super DESC, lower(r.name)`,
    ),
    rows<{ id: string | null; name: string | null; code: string | null; count: number }>(
      `SELECT c.id, c.name, c.code, count(*)::int AS count
       FROM student_accounts a LEFT JOIN centres c ON c.id = a.centre_id
       WHERE a.deleted_at IS NULL AND a.manage_deleted_at IS NULL
       GROUP BY c.id ORDER BY c.id IS NULL, count(*) DESC, lower(c.name)`,
    ),
  ]);
  return { centres: centres!, users: users!, roles: roles!, users_by_role: byRole, students_by_centre: byCentre };
}
