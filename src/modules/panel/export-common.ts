import { env } from '../../config/env';
import { one, type Db, pool } from '../../db/pool';
import { AppError } from '../../http/errors';
import { PDF_MAX_RECORDS, PDF_MAX_ROWS, PDF_TOO_LARGE, type PdfColumn, type PdfTable } from '../../lib/pdf';
import type { Sheet, SheetRow } from '../../lib/xlsx';
import type { BatchApproval } from '../../program/approval';
import { APPLICATION_STAGES, STAGES, type ApplicationStage, type Stage } from '../../program/constants';
import type { StudentListQuery } from './students.schemas';

/*
 * What the panel's exports (Excel and PDF) share: the filters a file was made with, and a sheet or a PDF table from a heading
 * and rows. Every export carries the mobile numbers, e-mails and Aadhaar numbers in full, for every user who may make it. Every
 * export only reads: nothing is written, not even a log of the download.
 */

export const MISSING = '-';
export type PdfLayout = 'list' | 'details';

/* A batch as every export names it: "Pune Batch 1 (IPP-B-0001)"; the name alone without a code, MISSING without a name. */
export const batchLabel = (name: string | null | undefined, code: string | null | undefined): string =>
  name ? (code ? `${name} (${code})` : name) : MISSING;

const approvalClock = new Intl.DateTimeFormat('en-GB', {
  timeZone: env.APP_TIMEZONE,
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
/*
 * A batch's Batch Approval Status as the Batches pages show it, for the column of their PDF list (PdfColumn lines): a line per
 * level, "COEP Approved – 20/01/2027, 14:35" (the day and 24-hour time of its latest approval, where the program is run) once
 * it has approved every student, "Sarthi / Head Office: 12/30" while only some; MISSING for a batch without students. As on the
 * screen, a no-break space before the dash, so a narrow column never starts a line with it, and one between the day and its
 * time, so they stay together.
 */
export function approvalStatusText(a: BatchApproval | null | undefined): string {
  if (!a?.lines.length) return MISSING;
  const when = (at: Date) => {
    const p = Object.fromEntries(approvalClock.formatToParts(at).map((x) => [x.type, x.value]));
    return `${p.day}/${p.month}/${p.year},\u00a0${p.hour}:${p.minute}`;
  };
  return a.lines.map((l) => (l.at ? `${l.name} Approved\u00a0– ${when(l.at)}` : `${l.name}: ${l.approved}/${l.students}`)).join('\n');
}
/*
 * Its column of a PDF list. No fit text: one as wide as "Approved – 00/00/0000, 00:00" would leave the fit columns more than the
 * page's share (pdf.ts widthsOf), and the dates of every column would break. Its longest line makes it as wide as the widest
 * columns, and no word of it is wider than that (the widest, "00/00/0000, 00:00", is kept on one line).
 */
export const APPROVAL_STATUS_COLUMN: PdfColumn = { label: 'Batch Approval Status', lines: true };

/* Refused when a PDF would be too long to be of use: the Excel workbook holds them all. */
export function checkPdfSize(rows: number, layout: PdfLayout) {
  if (rows > (layout === 'details' ? PDF_MAX_RECORDS : PDF_MAX_ROWS)) throw AppError.conflict(PDF_TOO_LARGE, 'EXPORT_TOO_LARGE');
}

/* A file's name: what it is and today's day, e.g. IPP_Batches_2026-12-14.pdf. */
export const fileName = (base: string, day: string, extension: 'xlsx' | 'pdf') => `${base}_${day}.${extension}`;

/* Columns as wide as their longest text, within limits. */
export function widthsOf(rows: SheetRow[]): number[] {
  const widths: number[] = [];
  for (const row of rows) row.cells.forEach((v, c) => (widths[c] = Math.max(widths[c] ?? 10, Math.min([...(v ?? '')].length + 2, 50))));
  return widths;
}
/* One sheet of a heading and rows; the heading stays in view, with Excel's filter buttons on it. */
export function sheetOf(name: string, header: string[], body: string[][]): Sheet {
  const all: SheetRow[] = [{ cells: header, bold: true }, ...body.map((cells) => ({ cells }))];
  return { name, rows: all, widths: widthsOf(all), header: true };
}
/* The same as a table of a PDF list. */
export const tableOf = (header: (string | PdfColumn)[], rows: string[][], heading?: string): PdfTable => ({
  heading,
  columns: header.map((h) => (typeof h === 'string' ? { label: h } : h)),
  rows,
});

/* The sorts of the student list, as Student tracking names them. */
const SORTS: Record<string, string> = {
  'name:ASC': 'Alphabetically (A-Z)',
  'name:DESC': 'Alphabetically (Z-A)',
  'createdAt:ASC': 'Date (Old First)',
};

/*
 * The search and filters a student list was exported with, as one line ("Filters: …"); none = every student. The names of a
 * district, centre, technology, gender and category are read as they are now.
 */
export async function studentFilterLine(q: StudentListQuery, db: Db = pool): Promise<string> {
  const names = await one<{ district: string | null; centre: string | null; technology: string | null; gender: string | null; caste: string | null }>(
    `SELECT (SELECT name FROM districts WHERE id = uuid_or_null($1)) AS district,
            (SELECT name FROM centres WHERE id = uuid_or_null($2)) AS centre,
            (SELECT name_en FROM program_options WHERE id = uuid_or_null($3)) AS technology,
            (SELECT name_en FROM program_options WHERE id = uuid_or_null($4)) AS gender,
            (SELECT coalesce(name_mr, name_en) FROM program_options WHERE id = uuid_or_null($5)) AS caste`,
    [q.district_id ?? '', q.centre_id ?? '', q.technology_id ?? '', q.gender_id ?? '', q.caste_id ?? ''],
    db,
  );
  const parts: string[] = [];
  const add = (label: string, value: string | null | undefined) => {
    if (value) parts.push(`${label}: ${value}`);
  };
  add('Search', q.search ? `"${q.search}"` : null);
  add('Name', q.name);
  add('Mobile', q.mobile);
  add('District', q.district_id ? (names?.district ?? q.district_id) : null);
  add('Category', q.caste_id ? (names?.caste ?? q.caste_id) : null);
  add('Technology', q.technology_id ? (names?.technology ?? q.technology_id) : null);
  add('Gender', q.gender_id ? (names?.gender ?? q.gender_id) : null);
  add('Disability Above 40%', q.disability);
  add('Educational Status', q.educational_status);
  add('Centre', q.centre_id ? (names?.centre ?? q.centre_id) : null);
  const at = q.application_stage;
  add('Stage of application', at ? (APPLICATION_STAGES[at as ApplicationStage] ?? STAGES[at as Stage] ?? at) : null);
  add('Stage', q.stage ? STAGES[q.stage] : null);
  add('Documents', q.documents ? (q.documents === 'VERIFIED' ? 'Verified' : 'Not verified') : null);
  add('Final verification', q.final ? (q.final === 'VERIFIED' ? 'Verified' : 'Not verified') : null);
  add('Follow-up', q.follow_up === 'NONE' ? 'Not followed up yet' : q.follow_up);
  add('Created from', q.created_from);
  add('Created to', q.created_to);
  add('Sorted', q.sortBy ? SORTS[`${q.sortBy}:${q.sortOrder ?? 'DESC'}`] : null);
  return parts.length ? `Filters: ${parts.join(' · ')}` : 'Filters: none (every student)';
}
