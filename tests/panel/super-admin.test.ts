import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Response } from 'supertest';
import { one, pool } from '../../src/db/pool';
import { NOT_BY_SUPER } from '../../src/modules/panel/common';
import { closeDatabase, resetDatabase } from '../helpers/db';
import { activeDocuments, districtId, FILES, makeApplication, makeBatch, makeCentre, makePanelUser, request, type TestPanelUser } from '../helpers/factory';
import { get, post, put } from './helpers';

/*
 * The Super Admin oversees the students' forms: they see every form and its documents, but never fill in, edit or approve one,
 * nor upload, replace, remove or verify its documents, nor decide on it as an officer. Each is refused (403) and leaves nothing
 * behind; the centre's Auditor and the officers still do it.
 */

let superAdmin: TestPanelUser;
let auditor: TestPanelUser;
let divisionOfficer: TestPanelUser;
let centre: string;
let doc: string;

beforeAll(async () => {
  await resetDatabase();
  centre = await makeCentre();
  superAdmin = await makePanelUser('ADMIN', { name: 'Super' });
  auditor = await makePanelUser('CENTRE', { name: 'Centre Auditor' });
  divisionOfficer = await makePanelUser({ permissions: ['officer.view', 'officer.division'] }, { name: 'DO One' });
  await pool.query(`INSERT INTO panel_user_districts (user_id, district_id) VALUES ($1, $2)`, [divisionOfficer.id, await districtId()]);
  [doc] = await activeDocuments();
});
afterAll(closeDatabase);

/* Everything a refused write could have changed: the form, its files and checks, its history and the audit log. */
const traces = (applicationId: string) =>
  one(
    `SELECT (SELECT row_to_json(a)::text FROM applications a WHERE a.id = $1) AS form,
            (SELECT coalesce(json_agg(f ORDER BY f.document_code)::text, '') FROM application_files f WHERE f.application_id = $1) AS files,
            (SELECT count(*)::int FROM approval_events) AS events,
            (SELECT count(*)::int FROM audit_logs) AS audits`,
    [applicationId],
  );
const refusedAll = (answers: Response[]) =>
  expect(answers.map((r) => [r.status, r.body.message])).toEqual(answers.map(() => [403, NOT_BY_SUPER]));

describe('the Super Admin and the students’ forms', () => {
  it('cannot edit, replace or verify the documents of, or approve a submitted form; nothing is stored; they still see it', async () => {
    const a = await makeApplication('VERIFIED_DOCS', { centre, by: auditor });
    const id = a.student.id;
    const before = await traces(a.applicationId);
    refusedAll([
      await put(`/manage/applicants/${id}/form`, superAdmin.token, { data: { landmark: 'Near the school' } }),
      await request('post', `/manage/applicants/${id}/documents`, superAdmin.token).attach(doc, FILES.pdf, 'new.pdf'),
      await post(`/manage/applicants/${id}/documents/${doc}/verify`, superAdmin.token, { verified: false }),
      await post(`/manage/applicants/${id}/approve`, superAdmin.token, {}),
      await post('/manage/applicants/approve-selected', superAdmin.token, { ids: [id] }),
    ]);
    expect(await traces(a.applicationId)).toEqual(before);

    expect((await get(`/manage/applicants/${id}`, superAdmin.token)).status).toBe(200);
    /* The centre's Auditor still approves it. */
    expect((await post(`/manage/applicants/${id}/approve`, auditor.token, {})).status).toBe(200);
  });

  it('cannot fill in, upload to, remove from or submit a student’s draft', async () => {
    const d = await makeApplication('BASIC_DONE', { centre, by: auditor });
    const id = d.student.id;
    const before = await traces(d.applicationId);
    refusedAll([
      await put(`/manage/applicants/${id}/draft/steps/1`, superAdmin.token, { complete: false, data: {} }),
      await request('post', `/manage/applicants/${id}/draft/documents`, superAdmin.token).attach(doc, FILES.pdf, 'draft.pdf'),
      await request('delete', `/manage/applicants/${id}/draft/documents/${doc}`, superAdmin.token),
      await post(`/manage/applicants/${id}/draft/submit`, superAdmin.token, { declaration_accepted: true }),
    ]);
    expect(await traces(d.applicationId)).toEqual(before);
  });

  it('sees the officers’ forms but decides none of them: no approval, rejection or batch approval', async () => {
    const batch = await makeBatch({ centre, by: auditor });
    const { applicationId } = await makeApplication('DIVISION', { centre, by: auditor, batch });
    const before = await traces(applicationId);

    const seen = await get('/manage/officer/applications?view=ALL', superAdmin.token);
    expect(seen.body.data).toEqual([expect.objectContaining({ id: applicationId, stage: 'DIVISION', canDecide: false })]);
    expect((await get('/manage/officer/applications?view=TO_DECIDE', superAdmin.token)).body.data).toEqual([]);

    refusedAll([
      await post(`/manage/officer/applications/${applicationId}/approve`, superAdmin.token, {}),
      await post(`/manage/officer/applications/${applicationId}/reject`, superAdmin.token, { reason: 'The documents are not clear' }),
      await post('/manage/officer/approve', superAdmin.token, { ids: [applicationId] }),
      await post(`/manage/officer/batches/${batch}/approve`, superAdmin.token, {}),
    ]);
    expect(await traces(applicationId)).toEqual(before);

    /* The Divisional Officer of the district still decides it. */
    expect((await post(`/manage/officer/applications/${applicationId}/approve`, divisionOfficer.token, {})).status).toBe(200);
  });
});
