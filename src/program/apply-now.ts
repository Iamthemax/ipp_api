import { one, pool, type Db } from '../db/pool';
import { hasControlChars } from '../lib/text';

/*
 * The website's "Apply Now" button (settings.apply_now: { enabled, url }; no row = off, as before it existed). The Super
 * Admin switches it on or off and sets where it goes (Manage → Settings, PUT /manage/settings/apply-now); the website (the
 * portal's public/landing.html) reads it from GET /landing and shows the button only while it is on, going to the address
 * saved last. The address is kept when the button is switched off, so switching it on again needs no retyping.
 */
export const APPLY_NOW_KEY = 'apply_now';
export const APPLY_NOW_MAX = 2000;

export interface ApplyNow {
  enabled: boolean;
  url: string | null;
}

/*
 * An address the button may go to: a full https:// address (a Google Form, docs.google.com/forms/… or forms.gle/…, or any
 * other https page), with a host name that has a dot, no user name or password in it and no spaces.
 */
export const isApplyAddress = (v: string): boolean => {
  if (!v || /\s/.test(v) || hasControlChars(v)) return false;
  try {
    const u = new URL(v);
    return u.protocol === 'https:' && u.hostname.includes('.') && !u.hostname.endsWith('.') && !u.username && !u.password;
  } catch {
    return false;
  }
};

/* What is stored, read with care: an address that is not a right one reads as none, and without one the button is off. */
const valueOf = (stored: unknown): ApplyNow => {
  const o = stored && typeof stored === 'object' ? (stored as Record<string, unknown>) : {};
  const url = typeof o.url === 'string' && isApplyAddress(o.url) ? o.url : null;
  return { enabled: o.enabled === true && url !== null, url };
};

/* The setting as the Super Admin's Settings show it: on or off, the address kept, and who changed it last. */
export async function applyNowState(db: Db = pool) {
  const row = await one<{ value: unknown; updated_at: Date; name: string | null }>(
    `SELECT s.value, s.updated_at, u.name FROM settings s LEFT JOIN panel_users u ON u.id = s.updated_by WHERE s.key = $1`,
    [APPLY_NOW_KEY],
    db,
  );
  return { ...valueOf(row?.value), updated_at: row?.updated_at ?? null, updated_by: row?.name ?? null };
}

/* What the website gets: on with its address, or off with none (an address kept while it is off is not shown). */
export async function publicApplyNow(db: Db = pool): Promise<ApplyNow> {
  const row = await one<{ value: unknown }>(`SELECT value FROM settings WHERE key = $1`, [APPLY_NOW_KEY], db);
  const { enabled, url } = valueOf(row?.value);
  return enabled ? { enabled, url } : { enabled: false, url: null };
}
