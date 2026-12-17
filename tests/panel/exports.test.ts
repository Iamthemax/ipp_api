import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { pool } from '../../src/db/pool';
import { loadPanelUser, type PanelUser } from '../../src/http/auth';
import { applicantsPdfModel } from '../../src/modules/panel/applicants-export.service';
import { batchPdfModel } from '../../src/modules/panel/batch-export.service';
import { batchListQuery } from '../../src/modules/panel/batches.schemas';
import { approvalStatusText } from '../../src/modules/panel/export-common';
import { batchesPdfModel } from '../../src/modules/panel/list-exports.service';
import { closeDatabase, resetDatabase } from '../helpers/db';
import { tableLayout } from '../helpers/pdf-table';
import { districtId, makeApplication, makeBatch, makeCentre, makePanelUser, type TestPanelUser } from '../helpers/factory';
import { bytes, get, post, put, unzip } from './helpers';

/*
 * The exports beside the lists (Excel and PDF) and the Educational Status filter of the Centre Auditor's dashboard:
 * GET /manage/dashboard|summary|applicants?educational_status=…, /manage/applicants/export.pdf, /manage/applicants/trash/export.*,
 * /manage/batches/export.*, /manage/batches/:id/export.pdf, /manage/batch-removals/export.*. No dashboard has an export (the
 * Centre Auditor's, the officers', the Super Admin's Overview): 404. Every export only reads.
 */

let superAdmin: TestPanelUser;
let auditor: TestPanelUser;
let centre: string;
beforeEach(async () => {
  await resetDatabase();
  superAdmin = await makePanelUser('ADMIN', { name: 'Super Admin' });
  centre = await makeCentre({ name: 'Nashik Center', code: 'NC-1' });
  auditor = await makePanelUser('CENTRE', { name: 'Centre Auditor', centres: [centre] });
});
afterAll(closeDatabase);

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const PDF = 'application/pdf';
const user = async (u: TestPanelUser): Promise<PanelUser> => (await loadPanelUser(u.id))!;

/* ------------------------------------------------------------------------------------------------------ the files */

const unescapeXml = (v: string) => v.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
const columnIndex = (name: string) => [...name].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;

/* Every sheet of a workbook by name: its heading and its rows by heading; and every part's text. */
async function workbook(file: Buffer) {
  const parts = await unzip(file);
  const part = (name: string) => parts.find((p) => p.name === name)!.content.toString('utf8');
  const names = [...part('xl/workbook.xml').matchAll(/<sheet name="([^"]+)"/g)].map((m) => unescapeXml(m[1]!));
  const sheets = new Map<string, { head: string[]; rows: Record<string, string>[] }>();
  names.forEach((name, i) => {
    const xml = part(`xl/worksheets/sheet${i + 1}.xml`);
    expect(xml).not.toMatch(/<f[ >]|<v>/);
    const table: string[][] = [];
    for (const [, r, body] of xml.matchAll(/<row r="(\d+)">([\s\S]*?)<\/row>/g)) {
      const row: string[] = [];
      for (const [, col, text] of body!.matchAll(/<c r="([A-Z]+)\d+" t="inlineStr"[^>]*><is><t xml:space="preserve">([\s\S]*?)<\/t><\/is><\/c>/g))
        row[columnIndex(col!)] = unescapeXml(text!);
      table[Number(r) - 1] = Array.from(row, (v) => v ?? '');
    }
    const [head = [], ...body] = table;
    sheets.set(name, { head, rows: body.map((r) => Object.fromEntries(head.map((h, c) => [h, r?.[c] ?? '']))) });
  });
  return { names, sheet: (name: string) => sheets.get(name)!, all: parts.map((p) => p.content.toString('utf8')).join('\n') };
}

async function excel(path: string, token: string) {
  const res = await bytes(path, token);
  expect(res.status, `${path}: ${JSON.stringify(res.body?.error ?? '')}`).toBe(200);
  expect(res.headers['content-type']).toContain(XLSX);
  return { disposition: res.headers['content-disposition'] as string, ...(await workbook(res.body as Buffer)) };
}

/* A PDF: its type, name and first bytes; how many pages it has (pdfkit writes each page's dictionary unpacked). */
async function pdf(path: string, token: string) {
  const res = await bytes(path, token);
  expect(res.status, `${path}: ${String(res.status)}`).toBe(200);
  expect(res.headers['content-type']).toContain(PDF);
  const data = res.body as Buffer;
  expect(data.subarray(0, 5).toString()).toBe('%PDF-');
  const pages = data.toString('latin1').match(/\/Type \/Page\b(?!s)/g)?.length ?? 0;
  return { disposition: res.headers['content-disposition'] as string, pages, size: data.length };
}

const DATED = (base: string, ext: string) => new RegExp(`^attachment; .*${base}_\\d{4}-\\d{2}-\\d{2}\\.${ext}`);

/* ------------------------------------------------------------------------------------------- Educational Status */

describe('Educational Status: the dashboard, the summary and the student list', () => {
  it('counts and lists only the forms of the chosen status; blank is every status; another value is 422', async () => {
    await makeApplication('SUBMITTED', { centre, by: superAdmin, values: { educational_status: 'Third Year' } });
    await makeApplication('SUBMITTED', { centre, by: superAdmin, values: { educational_status: 'Final Year' } });
    await makeApplication('SUBMITTED', { centre, by: superAdmin, values: { educational_status: 'Final Year' } });
    await makeApplication('BATCH', { centre, by: superAdmin, values: { educational_status: 'Completed' } });

    const sum = (figures: { districts: { count: number }[] }) => figures.districts.reduce((n, d) => n + d.count, 0);
    const dashboard = async (q: string) => (await get(`/manage/dashboard${q}`, auditor.token)).body.data;
    expect(sum(await dashboard(''))).toBe(4);
    expect(sum(await dashboard('?educational_status=Final%20Year'))).toBe(2);
    expect(sum(await dashboard('?educational_status=Third+Year'))).toBe(1);
    expect(sum(await dashboard('?educational_status='))).toBe(4);

    /* The two cards of the Centre Auditor: Submitted with the Auditor (AWAITING) and Approved, waiting for a batch (BATCH). */
    const summary = async (q: string) => (await get(`/manage/summary${q}`, auditor.token)).body.data;
    expect((await summary('')).approvals).toMatchObject({ AWAITING: 3, BATCH: 1 });
    expect((await summary('?educational_status=Final%20Year')).approvals).toMatchObject({ AWAITING: 2, BATCH: 0 });
    expect((await summary('?educational_status=Completed')).approvals).toMatchObject({ AWAITING: 0, BATCH: 1 });
    expect((await summary('?educational_status=Completed')).total).toBe(1);

    const total = async (q: string) => (await get(`/manage/applicants?${q}`, auditor.token)).body.meta.total as number;
    expect(await total('educational_status=Final%20Year')).toBe(2);
    expect(await total('educational_status=Final%20Year&application_stage=AUDITOR')).toBe(2);
    expect(await total('educational_status=Completed&application_stage=BATCH')).toBe(1);

    for (const path of ['/manage/dashboard', '/manage/summary', '/manage/applicants']) {
      const res = await get(`${path}?educational_status=Second%20Year`, auditor.token);
      expect(res.status, path).toBe(422);
      expect(res.body.error.details).toEqual([expect.objectContaining({ field: 'query.educational_status' })]);
    }
  });
});

/* ---------------------------------------------------------------------------------------------- Student tracking */

describe('Student tracking as a PDF (GET /manage/applicants/export.pdf)', () => {
  it('a list or each student in detail, of the same filters; the Aadhaar number in full; Students: Export only', async () => {
    const a = await makeApplication('SUBMITTED', { centre, by: superAdmin, values: { educational_status: 'Final Year' } });
    await makeApplication('SUBMITTED', { centre, by: superAdmin, values: { educational_status: 'Completed' } });

    const list = await pdf('/manage/applicants/export.pdf?educational_status=Final%20Year', auditor.token);
    expect(list.disposition).toMatch(DATED('IPP_All_Applicants', 'pdf'));
    expect(list.pages).toBe(1);
    const details = await pdf('/manage/applicants/export.pdf?layout=details', auditor.token);
    expect(details.disposition).toMatch(DATED('IPP_All_Applicants_Details', 'pdf'));

    /* What is drawn: the filtered rows, with the full Aadhaar number and the mobile number. */
    const model = await applicantsPdfModel({ page: 1, limit: 25, educational_status: 'Final Year' } as never, await user(auditor));
    expect(model.filters).toContain('Educational Status: Final Year');
    const head = model.list.columns.map((c) => c.label);
    expect(head).toEqual(expect.arrayContaining(['Registration ID', 'Name', 'Mobile', 'Aadhaar', 'Educational Status']));
    expect(model.list.rows).toHaveLength(1);
    const row = Object.fromEntries(head.map((h, i) => [h, model.list.rows[0]![i]]));
    expect(row).toMatchObject({ Aadhaar: a.aadhaar, 'Educational Status': 'Final Year', Mobile: a.student.mobile });
    const form = model.details[0]!.sections.find((s) => s.title === 'Registration form')!;
    expect(form.fields).toEqual(expect.arrayContaining([['Aadhaar Number', a.aadhaar]]));

    /* A student in a batch: "Batch: name (code), district"; one in none: "-". */
    const b = await makeBatch({ centre, by: superAdmin, name: 'Nashik Batch 1', size: 3 });
    const inBatch = await makeApplication('DIVISION', { centre, by: superAdmin, batch: b, values: { educational_status: 'Final Year' } });
    const both = await applicantsPdfModel({ page: 1, limit: 25, educational_status: 'Final Year' } as never, await user(auditor));
    const batchOf = (name: string) =>
      both.details
        .find((d) => d.heading.includes(name))!
        .sections.flatMap((s) => s.fields)
        .find(([label]) => label === 'Batch')![1];
    expect(batchOf(inBatch.student.first_name)).toMatch(/^Nashik Batch 1 \(IPP-B-0001\), \S/);
    expect(batchOf(a.student.first_name)).toBe('-');

    const noExport = await makePanelUser({ permissions: ['students.view'] });
    expect((await bytes('/manage/applicants/export.pdf', noExport.token)).status).toBe(403);
    const bad = await get('/manage/applicants/export.pdf?layout=poster', auditor.token);
    expect(bad.status).toBe(422);
    expect(bad.body.error.details).toEqual([expect.objectContaining({ field: 'query.layout' })]);
  });
});

describe('The Trash as Excel and PDF (GET /manage/applicants/trash/export.*)', () => {
  it('only the students in the Trash; mobile and e-mail for everyone who may export it', async () => {
    const kept = await makeApplication('SUBMITTED', { centre, by: superAdmin });
    const binned = await makeApplication('SUBMITTED', { centre, by: superAdmin });
    await pool.query(`UPDATE student_accounts SET manage_deleted_at = now() WHERE id = $1`, [binned.student.id]);

    const book = await excel('/manage/applicants/trash/export.xlsx', superAdmin.token);
    expect(book.disposition).toMatch(DATED('IPP_Trash', 'xlsx'));
    expect(book.sheet('Applicants').rows.map((r) => r.Email)).toEqual([binned.student.email]);
    expect(book.all).not.toContain(kept.student.email);

    /* May delete and restore, without "Students: Export": the same file, mobile numbers and e-mails in full. */
    const deleter = await makePanelUser({ permissions: ['students.view', 'students.delete'] });
    const theirs = await excel('/manage/applicants/trash/export.xlsx', deleter.token);
    expect(theirs.sheet('Applicants').rows).toHaveLength(1);
    expect(theirs.sheet('Applicants').head).toEqual(expect.arrayContaining(['Email']));
    expect(theirs.all).toContain(binned.student.email);
    expect(theirs.all).toContain(binned.student.mobile);
    const model = await applicantsPdfModel({ page: 1, limit: 25 } as never, await user(deleter), { trash: true });
    const head = model.list.columns.map((c) => c.label);
    expect(head).toContain('Mobile');
    expect(model.list.rows[0]![head.indexOf('Mobile')]).toBe(binned.student.mobile);

    expect((await pdf('/manage/applicants/trash/export.pdf', deleter.token)).disposition).toMatch(DATED('IPP_Trash', 'pdf'));
    expect((await pdf('/manage/applicants/trash/export.pdf?layout=details', deleter.token)).disposition).toMatch(DATED('IPP_Trash_Details', 'pdf'));
    const exporter = await makePanelUser({ permissions: ['students.view', 'students.export'] });
    expect((await bytes('/manage/applicants/trash/export.xlsx', exporter.token)).status).toBe(403);
  });
});

/* -------------------------------------------------------------------------------------------------------- batches */

describe('The Batches list as Excel and PDF (GET /manage/batches/export.*)', () => {
  it('every batch of the list as filtered, over all its pages, with all its columns; of the user\'s centres only', async () => {
    const pune = await makeCentre({ name: 'Pune Center', code: 'PC-1', district: 'PUN' });
    const b1 = await makeBatch({ centre, by: superAdmin, name: 'Nashik Batch 1', size: 3 });
    await makeBatch({ centre, by: superAdmin, name: 'Nashik Batch 2', size: 3 });
    await makeBatch({ centre: pune, by: superAdmin, name: 'Pune Batch 1', size: 3 });
    await makeApplication('DIVISION', { centre, by: superAdmin, batch: b1 });

    const book = await excel('/manage/batches/export.xlsx?limit=1&page=2&sortBy=name&sortOrder=ASC', superAdmin.token);
    expect(book.disposition).toMatch(DATED('IPP_Batches', 'xlsx'));
    const { head, rows } = book.sheet('Batches');
    expect(head.slice(0, 4)).toEqual(['Sr. No.', 'Batch code', 'Batch name', 'District']);
    expect(head).toEqual(expect.arrayContaining(['Batch Execution Status', 'Where the students are', 'Start date', 'Created by']));
    /* Page and limit are not used: every batch, in the list's order. */
    /* Every export names a batch "name (code)". */
    expect(rows.map((r) => r['Batch name'])).toEqual(['Nashik Batch 1 (IPP-B-0001)', 'Nashik Batch 2 (IPP-B-0002)', 'Pune Batch 1 (IPP-B-0003)']);
    expect(rows[0]).toMatchObject({ 'Sr. No.': '1', Centre: 'Nashik Center', 'Batch size': '3', Students: '1', 'Places left': '2', 'Batch Execution Status': 'Batch Created' });
    expect(rows[0]!['Where the students are']).toBe('With Divisional Officer: 1');
    expect(rows[0]!['Created at']).toMatch(/^\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}$/);

    /* The same filters as the list; a Centre Auditor sees the batches of their centre only. */
    const searched = await excel('/manage/batches/export.xlsx?search=Pune', superAdmin.token);
    expect(searched.sheet('Batches').rows.map((r) => r['Batch name'])).toEqual(['Pune Batch 1 (IPP-B-0003)']);
    const theirs = await excel('/manage/batches/export.xlsx', auditor.token);
    expect(theirs.sheet('Batches').rows.map((r) => r['Batch name']).sort()).toEqual(['Nashik Batch 1 (IPP-B-0001)', 'Nashik Batch 2 (IPP-B-0002)']);

    expect((await pdf('/manage/batches/export.pdf?layout=list', auditor.token)).disposition).toMatch(DATED('IPP_Batches', 'pdf'));
    expect((await get('/manage/batches/export.xlsx?status=SOMETIME', auditor.token)).status).toBe(422);
    const none = await makePanelUser({ permissions: ['students.view'] });
    expect((await bytes('/manage/batches/export.pdf', none.token)).status).toBe(403);
  });
});

describe('Batch Approval Status on the Batches list PDF', () => {
  /* A moment where the program is run (Asia/Kolkata): DD/MM/YYYY, HH:MM (24-hour), the day and the time held together. */
  const ist = (at: string | Date) => {
    const zone = { timeZone: 'Asia/Kolkata', hourCycle: 'h23' } as const;
    const day = new Intl.DateTimeFormat('en-GB', zone).format(new Date(at));
    const time = new Intl.DateTimeFormat('en-GB', { ...zone, hour: '2-digit', minute: '2-digit' }).format(new Date(at));
    return `${day},\u00a0${time}`;
  };

  it('the text: a line per level, "Approved", its day and 24-hour time where the program is run, "n/m" while only some; "-" without students', () => {
    expect(
      approvalStatusText({
        lines: [
          /* 20:00 in London is 01:30 of the next day in India; 09:05 is 14:35 (no am/pm); 18:30 is midnight, 00:00. */
          { level: 'AUDITOR', name: 'TP Auditor', approved: 30, students: 30, at: new Date('2027-01-09T20:00:00Z') },
          { level: 'DIVISION', name: 'Divisional Officer', approved: 30, students: 30, at: new Date('2027-01-15T09:05:00Z') },
          { level: 'COEP', name: 'COEP', approved: 30, students: 30, at: new Date('2027-01-19T18:30:00Z') },
          { level: 'HEAD_OFFICE', name: 'Sarthi / Head Office', approved: 12, students: 30, at: null },
        ],
      }),
    ).toBe(
      [
        'TP Auditor Approved\u00a0– 10/01/2027,\u00a001:30',
        'Divisional Officer Approved\u00a0– 15/01/2027,\u00a014:35',
        'COEP Approved\u00a0– 20/01/2027,\u00a000:00',
        'Sarthi / Head Office: 12/30',
      ].join('\n'),
    );
    expect(approvalStatusText(null)).toBe('-');
  });

  it('a column before the batch\'s status, as the Batches page shows it; the Excel is not changed', async () => {
    const b1 = await makeBatch({ centre, by: superAdmin, name: 'Nashik Batch 1', size: 3 });
    await makeBatch({ centre, by: superAdmin, name: 'Nashik Batch 2', size: 3 });
    const first = await makeApplication('DIVISION', { centre, by: superAdmin, batch: b1 });
    const second = await makeApplication('DIVISION', { centre, by: superAdmin, batch: b1 });
    const officer = await makePanelUser({ permissions: ['officer.view', 'officer.division'] }, { name: 'DO One' });
    await pool.query(`INSERT INTO panel_user_districts (user_id, district_id) VALUES ($1, $2)`, [officer.id, await districtId()]);
    const approve = async (id: string) => expect((await post(`/manage/officer/applications/${id}/approve`, officer.token, {})).status).toBe(200);
    await approve(first.applicationId);

    const read = async () => {
      const model = await batchesPdfModel(batchListQuery.parse({ sortBy: 'name', sortOrder: 'ASC' }), await user(auditor), 'APPROVED');
      const table = model.tables[0]!;
      const head = table.columns.map((c) => c.label);
      const listed = (await get('/manage/batches?sortBy=name&sortOrder=ASC', auditor.token)).body.data;
      return { head, table, listed, cell: (row: number) => table.rows[row]![head.indexOf('Batch Approval Status')] };
    };
    const one = await read();
    expect(one.head.slice(5, 9)).toEqual(['Technology', 'Students', 'Batch Approval Status', 'Batch Execution Status']);
    expect(one.table.columns.find((c) => c.label === 'Batch Approval Status')).toMatchObject({ lines: true });
    /* One of two approved by the Divisional Officer: the TP Auditor's line, then "Divisional Officer: 1/2". */
    const status = one.listed[0].approval_status;
    expect(status.lines).toMatchObject([{ level: 'AUDITOR' }, { level: 'DIVISION', approved: 1, students: 2, at: null }]);
    expect(one.cell(0)).toBe(`TP Auditor Approved\u00a0– ${ist(status.lines[0].at)}\nDivisional Officer: 1/2`);
    /* No students: no status. */
    expect(one.listed[1].approval_status).toBeNull();
    expect(one.cell(1)).toBe('-');

    await approve(second.applicationId);
    const both = await read();
    const [auditorLine, divisionLine] = both.listed[0].approval_status.lines;
    expect(both.cell(0)).toBe(`TP Auditor Approved\u00a0– ${ist(auditorLine.at)}\nDivisional Officer Approved\u00a0– ${ist(divisionLine.at)}`);
    /* The page still holds a date on one line in every date column, and every word of the new column on one line. */
    const layout = tableLayout(one.table);
    for (const label of ['Start date', 'End date']) expect(layout.fits(label, '00/00/0000'), label).toBe(true);
    expect(layout.fits('Batch Execution Status', 'Scheduled')).toBe(true);
    for (const word of one.cell(0)!.split(/[ \n]/)) expect(layout.fits('Batch Approval Status', word), word).toBe(true);
    /* Its widest word: a day with its time, never split. */
    expect(layout.fits('Batch Approval Status', '00/00/0000,\u00a000:00')).toBe(true);

    expect((await pdf('/manage/batches/export.pdf?layout=list', auditor.token)).pages).toBeGreaterThan(0);
    expect((await excel('/manage/batches/export.xlsx', auditor.token)).sheet('Batches').head).not.toContain('Batch Approval Status');
  });
});

describe("A batch's students as a PDF (GET /manage/batches/:id/export.pdf)", () => {
  it('a list or each student in detail; mobile numbers kept as in the batch Excel; the Aadhaar number in full', async () => {
    const b = await makeBatch({ centre, by: superAdmin, name: 'Nashik Batch 1', size: 3 });
    const a = await makeApplication('DIVISION', { centre, by: superAdmin, batch: b });

    const list = await pdf(`/manage/batches/${b}/export.pdf`, auditor.token);
    expect(list.disposition).toMatch(/filename="Nashik_Batch_1\.pdf"/);
    const details = await pdf(`/manage/batches/${b}/export.pdf?layout=details`, auditor.token);
    expect(details.disposition).toMatch(/filename="Nashik_Batch_1_Details\.pdf"/);

    const model = await batchPdfModel(b, 'APPROVED');
    const head = model.list.columns.map((c) => c.label);
    const row = Object.fromEntries(head.map((h, i) => [h, model.list.rows[0]![i]]));
    expect(row).toMatchObject({ Mobile: a.student.mobile, Aadhaar: a.aadhaar, 'Approval stage': 'With Divisional Officer' });
    expect(model.lines).toEqual(expect.arrayContaining(['Batch name: Nashik Batch 1 (IPP-B-0001)', 'Total students in this batch: 1']));
    const sections = model.records[0]!.sections.map((s) => s.title);
    expect(sections).toEqual(['Registration form', 'In the batch', 'Documents']);

    const viewer = await makePanelUser({ permissions: ['batches.view'] });
    expect((await bytes(`/manage/batches/${b}/export.pdf`, viewer.token)).status).toBe(403);
    expect((await get(`/manage/batches/${b}/export.pdf?layout=poster`, auditor.token)).status).toBe(422);
    const elsewhere = await makePanelUser('CENTRE', { centres: [await makeCentre({ name: 'Other', code: 'OT-1' })] });
    expect((await bytes(`/manage/batches/${b}/export.pdf`, elsewhere.token)).status).toBe(404);
  });
});

describe('Batch removals as Excel and PDF (GET /manage/batch-removals/export.*)', () => {
  it('every record as searched, while the Super Admin shows them; 403 RECORDS_OFF otherwise', async () => {
    const b = await makeBatch({ centre, by: superAdmin, name: 'Nashik Batch 1', size: 3 });
    const back = await makeApplication('RETURNED', { centre, by: superAdmin, batch: b });
    const res = await post(`/manage/batches/${b}/remove`, auditor.token, { ids: [back.student.id], reason: 'Documents to be corrected' });
    expect(res.status).toBe(200);

    expect((await bytes('/manage/batch-removals/export.xlsx', auditor.token)).status).toBe(403);
    expect((await put('/manage/settings/batch-removals', superAdmin.token, { visible: true })).status).toBe(200);
    const book = await excel('/manage/batch-removals/export.xlsx', auditor.token);
    expect(book.disposition).toMatch(DATED('IPP_Batch_Removals', 'xlsx'));
    const { head, rows } = book.sheet('Batch removals');
    expect(head).toEqual(['Sr. No.', 'When', 'What', 'Batch code', 'Batch name', 'Batch dissolved', 'Centre', 'Student', 'Registration ID', 'Reason', 'By']);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ What: 'Removed from batch', 'Batch name': 'Nashik Batch 1 (IPP-B-0001)', 'Batch dissolved': 'No', Reason: 'Documents to be corrected', By: 'Centre Auditor' });
    expect((await excel('/manage/batch-removals/export.xlsx?search=nothing-like-this', auditor.token)).sheet('Batch removals').rows).toEqual([]);
    expect((await pdf('/manage/batch-removals/export.pdf?layout=list', auditor.token)).disposition).toMatch(DATED('IPP_Batch_Removals', 'pdf'));
  });
});

/* ------------------------------------------------------------------------------------------------------ dashboards */

describe('No dashboard has an export', () => {
  it("the Centre Auditor's dashboard, the officers' dashboard and the Super Admin's Overview: 404 for every login", async () => {
    const officer = await makePanelUser({ permissions: ['officer.view'] });
    const paths = [
      '/manage/dashboard/export.xlsx',
      '/manage/dashboard/export.pdf',
      '/manage/officer/dashboard/export.xlsx',
      '/manage/officer/dashboard/export.pdf',
      '/manage/overview/export.xlsx',
      '/manage/overview/export.pdf',
    ];
    for (const path of paths)
      for (const who of [superAdmin, auditor, officer]) expect((await bytes(path, who.token)).status, path).toBe(404);
  });
});

/* ------------------------------------------------------------------------------------------------- writes nothing */

describe('every export only reads', () => {
  it('writes no row: no audit log of the download, nothing else changed', async () => {
    const b = await makeBatch({ centre, by: superAdmin, name: 'Nashik Batch 1', size: 3 });
    await makeApplication('DIVISION', { centre, by: superAdmin, batch: b });
    const binned = await makeApplication('SUBMITTED', { centre, by: superAdmin });
    await pool.query(`UPDATE student_accounts SET manage_deleted_at = now() WHERE id = $1`, [binned.student.id]);
    await put('/manage/settings/batch-removals', superAdmin.token, { visible: true });
    const state = async () =>
      (
        await pool.query(
          `SELECT (SELECT count(*) FROM audit_logs) AS audits,
                  (SELECT md5(string_agg(t::text, '' ORDER BY t.id)) FROM applications t) AS applications,
                  (SELECT md5(string_agg(t::text, '' ORDER BY t.id)) FROM student_accounts t) AS accounts,
                  (SELECT md5(string_agg(t::text, '' ORDER BY t.id)) FROM batches t) AS batches,
                  (SELECT count(*) FROM batch_removals) AS removals`,
        )
      ).rows[0];
    const before = await state();
    const paths = [
      '/manage/applicants/export.pdf',
      '/manage/applicants/export.pdf?layout=details',
      '/manage/applicants/trash/export.xlsx',
      '/manage/applicants/trash/export.pdf?layout=details',
      '/manage/batches/export.xlsx',
      '/manage/batches/export.pdf',
      `/manage/batches/${b}/export.pdf`,
      `/manage/batches/${b}/export.pdf?layout=details`,
      '/manage/batch-removals/export.xlsx',
      '/manage/batch-removals/export.pdf',
    ];
    for (const path of paths) expect((await bytes(path, superAdmin.token)).status, path).toBe(200);
    expect(await state()).toEqual(before);
  });
});
