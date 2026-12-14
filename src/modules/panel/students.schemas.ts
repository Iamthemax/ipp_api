import { z } from 'zod';
import { APPLICATION_STAGES, APPROVAL_FILTERS, STAGES, type ApplicationStage, type Stage } from '../../program/constants';
import { educationalStatus, studentFilterFields } from '../../program/filters';
import { given, panelListQuery, searchText } from './common';

const codes = <T extends string>(of: Record<T, string>) => Object.keys(of) as [T, ...T[]];

/*
 * The student list: search, the filters of every student list, how far a form got, its approval, its follow-up status.
 * Sorted by when the account was created (newest first unless sortOrder=ASC) or by name (sortBy=name: A–Z, Z–A with DESC).
 */
const studentListShape = panelListQuery(['createdAt', 'name'] as const).extend({
  ...studentFilterFields,
  name: searchText('Name'),
  /* How far the form got, then whom it is with. */
  application_stage: given(
    z.enum(codes<ApplicationStage>(APPLICATION_STAGES), { errorMap: () => ({ message: 'Choose a stage' }) }).optional(),
  ),
  stage: given(z.enum(codes<Stage>(STAGES), { errorMap: () => ({ message: 'Choose a stage' }) }).optional()),
  /* The current follow-up status (the code of a status of Masters → Dropdown lists → Follow-up status); NONE = not followed up yet. */
  follow_up: given(
    z
      .string({ invalid_type_error: 'Choose a follow-up status' })
      .regex(/^[A-Za-z0-9_]{1,20}$/, 'Choose a follow-up status')
      .optional(),
  ),
  /* AWAITING / RETURNED = with the Auditor (RETURNED: sent back); or a stage. */
  approval: given(z.enum(APPROVAL_FILTERS, { errorMap: () => ({ message: 'Choose a stage' }) }).optional()),
});
const datesInOrder = (q: { created_from?: string; created_to?: string }, ctx: z.RefinementCtx) => {
  if (q.created_from && q.created_to && q.created_to < q.created_from)
    ctx.addIssue({ code: 'custom', path: ['created_to'], message: 'End date must be on or after the start date' });
};
export const studentListQuery = studentListShape.superRefine(datesInOrder);
export type StudentListQuery = z.infer<typeof studentListQuery>;

/* The counts of the students (GET /manage/summary): only of one Educational Status, when given (the Centre Auditor's dashboard). */
export const summaryQuery = z.object({ educational_status: educationalStatus });

/* A PDF of a list: layout=list (a row per record, the main columns) or details (a block per student, every field). */
export const pdfLayout = given(
  z.enum(['list', 'details'], { errorMap: () => ({ message: 'Choose the list or the details' }) }).default('list'),
);
/* The student list as a PDF: the list's own query, and the layout. */
export const studentPdfQuery = studentListShape.extend({ layout: pdfLayout }).superRefine(datesInOrder);
