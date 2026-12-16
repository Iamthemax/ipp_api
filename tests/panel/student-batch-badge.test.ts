import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { pool } from '../../src/db/pool';
import { today } from '../../src/lib/dates';
import { closeDatabase, resetDatabase } from '../helpers/db';
import { makeApplication, makeBatch, makeCentre, makePanelUser, type TestPanelUser } from '../helpers/factory';
import { get } from './helpers';

/*
 * The Applicants list: a student in a batch carries the batch's execution status (approval.batch.execution), by the rule of
 * the Batches list, for the badge beside the name; a student approved and in no batch has no batch (the portal says
 * "Forwarded for batch creation"). Read only.
 */
let auditor: TestPanelUser;
let centre: string;

beforeEach(async () => {
  await resetDatabase();
  auditor = await makePanelUser('CENTRE', { name: 'Program Auditor' });
  centre = await makeCentre();
});
afterAll(closeDatabase);

const shift = (days: number) => {
  const d = new Date(`${today()}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};
const setRun = (batch: string, o: { start?: string; end?: string; started?: boolean; ended?: boolean }) =>
  pool.query(
    `UPDATE batches SET start_date = $2, end_date = $3, started_at = CASE WHEN $4 THEN now() END,
       ended_at = CASE WHEN $5 THEN now() END WHERE id = $1`,
    [batch, o.start ?? null, o.end ?? null, !!o.started, !!o.ended],
  );
const listed = async () => {
  const res = await get('/manage/applicants?limit=100', auditor.token);
  expect(res.status).toBe(200);
  return new Map(
    (res.body.data as { id: string; approval: { stage: string | null; batch: { name: string; execution?: string } | null } | null }[]).map(
      (r) => [r.id, r.approval],
    ),
  );
};
const studentIn = async (state: 'DIVISION' | 'APPROVED' | 'RETURNED', batch: string) =>
  (await makeApplication(state, { centre, by: auditor, batch })).student.id;

describe('Applicants list: the batch status of a student\'s batch', () => {
  it('gives each student in a batch the batch\'s execution status', async () => {
    const created = await makeBatch({ centre, by: auditor, name: 'Created' });
    const ready = await makeBatch({ centre, by: auditor, name: 'Ready' });
    const scheduled = await makeBatch({ centre, by: auditor, name: 'Scheduled' });
    const ongoing = await makeBatch({ centre, by: auditor, name: 'Ongoing' });
    const due = await makeBatch({ centre, by: auditor, name: 'Due' });
    const ended = await makeBatch({ centre, by: auditor, name: 'Ended' });
    const ids = {
      created: await studentIn('DIVISION', created),
      ready: await studentIn('APPROVED', ready),
      scheduled: await studentIn('APPROVED', scheduled),
      ongoing: await studentIn('APPROVED', ongoing),
      due: await studentIn('APPROVED', due),
      ended: await studentIn('APPROVED', ended),
    };
    await setRun(created, { start: shift(5), end: shift(95) });
    await setRun(scheduled, { start: shift(5), end: shift(95), started: true });
    await setRun(ongoing, { start: shift(-5), end: shift(85), started: true });
    await setRun(due, { start: shift(-90), end: today(), started: true });
    await setRun(ended, { start: shift(-95), end: shift(-5), started: true, ended: true });

    const list = await listed();
    expect(list.get(ids.created)!.batch).toMatchObject({ name: 'Created', execution: 'NOT_STARTED' });
    expect(list.get(ids.ready)!.batch).toMatchObject({ name: 'Ready', execution: 'READY' });
    expect(list.get(ids.scheduled)!.batch).toMatchObject({ execution: 'SCHEDULED' });
    expect(list.get(ids.ongoing)!.batch).toMatchObject({ execution: 'ONGOING' });
    expect(list.get(ids.due)!.batch).toMatchObject({ execution: 'END_DUE' });
    expect(list.get(ids.ended)!.batch).toMatchObject({ execution: 'ENDED' });
  });

  it('a batch is Ready to Start only when every student in it is final approved', async () => {
    const batch = await makeBatch({ centre, by: auditor, size: 2 });
    const done = await studentIn('APPROVED', batch);
    const pending = await studentIn('DIVISION', batch);
    const list = await listed();
    expect(list.get(done)!.batch!.execution).toBe('NOT_STARTED');
    expect(list.get(pending)!.batch!.execution).toBe('NOT_STARTED');
  });

  it('a student sent back to the Auditor, still in the batch, keeps the batch and its status', async () => {
    const batch = await makeBatch({ centre, by: auditor });
    const id = await studentIn('RETURNED', batch);
    const a = (await listed()).get(id)!;
    expect(a.stage).toBeNull();
    expect(a.batch).toMatchObject({ execution: 'NOT_STARTED' });
  });

  it('a student approved and waiting for a batch has none (the portal: "Forwarded for batch creation")', async () => {
    const waiting = (await makeApplication('BATCH', { centre, by: auditor })).student.id;
    const notYet = (await makeApplication('VERIFIED_DOCS', { centre, by: auditor })).student.id;
    const list = await listed();
    expect(list.get(waiting)).toMatchObject({ stage: 'BATCH', batch: null });
    expect(list.get(notYet)).toMatchObject({ stage: null, batch: null });
  });
});
