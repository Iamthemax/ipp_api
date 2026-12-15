import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { pool, rows } from '../../src/db/pool';
import { URL_NEEDED, URL_TEXT } from '../../src/modules/panel/apply-now.schemas';
import { PERMISSIONS } from '../../src/program/permissions';
import { closeDatabase, resetDatabase } from '../helpers/db';
import { makePanelUser, request, type TestPanelUser } from '../helpers/factory';
import { audits, detailsOf, get, put } from './helpers';

/*
 * The website's Apply Now button (GET / PUT /manage/settings/apply-now, Super Admin): on or off and the form it goes to,
 * kept in settings.apply_now; the website reads it from GET /landing, with the address only while the button is on.
 */
let superAdmin: TestPanelUser;
let everyPermission: TestPanelUser;
beforeEach(async () => {
  await resetDatabase();
  superAdmin = await makePanelUser('ADMIN', { name: 'Super Admin' });
  everyPermission = await makePanelUser({ permissions: [...PERMISSIONS] });
});
afterAll(closeDatabase);

const PATH = '/manage/settings/apply-now';
const FORM = 'https://docs.google.com/forms/d/e/1FAIpQLSf-Example/viewform';
const SHORT = 'https://forms.gle/AbC123xyz';
const save = (body: object, token = superAdmin.token) => put(PATH, token, body);
const state = async () => (await get(PATH, superAdmin.token)).body.data;
const website = async () => (await request('get', '/landing')).body.data.apply_now;
const stored = () => rows<{ value: unknown }>(`SELECT value FROM settings WHERE key = 'apply_now'`);

describe('the Apply Now button', () => {
  it('is off until the Super Admin switches it on, and the website shows the address saved last', async () => {
    expect(await state()).toEqual({ enabled: false, url: null, updated_at: null, updated_by: null });
    expect(await website()).toEqual({ enabled: false, url: null });

    const on = await save({ enabled: true, url: `  ${FORM}  ` });
    expect(on.status).toBe(200);
    expect(on.body.message).toBe('The Apply Now button is shown on the website');
    expect(on.body.data).toMatchObject({ enabled: true, url: FORM, updated_by: 'Super Admin' });
    expect(on.body.data.updated_at).toEqual(expect.any(String));
    expect(await website()).toEqual({ enabled: true, url: FORM });

    /* A new address: one row, replaced; the website goes to the new one. */
    expect((await save({ enabled: true, url: SHORT })).status).toBe(200);
    expect(await stored()).toEqual([{ value: { enabled: true, url: SHORT } }]);
    expect(await website()).toEqual({ enabled: true, url: SHORT });

    /* Off: the address is kept for later, but the website gets none. */
    const off = await save({ enabled: false, url: SHORT });
    expect(off.body.message).toBe('The Apply Now button is hidden');
    expect(off.body.data).toMatchObject({ enabled: false, url: SHORT });
    expect(await website()).toEqual({ enabled: false, url: null });

    /* Every save is audited with what was saved. */
    const trail = await audits('edp.settings.apply_now');
    expect(trail.map((a) => [a.resource, a.resource_id, a.actor_id, a.details])).toEqual([
      ['setting', 'apply_now', superAdmin.id, { enabled: true, url: FORM }],
      ['setting', 'apply_now', superAdmin.id, { enabled: true, url: SHORT }],
      ['setting', 'apply_now', superAdmin.id, { enabled: false, url: SHORT }],
    ]);
  });

  it('may be switched off with no address', async () => {
    const res = await save({ enabled: false, url: '' });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ enabled: false, url: null });
    expect(await stored()).toEqual([{ value: { enabled: false, url: null } }]);
    expect((await save({ enabled: false })).status).toBe(200);
  });

  it('goes to a Google Form or any other https:// page', async () => {
    for (const url of [FORM, SHORT, 'https://www.example.org/apply?batch=2027&lang=mr#form']) {
      expect((await save({ enabled: true, url })).body.data.url).toBe(url);
      expect(await website()).toEqual({ enabled: true, url });
    }
  });

  it('refuses an address that is missing or not a full https:// one, and saves nothing', async () => {
    const refused: [object, string][] = [
      [{ enabled: true }, URL_NEEDED],
      [{ enabled: true, url: '   ' }, URL_NEEDED],
      [{ enabled: true, url: 'http://forms.gle/AbC123xyz' }, URL_TEXT],
      [{ enabled: true, url: 'forms.gle/AbC123xyz' }, URL_TEXT],
      [{ enabled: true, url: 'javascript:alert(1)' }, URL_TEXT],
      [{ enabled: true, url: 'data:text/html,<script>alert(1)</script>' }, URL_TEXT],
      [{ enabled: true, url: 'https://user:secret@forms.gle/AbC123xyz' }, URL_TEXT],
      [{ enabled: true, url: 'https://forms.gle/Ab C123' }, URL_TEXT],
      [{ enabled: true, url: 'https://localhost/form' }, URL_TEXT],
      [{ enabled: false, url: 'ftp://example.org/form' }, URL_TEXT],
      [{ enabled: true, url: `https://forms.gle/${'a'.repeat(2000)}` }, 'The address must be at most 2000 characters'],
    ];
    for (const [body, message] of refused) {
      const res = await save(body);
      expect([res.status, detailsOf(res)]).toEqual([422, [{ field: 'body.url', message }]]);
    }
    expect((await save({ url: SHORT })).status).toBe(422);
    expect((await save({ enabled: 'yes', url: SHORT })).status).toBe(422);
    expect(detailsOf(await save({ enabled: true, url: SHORT, label: 'Apply' }))).toEqual([
      { field: 'body.label', message: 'Unknown field' },
    ]);
    expect(await stored()).toEqual([]);
    expect(await audits('edp.settings.apply_now')).toEqual([]);
  });

  it('is the Super Admin’s only, even for a user with every permission', async () => {
    expect((await get(PATH, everyPermission.token)).status).toBe(403);
    expect((await save({ enabled: true, url: SHORT }, everyPermission.token)).status).toBe(403);
    expect(await stored()).toEqual([]);
    expect(await website()).toEqual({ enabled: false, url: null });
  });

  it('reads a stored value that is not right (edited by hand) as off', async () => {
    for (const value of [
      { enabled: true, url: 'javascript:alert(1)' },
      { enabled: true },
      { enabled: 'true', url: SHORT },
      'on',
    ]) {
      await pool.query(
        `INSERT INTO settings (key, value) VALUES ('apply_now', $1) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
        [JSON.stringify(value)],
      );
      expect(await website()).toEqual({ enabled: false, url: null });
      expect((await state()).enabled).toBe(false);
    }
  });
});
