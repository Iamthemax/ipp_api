import { env } from '../../config/env';
import type { PanelUser } from '../../http/auth';
import { AppError } from '../../http/errors';
import { today } from '../../lib/dates';
import { SHEET_MAX_ROWS, xlsxBook, type SheetRow } from '../../lib/xlsx';
import { STAGE_LABELS, STAGES, type BatchStatus, type Stage } from './officer.access';
import { officerRepository as repository, type ApplicationListRow, type BatchListRow, type EventRow } from './officer.repository';
import type { ListApplicationsQuery, ListBatchesQuery } from './officer.schemas';
import { accessNow } from './officer.service';

/*
 * The officers' lists as Excel workbooks: Applications and Batches, every row the list shows over all its pages, with the
 * same view, filters, search and order (page and limit are not used). Only what the list itself shows, read only: no mobile
 * number, e-mail or Aadhaar, and who decided by role alone for an officer, as on the screen (portal hooks/useShowNames).
 */

const MISSING = '-';
export const TOO_MANY_ROWS = 'There are more rows than one Excel sheet can hold. Narrow the filters and export again.';
/* The heading takes a row of the sheet. */
const ALL = { max: SHEET_MAX_ROWS - 1 };

const clock = new Intl.DateTimeFormat('en-GB', {
  timeZone: env.APP_TIMEZONE,
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
/* A moment where the program is run (Asia/Kolkata): DD/MM/YYYY HH:MM. */
const dateTime = (at: Date | string | null) => {
  if (!at) return MISSING;
  const p = Object.fromEntries(clock.formatToParts(new Date(at)).map((x) => [x.type, x.value]));
  return `${p.day}/${p.month}/${p.year} ${p.hour}:${p.minute}`;
};
/* A day as the screens show it: DD/MM/YYYY. */
const day = (iso: string | null) => {
  const m = iso ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso) : null;
  return m ? `${m[3]}/${m[2]}/${m[1]}` : (iso ?? MISSING);
};
const text = (v: string | null | undefined) => (v === null || v === undefined || v === '' ? MISSING : v);
const count = (n: number) => String(n);

/*
 * Whether the user sees who decided by name: the Super Admin and the panel's staff do; an officer (only officers'
 * permissions, and "Final approved candidates: View", which every role has) sees the role only.
 */
export const seesNames = (user: PanelUser): boolean =>
  user.isSuper || [...user.permissions].some((p) => !p.startsWith('officer.') && p !== 'final_approved.view');

const EVENT_LABEL: Record<string, string> = {
  RECEIVED: 'Received from IPP',
  RESUBMITTED: 'Received again after the correction',
  CORRECTED: 'Corrected by the IPP Auditor',
  APPROVED: 'Approved',
  REJECTED: 'Rejected',
  MOVED: 'Moved: an approval level was switched off',
};
const SAME_AS: Record<string, string> = { APPROVE: 'APPROVED', REJECT: 'REJECTED', MOVE: 'MOVED' };
const eventKind = (event: string) => SAME_AS[event] ?? event;
const who = (e: EventRow, names: boolean) =>
  !names ? (e.role ?? 'an officer') : e.role && e.role !== e.by ? `${e.by} (${e.role})` : e.by;

const BATCH_STATUS: Record<BatchStatus, string> = { NOT_STARTED: 'Not started', ONGOING: 'Ongoing', ENDED: 'Ended' };
const DELIVERY_MODE: Record<BatchListRow['deliveryMode'], string> = { OFFLINE: 'Offline (classroom)', ONLINE: 'Online', BLENDED: 'Blended' };
const PLACE: Record<Stage, string> = {
  AUDITOR: 'IPP Auditor',
  DIVISION: 'Divisional Officer',
  COEP: 'COEP',
  HEAD_OFFICE: 'Head Office',
  SUPER_ADMIN: 'Super Admin',
  APPROVED: 'Final approved',
};
/* "COEP 2 · Head Office 28" */
const places = (stages: Record<Stage, number>) =>
  STAGES.filter((s) => stages[s])
    .map((s) => `${PLACE[s]} ${stages[s]}`)
    .join(' · ') || MISSING;

/* Columns as wide as their longest text, within limits. */
const widthsOf = (sheet: SheetRow[]) => {
  const widths: number[] = [];
  for (const row of sheet) row.cells.forEach((v, c) => (widths[c] = Math.max(widths[c] ?? 10, Math.min([...(v ?? '')].length + 2, 50))));
  return widths;
};

/* One sheet; its heading row stays in view, with Excel's filter buttons on it. */
const book = (name: string, rows: SheetRow[]) => xlsxBook([{ name, rows, widths: widthsOf(rows), header: true }]);

const APPLICATION_HEADINGS = [
  'Registration ID',
  'Student',
  'District',
  'Batch code',
  'Batch',
  'Category',
  'Centre',
  'Centre code',
  'Technology',
  'Documents verified',
  'Stage',
  'In this stage since',
  'Last step',
  'Last step by',
  'Reason',
  'Last step on',
];

const applicationCells = (r: ApplicationListRow, names: boolean): (string | null)[] => {
  const e = r.lastEvent;
  const received = e ? eventKind(e.event) === 'RECEIVED' : false;
  return [
    r.registrationId,
    r.name,
    text(r.districtName),
    text(r.batchCode),
    text(r.batchName),
    text(r.category),
    /* The batch's centre; the form's own answer when the batch's is not known. */
    text(r.batchCentreName || r.centre),
    text(r.batchCentreName ? r.batchCentreCode : null),
    text(r.technology),
    `${r.verified} / ${r.uploaded}`,
    STAGE_LABELS[r.stage],
    dateTime(r.stageUpdatedAt),
    e ? (EVENT_LABEL[eventKind(e.event)] ?? e.event) : MISSING,
    e && !received ? who(e, names) : MISSING,
    text(e?.reason),
    e ? dateTime(e.at) : MISSING,
  ];
};

/* The Applications list as the user may see it (IPP_Officer_Applications_YYYY-MM-DD.xlsx, the day here). */
export async function applicationsExport(user: PanelUser, q: ListApplicationsQuery): Promise<{ fileName: string; data: Buffer }> {
  const { access } = await accessNow(user);
  const { items, total } = await repository.listApplications(access, q, ALL);
  if (total > ALL.max) throw AppError.conflict(TOO_MANY_ROWS, 'EXPORT_TOO_LARGE');
  const names = seesNames(user);
  const sheet: SheetRow[] = [{ cells: APPLICATION_HEADINGS, bold: true }, ...items.map((r) => ({ cells: applicationCells(r, names) }))];
  return { fileName: `IPP_Officer_Applications_${today()}.xlsx`, data: await book('Applications', sheet) };
}

const BATCH_HEADINGS = [
  'Batch code',
  'Batch',
  'District',
  'Centre',
  'Centre code',
  'Capacity',
  'Students',
  'Batch status',
  'Start date',
  'End date',
  'Delivery mode',
  'Technology',
  'Where they are now',
  'To decide',
  'Approved by COEP',
  'Sent by',
  'Received on',
];

const batchCells = (b: BatchListRow, names: boolean): (string | null)[] => [
  b.code,
  b.name,
  text(b.districtName),
  text(b.centreName),
  text(b.centreCode),
  count(b.size),
  count(b.students),
  BATCH_STATUS[b.status] ?? b.status,
  day(b.startDate),
  day(b.endDate),
  DELIVERY_MODE[b.deliveryMode] ?? text(b.deliveryMode),
  text(b.technologyName),
  places(b.stages),
  count(b.toDecide),
  count(b.coepApproved),
  /* The IPP Auditor who sent it, by name for a user who sees names. */
  names && b.sentBy ? b.sentBy : 'IPP Auditor',
  dateTime(b.receivedAt),
];

/* The Batches list as the user may see it (IPP_Officer_Batches_YYYY-MM-DD.xlsx, the day here). */
export async function batchesExport(user: PanelUser, q: ListBatchesQuery): Promise<{ fileName: string; data: Buffer }> {
  const { access } = await accessNow(user);
  const { items, total } = await repository.listBatches(access, q, ALL);
  if (total > ALL.max) throw AppError.conflict(TOO_MANY_ROWS, 'EXPORT_TOO_LARGE');
  const names = seesNames(user);
  const sheet: SheetRow[] = [{ cells: BATCH_HEADINGS, bold: true }, ...items.map((b) => ({ cells: batchCells(b, names) }))];
  return { fileName: `IPP_Officer_Batches_${today()}.xlsx`, data: await book('Batches', sheet) };
}
