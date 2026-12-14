import { env } from '../../config/env';
import { rows, transaction } from '../../db/pool';
import { can, type PanelUser } from '../../http/auth';
import { AppError } from '../../http/errors';
import { today } from '../../lib/dates';
import { detailsPdf, listPdf, type PdfRecord } from '../../lib/pdf';
import { SHEET_MAX_ROWS, xlsxBook, type SheetRow } from '../../lib/xlsx';
import { fieldText, namesOf } from '../../program/form';
import { loadProgram, type ProgramDocument, type ProgramField } from '../../program/masters';
import { aadhaarForExport, formOf, type Application } from '../panel/common';
import { checkPdfSize, isContactField, tableOf, type PdfLayout } from '../panel/export-common';
import { STAGE_LABELS, STAGES, type BatchStatus, type Stage } from './officer.access';
import { officerRepository as repository, type ApplicationListRow, type BatchListRow, type EventRow } from './officer.repository';
import type { DashboardQuery, ListApplicationsQuery, ListBatchesQuery } from './officer.schemas';
import { accessNow, dashboard } from './officer.service';

/*
 * The officers' lists as Excel workbooks and PDFs: Applications and Batches, every row the list shows over all its pages,
 * with the same view, filters, search and order (page and limit are not used), and the dashboard's "By centre". The
 * Applications also carry each form's answers (every active field, and a switched-off one some listed student answered) and
 * which documents are uploaded; the Aadhaar number in full, as every export has it; mobile numbers and e-mails only for a
 * user with "Students: Export" (students.export), which no officer's role has. Who decided by role alone for an officer, as on
 * the screen (portal hooks/useShowNames). Read only: nothing is written, not even a log of the download.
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

/* The form's fields the list already shows (District, Category, Technology): not again among the answers. */
const IN_LIST = new Set(['district_id', 'caste_id', 'technology']);
/* A date the form keeps as YYYY-MM-DD: DD/MM/YYYY. */
const formDay = (v: string) => v.replace(/^(\d{4})-(\d{2})-(\d{2})$/, '$3/$2/$1');

interface FormRow extends Application {
  first_name: string;
  last_name: string;
  email: string;
  mobile: string;
}
interface Forms {
  /* Each form's answers as its page shows them, by field key (the Aadhaar number in full). */
  texts: Map<string, Map<string, string>>;
  /* Every active field, and a switched-off one some listed student answered, in the form's order (contact ones only with `contact`). */
  fields: ProgramField[];
  /* The documents asked for now, and any other one a listed student uploaded, in their order. */
  documents: ProgramDocument[];
  uploaded: Map<string, Set<string>>;
}

/* The answers and uploads of the listed forms, read in one read-only snapshot. */
async function formsOf(ids: string[], contact: boolean): Promise<Forms> {
  return transaction(async (db) => {
    await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    const [program, places, forms, files] = await Promise.all([
      loadProgram(db),
      rows<{ kind: 'centre' | 'district'; id: string; name: string }>(
        `SELECT 'centre' AS kind, id::text, name FROM centres UNION ALL SELECT 'district', id::text, name FROM districts`,
        [],
        db,
      ),
      rows<FormRow>(
        `SELECT p.id, p.status, p.data, p.aadhaar_enc, p.aadhaar_last4, p.basic_completed_at, p.main_completed_at, p.submitted_at,
                p.registration_code, p.registration_number, p.approval_stage, p.batch_id,
                a.first_name, a.last_name, a.email, a.mobile
         FROM applications p JOIN student_accounts a ON a.id = p.account_id
         WHERE p.id = ANY($1::uuid[])`,
        [ids],
        db,
      ),
      rows<{ application_id: string; document_code: string }>(
        `SELECT application_id, document_code FROM application_files WHERE application_id = ANY($1::uuid[])`,
        [ids],
        db,
      ),
    ]);
    const centres = new Map(places.filter((p) => p.kind === 'centre').map((p) => [p.id, p.name]));
    const districts = new Map(places.filter((p) => p.kind === 'district').map((p) => [p.id, p.name]));
    const texts = new Map<string, Map<string, string>>();
    for (const p of forms) {
      const form = formOf(p, program);
      form.first_name ||= p.first_name;
      form.last_name ||= p.last_name;
      form.email ||= p.email;
      form.mobile_number ||= p.mobile;
      const names = namesOf(program, form, {
        centre: centres.get((form.centre_id ?? '').toLowerCase()) ?? null,
        district: districts.get((form.district_id ?? '').toLowerCase()) ?? null,
      });
      const aadhaar = aadhaarForExport(p);
      texts.set(
        p.id,
        new Map(
          program.fields.map((f) => {
            const v = fieldText(program, f, form, names, aadhaar).trim();
            return [f.key, f.type === 'DATE' ? formDay(v) : v];
          }),
        ),
      );
    }
    const answered = [...texts.values()];
    const fields = program.fields.filter(
      (f) => ((f.isActive && !f.isDeleted) || answered.some((t) => t.get(f.key))) && (contact || !isContactField(f)),
    );
    const uploaded = new Map<string, Set<string>>();
    for (const f of files) uploaded.set(f.application_id, (uploaded.get(f.application_id) ?? new Set()).add(f.document_code));
    const order = program.documentOrder();
    const codes = new Set([...program.documents().map((d) => d.code), ...files.map((f) => f.document_code)]);
    const documents = [...codes]
      .flatMap((c) => program.document(c) ?? [])
      .sort((x, y) => (order.get(x.code) ?? 0) - (order.get(y.code) ?? 0));
    return { texts, fields, documents, uploaded };
  });
}

/* Every application of the list as the user may see it, with their answers. */
async function applicationRows(user: PanelUser, q: ListApplicationsQuery) {
  const { access } = await accessNow(user);
  const { items, total } = await repository.listApplications(access, q, ALL);
  if (total > ALL.max) throw AppError.conflict(TOO_MANY_ROWS, 'EXPORT_TOO_LARGE');
  const contact = can(user, 'students.export');
  return { items, names: seesNames(user), contact, forms: await formsOf(items.map((r) => r.id), contact) };
}
const answer = (forms: Forms, id: string, key: string) => forms.texts.get(id)?.get(key) || MISSING;
const hasDocument = (forms: Forms, id: string, code: string) => forms.uploaded.get(id)?.has(code) ?? false;

/*
 * The Applications list as the user may see it (IPP_Officer_Applications_YYYY-MM-DD.xlsx, the day here): the list's columns,
 * then each form's answers and Yes / No for each document.
 */
export async function applicationsExport(user: PanelUser, q: ListApplicationsQuery): Promise<{ fileName: string; data: Buffer }> {
  const { items, names, forms } = await applicationRows(user, q);
  const answers = forms.fields.filter((f) => !IN_LIST.has(f.key));
  const heading = [...APPLICATION_HEADINGS, ...answers.map((f) => f.labelEn), ...forms.documents.map((d) => d.nameEn)];
  const sheet: SheetRow[] = [
    { cells: heading, bold: true },
    ...items.map((r) => ({
      cells: [
        ...applicationCells(r, names),
        ...answers.map((f) => answer(forms, r.id, f.key)),
        ...forms.documents.map((d) => (hasDocument(forms, r.id, d.code) ? 'Yes' : 'No')),
      ],
    })),
  ];
  return { fileName: `IPP_Officer_Applications_${today()}.xlsx`, data: await book('Applications', sheet) };
}

/*
 * The same as a PDF: a table of the main columns (list), or a block per application with every answer, where it is and its
 * documents (details). IPP_Officer_Applications[_Details]_YYYY-MM-DD.pdf.
 */
export async function applicationsPdf(user: PanelUser, q: ListApplicationsQuery, layout: PdfLayout): Promise<{ fileName: string; data: Buffer }> {
  const { items, names, contact, forms } = await applicationRows(user, q);
  checkPdfSize(items.length, layout);
  const shown = (key: string) => forms.fields.some((f) => f.key === key);
  const title = 'Officer applications';
  const lines = [`${items.length} application${items.length === 1 ? '' : 's'}`];
  if (layout === 'details') {
    const records: PdfRecord[] = items.map((r) => {
      const [, , district, batchCode, batch, category, centre, centreCode, technology, documents, stage, since, step, by, reason, on] =
        applicationCells(r, names);
      return {
        heading: r.name,
        sub: `Registration ID: ${r.registrationId}`,
        sections: [
          { title: 'Registration form', fields: forms.fields.map((f): [string, string] => [f.labelEn, answer(forms, r.id, f.key)]) },
          {
            title: 'Where the form is',
            fields: (
              [
                ['District', district],
                ['Category', category],
                ['Batch code', batchCode],
                ['Batch', batch],
                ['Centre', centreCode && centreCode !== MISSING ? `${centre} (${centreCode})` : centre],
                ['Technology', technology],
                ['Documents verified', documents],
                ['Stage', stage],
                ['In this stage since', since],
                ['Last step', step],
                ['Last step by', by],
                ['Reason', reason],
                ['Last step on', on],
              ] as [string, string | null][]
            ).map(([label, value]): [string, string] => [label, value ?? MISSING]),
          },
          {
            title: 'Documents',
            fields: forms.documents.map((d): [string, string] => [d.nameEn, hasDocument(forms, r.id, d.code) ? 'Uploaded' : 'Not uploaded']),
          },
        ],
      };
    });
    const data = await detailsPdf({ title: `${title} (details)`, lines, records });
    return { fileName: `IPP_Officer_Applications_Details_${today()}.pdf`, data };
  }
  const table = tableOf(
    [
      { label: '#', weight: 3 },
      'Registration ID',
      'Student',
      ...(contact ? ['Mobile'] : []),
      ...(shown('aadhaar_number') ? ['Aadhaar'] : []),
      'District',
      'Batch code',
      'Centre',
      'Technology',
      ...(shown('educational_status') ? ['Educational Status'] : []),
      'Stage',
      'Last step',
    ],
    items.map((r, i) => {
      const c = applicationCells(r, names);
      return [
        String(i + 1),
        r.registrationId,
        r.name,
        ...(contact ? [answer(forms, r.id, 'mobile_number')] : []),
        ...(shown('aadhaar_number') ? [answer(forms, r.id, 'aadhaar_number')] : []),
        c[2] ?? MISSING,
        c[3] ?? MISSING,
        c[6] ?? MISSING,
        c[8] ?? MISSING,
        ...(shown('educational_status') ? [answer(forms, r.id, 'educational_status')] : []),
        c[10] ?? MISSING,
        c[12] ?? MISSING,
      ];
    }),
  );
  return { fileName: `IPP_Officer_Applications_${today()}.pdf`, data: await listPdf({ title, lines, tables: [table] }) };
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

async function batchRows(user: PanelUser, q: ListBatchesQuery) {
  const { access } = await accessNow(user);
  const { items, total } = await repository.listBatches(access, q, ALL);
  if (total > ALL.max) throw AppError.conflict(TOO_MANY_ROWS, 'EXPORT_TOO_LARGE');
  return { items, names: seesNames(user) };
}

/* The Batches list as the user may see it (IPP_Officer_Batches_YYYY-MM-DD.xlsx, the day here). */
export async function batchesExport(user: PanelUser, q: ListBatchesQuery): Promise<{ fileName: string; data: Buffer }> {
  const { items, names } = await batchRows(user, q);
  const sheet: SheetRow[] = [{ cells: BATCH_HEADINGS, bold: true }, ...items.map((b) => ({ cells: batchCells(b, names) }))];
  return { fileName: `IPP_Officer_Batches_${today()}.xlsx`, data: await book('Batches', sheet) };
}

/* The same as a PDF table of the columns the list shows (IPP_Officer_Batches_YYYY-MM-DD.pdf). */
export async function batchesPdf(user: PanelUser, q: ListBatchesQuery): Promise<{ fileName: string; data: Buffer }> {
  const { items } = await batchRows(user, q);
  checkPdfSize(items.length, 'list');
  const table = tableOf(
    [
      { label: '#', weight: 3 },
      'Batch code',
      'Batch',
      'District',
      'Centre',
      { label: 'Students', weight: 7 },
      'Batch status',
      { label: 'Start date', weight: 8 },
      { label: 'End date', weight: 8 },
      'Where they are now',
      { label: 'To decide', weight: 6 },
      'Received on',
    ],
    items.map((b, i) => [
      String(i + 1),
      b.code,
      b.name,
      text(b.districtName),
      text(b.centreName),
      `${b.students} / ${b.size}`,
      BATCH_STATUS[b.status] ?? b.status,
      day(b.startDate),
      day(b.endDate),
      places(b.stages),
      count(b.toDecide),
      dateTime(b.receivedAt),
    ]),
  );
  const lines = [`${items.length} batch${items.length === 1 ? '' : 'es'}`];
  return { fileName: `IPP_Officer_Batches_${today()}.pdf`, data: await listPdf({ title: 'Officer batches', lines, tables: [table] }) };
}

/* ------------------------------------------------------------------------------------------- the dashboard's "By centre" */

const CENTRE_HEADINGS = ['Centre', 'Centre code', 'Applications', 'Enrolled', 'Batches'];

/* Each centre's applications, enrolled and batches, of the same scope as the dashboard (its centre, an officer's districts). */
async function centreRows(user: PanelUser, q: DashboardQuery) {
  const figures = await dashboard(user, q);
  const scope = [
    q.centreCode ? `Centre: ${figures.centres.find((c) => c.code === q.centreCode)?.name ?? q.centreCode}` : 'Every centre',
    ...(figures.districts ? [`Districts: ${figures.districts.map((d) => d.name).join(', ') || MISSING}`] : []),
  ].join(' · ');
  return { scope, body: figures.centres.map((c) => [c.name, c.code, count(c.applications), count(c.enrolled), count(c.batches)]) };
}

/* "By centre" as an Excel workbook (IPP_Officer_By_Centre_YYYY-MM-DD.xlsx). */
export async function centresExport(user: PanelUser, q: DashboardQuery): Promise<{ fileName: string; data: Buffer }> {
  const { body } = await centreRows(user, q);
  const sheet: SheetRow[] = [{ cells: CENTRE_HEADINGS, bold: true }, ...body.map((cells) => ({ cells }))];
  return { fileName: `IPP_Officer_By_Centre_${today()}.xlsx`, data: await book('By centre', sheet) };
}

/* The same as a PDF table (IPP_Officer_By_Centre_YYYY-MM-DD.pdf). */
export async function centresPdf(user: PanelUser, q: DashboardQuery): Promise<{ fileName: string; data: Buffer }> {
  const { scope, body } = await centreRows(user, q);
  const table = tableOf([{ label: 'Centre', weight: 30 }, 'Centre code', 'Applications', 'Enrolled', 'Batches'], body);
  return { fileName: `IPP_Officer_By_Centre_${today()}.pdf`, data: await listPdf({ title: 'By centre', lines: [scope], tables: [table] }) };
}
