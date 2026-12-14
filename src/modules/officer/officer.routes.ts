import { Readable } from 'node:stream';
import { Api } from '../../http/api';
import { panelOf } from '../../http/auth';
import { AppError } from '../../http/errors';
import { ok } from '../../http/respond';
import { PDF_MIME } from '../../lib/pdf';
import { XLSX_MIME } from '../../lib/xlsx';
import type { Permission } from '../../program/permissions';
import { disposition, send } from '../panel/files.service';
import { notBySuper } from '../panel/common';
import { isOfficer } from './officer.access';
import {
  applicationsPdfQuery,
  approveBody,
  approveManyBody,
  chainBody,
  dashboardQuery,
  documentParams,
  headOfficeBody,
  idParams,
  listApplicationsQuery,
  listBatchesQuery,
  officerDistrictsBody,
  rejectBody,
  userParams,
} from './officer.schemas';
import { applicationsExport, applicationsPdf, batchesExport, batchesPdf, centresExport, centresPdf } from './officer.export';
import * as officer from './officer.service';
import { markRead, notifications, notificationsQuery, readBody } from './notifications.service';

/* The officers' screens (docs/OFFICER_APPROVALS.md): /manage/officer/…, the same answers as Sarthi's /ipp-approvals. */
export const officerApi = new Api('Panel: officer approval');
const api = officerApi;

const VIEW: Permission[] = ['officer.view', 'officer.division', 'officer.coep', 'officer.head_office'];
const DECIDE: Permission[] = ['officer.division', 'officer.coep', 'officer.head_office'];
const BASE = '/manage/officer';

/* The Super Admin only (the chain, the officers' districts). */
const superOnly = (res: Parameters<typeof panelOf>[0]) => {
  const user = panelOf(res);
  if (!user.isSuper) throw new AppError(403, 'Only the Super Admin can do this', 'NOT_ALLOWED');
  return user;
};
const officerOnly = (res: Parameters<typeof panelOf>[0]) => {
  const user = panelOf(res);
  if (!isOfficer(user)) throw new AppError(403, 'You are not allowed to do this', 'NOT_ALLOWED');
  return user;
};
/* An officer who decides: never the Super Admin, who only oversees the forms (panel/common.ts notBySuper). */
const decider = (res: Parameters<typeof panelOf>[0]) => notBySuper(officerOnly(res));

api.get(`${BASE}/summary`, { auth: 'panel', can: VIEW, summary: 'What the user decides, and how many are in each list', returns: 'Summary' }, async ({ res }) =>
  ok(res, await officer.summary(officerOnly(res))),
);

api.get(
  `${BASE}/dashboard`,
  { auth: 'panel', can: VIEW, summary: 'The figures of the dashboard (counts only)', returns: 'Dashboard', query: dashboardQuery },
  async ({ res, query }) => ok(res, await officer.dashboard(officerOnly(res), query)),
);

api.get(
  `${BASE}/dashboard/export.xlsx`,
  {
    auth: 'panel',
    can: VIEW,
    summary:
      "The dashboard's \"By centre\" as an Excel workbook (IPP_Officer_By_Centre_YYYY-MM-DD.xlsx): each centre's applications, enrolled and batches, of the same scope as the dashboard (centreCode; a Divisional Officer's districts)",
    file: XLSX_MIME,
    query: dashboardQuery,
  },
  async ({ res, query }) => {
    const { fileName, data } = await centresExport(officerOnly(res), query);
    await send(res, Readable.from(data), XLSX_MIME, disposition('attachment', fileName));
  },
);

api.get(
  `${BASE}/dashboard/export.pdf`,
  {
    auth: 'panel',
    can: VIEW,
    summary: "The dashboard's \"By centre\" as a PDF table (IPP_Officer_By_Centre_YYYY-MM-DD.pdf), of the same scope as the dashboard",
    file: PDF_MIME,
    query: dashboardQuery,
  },
  async ({ res, query }) => {
    const { fileName, data } = await centresPdf(officerOnly(res), query);
    await send(res, Readable.from(data), PDF_MIME, disposition('attachment', fileName));
  },
);

api.get(
  `${BASE}/applications`,
  { auth: 'panel', can: VIEW, summary: 'The forms the user sees, by list (view)', returns: 'ApplicationRow[] with meta', query: listApplicationsQuery },
  async ({ res, query }) => {
    const { items, meta } = await officer.listApplications(officerOnly(res), query);
    ok(res, items, undefined, meta);
  },
);

api.get(
  `${BASE}/applications/export.xlsx`,
  {
    auth: 'panel',
    can: VIEW,
    summary:
      'The Applications list as an Excel workbook (IPP_Officer_Applications_YYYY-MM-DD.xlsx): every form the list shows over all its pages, with the same view, filters, search and order (page and limit are not used); the columns the list shows, then each form\'s answers (the Aadhaar number in full; mobile numbers and e-mails only with students.export) and Yes / No for each document; who decided by role alone for an officer. 409 EXPORT_TOO_LARGE when the rows would pass what Excel holds',
    file: XLSX_MIME,
    query: listApplicationsQuery,
  },
  async ({ res, query }) => {
    const { fileName, data } = await applicationsExport(officerOnly(res), query);
    await send(res, Readable.from(data), XLSX_MIME, disposition('attachment', fileName));
  },
);

api.get(
  `${BASE}/applications/export.pdf`,
  {
    auth: 'panel',
    can: VIEW,
    summary:
      'The Applications list as a PDF, the same rows as its Excel: layout=list (the default) a table of the main columns, layout=details a block per application with every answer, where it is and its documents. 409 EXPORT_TOO_LARGE past 10,000 rows (3,000 for details)',
    file: PDF_MIME,
    query: applicationsPdfQuery,
  },
  async ({ res, query }) => {
    const { layout, ...list } = query;
    const { fileName, data } = await applicationsPdf(officerOnly(res), list, layout);
    await send(res, Readable.from(data), PDF_MIME, disposition('attachment', fileName));
  },
);

api.get(
  `${BASE}/applications/:id`,
  { auth: 'panel', can: VIEW, summary: 'One form with its fields, documents and history', returns: 'ApplicationDetail', params: idParams },
  async ({ res, params }) => ok(res, await officer.application(officerOnly(res), params.id)),
);

api.get(
  `${BASE}/applications/:id/documents/:code`,
  { auth: 'panel', can: VIEW, summary: 'A document of a form the user sees', params: documentParams, file: 'application/octet-stream' },
  async ({ res, params }) => officer.document(officerOnly(res), res, params.id, params.code),
);

api.post(
  `${BASE}/approve`,
  { auth: 'panel', can: DECIDE, summary: 'Approves the given forms that are the user’s to decide now; skips the rest', returns: 'DecidedMany', body: approveManyBody },
  async ({ req, res, body }) => {
    const done = await officer.approveMany(req, decider(res), body.ids, body.reason ?? null);
    ok(res, done, `${done.approved} approved`);
  },
);

api.post(
  `${BASE}/batches/:id/approve`,
  { auth: 'panel', can: DECIDE, summary: 'Approves every form of the batch that is the user’s to decide now', returns: 'DecidedMany', params: idParams, body: approveBody },
  async ({ req, res, params, body }) => {
    const done = await officer.approveBatch(req, decider(res), params.id, body.reason ?? null);
    ok(res, done, `${done.approved} approved`);
  },
);

api.post(
  `${BASE}/applications/:id/approve`,
  { auth: 'panel', can: DECIDE, summary: 'Approves the form (to the next level that is on)', returns: 'ApplicationDetail', params: idParams, body: approveBody },
  async ({ req, res, params, body }) => ok(res, await officer.approve(req, decider(res), params.id, body.reason ?? null), 'Approved'),
);

api.post(
  `${BASE}/applications/:id/reject`,
  { auth: 'panel', can: DECIDE, summary: 'Rejects the form (back one level that is on, or to the Auditor)', returns: 'ApplicationDetail', params: idParams, body: rejectBody },
  async ({ req, res, params, body }) => ok(res, await officer.reject(req, decider(res), params.id, body.reason), 'Rejected'),
);

api.get(
  `${BASE}/batches`,
  { auth: 'panel', can: VIEW, summary: 'The batches of which the user sees a form', returns: 'BatchRow[] with meta', query: listBatchesQuery },
  async ({ res, query }) => {
    const { items, meta } = await officer.listBatches(officerOnly(res), query);
    ok(res, items, undefined, meta);
  },
);

api.get(
  `${BASE}/batches/export.xlsx`,
  {
    auth: 'panel',
    can: VIEW,
    summary:
      'The Batches list as an Excel workbook (IPP_Officer_Batches_YYYY-MM-DD.xlsx): every batch the list shows over all its pages, with the same filters, search and order (page and limit are not used); the Auditor who sent it by name only for a user who sees names. 409 EXPORT_TOO_LARGE when the rows would pass what Excel holds',
    file: XLSX_MIME,
    query: listBatchesQuery,
  },
  async ({ res, query }) => {
    const { fileName, data } = await batchesExport(officerOnly(res), query);
    await send(res, Readable.from(data), XLSX_MIME, disposition('attachment', fileName));
  },
);

api.get(
  `${BASE}/batches/export.pdf`,
  {
    auth: 'panel',
    can: VIEW,
    summary:
      'The Batches list as a PDF table (IPP_Officer_Batches_YYYY-MM-DD.pdf): every batch the list shows over all its pages, with the same filters, search and order. 409 EXPORT_TOO_LARGE past 10,000 rows',
    file: PDF_MIME,
    query: listBatchesQuery,
  },
  async ({ res, query }) => {
    const { fileName, data } = await batchesPdf(officerOnly(res), query);
    await send(res, Readable.from(data), PDF_MIME, disposition('attachment', fileName));
  },
);

api.get(
  `${BASE}/batches/:id`,
  { auth: 'panel', can: VIEW, summary: 'One batch', returns: 'BatchRow', params: idParams },
  async ({ res, params }) => ok(res, await officer.batch(officerOnly(res), params.id)),
);

api.get(`${BASE}/districts`, { auth: 'panel', can: VIEW, summary: 'Active districts', returns: 'District[]' }, async ({ res }) => {
  officerOnly(res);
  ok(res, await officer.districts());
});

api.get(`${BASE}/centres`, { auth: 'panel', can: VIEW, summary: 'Centres for the filter: every active centre, and any centre that has a batch', returns: 'Centre[]' }, async ({ res }) => {
  officerOnly(res);
  ok(res, await officer.centres());
});

api.get(`${BASE}/genders`, { auth: 'panel', can: VIEW, summary: 'The choices of the Gender filter (Masters → Dropdown lists → GENDER)', returns: 'Choice[]' }, async ({ res }) => {
  officerOnly(res);
  ok(res, await officer.genders());
});

api.get(`${BASE}/chain`, { auth: 'panel', can: VIEW, summary: 'The officers’ levels that are on', returns: 'Chain' }, async ({ res }) => {
  officerOnly(res);
  ok(res, await officer.chainState());
});

api.put(
  `${BASE}/chain`,
  { auth: 'super', summary: 'Switches officers’ levels on or off (Super Admin); waiting forms move on', returns: 'Chain with moved', body: chainBody },
  async ({ req, res, body }) => {
    const s = await officer.setChain(req, superOnly(res), body);
    ok(res, s, s.moved ? `Saved; ${s.moved} forms moved` : 'Saved');
  },
);

api.get(`${BASE}/head-office`, { auth: 'panel', can: VIEW, summary: 'Head Office approval: on or off', returns: 'HeadOffice' }, async ({ res }) => {
  officerOnly(res);
  ok(res, await officer.headOfficeState());
});

api.put(
  `${BASE}/head-office`,
  { auth: 'super', summary: 'Switches Head Office approval (Super Admin)', returns: 'HeadOffice with moved', body: headOfficeBody },
  async ({ req, res, body }) => ok(res, await officer.setHeadOffice(req, superOnly(res), body.enabled), 'Saved'),
);

api.get(`${BASE}/officers`, { auth: 'super', summary: 'The Divisional Officers and their districts (Super Admin)', returns: 'Officers' }, async ({ res }) => {
  superOnly(res);
  ok(res, await officer.officers());
});

api.put(
  `${BASE}/officers/:userId/districts`,
  { auth: 'super', summary: 'Replaces a Divisional Officer’s districts (Super Admin)', returns: 'Officer', params: userParams, body: officerDistrictsBody },
  async ({ req, res, params, body }) =>
    ok(res, await officer.setOfficerDistricts(req, superOnly(res), params.userId, body.districtIds), 'Saved'),
);

/* ------------------------------------------------------------------------------------------- the Auditor's bell */

api.get(
  '/manage/notifications',
  { auth: 'panel', can: 'final_approved.view', summary: "What the centre is told: the officers' decisions on its batches (officers: final approvals only)", returns: 'Notification[] with meta { unread }', query: notificationsQuery },
  async ({ res, query }) => {
    const { items, meta } = await notifications(panelOf(res), query);
    ok(res, items, undefined, meta);
  },
);

api.post(
  '/manage/notifications/read',
  { auth: 'panel', can: 'final_approved.view', summary: 'Marks notifications read (no ids = all)', returns: '{ unread }', body: readBody },
  async ({ res, body }) => ok(res, await markRead(panelOf(res), body.ids ?? null)),
);
