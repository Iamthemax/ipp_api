import { Readable } from 'node:stream';
import { Api } from '../../http/api';
import { panelOf } from '../../http/auth';
import { ok } from '../../http/respond';
import { PDF_MIME } from '../../lib/pdf';
import { XLSX_MIME } from '../../lib/xlsx';
import { finalShownAs, shownBatch } from '../../program/final-view';
import { dissolveBatchBody, removalListQuery, removalsSettingBody, removeMembersBody } from './batch-removals.schemas';
import { dissolveBatch, removalRecords, removalsState, removeMembers, setRemovalsVisible } from './batch-removals.service';
import { batchParams } from './batches.schemas';
import { disposition, send } from './files.service';
import { removalsExcel, removalsPdf } from './list-exports.service';

/* Remove from batch, Dissolve batch and their records (batch-removals.service). */
export const batchRemovalsApi = new Api('Panel: batch removals');
const api = batchRemovalsApi;
const NOT_FOUND = 'Batch not found';

api.post(
  '/manage/batches/:id/remove',
  {
    auth: 'panel', can: 'batches.remove', scope: { batch: 'id' },
    summary:
      'Remove from batch: takes students who are back with the Auditor out of a batch that has not started, with a reason (409 when one is still with an officer or the batch has started; 403 for the Super Admin)',
    returns: 'BatchDetail',
    params: batchParams,
    notFound: NOT_FOUND,
    body: removeMembersBody,
  },
  async ({ req, res, params, body }) => {
    const b = await removeMembers(req, panelOf(res), params.id, body);
    ok(res, shownBatch(b, await finalShownAs(panelOf(res))), 'Removed from the batch');
  },
);

api.post(
  '/manage/batches/:id/dissolve',
  {
    auth: 'panel', can: 'batches.remove', scope: { batch: 'id' },
    summary:
      'Dissolve batch: once every student of a batch that has not started is back with the Auditor (or none is left), takes them all out and deletes the batch, with a reason (409 otherwise; 403 for the Super Admin)',
    returns: '{ id, code, name, students }',
    params: batchParams,
    notFound: NOT_FOUND,
    body: dissolveBatchBody,
  },
  async ({ req, res, params, body }) => ok(res, await dissolveBatch(req, panelOf(res), params.id, body), 'Batch dissolved'),
);

api.get(
  '/manage/batch-removals',
  {
    auth: 'panel', can: 'batches.remove',
    summary:
      'The records of students removed from batches and of dissolved batches, with the reasons, newest first (403 RECORDS_OFF while the Super Admin has them switched off)',
    returns: 'BatchRemoval[], with meta { page, limit, total, totalPages }',
    query: removalListQuery,
  },
  async ({ res, query }) => {
    const { items, meta } = await removalRecords(query, panelOf(res));
    ok(res, items, undefined, meta);
  },
);

api.get(
  '/manage/batch-removals/export.xlsx',
  {
    auth: 'panel', can: 'batches.remove',
    summary:
      'Every record of the Batch removals list as searched, as an Excel workbook (IPP_Batch_Removals_YYYY-MM-DD.xlsx; 403 RECORDS_OFF while switched off)',
    file: XLSX_MIME,
    query: removalListQuery,
  },
  async ({ res, query }) => {
    const { fileName, data } = await removalsExcel(query, panelOf(res));
    await send(res, Readable.from(data), XLSX_MIME, disposition('attachment', fileName));
  },
);

api.get(
  '/manage/batch-removals/export.pdf',
  {
    auth: 'panel', can: 'batches.remove',
    summary:
      'Every record of the Batch removals list as searched, as a PDF list (IPP_Batch_Removals_YYYY-MM-DD.pdf; 403 RECORDS_OFF while switched off)',
    file: PDF_MIME,
    query: removalListQuery,
  },
  async ({ res, query }) => {
    const { fileName, data } = await removalsPdf(query, panelOf(res));
    await send(res, Readable.from(data), PDF_MIME, disposition('attachment', fileName));
  },
);

api.get(
  '/manage/settings/batch-removals',
  { auth: 'panel', summary: 'Whether the records of removed students and dissolved batches are shown', returns: '{ visible, updated_at, updated_by }' },
  async ({ res }) => ok(res, await removalsState()),
);

api.put(
  '/manage/settings/batch-removals',
  {
    auth: 'super',
    summary: 'Shows or hides the records of removed students and dissolved batches (Super Admin); they are kept either way',
    returns: '{ visible, updated_at, updated_by }',
    body: removalsSettingBody,
  },
  async ({ req, res, body }) =>
    ok(
      res,
      await setRemovalsVisible(req, panelOf(res), body.visible),
      body.visible ? 'The removal records are shown' : 'The removal records are hidden',
    ),
);
