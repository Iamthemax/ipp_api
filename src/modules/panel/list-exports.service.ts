import { env } from '../../config/env';
import type { PanelUser } from '../../http/auth';
import { today } from '../../lib/dates';
import { listPdf } from '../../lib/pdf';
import { SHEET_MAX_ROWS, xlsxBook } from '../../lib/xlsx';
import { STAGE_STATUS, type DeliveryMode } from '../../program/constants';
import { shownBatch, type FinalShownAs } from '../../program/final-view';
import { overviewFigures } from './overview.service';
import { removalRecords } from './batch-removals.service';
import type { RemovalListQuery } from './batch-removals.schemas';
import type { BatchExecution, BatchListQuery } from './batches.schemas';
import { listBatches } from './batches.service';
import { checkPdfSize, fileName, MISSING, sheetOf, tableOf } from './export-common';

/*
 * The Excel and PDF of the lists that are not of students: the Batches list, the Batch removals records and the Super
 * Admin's Overview. Each is every row of the list as filtered on its page (not only the page in view), read the way the page
 * reads it, with the same rights: a batch of another centre or a record the Super Admin switched off is never in it. Nothing
 * is written, not even a log of the download.
 */

/* Every row of a list: its page reads them a page at a time, its file all at once (an Excel sheet holds at most this many). */
const ALL = { page: 1, limit: SHEET_MAX_ROWS - 1 } as const;

export interface ExportFile {
  fileName: string;
  data: Buffer;
}

/* ------------------------------------------------------------------------------------------------------------- formats */

const clock = new Intl.DateTimeFormat('en-GB', {
  timeZone: env.APP_TIMEZONE,
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
/* A moment where the program is run (Asia/Kolkata), DD/MM/YYYY HH:MM. */
const dateTime = (at: Date | string | null) => {
  if (!at) return MISSING;
  const p = Object.fromEntries(clock.formatToParts(new Date(at)).map((x) => [x.type, x.value]));
  return `${p.day}/${p.month}/${p.year} ${p.hour}:${p.minute}`;
};
/* A day kept as YYYY-MM-DD, DD/MM/YYYY. */
const day = (iso: string | null) => (iso ? iso.replace(/^(\d{4})-(\d{2})-(\d{2})$/, '$3/$2/$1') : MISSING);
const text = (v: string | number | null | undefined) => (v === null || v === undefined || String(v).trim() === '' ? MISSING : String(v));

/* --------------------------------------------------------------------------------------------------------------- batches */

const DELIVERY_MODE: Record<DeliveryMode, string> = { OFFLINE: 'Offline (classroom)', ONLINE: 'Online', BLENDED: 'Blended' };
/* The batch's execution status, as its page shows it. */
const EXECUTION: Record<BatchExecution, string> = {
  NOT_STARTED: 'Batch Created',
  READY: 'Ready to Start',
  SCHEDULED: 'Batch Scheduled',
  ONGOING: 'Batch Ongoing',
  END_DUE: 'End Date Reached',
  ENDED: 'Batch Ended',
};
const statusOf = (run: { execution: BatchExecution }) => EXECUTION[run.execution];
/* Where its students are, as the batch page counts them; a place with none is left out. */
const PLACES = [
  ['AUDITOR', 'Sent back to the Auditor'],
  ['DIVISION', STAGE_STATUS.DIVISION],
  ['COEP', STAGE_STATUS.COEP],
  ['HEAD_OFFICE', STAGE_STATUS.HEAD_OFFICE],
  ['ADMIN', STAGE_STATUS.ADMIN],
  ['APPROVED', STAGE_STATUS.APPROVED],
] as const;

/* The batches of the list as filtered, and how its page shows them (a final approval as the last officer's without "View"). */
async function batchRows(q: BatchListQuery, user: PanelUser, as: FinalShownAs) {
  const { items } = await listBatches({ ...q, ...ALL }, user, as);
  return items.map((b) => shownBatch(b, as));
}
type BatchItem = Awaited<ReturnType<typeof batchRows>>[number];
const placesOf = (b: BatchItem) =>
  PLACES.filter(([k]) => b.stages[k] > 0)
    .map(([k, label]) => `${label}: ${b.stages[k]}`)
    .join('; ') || MISSING;
const technologyOf = (b: BatchItem) => (b.technology ? `${b.technology.name} (${b.technology.code})` : MISSING);

const BATCH_HEADINGS = [
  'Sr. No.',
  'Batch code',
  'Batch name',
  'District',
  'Centre',
  'Centre code',
  'Technology',
  'Delivery mode',
  'Batch size',
  'Students',
  'Places left',
  'Capacity',
  'Batch Execution Status',
  'Where the students are',
  'Rejected students',
  'Approved by COEP',
  'Students of another centre',
  'Start date',
  'End date',
  'Started at',
  'Started by',
  'Ended at',
  'Ended by',
  'Created at',
  'Created by',
  'Updated at',
  'Updated by',
];

export async function batchesExcel(q: BatchListQuery, user: PanelUser, as: FinalShownAs): Promise<ExportFile> {
  const list = await batchRows(q, user, as);
  const body = list.map((b, i) => [
    String(i + 1),
    b.code,
    b.name,
    text(b.district.name),
    text(b.centre.name),
    text(b.centre.code),
    technologyOf(b),
    DELIVERY_MODE[b.delivery_mode] ?? b.delivery_mode,
    String(b.size),
    String(b.students),
    String(b.capacity.remaining),
    b.capacity.complete ? 'Complete' : 'Incomplete',
    statusOf(b.run),
    placesOf(b),
    String(b.rejected),
    String(b.coep_approved),
    String(b.other_centre),
    day(b.start_date),
    day(b.end_date),
    dateTime(b.run.started_at),
    text(b.run.started_by),
    dateTime(b.run.ended_at),
    text(b.run.ended_by),
    dateTime(b.created_at),
    text(b.created_by),
    dateTime(b.updated_at),
    text(b.updated_by),
  ]);
  return { fileName: fileName('IPP_Batches', today(), 'xlsx'), data: await xlsxBook([sheetOf('Batches', BATCH_HEADINGS, body)]) };
}

/* The PDF list: the columns the Batches page shows. */
export async function batchesPdf(q: BatchListQuery, user: PanelUser, as: FinalShownAs): Promise<ExportFile> {
  const list = await batchRows(q, user, as);
  checkPdfSize(list.length, 'list');
  const table = tableOf(
    [
      { label: '#', weight: 3 },
      'Batch code',
      'Batch name',
      'District',
      'Centre',
      'Technology',
      { label: 'Students', weight: 7 },
      'Batch Execution Status',
      'Where the students are',
      { label: 'Start date', weight: 8 },
      { label: 'End date', weight: 8 },
    ],
    list.map((b, i) => [
      String(i + 1),
      b.code,
      b.name,
      text(b.district.name),
      text(b.centre.name),
      technologyOf(b),
      `${b.students} / ${b.size}`,
      statusOf(b.run),
      placesOf(b),
      day(b.start_date),
      day(b.end_date),
    ]),
  );
  const data = await listPdf({ title: 'Batches', lines: [`${list.length} batch${list.length === 1 ? '' : 'es'}`], tables: [table] });
  return { fileName: fileName('IPP_Batches', today(), 'pdf'), data };
}

/* ------------------------------------------------------------------------------------------------------- batch removals */

const REMOVAL_HEADINGS = ['Sr. No.', 'When', 'What', 'Batch code', 'Batch name', 'Batch dissolved', 'Centre', 'Student', 'Registration ID', 'Reason', 'By'];

async function removalRows(q: RemovalListQuery, user: PanelUser) {
  const { items } = await removalRecords({ ...q, ...ALL }, user);
  return items.map((r, i) => [
    String(i + 1),
    dateTime(r.at),
    r.action === 'DISSOLVE' ? 'Batch dissolved' : 'Removed from batch',
    text(r.batch.code),
    text(r.batch.name),
    r.batch.dissolved ? 'Yes' : 'No',
    text(r.centre.name),
    text(r.student?.name),
    text(r.student?.registration_id),
    text(r.reason),
    text(r.by),
  ]);
}

export async function removalsExcel(q: RemovalListQuery, user: PanelUser): Promise<ExportFile> {
  const body = await removalRows(q, user);
  return {
    fileName: fileName('IPP_Batch_Removals', today(), 'xlsx'),
    data: await xlsxBook([sheetOf('Batch removals', REMOVAL_HEADINGS, body)]),
  };
}

export async function removalsPdf(q: RemovalListQuery, user: PanelUser): Promise<ExportFile> {
  const body = await removalRows(q, user);
  checkPdfSize(body.length, 'list');
  const weights: Record<string, number> = { 'Sr. No.': 3, When: 9, 'Batch dissolved': 6, Reason: 24 };
  const table = tableOf(
    REMOVAL_HEADINGS.map((label) => ({ label, weight: weights[label] })),
    body,
  );
  const data = await listPdf({ title: 'Batch removals', lines: [`${body.length} record${body.length === 1 ? '' : 's'}`], tables: [table] });
  return { fileName: fileName('IPP_Batch_Removals', today(), 'pdf'), data };
}

/* ------------------------------------------------------------------------------------------------------------- overview */

/* The Overview's figures as tables: centres, users and roles, users by role, students by centre. */
async function overviewTables() {
  const f = await overviewFigures();
  const totals: string[][] = [
    ['Centres', String(f.centres.total), String(f.centres.active), String(f.centres.inactive)],
    ['Users', String(f.users.total), String(f.users.active), String(f.users.inactive)],
    ['Roles', String(f.roles.total), String(f.roles.active), String(f.roles.total - f.roles.active)],
  ];
  const byRole = f.users_by_role.map((r) => [r.name, String(r.count)]);
  const byCentre = f.students_by_centre.map((c) => [c.name ?? 'No centre yet', text(c.code), String(c.count)]);
  return {
    totals: { title: 'Totals', header: ['What', 'Total', 'Active', 'Inactive'], rows: totals },
    byRole: { title: 'Users by role', header: ['Role', 'Users'], rows: byRole },
    byCentre: { title: 'Students by centre', header: ['Centre', 'Centre code', 'Students'], rows: byCentre },
  };
}

export async function overviewExcel(): Promise<ExportFile> {
  const t = await overviewTables();
  const data = await xlsxBook([t.totals, t.byRole, t.byCentre].map((s) => sheetOf(s.title, s.header, s.rows)));
  return { fileName: fileName('IPP_Overview', today(), 'xlsx'), data };
}

export async function overviewPdf(): Promise<ExportFile> {
  const t = await overviewTables();
  const tables = [t.totals, t.byRole, t.byCentre].map((s) => tableOf(s.header, s.rows, s.title));
  return { fileName: fileName('IPP_Overview', today(), 'pdf'), data: await listPdf({ title: 'Overview', tables }) };
}
