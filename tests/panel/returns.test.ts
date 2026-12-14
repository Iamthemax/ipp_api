import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { one, pool, rows } from '../../src/db/pool';
import { closeDatabase, resetDatabase } from '../helpers/db';
import { activeDocuments, FILES, makeApplication, makeBatch, makeCentre, makePanelUser, request, type TestPanelUser } from '../helpers/factory';
import { audits, get, post, put, sentBackBefore } from './helpers';

/*
 * Sending a form back to the candidate was taken out (the centre fills in the forms; the students do not sign in): no route,
 * no setting, no permission. A return made before is still shown, and its candidate could still correct and resubmit it.
 */

let admin: TestPanelUser;
let centre: string;
beforeEach(async () => {
  await resetDatabase();
  admin = await makePanelUser('CENTRE', { name: 'Program Auditor' });
  centre = await makeCentre({ name: 'Nashik Center' });
});
afterEach(() => vi.restoreAllMocks());
afterAll(closeDatabase);

const returnsOf = (applicationId: string) =>
  rows<{ reason: string; actor_name: string; email_status: string; resubmitted_at: Date | null }>(
    `SELECT reason, actor_name, email_status, resubmitted_at FROM application_returns WHERE application_id = $1 ORDER BY seq`,
    [applicationId],
  );
const listed = async (query: string) => ((await get(`/manage/applicants${query}`, admin.token)).body.data as { id: string }[]).map((r) => r.id);
/* As the candidate: request(…, student token). */
const asStudent = (method: 'get' | 'put' | 'post', path: string, token: string) => request(method, path, token);

describe('sending back to the candidate is gone', () => {
  it('has no route to send a form back or to switch it on, and the permission is not offered', async () => {
    const s = await makeApplication('VERIFIED_DOCS', { centre });
    for (const [method, path] of [
      ['post', `/manage/applicants/${s.student.id}/return`],
      ['get', `/manage/centres/${centre}/settings/rejection`],
      ['put', `/manage/centres/${centre}/settings/rejection`],
    ] as const) {
      const res = await request(method, path, admin.token).send(method === 'get' ? undefined : { reason: 'Not readable', enabled: true });
      expect({ path, status: res.status }).toEqual({ path, status: 404 });
    }
    expect(await returnsOf(s.applicationId)).toEqual([]);
    expect(await audits('edp.application.return')).toEqual([]);
    /* The catalogue of permissions is the Super Admin's (roles). */
    const superAdmin = await makePanelUser('ADMIN');
    const catalogue = JSON.stringify((await get('/manage/permissions', superAdmin.token)).body.data);
    expect(catalogue).toContain('approval.approve');
    expect(catalogue).not.toContain('approval.return');
    expect(catalogue).not.toMatch(/send back to the candidate/i);
  });

  it('a role that still has approval.return stored (as on live) keeps its row, which is ignored', async () => {
    const auditor = await makePanelUser({ permissions: ['students.view', 'approval.approve'] }, { centres: [centre] });
    await pool.query(`INSERT INTO role_permissions (role_id, permission) VALUES ($1, 'approval.return')`, [auditor.roleId]);
    const me = (await get('/manage/me', auditor.token)).body.data as { permissions: string[] };
    expect(me.permissions).not.toContain('approval.return');
    expect(me.permissions).toEqual(expect.arrayContaining(['students.view', 'approval.approve']));
    expect(await rows(`SELECT 1 FROM role_permissions WHERE role_id = $1 AND permission = 'approval.return'`, [auditor.roleId])).toHaveLength(1);
  });

  it('the Auditor corrects a form with Edit form and approves it, as before', async () => {
    const s = await makeApplication('VERIFIED_DOCS', { centre });
    expect((await put(`/manage/applicants/${s.student.id}/form`, admin.token, { data: { father_name: 'Suresh Testkar' } })).status).toBe(200);
    expect((await post(`/manage/applicants/${s.student.id}/approve`, admin.token, {})).status).toBe(200);
  });

  it('"Sent back to the candidate" is neither a tile nor a filter any more', async () => {
    await makeApplication('SUBMITTED', { centre });
    const filters = (await get('/manage/filters', admin.token)).body.data as { stages: { code: string }[] };
    expect(filters.stages.map((x) => x.code)).not.toContain('WITH_CANDIDATE');
    const summary = (await get('/manage/summary', admin.token)).body.data as { stages: { code: string }[] };
    expect(summary.stages.map((x) => x.code)).not.toContain('WITH_CANDIDATE');
  });

  it('a return made before is still shown (and the history keeps it), read with students.view', async () => {
    const s = await makeApplication('SUBMITTED', { centre });
    await sentBackBefore(s.student.id, admin, 'Father name is misspelt');
    const res = await get(`/manage/applicants/${s.student.id}/returns`, admin.token);
    expect(res.status).toBe(200);
    expect(Object.keys(res.body.data).sort()).toEqual(['open', 'returns']);
    expect(res.body.data.open).toMatchObject({ reason: 'Father name is misspelt', by: 'Program Auditor', email_status: 'SENT' });
    expect(res.body.data.returns).toHaveLength(1);
    const viewer = await makePanelUser({ permissions: ['students.view'] });
    expect((await get(`/manage/applicants/${s.student.id}/returns`, viewer.token)).status).toBe(200);
    const nobody = await makePanelUser({ permissions: ['dashboard.view'] });
    expect((await get(`/manage/applicants/${s.student.id}/returns`, nobody.token)).status).toBe(403);
  });
});

describe('the candidate corrects and resubmits', () => {
  it('sees the reason, saves the changes and documents, and saving resubmits the form to the Auditor', async () => {
    const s = await makeApplication('VERIFIED_DOCS', { centre });
    await sentBackBefore(s.student.id, admin, 'Father name is misspelt');

    const seen = await asStudent('get', '/application', s.student.token);
    expect(seen.body.data.returned).toMatchObject({ reason: 'Father name is misspelt' });
    expect(seen.body.data.locked_fields).toEqual(['email']);

    const saved = await asStudent('put', '/application/correction', s.student.token).send({ data: { father_name: 'Ramesh Testkarr' } });
    expect(saved.status).toBe(200);
    const edit = (await one<{ panel_user_id: string | null; actor_name: string; changes: { key: string; to: string }[] }>(
      `SELECT panel_user_id, actor_name, changes FROM application_edits WHERE application_id = $1`,
      [s.applicationId],
    ))!;
    expect(edit).toMatchObject({ panel_user_id: null, actor_name: `${s.student.first_name} ${s.student.last_name} (candidate)` });
    expect(edit.changes).toEqual([expect.objectContaining({ key: 'father_name', to: 'Ramesh Testkarr' })]);

    const code = (await activeDocuments())[0]!;
    const file = await asStudent('post', '/application/correction/documents', s.student.token).attach(code, FILES.pdf, 'new.pdf');
    expect(file.status).toBe(200);
    /* A replaced document is verified again by the Auditor. */
    expect(await one(`SELECT 1 FROM document_checks WHERE application_id = $1 AND document_code = $2`, [s.applicationId, code])).toBeNull();

    const back = await asStudent('post', '/application/resubmit', s.student.token);
    expect(back.status).toBe(200);
    expect(back.body.data.returned).toBeNull();
    expect((await returnsOf(s.applicationId))[0]!.resubmitted_at).not.toBeNull();
    expect(await audits('edp.application.resubmitted')).toHaveLength(1);
    expect(await listed('?approval=AWAITING')).toEqual([s.student.id]);
    expect((await get(`/manage/applicants/${s.student.id}`, admin.token)).body.data.can_edit).toBe(true);

    /* With the Auditor again: verify the new document, then approve as before. */
    expect((await post(`/manage/applicants/${s.student.id}/documents/${code}/verify`, admin.token, { verified: true })).status).toBe(200);
    expect((await post(`/manage/applicants/${s.student.id}/approve`, admin.token, { reason: 'Corrected' })).status).toBe(200);
    /* And nothing more for the candidate to change. */
    expect((await asStudent('post', '/application/resubmit', s.student.token)).status).toBe(409);
  });

  it('cannot change a form that was not sent back', async () => {
    const s = await makeApplication('SUBMITTED', { centre });
    const res = await asStudent('put', '/application/correction', s.student.token).send({ data: { father_name: 'Someone Else' } });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('NOT_RETURNED');
    expect((await asStudent('post', '/application/resubmit', s.student.token)).body.error.code).toBe('NOT_RETURNED');
  });

  it('checks the whole form and its required documents before resubmitting', async () => {
    const s = await makeApplication('SUBMITTED', { centre });
    await sentBackBefore(s.student.id, admin);
    const code = (await activeDocuments())[0]!;
    await pool.query(`DELETE FROM application_files WHERE application_id = $1 AND document_code = $2`, [s.applicationId, code]);
    const res = await asStudent('post', '/application/resubmit', s.student.token);
    expect(res.status).toBe(422);
    expect((res.body.error.details as { field: string }[]).map((d) => d.field)).toContain(`files.${code}`);
    expect((await returnsOf(s.applicationId))[0]!.resubmitted_at).toBeNull();
  });

});

describe('the candidate sees the final approval', () => {
  it('the status is Submitted until the final approval, then Approved', async () => {
    const batch = await makeBatch({ centre, by: admin, size: 30 });
    const submitted = await makeApplication('DIVISION', { centre, by: admin, batch });
    const seen = async (token: string) => (await request('get', '/application', token)).body.data.registration.status;
    expect(await seen(submitted.student.token)).toBe('SUBMITTED');
    await pool.query(`UPDATE applications SET approval_stage = 'APPROVED' WHERE id = $1`, [submitted.applicationId]);
    expect(await seen(submitted.student.token)).toBe('APPROVED');
    /* Still a submitted form that cannot be changed. */
    const view = (await request('get', '/application', submitted.student.token)).body.data;
    expect([view.status, view.editable]).toEqual(['SUBMITTED', false]);
    /* Counted and listed as Final Approved Students on the panel. */
    expect((await get('/manage/summary', admin.token)).body.data.approvals.APPROVED).toBe(1);
    expect(await listed('?application_stage=APPROVED')).toEqual([submitted.student.id]);
  });
});
