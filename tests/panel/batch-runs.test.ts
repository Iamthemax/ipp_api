import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { one, pool, rows } from '../../src/db/pool';
import { closeDatabase, resetDatabase } from '../helpers/db';
import { today } from '../../src/lib/dates';
import { makeApplication, makeBatch, makeCentre, makePanelUser, PASSWORD, type TestPanelUser } from '../helpers/factory';
import { audits, detailsOf, fieldsOf, get, post, setStage } from './helpers';

/* Starting and ending a batch (POST /manage/batches/:id/start and /end), confirmed with the e-mail and password. */
let admin: TestPanelUser;
let viewer: TestPanelUser;
let centre: string;
let batchId: string;
let pending: string;
beforeEach(async () => {
  await resetDatabase();
  admin = await makePanelUser('ADMIN', { name: 'Program Auditor' });
  viewer = await makePanelUser('VIEWER');
  centre = await makeCentre({ name: 'Nashik Center', code: 'NC-1' });
  /* Complete (2 of its saved size 2): it starts once both are final approved. */
  batchId = await makeBatch({ centre, by: admin, size: 2 });
  await makeApplication('APPROVED', { centre, by: admin, batch: batchId });
  pending = (await makeApplication('DIVISION', { centre, by: admin, batch: batchId })).student.id;
});
afterAll(closeDatabase);

const justNow = () => new Date().toISOString();
/* A day so many days after another (YYYY-MM-DD). */
const plus = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
/* The start: the From and To dates (From today, where the program is run). The end: its date and time. */
const confirm = (over: object = {}, who: TestPanelUser = admin) => ({ email: who.email, password: PASSWORD, at: justNow(), ...over });
const dates = (over: object = {}, who: TestPanelUser = admin) => ({
  email: who.email,
  password: PASSWORD,
  start_date: today(),
  end_date: plus(today(), 90),
  ...over,
});
const start = (body: object = dates(), token = admin.token) => post(`/manage/batches/${batchId}/start`, token, body);
const end = (body: object = confirm(), token = admin.token) => post(`/manage/batches/${batchId}/end`, token, body);
const runOf = async () => (await get(`/manage/batches/${batchId}`, admin.token)).body.data;
const messages = () =>
  rows<{ kind: string }>(`SELECT kind FROM link_outbox WHERE batch_id = $1 AND kind = 'BATCH_UPDATE' ORDER BY seq`, [batchId]);

describe('starting and ending a batch', () => {
  it('starts once every student is final approved, now, with its From and To dates, and ends after it', async () => {
    let b = await runOf();
    expect(b.run).toEqual({
      status: 'NOT_STARTED',
      ready: false,
      ready_reason: 'A batch starts once every student of it is final approved: 1 of 2 are now.',
      started_at: null,
      started_by: null,
      ended_at: null,
      ended_by: null,
    });
    expect(b.runs).toEqual([]);
    /* One student is still with the Divisional Officer. */
    let res = await start();
    expect([res.status, res.body.message]).toEqual([409, 'A batch starts once every student of it is final approved: 1 of 2 are now.']);

    await setStage(pending, 'APPROVED');
    expect((await runOf()).run).toMatchObject({ status: 'NOT_STARTED', ready: true });
    await pool.query(`UPDATE batches SET start_date = '2026-01-05', end_date = '2026-04-05' WHERE id = $1`, [batchId]);
    /* From a day ahead: a future start date is fine. */
    const [from, to] = [plus(today(), 2), plus(today(), 92)];
    const before = Date.now();
    res = await start(dates({ start_date: from, end_date: to }));
    expect(res.status).toBe(200);
    expect(res.body.data.run).toMatchObject({ status: 'ONGOING', started_by: 'Program Auditor', ended_at: null });
    /* Started now; the dates given are the batch's. */
    const startedAt = new Date(res.body.data.run.started_at).toISOString();
    expect(Date.parse(startedAt)).toBeGreaterThanOrEqual(before - 1000);
    expect(Date.parse(startedAt)).toBeLessThanOrEqual(Date.now() + 1000);
    expect(res.body.data).toMatchObject({ start_date: from, end_date: to });
    expect((await audits('edp.batch.start')).map((a) => a.details)).toEqual([
      { at: startedAt, start_date: from, end_date: to, before: { start_date: '2026-01-05', end_date: '2026-04-05' } },
    ]);
    /* Only once. */
    expect((await start()).status).toBe(409);
    /* The list shows it too. */
    const listed = (await get('/manage/batches', admin.token)).body.data.find((x: { id: string }) => x.id === batchId);
    expect(listed.run.status).toBe('ONGOING');

    /* Not before it started. */
    res = await end(confirm({ at: new Date(Date.parse(startedAt) - 60_000).toISOString() }));
    expect([res.status, detailsOf(res)]).toEqual([422, [{ field: 'body.at', message: 'The end cannot be before the batch started.' }]]);
    const endedAt = new Date().toISOString();
    res = await end(confirm({ at: endedAt }));
    expect(res.status).toBe(200);
    expect(res.body.data.run).toMatchObject({ status: 'ENDED', ended_by: 'Program Auditor' });
    expect((await end()).status).toBe(409);

    /* The history keeps both, oldest first. */
    b = await runOf();
    expect(b.runs.map((r: { action: string; by: string; at: string }) => [r.action, r.by, new Date(r.at).toISOString()])).toEqual([
      ['START', 'Program Auditor', startedAt],
      ['END', 'Program Auditor', endedAt],
    ]);
    /* Each is audited; nothing is queued for Sarthi. */
    expect(await messages()).toEqual([]);
    expect((await audits('edp.batch.start')).map((a) => a.resource_id)).toEqual([batchId]);
    /* Ending changes no dates. */
    expect(b).toMatchObject({ start_date: from, end_date: to });
    expect((await audits('edp.batch.end')).map((a) => a.resource_id)).toEqual([batchId]);
  });

  it('asks the e-mail and password of the signed-in user, and keeps them signed in when they are wrong', async () => {
    await setStage(pending, 'APPROVED');
    const other = await makePanelUser('ADMIN');
    for (const body of [dates({ password: 'wrong-password' }), dates({ email: other.email })]) {
      const res = await start(body);
      expect(res.status).toBe(422);
      expect(detailsOf(res)).toEqual([
        { field: 'body.password', message: 'The email or password is not right. Enter the ones you are signed in with.' },
      ]);
    }
    expect((await runOf()).run.status).toBe('NOT_STARTED');
    /* The e-mail in any case. */
    expect((await start(dates({ email: admin.email.toUpperCase() }))).status).toBe(200);
  });

  it('refuses a From date before today, a To date not after it, a time, missing fields, and a viewer', async () => {
    await setStage(pending, 'APPROVED');
    let res = await start(dates({ start_date: plus(today(), -1) }));
    expect([res.status, detailsOf(res)]).toEqual([422, [{ field: 'body.start_date', message: 'The start date cannot be before today.' }]]);
    res = await start(dates({ end_date: today() }));
    expect(detailsOf(res)).toEqual([{ field: 'body.end_date', message: 'End date must be after the start date' }]);
    res = await start(dates({ start_date: '2026-02-30', end_date: 'soon' }));
    expect(detailsOf(res)).toEqual([
      { field: 'body.start_date', message: 'Enter a valid start date' },
      { field: 'body.end_date', message: 'Enter a valid end date' },
    ]);
    /* Days, not a time; the end's time is not taken for the start. */
    res = await start(dates({ start_date: `${today()}T10:00` }));
    expect(fieldsOf(res)).toEqual(['body.start_date']);
    res = await start(dates({ at: justNow() }));
    expect(res.status).toBe(422);
    res = await start({ email: admin.email });
    expect(res.status).toBe(422);
    expect(fieldsOf(res)).toEqual(['body.end_date', 'body.password', 'body.start_date']);
    expect((await start(dates({}, viewer), viewer.token)).status).toBe(403);
    expect((await end()).status).toBe(409);
    expect((await runOf()).runs).toEqual([]);
  });

  it('keeps the history as it was written', async () => {
    await setStage(pending, 'APPROVED');
    await start();
    await expect(pool.query(`UPDATE batch_runs SET actor_name = 'Someone else'`)).rejects.toThrow(/append-only/);
    expect((await one<{ n: number }>(`SELECT count(*)::int AS n FROM batch_runs`))!.n).toBe(1);
  });
});
