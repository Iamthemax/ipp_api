import type { Request } from 'express';
import { transaction } from '../../db/pool';
import type { PanelUser } from '../../http/auth';
import { APPLY_NOW_KEY, applyNowState } from '../../program/apply-now';
import { audit } from '../../services/audit';
import type { ApplyNowBody } from './apply-now.schemas';
import { actor } from './common';

/*
 * Saves the website's Apply Now button (Super Admin): settings.apply_now = { enabled, url } (one row, replaced on every
 * save; an empty address = null), with an audit row of what was saved. The website shows the change on its next load (GET
 * /landing may be cached for a minute).
 */
export async function setApplyNow(req: Request, user: PanelUser, body: ApplyNowBody) {
  const value = { enabled: body.enabled, url: body.url || null };
  await transaction(async (db) => {
    await db.query(
      `INSERT INTO settings (key, value, updated_at, updated_by) VALUES ($1, $2, now(), $3)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = now(), updated_by = excluded.updated_by`,
      [APPLY_NOW_KEY, JSON.stringify(value), user.id],
    );
    await audit.inTx(db, req, {
      action: 'edp.settings.apply_now',
      resource: 'setting',
      resourceId: APPLY_NOW_KEY,
      actor: actor(user),
      details: value,
    });
  });
  return applyNowState();
}
