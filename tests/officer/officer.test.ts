import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { one, pool, rows } from '../../src/db/pool';
import { closeDatabase, resetDatabase } from '../helpers/db';
import { districtId, makeApplication, makeBatch, makeCentre, makePanelUser, type TestPanelUser } from '../helpers/factory';
import { get, patch, post, put } from '../panel/helpers';
import { CHAIN_EMPTY } from '../../src/modules/officer/officer.service';
import { NOT_BY_SUPER } from '../../src/modules/panel/common';
import { DISABILITY_ABOVE_40 } from '../../src/program/constants';

/* The officers' approval chain in IPP (docs/OFFICER_APPROVALS.md), with Sarthi's rules. */
let admin: TestPanelUser;
let centre: string;
let batch: string;
let divisionOfficer: TestPanelUser;
let coep: TestPanelUser;
let headOfficer: TestPanelUser;
let auditor: TestPanelUser;

beforeEach(async () => {
  await resetDatabase();
  admin = await makePanelUser('ADMIN', { name: 'Super' });
  centre = await makeCentre();
  batch = await makeBatch({ centre, by: admin });
  divisionOfficer = await makePanelUser({ permissions: ['officer.view', 'officer.division'] }, { name: 'DO One' });
  coep = await makePanelUser({ permissions: ['officer.view', 'officer.coep'] }, { name: 'COEP One' });
  headOfficer = await makePanelUser({ permissions: ['officer.view', 'officer.head_office'] }, { name: 'HO One' });
  auditor = await makePanelUser({ permissions: ['batches.view', 'final_approved.view'] }, { name: 'Centre Auditor', centres: [centre] });
  await pool.query(`INSERT INTO panel_user_districts (user_id, district_id) VALUES ($1, $2)`, [divisionOfficer.id, await districtId()]);
});
afterAll(closeDatabase);

const inBatch = async () => (await makeApplication('DIVISION', { centre, by: admin, batch })).applicationId;
const stageOf = async (id: string) => (await one<{ s: string | null }>(`SELECT approval_stage AS s FROM applications WHERE id = $1`, [id]))!.s;
const BASE = '/manage/officer';

describe('who sees what', () => {
  it('the Divisional Officer of the district decides; COEP does not see it yet', async () => {
    const id = await inBatch();
    const mine = await get(`${BASE}/applications?view=TO_DECIDE`, divisionOfficer.token);
    expect(mine.status).toBe(200);
    expect(mine.body.data.map((a: { id: string }) => a.id)).toEqual([id]);
    expect(mine.body.data[0]).toMatchObject({ stage: 'DIVISION', canDecide: true, lastEvent: { event: 'RECEIVED' } });
    const theirs = await get(`${BASE}/applications?view=ALL`, coep.token);
    expect(theirs.body.data).toEqual([]);
    expect((await get(`${BASE}/applications/${id}`, coep.token)).status).toBe(404);
  });

  it("an application's page: the mobile number, the e-mail and the Aadhaar number in full", async () => {
    const made = await makeApplication('DIVISION', { centre, by: admin, batch });
    const res = await get(`${BASE}/applications/${made.applicationId}`, divisionOfficer.token);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ mobile: made.student.mobile, email: made.student.email, aadhaar: made.aadhaar });
    const field = res.body.data.fields.find((f: { key: string }) => f.key === 'aadhaar_number');
    expect(field.text).toBe(made.aadhaar);
    expect(JSON.stringify(res.body.data)).not.toContain(`XXXX-XXXX-${made.aadhaar.slice(-4)}`);
  });

  it('a Divisional Officer of another district sees nothing', async () => {
    await inBatch();
    const other = await makePanelUser({ permissions: ['officer.view', 'officer.division'] });
    expect((await get(`${BASE}/applications?view=ALL`, other.token)).body.data).toEqual([]);
  });

  it('the centre filter lists every active centre, also one without a batch yet', async () => {
    const fresh = await makeCentre({ name: 'Aaa New Centre', code: 'NEW-01' });
    await makeCentre({ name: 'Off Centre', code: 'OFF-01', active: false });
    for (const officer of [divisionOfficer, coep, headOfficer]) {
      const res = await get(`${BASE}/centres`, officer.token);
      expect(res.status).toBe(200);
      const codes = res.body.data.map((c: { code: string }) => c.code);
      expect(codes[0]).toBe('NEW-01');
      expect(codes).toContain((await one<{ code: string }>(`SELECT code FROM centres WHERE id = $1`, [centre]))!.code);
      expect(codes).not.toContain('OFF-01');
    }
    expect(fresh).toBeTruthy();
  });

  it('a user without an officer permission is refused', async () => {
    expect((await get(`${BASE}/summary`, auditor.token)).status).toBe(403);
    expect((await get(`${BASE}/genders`, auditor.token)).status).toBe(403);
  });

  it('the Gender filter: its choices (a switched-off one too), and the applications of that gender in the form', async () => {
    const optionId = async (code: string) =>
      (await one<{ id: string }>(`SELECT id FROM program_options WHERE kind = 'GENDER' AND code = $1`, [code]))!.id;
    await pool.query(`UPDATE program_options SET is_active = false WHERE kind = 'GENDER' AND code = 'Transgender'`);
    const choices = await get(`${BASE}/genders`, coep.token);
    expect(choices.status).toBe(200);
    expect(choices.body.data).toEqual([
      { id: await optionId('Male'), name: 'Male' },
      { id: await optionId('Female'), name: 'Female' },
      { id: await optionId('Transgender'), name: 'Transgender' },
    ]);
    const female = await inBatch();
    const male = await inBatch();
    await pool.query(`UPDATE applications SET data = jsonb_set(data, '{gender}', '"Male"') WHERE id = $1`, [male]);
    const idsOf = async (query: string) =>
      ((await get(`${BASE}/applications?view=ALL&${query}`, divisionOfficer.token)).body.data as { id: string }[]).map((a) => a.id).sort();
    expect(await idsOf(`genderId=${await optionId('Male')}`)).toEqual([male]);
    expect(await idsOf(`genderId=${await optionId('Female')}`)).toEqual([female]);
    expect(await idsOf(`genderId=${await optionId('Transgender')}`)).toEqual([]);
    expect(await idsOf('genderId=')).toEqual([female, male].sort());
    const bad = await get(`${BASE}/applications?view=ALL&genderId=x`, divisionOfficer.token);
    expect(bad.status).toBe(422);
  });

  it('the "Disability Above 40%" filter: Yes or No as the form keeps it; a form without the answer matches neither', async () => {
    const yes = await inBatch();
    const no = await inBatch();
    const unasked = await inBatch();
    const answer = (id: string, key: string, v: string) =>
      pool.query(`UPDATE applications SET data = jsonb_set(data, ARRAY[$2], to_jsonb($3::text)) WHERE id = $1`, [id, key, v]);
    /* The test forms have no answer to it (tests/helpers/factory.ts). */
    await answer(yes, DISABILITY_ABOVE_40, 'Yes');
    await answer(no, DISABILITY_ABOVE_40, 'No');
    /* "Person with Disability" (disability_status) is another question: its Yes is not this one's. */
    await answer(unasked, 'disability_status', 'Yes');
    const idsOf = async (query: string) =>
      ((await get(`${BASE}/applications?view=ALL&${query}`, divisionOfficer.token)).body.data as { id: string }[]).map((a) => a.id).sort();
    expect(await idsOf('disability=Yes')).toEqual([yes]);
    expect(await idsOf('disability=No')).toEqual([no]);
    expect(await idsOf('disability=')).toEqual([yes, no, unasked].sort());
    /* The Excel export follows it: the one row of the Yes answer. */
    const xlsx = await get(`${BASE}/applications/export.xlsx?view=ALL&disability=Yes`, divisionOfficer.token);
    expect(xlsx.status).toBe(200);
    for (const wrong of ['yes', 'Maybe']) expect((await get(`${BASE}/applications?view=ALL&disability=${wrong}`, divisionOfficer.token)).status).toBe(422);
  });
});

describe('"Approved by COEP" on a batch', () => {
  it('counts the students whose COEP approval stands, on the officers\' and on the centre\'s batch', async () => {
    const one1 = await inBatch();
    const two = await inBatch();
    const counts = async () => ({
      officer: (await get(`${BASE}/batches/${batch}`, divisionOfficer.token)).body.data.coepApproved,
      centre: (await get(`/manage/batches/${batch}`, admin.token)).body.data.coep_approved,
    });
    expect(await counts()).toEqual({ officer: 0, centre: 0 });
    for (const id of [one1, two]) await post(`${BASE}/applications/${id}/approve`, divisionOfficer.token, {});
    /* With COEP now: not approved by it yet. */
    expect(await counts()).toEqual({ officer: 0, centre: 0 });
    await post(`${BASE}/applications/${one1}/approve`, coep.token, {});
    expect(await counts()).toEqual({ officer: 1, centre: 1 });
    await post(`${BASE}/applications/${two}/approve`, coep.token, {});
    expect(await counts()).toEqual({ officer: 2, centre: 2 });
    /* The Head Office rejects one back: COEP's approval of it no longer stands, until COEP approves it again. */
    expect((await post(`${BASE}/applications/${two}/reject`, headOfficer.token, { reason: 'Photo is not clear' })).status).toBe(200);
    expect(await counts()).toEqual({ officer: 1, centre: 1 });
    await post(`${BASE}/applications/${two}/approve`, coep.token, { reason: 'Photo checked again' });
    expect(await counts()).toEqual({ officer: 2, centre: 2 });
    /* Final approved by the Head Office: still approved by COEP. */
    await post(`${BASE}/applications/${one1}/approve`, headOfficer.token, {});
    expect(await stageOf(one1)).toBe('APPROVED');
    expect(await counts()).toEqual({ officer: 2, centre: 2 });
  });

  it('a form moved past COEP because COEP was switched off is not approved by COEP', async () => {
    const id = await inBatch();
    await post(`${BASE}/applications/${id}/approve`, divisionOfficer.token, {});
    expect((await put(`${BASE}/chain`, admin.token, { coep: false })).status).toBe(200);
    expect(await stageOf(id)).toBe('HEAD_OFFICE');
    expect((await get(`/manage/batches/${batch}`, admin.token)).body.data.coep_approved).toBe(0);
    expect((await get(`${BASE}/batches/${batch}`, headOfficer.token)).body.data.coepApproved).toBe(0);
  });
});

describe('Batch Approval Status', () => {
  type Line = { level: string; name: string; approved: number; students: number; at: string | null };
  /* The same on the centre's batch and list and on the officers' batch and list (every login); also checks they agree. */
  const statusOf = async (officer: TestPanelUser = admin) => {
    const centre = (await get(`/manage/batches/${batch}`, auditor.token)).body.data.approval_status;
    const centreList = (await get('/manage/batches', auditor.token)).body.data.find((b: { id: string }) => b.id === batch);
    const one1 = (await get(`${BASE}/batches/${batch}`, officer.token)).body.data.approvalStatus;
    const listed = (await get(`${BASE}/batches`, officer.token)).body.data.find((b: { id: string }) => b.id === batch);
    expect(centreList.approval_status).toEqual(centre);
    expect(one1).toEqual(centre);
    expect(listed.approvalStatus).toEqual(centre);
    return centre as { lines: Line[] };
  };
  /* The latest approval of the batch's students at these stages that is not cleared. */
  const latest = async (...from: string[]) =>
    (await one<{ at: Date }>(
      `SELECT max(e.created_at) AS at FROM approval_events e JOIN applications p ON p.id = e.application_id
        WHERE p.batch_id = $1 AND e.action = 'APPROVE' AND e.from_stage = ANY($2) AND e.cleared_at IS NULL`,
      [batch, from],
    ))!.at.toISOString();
  const approve = (id: string, by: TestPanelUser, reason?: string) =>
    post(`${BASE}/applications/${id}/approve`, by.token, reason ? { reason } : {});
  /* The TP Auditor's line, always first. */
  const auditorLine = async (students: number): Promise<Line> => ({
    level: 'AUDITOR',
    name: 'TP Auditor',
    approved: students,
    students,
    at: await latest('AUDITOR', 'BATCH'),
  });
  /* An officer level's line: approved all (with the date of its latest approval) or some (no date). */
  const done = async (level: string, name: string, students: number): Promise<Line> => ({ level, name, approved: students, students, at: await latest(level) });
  const some = (level: string, name: string, approved: number, students: number): Line => ({ level, name, approved, students, at: null });

  it('a line per level that has approved, in order; the same in every login; kept after a rejection', async () => {
    const one1 = await inBatch();
    const two = await inBatch();
    /* No officer approval yet: the TP Auditor's line alone, when they were sent on. */
    expect(await statusOf()).toEqual({ lines: [await auditorLine(2)] });
    expect((await approve(one1, divisionOfficer)).status).toBe(200);
    /* One of two: "Divisional Officer: 1/2", no date. */
    expect(await statusOf(divisionOfficer)).toEqual({ lines: [await auditorLine(2), some('DIVISION', 'Divisional Officer', 1, 2)] });
    expect((await approve(two, divisionOfficer)).status).toBe(200);
    expect(await statusOf(divisionOfficer)).toEqual({ lines: [await auditorLine(2), await done('DIVISION', 'Divisional Officer', 2)] });
    for (const id of [one1, two]) expect((await approve(id, coep)).status).toBe(200);
    const byCoep = [await auditorLine(2), await done('DIVISION', 'Divisional Officer', 2), await done('COEP', 'COEP', 2)];
    expect(await statusOf(coep)).toEqual({ lines: byCoep });
    /* The Head Office approves one and rejects the other back to COEP: every line stays, the Head Office's 1/2. */
    expect((await approve(one1, headOfficer)).status).toBe(200);
    expect((await post(`${BASE}/applications/${two}/reject`, headOfficer.token, { reason: 'Photo is not clear' })).status).toBe(200);
    expect(await stageOf(two)).toBe('COEP');
    expect(await statusOf(headOfficer)).toEqual({ lines: [...byCoep, some('HEAD_OFFICE', 'Sarthi / Head Office', 1, 2)] });
    /* COEP approves it again: its line has the latest COEP approval now; then the Head Office approves it, finally. */
    expect((await approve(two, coep, 'Photo checked again')).status).toBe(200);
    expect((await statusOf(coep)).lines[2]!.at).toBe(await latest('COEP'));
    /* The Head Office decided it before: a second approval, with a reason. */
    expect((await approve(two, headOfficer, 'Photo is clear now')).status).toBe(200);
    expect(await stageOf(two)).toBe('APPROVED');
    expect(await statusOf(headOfficer)).toEqual({
      lines: [
        await auditorLine(2),
        await done('DIVISION', 'Divisional Officer', 2),
        await done('COEP', 'COEP', 2),
        await done('HEAD_OFFICE', 'Sarthi / Head Office', 2),
      ],
    });
  });

  it('a level switched off has no line, whatever it approved before; once on again it has', async () => {
    const one1 = await inBatch();
    const two = await inBatch();
    expect((await approve(one1, divisionOfficer)).status).toBe(200);
    expect((await statusOf()).lines.map((l) => l.level)).toEqual(['AUDITOR', 'DIVISION']);
    expect((await put(`${BASE}/chain`, admin.token, { division: false })).status).toBe(200);
    expect(await stageOf(two)).toBe('COEP');
    expect(await statusOf(coep)).toEqual({ lines: [await auditorLine(2)] });
    for (const id of [one1, two]) expect((await approve(id, coep)).status).toBe(200);
    expect(await statusOf(coep)).toEqual({ lines: [await auditorLine(2), await done('COEP', 'COEP', 2)] });
    /* On again: the Divisional Officer's approval of one of them shows again. */
    expect((await put(`${BASE}/chain`, admin.token, { division: true })).status).toBe(200);
    expect(await statusOf(coep)).toEqual({
      lines: [await auditorLine(2), some('DIVISION', 'Divisional Officer', 1, 2), await done('COEP', 'COEP', 2)],
    });
  });

  it('counts every student in the batch now: one added or whose history is cleared makes a level\'s line n/m again', async () => {
    /* No students: no status. */
    expect((await get(`/manage/batches/${batch}`, auditor.token)).body.data.approval_status).toBeNull();
    const one1 = await inBatch();
    expect((await approve(one1, divisionOfficer)).status).toBe(200);
    expect(await statusOf()).toEqual({ lines: [await auditorLine(1), await done('DIVISION', 'Divisional Officer', 1)] });
    const made = await makeApplication('DIVISION', { centre, by: admin, batch });
    const added = made.applicationId;
    expect(await statusOf()).toEqual({ lines: [await auditorLine(2), some('DIVISION', 'Divisional Officer', 1, 2)] });
    expect((await approve(added, divisionOfficer)).status).toBe(200);
    const byDivision = await statusOf();
    expect(byDivision).toEqual({ lines: [await auditorLine(2), await done('DIVISION', 'Divisional Officer', 2)] });
    /* Sent back by COEP and then by the Divisional Officer, to the Auditor: the Divisional Officer's line stays. */
    expect((await post(`${BASE}/applications/${added}/reject`, coep.token, { reason: 'Photo is not clear' })).status).toBe(200);
    expect((await post(`${BASE}/applications/${added}/reject`, divisionOfficer.token, { reason: 'Photo is not clear' })).status).toBe(200);
    expect(await stageOf(added)).toBeNull();
    expect(await statusOf()).toEqual(byDivision);
    /* Cleared history (Clear History, while back with the Auditor) is no approval any more. */
    expect((await post(`/manage/applicants/${made.student.id}/history/clear`, admin.token, {})).status).toBe(200);
    expect(await statusOf()).toEqual({ lines: [await auditorLine(2), some('DIVISION', 'Divisional Officer', 1, 2)] });
    /* Taken out of the batch: no longer counted. */
    await pool.query(`UPDATE applications SET batch_id = NULL WHERE id = $1`, [added]);
    expect(await statusOf()).toEqual({ lines: [await auditorLine(1), await done('DIVISION', 'Divisional Officer', 1)] });
  });
});

describe('a batch\'s dates on the officers\' screens (officer.batch_dates)', () => {
  const datesOf = async (token: string) => {
    const one1 = (await get(`${BASE}/batches/${batch}`, token)).body.data;
    const listed = (await get(`${BASE}/batches`, token)).body.data[0];
    return {
      status: one1.status,
      batch: [one1.startDate, one1.endDate, one1.startedAt, one1.endedAt],
      list: [listed.startDate, listed.endDate, listed.startedAt, listed.endedAt],
    };
  };
  const DATES = expect.arrayContaining([expect.stringMatching(/^\d{4}-\d{2}-\d{2}/)]);
  const NONE = [null, null, null, null];
  const started = async () => {
    await pool.query(`UPDATE batches SET start_date = '2026-12-01', end_date = '2027-02-28', started_at = now() WHERE id = $1`, [batch]);
  };

  it('without it: the status alone, no dates (the role has none of it by default)', async () => {
    await inBatch();
    await started();
    expect(await datesOf(divisionOfficer.token)).toEqual({ status: 'ONGOING', batch: NONE, list: NONE });
  });

  it('role-wise: a role with it sees the dates; the Super Admin always does', async () => {
    await inBatch();
    await started();
    /* officer.view: every form (a level sees only the forms that reached it). */
    const withDates = await makePanelUser({ permissions: ['officer.view', 'officer.batch_dates'] });
    for (const token of [withDates.token, admin.token]) {
      const seen = await datesOf(token);
      expect(seen.status).toBe('ONGOING');
      expect(seen.batch.slice(0, 2)).toEqual(['2026-12-01', '2027-02-28']);
      expect(seen.batch[2]).not.toBeNull();
      expect(seen.list).toEqual(seen.batch);
    }
  });

  it('user-wise: the user\'s own grant gives the dates, a denial takes them away from a role that has them', async () => {
    await inBatch();
    await started();
    const grant = await patch(`/manage/users/${divisionOfficer.id}`, admin.token, { permissions: [{ permission: 'officer.batch_dates', allowed: true }] });
    expect(grant.status).toBe(200);
    expect((await datesOf(divisionOfficer.token)).batch).toEqual(DATES);

    const roleWith = await makePanelUser({ permissions: ['officer.view', 'officer.batch_dates'] });
    const deny = await patch(`/manage/users/${roleWith.id}`, admin.token, { permissions: [{ permission: 'officer.batch_dates', allowed: false }] });
    expect(deny.status).toBe(200);
    expect((await datesOf(roleWith.token)).batch).toEqual(NONE);
  });

  it('is offered on the Roles page (the catalogue), and only the Super Admin sets it', async () => {
    const catalogue = (await get('/manage/permissions', admin.token)).body.data;
    const officer = catalogue.find((m: { key: string }) => m.key === 'officer');
    expect(officer.actions).toContainEqual(expect.objectContaining({ key: 'officer.batch_dates', label: 'See batch start and end dates' }));
    const byOfficer = await patch(`/manage/users/${divisionOfficer.id}`, headOfficer.token, { permissions: [{ permission: 'officer.batch_dates', allowed: true }] });
    expect(byOfficer.status).toBe(403);
  });
});

describe('deciding', () => {
  it('approves along the chain to the final approval and tells the centre', async () => {
    const id = await inBatch();
    expect((await post(`${BASE}/applications/${id}/approve`, divisionOfficer.token, {})).status).toBe(200);
    expect(await stageOf(id)).toBe('COEP');
    expect((await post(`${BASE}/applications/${id}/approve`, coep.token, {})).body.data.stage).toBe('HEAD_OFFICE');
    const done = await post(`${BASE}/applications/${id}/approve`, headOfficer.token, {});
    expect(done.body.data).toMatchObject({ stage: 'APPROVED' });
    expect(done.body.data.history.map((e: { event: string }) => e.event)).toEqual(['APPROVED', 'APPROVED', 'APPROVED', 'RECEIVED']);
    const events = await rows<{ actor_kind: string; actor_role: string; panel_user_id: string }>(
      `SELECT actor_kind, actor_role, panel_user_id FROM approval_events WHERE application_id = $1 AND actor_role IS NOT NULL ORDER BY seq`,
      [id],
    );
    expect(events.map((e) => e.actor_role)).toEqual(['Divisional Officer', 'COEP', 'Head Officer']);
    expect(events.every((e) => e.actor_kind === 'PANEL')).toBe(true);

    /* The centre is told of each step, the latest first. */
    const bell = await get('/manage/notifications', auditor.token);
    expect(bell.status).toBe(200);
    expect(bell.body.meta.unread).toBe(3);
    expect(bell.body.data.map((n: { kind: string; body: string }) => [n.kind, n.body])).toEqual([
      ['FINAL_APPROVED', expect.stringContaining('finally approved by Head Office')],
      ['OFFICER_APPROVED', expect.stringContaining('approved by COEP and sent on for the next approval')],
      ['OFFICER_APPROVED', expect.stringContaining('approved by Divisional Officer and sent on for the next approval')],
    ]);
    expect(bell.body.data[0]).toMatchObject({ kind: 'FINAL_APPROVED', read: false, batch: { id: batch } });
    expect((await post('/manage/notifications/read', auditor.token, {})).body.data).toEqual({ unread: 0 });
  });

  it('a rejection needs a reason and goes one level back; the second approval needs one too', async () => {
    const id = await inBatch();
    await post(`${BASE}/applications/${id}/approve`, divisionOfficer.token, {});
    expect((await post(`${BASE}/applications/${id}/reject`, coep.token, {})).status).toBe(422);
    expect((await post(`${BASE}/applications/${id}/reject`, coep.token, { reason: 'Photo blurred' })).body.data.stage).toBe('DIVISION');
    expect((await post(`${BASE}/applications/${id}/approve`, divisionOfficer.token, {})).status).toBe(422);
    expect((await post(`${BASE}/applications/${id}/approve`, divisionOfficer.token, { reason: 'Checked again' })).status).toBe(200);
  });

  it('the Divisional Officer rejecting sends it back to the Auditor', async () => {
    const id = await inBatch();
    await post(`${BASE}/applications/${id}/reject`, divisionOfficer.token, { reason: 'Wrong district' });
    const p = await one<{ approval_stage: string | null; approved_at: Date | null; batch_id: string }>(
      `SELECT approval_stage, approved_at, batch_id FROM applications WHERE id = $1`,
      [id],
    );
    expect(p).toMatchObject({ approval_stage: null, approved_at: null, batch_id: batch });
  });

  it('not yours to decide: 409; the next officer decides in IPP', async () => {
    const id = await inBatch();
    await post(`${BASE}/applications/${id}/approve`, divisionOfficer.token, {});
    expect((await post(`${BASE}/applications/${id}/approve`, divisionOfficer.token, {})).body.error.code).toBe('NOT_YOURS_TO_DECIDE');
    const res = await post(`${BASE}/applications/${id}/approve`, coep.token, {});
    expect(res.status).toBe(200);
  });

  it('approves a whole batch at once', async () => {
    const a = await inBatch();
    const b = await inBatch();
    const res = await post(`${BASE}/batches/${batch}/approve`, divisionOfficer.token, {});
    expect(res.body.data.approved).toBe(2);
    expect([await stageOf(a), await stageOf(b)]).toEqual(['COEP', 'COEP']);
  });
});

describe('the centre\'s bell of the officers\' decisions', () => {
  type Note = { id: string; kind: string; title: string; body: string; read: boolean; batch: { id: string } | null };
  const bellOf = async (user: TestPanelUser) => {
    const res = await get('/manage/notifications', user.token);
    expect(res.status).toBe(200);
    return { unread: res.body.meta.unread as number, notes: res.body.data as Note[] };
  };
  const batchOf = async () => (await one<{ code: string; name: string }>(`SELECT code, name FROM batches WHERE id = $1`, [batch]))!;

  it('an approval that is not the final one, and a rejection, tell the centre, with the count of forms and the level', async () => {
    const [a, b] = [await inBatch(), await inBatch()];
    const { code, name } = await batchOf();
    expect((await post(`${BASE}/batches/${batch}/approve`, divisionOfficer.token, {})).body.data.approved).toBe(2);
    expect(await bellOf(auditor)).toEqual({
      unread: 1,
      notes: [
        expect.objectContaining({
          kind: 'OFFICER_APPROVED',
          title: `Approved by Divisional Officer — ${code}`,
          body: `2 forms of batch ${name} were approved by Divisional Officer and sent on for the next approval.`,
          read: false,
          batch: expect.objectContaining({ id: batch }),
        }),
      ],
    });
    expect((await post(`${BASE}/applications/${a}/reject`, coep.token, { reason: 'Photo blurred' })).status).toBe(200);
    const after = await bellOf(auditor);
    expect(after.unread).toBe(2);
    expect(after.notes[0]).toMatchObject({
      kind: 'OFFICER_REJECTED',
      title: `Rejected by COEP — ${code}`,
      body: `1 form of batch ${name} was rejected by COEP and sent back.`,
      read: false,
    });
    /* The Divisional Officer rejecting sends it back to the centre: told too. */
    expect((await post(`${BASE}/applications/${a}/reject`, divisionOfficer.token, { reason: 'Wrong district' })).status).toBe(200);
    expect((await bellOf(auditor)).notes[0]).toMatchObject({ kind: 'OFFICER_REJECTED', body: expect.stringContaining('rejected by Divisional Officer') });
    expect(await stageOf(b)).toBe('COEP');
  });

  it('a second decision of the same level that day adds to its notification and makes it unread again', async () => {
    const [a, b] = [await inBatch(), await inBatch()];
    await post(`${BASE}/applications/${a}/approve`, divisionOfficer.token, {});
    expect((await post('/manage/notifications/read', auditor.token, {})).body.data).toEqual({ unread: 0 });
    await post(`${BASE}/applications/${b}/approve`, divisionOfficer.token, {});
    const bell = await bellOf(auditor);
    expect(bell.unread).toBe(1);
    expect(bell.notes).toHaveLength(1);
    expect(bell.notes[0]).toMatchObject({ kind: 'OFFICER_APPROVED', read: false, body: expect.stringMatching(/^2 forms of batch .* were approved by Divisional Officer/) });
    /* COEP's approval is another notification: one per level. */
    await post(`${BASE}/applications/${a}/approve`, coep.token, {});
    expect((await bellOf(auditor)).notes.map((n) => [n.kind, n.body.replace(/^.* (was|were) /, '')])).toEqual([
      ['OFFICER_APPROVED', 'approved by COEP and sent on for the next approval.'],
      ['OFFICER_APPROVED', 'approved by Divisional Officer and sent on for the next approval.'],
    ]);
    const stored = await rows<{ kind: string; count: number; by_role: string }>(
      `SELECT kind, count, by_role FROM panel_notifications WHERE batch_id = $1 ORDER BY by_role`,
      [batch],
    );
    expect(stored).toEqual([
      { kind: 'OFFICER_APPROVED', count: 1, by_role: 'COEP' },
      { kind: 'OFFICER_APPROVED', count: 2, by_role: 'Divisional Officer' },
    ]);
  });

  it('officers and the Super Admin are told only of the final approval; marking all read leaves the centre\'s unread', async () => {
    const coepSeer = await makePanelUser({ permissions: ['officer.view', 'officer.coep', 'final_approved.view'] }, { name: 'COEP Seer' });
    const id = await inBatch();
    await post(`${BASE}/applications/${id}/approve`, divisionOfficer.token, {});
    await post(`${BASE}/applications/${id}/reject`, coep.token, { reason: 'Photo blurred' });
    for (const user of [coepSeer, admin]) {
      expect(await bellOf(user)).toEqual({ unread: 0, notes: [] });
      expect((await post('/manage/notifications/read', user.token, {})).body.data).toEqual({ unread: 0 });
    }
    expect((await bellOf(auditor)).unread).toBe(2);
    expect((await rows(`SELECT 1 FROM panel_notification_reads`)).length).toBe(0);

    await put(`${BASE}/chain`, admin.token, { coep: false, headOffice: false });
    await post(`${BASE}/applications/${id}/approve`, divisionOfficer.token, { reason: 'Checked again' });
    for (const user of [coepSeer, admin]) {
      const bell = await bellOf(user);
      expect([bell.unread, bell.notes.map((n) => n.kind)]).toEqual([1, ['FINAL_APPROVED']]);
    }
    expect((await bellOf(auditor)).notes.map((n) => n.kind)).toEqual(['FINAL_APPROVED', 'OFFICER_REJECTED', 'OFFICER_APPROVED']);
  });

  it('migration 0026 keeps the notifications there are and can run again', async () => {
    const id = await inBatch();
    await post(`${BASE}/applications/${id}/approve`, divisionOfficer.token, {});
    const before = await rows(`SELECT id, kind, count, by_role FROM panel_notifications ORDER BY id`);
    expect(before).toHaveLength(1);
    const fs = await import('node:fs');
    const path = await import('node:path');
    const { projectRoot } = await import('../../src/config/env');
    await pool.query(fs.readFileSync(path.join(projectRoot, 'src/db/migrations/0026_centre_notifications.sql'), 'utf8'));
    expect(await rows(`SELECT id, kind, count, by_role FROM panel_notifications ORDER BY id`)).toEqual(before);
    await expect(pool.query(`INSERT INTO panel_notifications (kind, centre_id) VALUES ('SOMETHING', $1)`, [centre])).rejects.toThrow(/kind_check/);
  });
});

describe('the approval chain', () => {
  it('only the Super Admin switches levels; waiting forms move on, and new batches skip the level', async () => {
    const id = await inBatch();
    expect((await put(`${BASE}/chain`, divisionOfficer.token, { division: false })).status).toBe(403);
    const res = await put(`${BASE}/chain`, admin.token, { division: false });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ division: false, coep: true, headOffice: true, moved: 1 });
    expect(await stageOf(id)).toBe('COEP');
    const moved = await one<{ action: string; actor_role: string }>(
      `SELECT action, actor_role FROM approval_events WHERE application_id = $1 ORDER BY seq DESC LIMIT 1`,
      [id],
    );
    expect(moved).toEqual({ action: 'MOVE', actor_role: 'Super Admin' });
    /* COEP rejecting now sends it straight back to the Auditor. */
    const back = await post(`${BASE}/applications/${id}`.concat('/reject'), coep.token, { reason: 'Not eligible' });
    expect(back.body.data.stage).toBe('AUDITOR');
  });

  it('COEP and Head Office off: the Divisional Officer’s approval is the final one', async () => {
    const id = await inBatch();
    await put(`${BASE}/chain`, admin.token, { coep: false, headOffice: false });
    expect((await post(`${BASE}/applications/${id}/approve`, divisionOfficer.token, {})).body.data.stage).toBe('APPROVED');
    expect((await get('/manage/notifications', auditor.token)).body.data[0].body).toContain('finally approved by Divisional Officer');
  });

  it('any two levels can be off, never all three (CHAIN_EMPTY); nothing is saved then', async () => {
    for (const change of [{ division: false, coep: false }, { coep: true, headOffice: false }])
      expect((await put(`${BASE}/chain`, admin.token, change)).status).toBe(200);
    const refused = await put(`${BASE}/chain`, admin.token, { coep: false });
    expect([refused.status, refused.body.error.code, refused.body.message]).toEqual([409, 'CHAIN_EMPTY', CHAIN_EMPTY]);
    expect((await get(`${BASE}/chain`, admin.token)).body.data).toMatchObject({ division: false, coep: true, headOffice: false });
  });

  it('Head Office back on takes the forms left with the Super Admin', async () => {
    const id = await inBatch();
    await put(`${BASE}/chain`, admin.token, { headOffice: false });
    await pool.query(`UPDATE applications SET approval_stage = 'ADMIN' WHERE id = $1`, [id]);
    expect((await post(`${BASE}/applications/${id}/approve`, headOfficer.token, {})).status).toBe(409);
    expect((await put(`${BASE}/head-office`, admin.token, { enabled: true })).body.data).toMatchObject({ enabled: true, moved: 1 });
    expect(await stageOf(id)).toBe('HEAD_OFFICE');
  });
});

describe('what the centre sees as final approved', () => {
  /* The centre's bell and its batch: unread final approvals, and the batch's final approved count and readiness. */
  const centreSees = async () => {
    const bell = await get('/manage/notifications', auditor.token);
    const finals = (bell.body.data as { kind: string; read: boolean; body: string }[]).filter((n) => n.kind === 'FINAL_APPROVED');
    const b = (await get(`/manage/batches/${batch}`, auditor.token)).body.data;
    return {
      unread: finals.filter((n) => !n.read).length,
      by: finals[0]?.body ?? null,
      finalApproved: b.stages.APPROVED,
      ready: b.run.ready,
    };
  };
  const nothingFinal = { unread: 0, by: null, finalApproved: 0, ready: false };

  it('Head Office on: only the Head Office’s approval is final; the Divisional Officer’s and COEP’s are not, and the Super Admin cannot give it', async () => {
    const id = await inBatch();
    await post(`${BASE}/applications/${id}/approve`, divisionOfficer.token, {});
    expect(await centreSees()).toEqual(nothingFinal);
    await post(`${BASE}/applications/${id}/approve`, coep.token, {});
    expect(await stageOf(id)).toBe('HEAD_OFFICE');
    expect(await centreSees()).toEqual(nothingFinal);

    /* The Super Admin oversees the forms and decides at no level (403). */
    const refused = await post(`${BASE}/applications/${id}/approve`, admin.token, {});
    expect([refused.status, refused.body.message]).toEqual([403, NOT_BY_SUPER]);
    expect(await stageOf(id)).toBe('HEAD_OFFICE');
    expect(await centreSees()).toEqual(nothingFinal);

    await post(`${BASE}/applications/${id}/approve`, headOfficer.token, {});
    expect(await centreSees()).toEqual({
      unread: 1,
      by: expect.stringContaining('finally approved by Head Office'),
      finalApproved: 1,
      ready: true,
    });
  });

  it('Head Office off: the COEP’s approval is final; the Head Officer and the Super Admin cannot decide', async () => {
    await put(`${BASE}/chain`, admin.token, { headOffice: false });
    const id = await inBatch();
    await post(`${BASE}/applications/${id}/approve`, divisionOfficer.token, {});
    expect(await centreSees()).toEqual(nothingFinal);
    /* The Head Officer does not even see it: it has not reached their level. */
    expect((await post(`${BASE}/applications/${id}/approve`, headOfficer.token, {})).status).toBe(404);
    expect((await post(`${BASE}/applications/${id}/approve`, admin.token, {})).status).toBe(403);
    expect(await centreSees()).toEqual(nothingFinal);

    expect((await post(`${BASE}/applications/${id}/approve`, coep.token, {})).body.data.stage).toBe('APPROVED');
    expect(await centreSees()).toEqual({
      unread: 1,
      by: expect.stringContaining('finally approved by COEP'),
      finalApproved: 1,
      ready: true,
    });
  });

  it('Head Office switched off: the forms waiting with it are final approved at once, and the centre is told', async () => {
    const id = await inBatch();
    await post(`${BASE}/applications/${id}/approve`, divisionOfficer.token, {});
    await post(`${BASE}/applications/${id}/approve`, coep.token, {});
    expect(await stageOf(id)).toBe('HEAD_OFFICE');
    expect((await put(`${BASE}/chain`, admin.token, { headOffice: false })).body.data).toMatchObject({ headOffice: false, moved: 1 });
    expect(await stageOf(id)).toBe('APPROVED');
    const moved = await one<{ action: string; from_stage: string; to_stage: string }>(
      `SELECT action, from_stage, to_stage FROM approval_events WHERE application_id = $1 ORDER BY seq DESC LIMIT 1`,
      [id],
    );
    expect(moved).toEqual({ action: 'MOVE', from_stage: 'HEAD_OFFICE', to_stage: 'APPROVED' });
    expect(await centreSees()).toEqual({
      unread: 1,
      by: expect.stringContaining('finally approved by COEP'),
      finalApproved: 1,
      ready: true,
    });
  });

  it('a form no officer approved is never final approved by a switch: it goes to the new final level to decide', async () => {
    const id = await inBatch();
    /* Moved to COEP past the Divisional Officer (off), then COEP and Head Office off with the Divisional Officer on again. */
    await put(`${BASE}/chain`, admin.token, { division: false });
    expect(await stageOf(id)).toBe('COEP');
    await put(`${BASE}/chain`, admin.token, { division: true, coep: false, headOffice: false });
    expect(await stageOf(id)).toBe('DIVISION');
    expect(await centreSees()).toEqual(nothingFinal);
    expect((await post(`${BASE}/applications/${id}/approve`, divisionOfficer.token, {})).body.data.stage).toBe('APPROVED');
  });

  it('a level switched off before the last moves its forms on, not to the final approval', async () => {
    const id = await inBatch();
    await post(`${BASE}/applications/${id}/approve`, divisionOfficer.token, {});
    await put(`${BASE}/chain`, admin.token, { coep: false });
    expect(await stageOf(id)).toBe('HEAD_OFFICE');
    expect(await centreSees()).toEqual(nothingFinal);
  });
});

describe('officers and their districts', () => {
  it('lists the Divisional Officers and replaces their districts', async () => {
    const list = await get(`${BASE}/officers`, admin.token);
    expect(list.body.data.officers.map((o: { name: string }) => o.name)).toEqual(['DO One']);
    const pune = await districtId('PUN').catch(() => null);
    const res = await put(`${BASE}/officers/${divisionOfficer.id}/districts`, admin.token, { districtIds: pune ? [pune] : [] });
    expect(res.status).toBe(200);
    expect((await put(`${BASE}/officers/${coep.id}/districts`, admin.token, { districtIds: [] })).status).toBe(409);
  });
});
