import { Readable } from 'node:stream';
import { z } from 'zod';
import { rows } from '../../db/pool';
import { Api } from '../../http/api';
import { can, panelOf, type PanelUser } from '../../http/auth';
import { ok } from '../../http/respond';
import { today } from '../../lib/dates';
import { listPdf, PDF_MIME } from '../../lib/pdf';
import { XLSX_MIME, xlsxBook } from '../../lib/xlsx';
import { finalShownAs } from '../../program/final-view';
import { educationalStatus, educationalStatusSql, type EducationalStatus } from '../../program/filters';
import { centreSql, type Centres } from '../../program/scope';
import { fileName, sheetOf, tableOf } from './export-common';
import { disposition, send } from './files.service';
import { filters, summary } from './students.service';

export const dashboardApi = new Api('Panel: dashboard');

/* One value of a filter and how many students have it; id and name null = not filled in yet (no form, or not chosen). */
export interface Group {
  id: string | null;
  name: string | null;
  count: number;
}
export interface DashboardFigures {
  districts: Group[];
  categories: Group[];
  technologies: Group[];
  centres: Group[];
  documents: { VERIFIED: number; NOT_VERIFIED: number };
  final: { VERIFIED: number; NOT_VERIFIED: number };
}

/*
 * Over the students of the list (Student tracking): every account not deleted and not in the trash, with its form if it
 * has one. The values are the ones the list's filters take (program/filters.ts), so a count opens the same students there.
 */
const PEOPLE = `student_accounts a LEFT JOIN applications p ON p.account_id = a.id AND p.deleted_at IS NULL`;
const ACTIVE = `a.deleted_at IS NULL AND a.manage_deleted_at IS NULL`;

/* Only the students of the user's centres (program/scope.ts); with an Educational Status, only the forms that have it. */
const grouped = (centres: Centres, educational: EducationalStatus | undefined, id: string, name: string, joins: string) => {
  const params: unknown[] = [];
  return rows<Group>(
    `SELECT ${id} AS id, ${name} AS name, count(*)::int AS count
     FROM ${PEOPLE} ${joins}
     WHERE ${ACTIVE}${centreSql(centres, 'a.centre_id', params)}${educationalStatusSql(educational, params)}
     GROUP BY 1, 2
     ORDER BY (${id}) IS NULL, count(*) DESC, lower(${name})`,
    params,
  );
};

/*
 * The Auditor's dashboard: the students by District, Category, Technology and Centre of their form, and by Documents and
 * Final verification; with an Educational Status (the Centre Auditor's choice), only the forms that have it. The form keeps
 * the Technology as the choice's code: its id and name are those of the choice with that code, a deleted one only when no
 * other has it (as the list's Technology filter reads it).
 */
export async function dashboardFigures(scope: Centres, educational?: EducationalStatus): Promise<DashboardFigures> {
  const params: unknown[] = [];
  const [districts, categories, technologies, centres, checks] = await Promise.all([
    grouped(scope, educational, 'p.district_id', 'dd.name', 'LEFT JOIN districts dd ON dd.id = p.district_id'),
    grouped(
      scope,
      educational,
      'p.caste_id',
      'coalesce(co.name_mr, co.name_en)',
      `LEFT JOIN program_options co ON co.id = p.caste_id AND co.kind = 'CASTE'`,
    ),
    grouped(
      scope,
      educational,
      'te.id',
      'te.name_en',
      `LEFT JOIN LATERAL (
         SELECT o.id, o.name_en FROM program_options o WHERE o.kind = 'TECHNOLOGY' AND o.code = p.data ->> 'technology'
         ORDER BY o.deleted_at NULLS FIRST LIMIT 1
       ) te ON true`,
    ),
    grouped(scope, educational, 'a.centre_id', 'ce.name', 'LEFT JOIN centres ce ON ce.id = a.centre_id'),
    rows<{ documents: number; no_documents: number; final: number; no_final: number }>(
      `SELECT count(*) FILTER (WHERE p.documents_verified_at IS NOT NULL)::int AS documents,
              count(*) FILTER (WHERE p.documents_verified_at IS NULL)::int AS no_documents,
              count(*) FILTER (WHERE p.approval_stage IS NOT DISTINCT FROM 'APPROVED')::int AS final,
              count(*) FILTER (WHERE p.approval_stage IS DISTINCT FROM 'APPROVED')::int AS no_final
       FROM ${PEOPLE} WHERE ${ACTIVE}${centreSql(scope, 'a.centre_id', params)}${educationalStatusSql(educational, params)}`,
      params,
    ),
  ]);
  const c = checks[0]!;
  return {
    districts,
    categories,
    technologies,
    centres,
    documents: { VERIFIED: c.documents, NOT_VERIFIED: c.no_documents },
    final: { VERIFIED: c.final, NOT_VERIFIED: c.no_final },
  };
}

/* Only the forms of one Educational Status, when given: the Centre Auditor's dashboard (its dropdown). */
const dashboardQuery = z.object({ educational_status: educationalStatus });

dashboardApi.get(
  '/manage/dashboard',
  {
    auth: 'panel', can: 'dashboard.view',
    summary:
      "The dashboard: the students of the user's centres by District, Category, Technology, Centre, Documents and Final verification; with educational_status (Third Year, Final Year, Completed), only the forms that have it",
    returns:
      '{ districts, categories, technologies, centres: { id, name, count }[] (id null = not filled in), documents, final: { VERIFIED, NOT_VERIFIED } }',
    query: dashboardQuery,
  },
  async ({ res, query }) => {
    const user = panelOf(res);
    const figures = await dashboardFigures(user.centres, query.educational_status);
    /* final: null = the user does not see final approval (program/final-view.ts). */
    ok(res, can(user, 'final_approved.view') ? figures : { ...figures, final: null });
  },
);

/* ------------------------------------------------------------------------------------------------------------- export */

/*
 * Every figure of the dashboard as the user sees it, a section per card: the students by stage, by District, Category,
 * Technology, Centre, Stage of application, Documents and (for those who see it) Final verification. Counts only, no person.
 */
export async function dashboardSections(user: PanelUser, educational?: EducationalStatus) {
  const as = await finalShownAs(user);
  const seesFinal = can(user, 'final_approved.view');
  const [figures, counts, options] = await Promise.all([
    dashboardFigures(user.centres, educational),
    summary(user.centres, as, educational),
    filters(user.centres, as),
  ]);
  const approvals = counts.approvals as Record<string, number>;
  const countOf = (code: string) =>
    code === 'AUDITOR' ? approvals.AWAITING : ((counts.counts as Record<string, number>)[code] ?? approvals[code] ?? 0);
  const groups = (list: Group[]): [string, number][] => list.map((g) => [g.id ? (g.name ?? '-') : 'Not filled in yet', g.count]);
  const sections: { title: string; rows: [string, number][] }[] = [
    {
      title: 'Students by stage',
      rows: [
        ['All students', counts.total],
        ...counts.stages.map((s): [string, number] => [s.label, s.count]),
        ...(seesFinal ? [['Final Approved Students', approvals.APPROVED ?? 0] as [string, number]] : []),
      ],
    },
    { title: 'District', rows: groups(figures.districts) },
    { title: 'Category', rows: groups(figures.categories) },
    { title: 'Technology', rows: groups(figures.technologies) },
    { title: 'Centre', rows: groups(figures.centres) },
    { title: 'Stage of application', rows: options.stages.map((s): [string, number] => [s.label, countOf(s.code) ?? 0]) },
    {
      title: 'Documents',
      rows: [
        ['Approved (verified)', figures.documents.VERIFIED],
        ['Not approved', figures.documents.NOT_VERIFIED],
      ],
    },
    ...(seesFinal
      ? [{ title: 'Final verification', rows: [['Verified', figures.final.VERIFIED], ['Not verified', figures.final.NOT_VERIFIED]] as [string, number][] }]
      : []),
  ];
  return { line: `Educational Status: ${educational ?? 'all'}`, sections };
}

const count = (n: number) => n.toLocaleString('en-IN');

dashboardApi.get(
  '/manage/dashboard/export.xlsx',
  {
    auth: 'panel', can: 'dashboard.view',
    summary:
      'The dashboard as an Excel workbook (IPP_Dashboard_YYYY-MM-DD.xlsx): every figure, one row per value (section, value, students); with educational_status, only the forms that have it',
    file: XLSX_MIME,
    query: dashboardQuery,
  },
  async ({ res, query }) => {
    const { line, sections } = await dashboardSections(panelOf(res), query.educational_status);
    const body = sections.flatMap((s) => s.rows.map(([value, n]) => [s.title, value, String(n)]));
    const data = await xlsxBook([sheetOf('Dashboard', ['Section', 'Value', `Students (${line})`], body)]);
    await send(res, Readable.from(data), XLSX_MIME, disposition('attachment', fileName('IPP_Dashboard', today(), 'xlsx')));
  },
);

dashboardApi.get(
  '/manage/dashboard/export.pdf',
  {
    auth: 'panel', can: 'dashboard.view',
    summary: 'The dashboard as a PDF (IPP_Dashboard_YYYY-MM-DD.pdf): a table per card; with educational_status, only the forms that have it',
    file: PDF_MIME,
    query: dashboardQuery,
  },
  async ({ res, query }) => {
    const { line, sections } = await dashboardSections(panelOf(res), query.educational_status);
    const tables = sections.map((s) => tableOf([{ label: s.title, weight: 4 }, { label: 'Students', weight: 1 }], s.rows.map(([v, n]) => [v, count(n)]), s.title));
    const data = await listPdf({ title: 'Dashboard', lines: [line], tables });
    await send(res, Readable.from(data), PDF_MIME, disposition('attachment', fileName('IPP_Dashboard', today(), 'pdf')));
  },
);
