import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { pool } from '../../src/db/pool';
import { loadPanelUser } from '../../src/http/auth';
import { batchesPdfModel } from '../../src/modules/officer/officer.export';
import { listBatchesQuery } from '../../src/modules/officer/officer.schemas';
import { closeDatabase, resetDatabase } from '../helpers/db';
import { tableLayout } from '../helpers/pdf-table';
import { districtId, makeApplication, makeBatch, makeCentre, makePanelUser, type TestPanelUser } from '../helpers/factory';
import { bytes, get, post, unzip } from '../panel/helpers';

/*
 * GET /manage/officer/applications/export.xlsx and /manage/officer/batches/export.xlsx: the officers' lists over all their
 * pages as a workbook of one sheet, with the list's own filters and order; only what the list shows, read only.
 */
let admin: TestPanelUser;
let centre: string;
let batch: string;
let divisionOfficer: TestPanelUser;
let coep: TestPanelUser;
let auditor: TestPanelUser;

beforeEach(async () => {
  await resetDatabase();
  admin = await makePanelUser('ADMIN', { name: 'Super' });
  centre = await makeCentre();
  batch = await makeBatch({ centre, by: admin });
  divisionOfficer = await makePanelUser({ permissions: ['officer.view', 'officer.division'] }, { name: 'DO One' });
  coep = await makePanelUser({ permissions: ['officer.view', 'officer.coep'] }, { name: 'COEP One' });
  auditor = await makePanelUser({ permissions: ['batches.view', 'final_approved.view'] }, { name: 'Centre Auditor', centres: [centre] });
  await pool.query(`INSERT INTO panel_user_districts (user_id, district_id) VALUES ($1, $2)`, [divisionOfficer.id, await districtId()]);
});
afterAll(closeDatabase);

const BASE = '/manage/officer';
const inBatch = async () => (await makeApplication('DIVISION', { centre, by: admin, batch })).applicationId;

const unescapeXml = (v: string) => v.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
const columnIndex = (name: string) => [...name].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;

/* The one sheet of the workbook: its name, heading, rows by heading, and every part's text. */
async function read(file: Buffer) {
  const parts = await unzip(file);
  const part = (name: string) => parts.find((p) => p.name === name)!.content.toString('utf8');
  const [name] = [...part('xl/workbook.xml').matchAll(/<sheet name="([^"]+)"/g)].map((m) => unescapeXml(m[1]!));
  const xml = part('xl/worksheets/sheet1.xml');
  /* Every cell is text: never a number or a formula. */
  expect(xml).not.toMatch(/<f[ >]|<v>/);
  const table: string[][] = [];
  for (const [, r, body] of xml.matchAll(/<row r="(\d+)">([\s\S]*?)<\/row>/g)) {
    const row: string[] = [];
    for (const [, col, text] of body!.matchAll(/<c r="([A-Z]+)\d+" t="inlineStr"[^>]*><is><t xml:space="preserve">([\s\S]*?)<\/t><\/is><\/c>/g))
      row[columnIndex(col!)] = unescapeXml(text!);
    table[Number(r) - 1] = Array.from(row, (v) => v ?? '');
  }
  const [head, ...body] = table;
  return {
    name,
    head: head!,
    rows: body.map((r) => Object.fromEntries(head!.map((h, i) => [h, r[i] ?? '']))),
    all: parts.map((p) => p.content.toString('utf8')).join('\n'),
  };
}

async function exported(path: string, token: string) {
  const res = await bytes(path, token);
  expect(res.status).toBe(200);
  expect(res.headers['content-type']).toContain('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  return { disposition: res.headers['content-disposition'] as string, ...(await read(res.body as Buffer)) };
}

describe('Export of the Applications list', () => {
  it('every form the list shows over all its pages, in its order: the columns of the list first', async () => {
    const ids = [await inBatch(), await inBatch(), await inBatch()];
    const listed = [];
    for (let page = 1; page <= 3; page++)
      listed.push(...(await get(`${BASE}/applications?view=ALL&limit=1&page=${page}&sortBy=name&sortOrder=asc`, divisionOfficer.token)).body.data);
    expect(listed.map((a: { id: string }) => a.id).sort()).toEqual([...ids].sort());

    const book = await exported(`${BASE}/applications/export.xlsx?view=ALL&limit=1&page=2&sortBy=name&sortOrder=asc`, divisionOfficer.token);
    expect(book.disposition).toMatch(/^attachment; .*IPP_Officer_Applications_\d{4}-\d{2}-\d{2}\.xlsx/);
    expect(book.name).toBe('Applications');
    expect(book.head.slice(0, 16)).toEqual([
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
    ]);
    /* Page and limit are not used: all three, in the list's order. */
    expect(book.rows.map((r) => r['Registration ID'])).toEqual(listed.map((a: { registrationId: string }) => a.registrationId));
    const first = listed[0] as { name: string; district: { name: string }; batch: { code: string; name: string }; mobile: string; email: string };
    expect(book.rows[0]).toMatchObject({
      Student: first.name,
      District: first.district.name,
      'Batch code': first.batch.code,
      Batch: `${first.batch.name} (${first.batch.code})`,
      Stage: 'With Divisional Officer',
      'Last step': 'Received from IPP',
      'Last step by': '-',
    });
    expect(book.rows[0]!['In this stage since']).toMatch(/^\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}$/);
    /* For an officer too (no "Students: Export"): the mobile number and the e-mail, in full. */
    for (const a of listed as { mobile: string; email: string }[]) {
      expect(book.all).toContain(a.mobile);
      expect(book.all).toContain(a.email);
    }
  });

  it("then each form's answers, the Aadhaar number, mobile and e-mail in full, and Yes / No for each document", async () => {
    const made = await makeApplication('DIVISION', { centre, by: admin, batch, values: { educational_status: 'Final Year', father_name: 'रमेश पाटील' } });
    const book = await exported(`${BASE}/applications/export.xlsx?view=ALL`, divisionOfficer.token);
    const head = book.head;
    const row = book.rows[0]!;
    /* The answers follow the list's columns; the ones the list shows already (District, Category, Technology) are not again. */
    expect(head.slice(16)).toEqual(expect.arrayContaining(['First Name', 'Father Name', 'Aadhaar Number', 'Educational Status']));
    expect(head.filter((h) => h === 'District')).toHaveLength(1);
    expect(row).toMatchObject({ 'Father Name': 'रमेश पाटील', 'Educational Status': 'Final Year', 'Aadhaar Number': made.aadhaar });
    expect(book.all).not.toContain(`XXXX-XXXX-${made.aadhaar.slice(-4)}`);
    /* A column per document asked for: Yes by its upload record, else No. */
    const docs = (
      await pool.query<{ name: string; uploaded: boolean }>(
        `SELECT d.name_en AS name, EXISTS (SELECT 1 FROM application_files f WHERE f.application_id = $1 AND f.document_code = d.code) AS uploaded
         FROM program_documents d WHERE d.is_active AND d.deleted_at IS NULL`,
        [made.applicationId],
      )
    ).rows;
    const shownDocs = docs.filter((d) => head.includes(d.name));
    expect(shownDocs.length).toBeGreaterThan(0);
    for (const d of shownDocs) expect(row[d.name], d.name).toBe(d.uploaded ? 'Yes' : 'No');
    /* The mobile number and the e-mail for an officer as for the Super Admin. */
    expect(head).toEqual(expect.arrayContaining(['Mobile Number']));
    expect(book.all).toContain(made.student.mobile);
    expect(book.all).toContain(made.student.email);
    const forAdmin = await exported(`${BASE}/applications/export.xlsx?view=ALL`, admin.token);
    expect(forAdmin.head).toEqual(expect.arrayContaining(['Mobile Number']));
    expect(forAdmin.all).toContain(made.student.mobile);
  });

  it('as a PDF: a list or each form in detail, the same rows and rights; a bad layout is 422', async () => {
    await inBatch();
    for (const layout of ['list', 'details']) {
      const res = await bytes(`${BASE}/applications/export.pdf?view=ALL&layout=${layout}`, divisionOfficer.token);
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toContain('application/pdf');
      expect(res.headers['content-disposition']).toMatch(
        layout === 'details' ? /IPP_Officer_Applications_Details_\d{4}-\d{2}-\d{2}\.pdf/ : /IPP_Officer_Applications_\d{4}-\d{2}-\d{2}\.pdf/,
      );
      expect((res.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');
    }
    expect((await bytes(`${BASE}/applications/export.pdf`, auditor.token)).status).toBe(403);
    expect((await get(`${BASE}/applications/export.pdf?layout=poster`, divisionOfficer.token)).status).toBe(422);
  });

  it('follows the view and the filters; who decided is the role alone for an officer, with the name for the Super Admin', async () => {
    const approved = await inBatch();
    const waiting = await inBatch();
    expect((await post(`${BASE}/applications/${approved}/approve`, divisionOfficer.token, {})).status).toBe(200);
    const regOf = async (id: string) => (await get(`${BASE}/applications/${id}`, admin.token)).body.data.registrationId as string;

    const toDecide = await exported(`${BASE}/applications/export.xlsx?view=TO_DECIDE`, coep.token);
    expect(toDecide.rows.map((r) => r['Registration ID'])).toEqual([await regOf(approved)]);
    expect(toDecide.rows[0]).toMatchObject({ Stage: 'With COEP', 'Last step': 'Approved', 'Last step by': 'Divisional Officer' });
    expect(toDecide.all).not.toContain('DO One');

    const byAdmin = await exported(`${BASE}/applications/export.xlsx?view=ALL&stage=COEP`, admin.token);
    expect(byAdmin.rows.map((r) => r['Registration ID'])).toEqual([await regOf(approved)]);
    expect(byAdmin.rows[0]!['Last step by']).toBe('DO One (Divisional Officer)');

    const male = (await pool.query(`SELECT id FROM program_options WHERE kind = 'GENDER' AND code = 'Male'`)).rows[0].id as string;
    await pool.query(`UPDATE applications SET data = jsonb_set(data, '{gender}', '"Male"') WHERE id = $1`, [waiting]);
    const men = await exported(`${BASE}/applications/export.xlsx?view=ALL&genderId=${male}`, divisionOfficer.token);
    expect(men.rows.map((r) => r['Registration ID'])).toEqual([await regOf(waiting)]);
  });

  it('only what the officer sees: nothing of another district; refused without an officer permission; a bad filter is 422', async () => {
    await inBatch();
    const other = await makePanelUser({ permissions: ['officer.view', 'officer.division'] });
    const none = await exported(`${BASE}/applications/export.xlsx?view=ALL`, other.token);
    expect(none.rows).toEqual([]);
    expect(none.head[0]).toBe('Registration ID');
    expect((await bytes(`${BASE}/applications/export.xlsx`, auditor.token)).status).toBe(403);
    expect((await get(`${BASE}/applications/export.xlsx?genderId=x`, divisionOfficer.token)).status).toBe(422);
  });

  it('writes nothing', async () => {
    await inBatch();
    const counts = async () =>
      (
        await pool.query(
          `SELECT (SELECT count(*) FROM audit_logs) AS a, (SELECT count(*) FROM approval_events) AS e,
                  (SELECT md5(string_agg(t::text, '' ORDER BY t.id)) FROM applications t) AS p,
                  (SELECT md5(string_agg(t::text, '' ORDER BY t.id)) FROM batches t) AS b`,
        )
      ).rows[0];
    const before = await counts();
    await exported(`${BASE}/applications/export.xlsx?view=ALL`, divisionOfficer.token);
    await exported(`${BASE}/batches/export.xlsx`, divisionOfficer.token);
    expect(await counts()).toEqual(before);
  });
});

describe('Export of the Batches list', () => {
  it('every batch the list shows, with where its students are, how many wait, and how many COEP approved', async () => {
    const one1 = await inBatch();
    await inBatch();
    await post(`${BASE}/applications/${one1}/approve`, divisionOfficer.token, {});
    await post(`${BASE}/applications/${one1}/approve`, coep.token, {});
    const listed = (await get(`${BASE}/batches`, coep.token)).body.data as { code: string; name: string; district: { name: string }; centre: { name: string; code: string } }[];
    expect(listed).toHaveLength(1);

    const book = await exported(`${BASE}/batches/export.xlsx`, coep.token);
    expect(book.disposition).toMatch(/IPP_Officer_Batches_\d{4}-\d{2}-\d{2}\.xlsx/);
    expect(book.name).toBe('Batches');
    expect(book.head).toEqual([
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
    ]);
    /* COEP sees the batch by its one form past the Divisional Officer. */
    expect(book.rows).toHaveLength(1);
    expect(book.rows[0]).toMatchObject({
      'Batch code': listed[0]!.code,
      Batch: `${listed[0]!.name} (${listed[0]!.code})`,
      District: listed[0]!.district.name,
      Centre: listed[0]!.centre.name,
      'Centre code': listed[0]!.centre.code,
      'Batch status': 'Not started',
      'Approved by COEP': '1',
      'Sent by': 'TP Auditor',
    });
    const forAdmin = await exported(`${BASE}/batches/export.xlsx`, admin.token);
    expect(forAdmin.rows[0]).toMatchObject({
      Students: '2',
      'Where they are now': 'Divisional Officer 1 · Head Office 1',
      'Approved by COEP': '1',
    });
    expect(forAdmin.rows[0]!['Sent by']).not.toBe('TP Auditor');
    expect((await bytes(`${BASE}/batches/export.xlsx`, auditor.token)).status).toBe(403);
  });

  it('follows the search', async () => {
    await inBatch();
    const code = (await get(`${BASE}/batches`, divisionOfficer.token)).body.data[0].code as string;
    expect((await exported(`${BASE}/batches/export.xlsx?search=${encodeURIComponent(code)}`, divisionOfficer.token)).rows).toHaveLength(1);
    expect((await exported(`${BASE}/batches/export.xlsx?search=no-such-batch`, divisionOfficer.token)).rows).toEqual([]);
  });
});

describe('PDF of the Batches list', () => {
  it('the Batches list as a PDF table: the same rights', async () => {
    await inBatch();
    const res = await bytes(`${BASE}/batches/export.pdf?layout=list`, divisionOfficer.token);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/pdf');
    expect(res.headers['content-disposition']).toMatch(/IPP_Officer_Batches_\d{4}-\d{2}-\d{2}\.pdf/);
    expect((res.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');
    expect((await bytes(`${BASE}/batches/export.pdf`, auditor.token)).status).toBe(403);
  });

  it('Batch Approval Status before Batch status: counted over every student of the batch, the same for every officer', async () => {
    const first = await inBatch();
    const second = await inBatch();
    expect((await post(`${BASE}/applications/${first}/approve`, divisionOfficer.token, {})).status).toBe(200);
    /* Where the program is run (Asia/Kolkata): DD/MM/YYYY, HH:MM (24-hour), the day and the time held together. */
    const ist = (at: string) => {
      const zone = { timeZone: 'Asia/Kolkata', hourCycle: 'h23' } as const;
      const day = new Intl.DateTimeFormat('en-GB', zone).format(new Date(at));
      const time = new Intl.DateTimeFormat('en-GB', { ...zone, hour: '2-digit', minute: '2-digit' }).format(new Date(at));
      return `${day},\u00a0${time}`;
    };
    const read = async (officer: TestPanelUser) => {
      const table = (await batchesPdfModel((await loadPanelUser(officer.id))!, listBatchesQuery.parse({}))).tables[0]!;
      const head = table.columns.map((c) => c.label);
      const listed = (await get(`${BASE}/batches`, officer.token)).body.data[0];
      return { head, table, listed, cell: table.rows[0]![head.indexOf('Batch Approval Status')] };
    };
    /* The COEP officer sees only the form the Divisional Officer sent on, yet the status is the batch's: the same as the DO's. */
    const forDo = await read(divisionOfficer);
    const forCoep = await read(coep);
    expect(forDo.head.slice(4, 8)).toEqual(['Centre', 'Students', 'Batch Approval Status', 'Batch status']);
    expect(forDo.listed.approvalStatus.lines).toMatchObject([{ level: 'AUDITOR' }, { level: 'DIVISION', approved: 1, students: 2, at: null }]);
    expect(forDo.cell).toBe(`TP Auditor Approved\u00a0– ${ist(forDo.listed.approvalStatus.lines[0].at)}\nDivisional Officer: 1/2`);
    expect(forCoep.listed.approvalStatus).toEqual(forDo.listed.approvalStatus);
    expect(forCoep.cell).toBe(forDo.cell);
    /* The page still holds a date on one line in every date column, and every word of the new column on one line. */
    const layout = tableLayout(forDo.table);
    for (const label of ['Start date', 'End date', 'Received on']) expect(layout.fits(label, '00/00/0000'), label).toBe(true);
    for (const word of ['Ongoing', 'started']) expect(layout.fits('Batch status', word), word).toBe(true);
    for (const word of forDo.cell!.split(/[ \n]/)) expect(layout.fits('Batch Approval Status', word), word).toBe(true);
    /* Its widest word: a day with its time, never split. */
    expect(layout.fits('Batch Approval Status', '00/00/0000,\u00a000:00')).toBe(true);

    expect((await post(`${BASE}/applications/${second}/approve`, divisionOfficer.token, {})).status).toBe(200);
    const after = await read(coep);
    const [auditorLine, divisionLine] = after.listed.approvalStatus.lines;
    expect(after.cell).toBe(`TP Auditor Approved\u00a0– ${ist(auditorLine.at)}\nDivisional Officer Approved\u00a0– ${ist(divisionLine.at)}`);
    /* The Excel is not changed. */
    expect((await exported(`${BASE}/batches/export.xlsx`, coep.token)).head).not.toContain('Batch Approval Status');
  });

  it('writes nothing', async () => {
    await inBatch();
    const counts = async () =>
      (
        await pool.query(
          `SELECT (SELECT count(*) FROM audit_logs) AS a, (SELECT count(*) FROM approval_events) AS e,
                  (SELECT md5(string_agg(t::text, '' ORDER BY t.id)) FROM applications t) AS p`,
        )
      ).rows[0];
    const before = await counts();
    for (const path of ['/applications/export.pdf?view=ALL', '/applications/export.pdf?view=ALL&layout=details', '/batches/export.pdf'])
      expect((await bytes(`${BASE}${path}`, divisionOfficer.token)).status).toBe(200);
    expect(await counts()).toEqual(before);
  });
});
