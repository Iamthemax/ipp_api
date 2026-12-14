import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { one, pool, rows } from '../../src/db/pool';
import { NOT_BY_SUPER_BATCH, RECORDS_OFF } from '../../src/modules/panel/batch-removals.service';
import { closeDatabase, resetDatabase } from '../helpers/db';
import { today } from '../../src/lib/dates';
import { makeApplication, makeBatch, makeCentre, makePanelUser, PASSWORD, type TestPanelUser } from '../helpers/factory';
import { applicationRow, audits, detailsOf, get, post, put, setStage, UNKNOWN_ID } from './helpers';

/*
 * Remove from batch and Dissolve batch (POST /manage/batches/:id/remove, /dissolve): the Centre Auditor takes students the
 * officers sent back out of a batch that has not started, or dissolves the whole batch, always with a reason; the records are
 * shown only while the Super Admin has switched them on (GET /manage/batch-removals, PUT /manage/settings/batch-removals).
 */
let superAdmin: TestPanelUser;
let auditor: TestPanelUser;
let viewer: TestPanelUser;
let centre: string;
beforeEach(async () => {
  await resetDatabase();
  superAdmin = await makePanelUser('ADMIN', { name: 'Super Admin' });
  centre = await makeCentre({ name: 'Nashik Center' });
  auditor = await makePanelUser('CENTRE', { name: 'Centre Auditor', centres: [centre] });
  viewer = await makePanelUser('VIEWER');
});
afterAll(closeDatabase);

const REASON = 'Documents to be corrected by the candidate';
const remove = (batch: string, ids: string[], reason: unknown = REASON, token = auditor.token) =>
  post(`/manage/batches/${batch}/remove`, token, { ids, reason });
const dissolve = (batch: string, reason: unknown = REASON, token = auditor.token) =>
  post(`/manage/batches/${batch}/dissolve`, token, { reason });
const batchOf = async (id: string) => (await get(`/manage/batches/${id}`, auditor.token)).body.data;
const records = () =>
  rows<{ batch_id: string; application_id: string | null; action: string; reason: string; actor_name: string }>(
    `SELECT batch_id, application_id, action, reason, actor_name FROM batch_removals ORDER BY seq`,
  );
const inBatch = (state: 'APPROVED' | 'DIVISION' | 'RETURNED', batch: string) => makeApplication(state, { centre, by: superAdmin, batch });
const showRecords = (visible: boolean, token = superAdmin.token) => put('/manage/settings/batch-removals', token, { visible });

describe('Remove from batch', () => {
  it('takes students sent back to the Auditor out of the batch; the others stay, and the batch may start with them', async () => {
    const b = await makeBatch({ centre, by: superAdmin, size: 3, name: 'Nashik Batch 1' });
    const [x, y] = [await inBatch('APPROVED', b), await inBatch('APPROVED', b)];
    const back = await inBatch('RETURNED', b);
    expect((await batchOf(b)).run.ready).toBe(false);

    const res = await remove(b, [back.student.id]);
    expect(res.status).toBe(200);
    expect(res.body.data.capacity).toEqual({ size: 3, students: 2, remaining: 1, complete: false });
    expect(res.body.data.members.map((m: { id: string }) => m.id).sort()).toEqual([x.student.id, y.student.id].sort());
    /* The 2 approved ones may start now: the size does not count at the start. */
    expect(res.body.data.run).toMatchObject({ ready: true, ready_reason: null });
    /* The student stays with the Auditor, rejection and all; only the batch is gone. */
    expect(await applicationRow(back.student.id)).toMatchObject({ batch_id: null, approval_stage: null });
    expect(await records()).toEqual([
      { batch_id: b, application_id: back.applicationId, action: 'REMOVE', reason: REASON, actor_name: 'Centre Auditor' },
    ]);
    /* The audit row has the counts and the students, never the reason. */
    expect((await audits('edp.batch.remove')).map((a) => [a.resource_id, a.details])).toEqual([
      [b, { removed: 1, applicationIds: [back.applicationId], students: 2, size: 3 }],
    ]);
    const started = await post(`/manage/batches/${b}/start`, auditor.token, {
      email: auditor.email,
      password: PASSWORD,
      start_date: today(),
      end_date: '2099-12-31',
    });
    expect(started.status).toBe(200);
  });

  it('approved again, the student waits for a batch and can go into another one (or the same one, with Add Candidates)', async () => {
    const b = await makeBatch({ centre, by: superAdmin, size: 2 });
    await inBatch('APPROVED', b);
    const back = await inBatch('RETURNED', b);
    expect((await remove(b, [back.student.id])).status).toBe(200);
    const approved = await post(`/manage/applicants/${back.student.id}/approve`, auditor.token, { reason: 'Corrected now' });
    expect(approved.status).toBe(200);
    expect(await applicationRow(back.student.id)).toMatchObject({ batch_id: null, approval_stage: 'BATCH' });
    const other = await makeBatch({ centre, by: superAdmin, size: 2, name: 'Other' });
    const added = await post(`/manage/batches/${other}/members`, auditor.token, { ids: [back.student.id] });
    expect(added.status).toBe(200);
    expect(await applicationRow(back.student.id)).toMatchObject({ batch_id: other, approval_stage: 'DIVISION' });
  });

  it('only students back with the Auditor, of this batch, before it starts, with a reason', async () => {
    const b = await makeBatch({ centre, by: superAdmin, size: 3 });
    const approved = await inBatch('APPROVED', b);
    const atOfficer = await inBatch('DIVISION', b);
    const back = await inBatch('RETURNED', b);
    const elsewhere = await inBatch('RETURNED', await makeBatch({ centre, by: superAdmin, size: 2, name: 'Elsewhere' }));
    for (const s of [approved, atOfficer]) {
      const res = await remove(b, [s.student.id, back.student.id]);
      expect([res.status, res.body.error.code, res.body.message]).toEqual([
        409,
        'NOT_WITH_AUDITOR',
        '1 student of the selected is not back with the Auditor: a student can be removed only after the officers have sent them back.',
      ]);
    }
    for (const id of [elsewhere.student.id, UNKNOWN_ID])
      expect(detailsOf(await remove(b, [back.student.id, id]))).toEqual([
        { field: 'body.ids', message: '1 student of the selected is not in this batch.' },
      ]);
    expect(detailsOf(await remove(b, [back.student.id], ' no'))).toEqual([
      { field: 'body.reason', message: 'Reason must be at least 3 characters' },
    ]);
    expect((await remove(b, [back.student.id], null)).status).toBe(422);
    expect((await remove(b, [])).status).toBe(422);
    await pool.query(`UPDATE batches SET started_at = now(), started_by = $2 WHERE id = $1`, [b, superAdmin.id]);
    const res = await remove(b, [back.student.id]);
    expect([res.status, res.body.message]).toEqual([409, 'Students can be removed only before the batch starts.']);
    /* Nothing changed by any of these. */
    expect(await records()).toEqual([]);
    expect((await applicationRow(back.student.id)).batch_id).toBe(b);
  });

  it('never by the Super Admin, nor without the permission, nor at another centre', async () => {
    const b = await makeBatch({ centre, by: superAdmin, size: 2 });
    const back = await inBatch('RETURNED', b);
    const refused = await remove(b, [back.student.id], REASON, superAdmin.token);
    expect([refused.status, refused.body.message]).toEqual([403, NOT_BY_SUPER_BATCH]);
    expect((await remove(b, [back.student.id], REASON, viewer.token)).status).toBe(403);
    const editOnly = await makePanelUser({ permissions: ['batches.view', 'batches.edit'] });
    expect((await remove(b, [back.student.id], REASON, editOnly.token)).status).toBe(403);
    const otherCentre = await makePanelUser('CENTRE', { centres: [await makeCentre({ name: 'Pune Center', district: 'PUN' })] });
    expect((await remove(b, [back.student.id], REASON, otherCentre.token)).status).toBe(404);
    expect((await remove(UNKNOWN_ID, [back.student.id])).status).toBe(404);
    expect(await records()).toEqual([]);
  });
});

describe('Dissolve batch', () => {
  it('once every student is back with the Auditor: all leave it, the batch is gone, and its name may be used again', async () => {
    const b = await makeBatch({ centre, by: superAdmin, size: 2, name: 'Whole batch rejected' });
    const [x, y] = [await inBatch('RETURNED', b), await inBatch('RETURNED', b)];
    const code = (await batchOf(b)).code;
    const res = await dissolve(b);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ id: b, code, name: 'Whole batch rejected', students: 2 });
    expect((await get(`/manage/batches/${b}`, auditor.token)).status).toBe(404);
    expect((await get('/manage/batches', auditor.token)).body.data).toEqual([]);
    for (const s of [x, y]) expect(await applicationRow(s.student.id)).toMatchObject({ batch_id: null, approval_stage: null });
    /* The row stays, marked deleted. */
    expect(await one(`SELECT (deleted_at IS NOT NULL) AS gone, updated_by FROM batches WHERE id = $1`, [b])).toEqual({
      gone: true,
      updated_by: auditor.id,
    });
    expect((await records()).map((r) => [r.application_id, r.action, r.reason]).sort()).toEqual(
      [
        [x.applicationId, 'DISSOLVE', REASON],
        [y.applicationId, 'DISSOLVE', REASON],
      ].sort(),
    );
    expect((await audits('edp.batch.dissolve')).map((a) => a.details)).toEqual([
      { code, name: 'Whole batch rejected', students: 2, applicationIds: expect.arrayContaining([x.applicationId, y.applicationId]) },
    ]);
    expect(await makeBatch({ centre, by: superAdmin, size: 2, name: 'Whole batch rejected' })).toBeTruthy();
    expect((await dissolve(b)).status).toBe(404);
  });

  it('not while a student is with an officer or final approved, nor once it has started; a batch with none left is kept as one record', async () => {
    const b = await makeBatch({ centre, by: superAdmin, size: 3 });
    const back = await inBatch('RETURNED', b);
    const atOfficer = await inBatch('DIVISION', b);
    let res = await dissolve(b);
    expect([res.status, res.body.error.code, res.body.message]).toEqual([
      409,
      'NOT_WITH_AUDITOR',
      'A batch can be dissolved only when every student in it is back with the Auditor: 1 of 2 is not.',
    ]);
    await setStage(atOfficer.student.id, 'APPROVED');
    expect((await dissolve(b)).status).toBe(409);
    expect(detailsOf(await dissolve(b, ''))).toEqual([{ field: 'body.reason', message: 'Reason must be at least 3 characters' }]);
    /* Emptied one by one, then dissolved: one record without a student. */
    const empty = await makeBatch({ centre, by: superAdmin, size: 1, name: 'Empty' });
    const only = await inBatch('RETURNED', empty);
    expect((await remove(empty, [only.student.id])).status).toBe(200);
    expect((await dissolve(empty, 'Not needed any more')).status).toBe(200);
    expect((await records()).filter((r) => r.batch_id === empty).map((r) => [r.action, r.application_id])).toEqual([
      ['REMOVE', only.applicationId],
      ['DISSOLVE', null],
    ]);
    await pool.query(`UPDATE batches SET started_at = now(), started_by = $2 WHERE id = $1`, [b, superAdmin.id]);
    res = await dissolve(b);
    expect([res.status, res.body.message]).toEqual([409, 'A batch can be dissolved only before it starts.']);
    expect((await applicationRow(back.student.id)).batch_id).toBe(b);
  });

  it('never by the Super Admin, nor without the permission', async () => {
    const b = await makeBatch({ centre, by: superAdmin, size: 2 });
    await inBatch('RETURNED', b);
    const refused = await dissolve(b, REASON, superAdmin.token);
    expect([refused.status, refused.body.message]).toEqual([403, NOT_BY_SUPER_BATCH]);
    expect((await dissolve(b, REASON, viewer.token)).status).toBe(403);
    expect((await batchOf(b)).id).toBe(b);
  });
});

describe('the records of removals, switched on and off by the Super Admin', () => {
  it('are hidden until the Super Admin shows them, kept meanwhile, and of the user’s centres only', async () => {
    const b = await makeBatch({ centre, by: superAdmin, size: 3, name: 'Nashik Batch 1' });
    await inBatch('APPROVED', b);
    const back = await inBatch('RETURNED', b);
    expect((await remove(b, [back.student.id])).status).toBe(200);

    expect((await get('/manage/settings/batch-removals', auditor.token)).body.data).toEqual({
      visible: false,
      updated_at: null,
      updated_by: null,
    });
    for (const token of [auditor.token, superAdmin.token]) {
      const res = await get('/manage/batch-removals', token);
      expect([res.status, res.body.error.code, res.body.message]).toEqual([403, 'RECORDS_OFF', RECORDS_OFF]);
    }
    /* Only the Super Admin switches them. */
    expect((await showRecords(true, auditor.token)).status).toBe(403);
    const on = await showRecords(true);
    expect(on.status).toBe(200);
    expect(on.body.data).toMatchObject({ visible: true, updated_by: 'Super Admin' });
    expect((await audits('edp.settings.batch_removals')).map((a) => a.details)).toEqual([{ visible: true }]);

    const list = await get('/manage/batch-removals', auditor.token);
    expect(list.status).toBe(200);
    expect(list.body.data).toEqual([
      {
        id: expect.any(String),
        action: 'REMOVE',
        reason: REASON,
        at: expect.any(String),
        by: 'Centre Auditor',
        batch: { id: b, code: expect.stringMatching(/^IPP-B-/), name: 'Nashik Batch 1', dissolved: false },
        centre: { id: centre, name: 'Nashik Center' },
        student: { id: back.student.id, name: expect.any(String), registration_id: expect.any(String) },
      },
    ]);
    expect(list.body.meta).toMatchObject({ page: 1, total: 1 });
    expect((await get('/manage/batch-removals?search=corrected', auditor.token)).body.data).toHaveLength(1);
    expect((await get('/manage/batch-removals?search=nothing-like-it', auditor.token)).body.data).toHaveLength(0);
    expect((await get('/manage/batch-removals', superAdmin.token)).body.data).toHaveLength(1);
    /* Another centre's auditor sees none of it; a user without the permission none at all. */
    const otherCentre = await makePanelUser('CENTRE', { centres: [await makeCentre({ name: 'Pune Center', district: 'PUN' })] });
    expect((await get('/manage/batch-removals', otherCentre.token)).body.data).toEqual([]);
    expect((await get('/manage/batch-removals', viewer.token)).status).toBe(403);

    /* Off again: hidden, and still kept. */
    expect((await showRecords(false)).body.data.visible).toBe(false);
    expect((await get('/manage/batch-removals', auditor.token)).status).toBe(403);
    expect(await records()).toHaveLength(1);
  });
});
