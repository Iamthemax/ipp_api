/*
 * Makes a Super Admin, or gives an existing panel user a new password and the Super Admin role (their sessions end):
 *   PANEL_PASSWORD=… npm run panel:admin -- <email> "<name>"
 * It changes only that one panel user (and writes one audit row), in the database of .env: check DB_NAME first.
 */
import { pool, transaction } from '../src/db/pool';
import { env } from '../src/config/env';
import { hashPassword } from '../src/lib/passwords';
import { email, password } from '../src/lib/text';
import { freeUsername, superRoleId } from '../src/program/panel-users';
import { audit } from '../src/services/audit';

async function main(): Promise<void> {
  const [address, name = 'Super Admin'] = process.argv.slice(2);
  const login = email.parse(address ?? '');
  const hash = await hashPassword(password.parse(process.env.PANEL_PASSWORD ?? ''));
  console.log(`Database: ${env.DB_NAME} on ${env.DB_HOST}`);
  await transaction(async (db) => {
    const roleId = await superRoleId(db);
    const { rows: found } = await db.query<{ id: string; username: string; role: string | null }>(
      `SELECT u.id, u.username, r.name AS role
         FROM panel_users u LEFT JOIN roles r ON r.id = u.role_id
        WHERE u.email = $1 AND u.deleted_at IS NULL
          FOR UPDATE OF u`,
      [login],
    );
    const existing = found[0];
    if (existing) {
      await db.query(
        `UPDATE panel_users
            SET password_hash = $2, password_changed_at = now(), role_id = $3, all_centres = true, is_active = true,
                failed_logins = 0, failed_window_start = NULL, updated_at = now()
          WHERE id = $1`,
        [existing.id, hash, roleId],
      );
      await audit.inTx(db, null, {
        action: 'edp.user.password',
        resource: 'panel_user',
        resourceId: existing.id,
        actor: { kind: 'SYSTEM', id: null },
        details: { by: 'panel:admin', role: { from: existing.role, to: 'Super Admin' } },
      });
      console.log(`Password changed for ${login} (username ${existing.username}); role ${existing.role ?? '-'} -> Super Admin.`);
      return;
    }
    const username = await freeUsername(db, login);
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO panel_users (name, username, email, password_hash, role_id, all_centres)
       VALUES ($1, $2, $3, $4, $5, true) RETURNING id`,
      [name, username, login, hash, roleId],
    );
    await audit.inTx(db, null, {
      action: 'edp.user.create',
      resource: 'panel_user',
      resourceId: rows[0]!.id,
      actor: { kind: 'SYSTEM', id: null },
      details: { by: 'panel:admin', role: 'Super Admin' },
    });
    console.log(`Super Admin created: ${login} (username ${username}).`);
  });
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
