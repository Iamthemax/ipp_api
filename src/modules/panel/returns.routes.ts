import { Api } from '../../http/api';
import { ok } from '../../http/respond';
import { STUDENT_NOT_FOUND, studentParams } from './common';
import { returnsOfStudent } from './returns.service';

/*
 * Forms sent back to the candidate. Sending one back is no longer possible: the centre fills in the forms and the students
 * do not sign in, so the Auditor corrects a form with Edit form instead (and an officer's rejection brings it back to the
 * Auditor to correct and resubmit). Only the history of a return made before stays readable.
 */
export const returnsApi = new Api('Panel: forms sent back to the candidate');
const api = returnsApi;

api.get(
  '/manage/applicants/:id/returns',
  {
    auth: 'panel', can: 'students.view', scope: { student: 'id' },
    summary: 'The times the form was sent back to the candidate before (latest first), and the one still open',
    returns: '{ open, returns: { seq, reason, by, at, email_status, email_at, resubmitted_at }[] }',
    params: studentParams,
    notFound: STUDENT_NOT_FOUND,
  },
  async ({ res, params }) => ok(res, await returnsOfStudent(params.id)),
);
