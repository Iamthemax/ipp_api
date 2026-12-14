import supertest from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { one, rows } from '../../src/db/pool';
import { NOT_ALLOWED } from '../../src/http/auth';
import { mastersApis } from '../../src/modules/masters';
import { closeDatabase, resetDatabase } from '../helpers/db';
import {
  app,
  districtId,
  makeAccount,
  makeCentre,
  makePanelUser,
  optionId,
  request,
  type TestPanelUser,
  type TestStudent,
} from '../helpers/factory';
import { audits, NOBODY } from './helpers';

/* Method, path, who may call it and the permission it needs (admin = a panel user with the permission), of every endpoint. */
const ENDPOINTS = [
  ['get', '/manage/masters', 'panel', ['masters.view', 'masters.edit']],
  ['get', '/manage/masters/:kind', 'panel', ['masters.view', 'masters.edit', 'technologies.view', 'technologies.edit', 'batches.create', 'batches.edit']],
  ['post', '/manage/masters/:kind', 'admin', 'masters.edit'],
  ['patch', '/manage/masters/:kind/:id', 'admin', 'masters.edit'],
  ['delete', '/manage/masters/:kind/:id', 'admin', 'masters.edit'],
  ['get', '/manage/technologies/centres', 'panel', 'technologies.view'],
  ['put', '/manage/technologies/centres/:centreId', 'admin', 'technologies.edit'],
  ['post', '/manage/technologies/centres/:centreId/technologies', 'admin', 'technologies.edit'],
  ['patch', '/manage/technologies/centres/:centreId/technologies/:code', 'admin', 'technologies.edit'],
  ['get', '/manage/documents', 'panel', ['masters.view', 'masters.edit']],
  ['post', '/manage/documents', 'admin', 'masters.edit'],
  ['patch', '/manage/documents/:id', 'admin', 'masters.edit'],
  ['delete', '/manage/documents/:id', 'admin', 'masters.edit'],
  ['get', '/manage/fields', 'panel', ['masters.view', 'masters.edit']],
  ['get', '/manage/fields/deleted', 'panel', ['masters.view', 'masters.edit']],
  ['post', '/manage/fields/:id/restore', 'admin', 'masters.edit'],
  ['post', '/manage/fields', 'admin', 'masters.edit'],
  ['post', '/manage/fields/test-validation', 'admin', 'masters.edit'],
  ['patch', '/manage/fields/:id', 'admin', 'masters.edit'],
  ['delete', '/manage/fields/:id', 'admin', 'masters.edit'],
  ['get', '/manage/states', 'panel', ['masters.view', 'masters.edit']],
  ['post', '/manage/states', 'admin', 'masters.edit'],
  ['patch', '/manage/states/:id', 'admin', 'masters.edit'],
  ['delete', '/manage/states/:id', 'admin', 'masters.edit'],
  ['get', '/manage/districts', 'panel', ['masters.view', 'masters.edit', 'centres.view', 'centres.edit']],
  ['post', '/manage/districts', 'admin', 'masters.edit'],
  ['patch', '/manage/districts/:id', 'admin', 'masters.edit'],
  ['delete', '/manage/districts/:id', 'admin', 'masters.edit'],
  ['get', '/manage/talukas', 'panel', ['masters.view', 'masters.edit']],
  ['post', '/manage/talukas', 'admin', 'masters.edit'],
  ['patch', '/manage/talukas/:id', 'admin', 'masters.edit'],
  ['delete', '/manage/talukas/:id', 'admin', 'masters.edit'],
  ['get', '/manage/centres', 'panel', ['centres.view', 'centres.edit', 'batches.view', 'batches.create', 'batches.edit']],
  ['post', '/manage/centres', 'admin', 'centres.edit'],
  ['get', '/manage/centres/:id', 'panel', ['centres.view', 'centres.edit']],
  ['patch', '/manage/centres/:id', 'admin', 'centres.edit'],
  ['patch', '/manage/centres/:id/status', 'admin', 'centres.edit'],
  ['delete', '/manage/centres/:id', 'admin', 'centres.edit'],
  ['get', '/geography/states', 'public', null],
  ['get', '/geography/states/:stateId/districts', 'public', null],
  ['get', '/geography/districts/:districtId/talukas', 'public', null],
] as const;

let admin: TestPanelUser;
let viewer: TestPanelUser;
let student: TestStudent;
/* A path of an existing record. */
let real: (path: string) => string;

beforeAll(async () => {
  await resetDatabase();
  admin = await makePanelUser('ADMIN');
  viewer = await makePanelUser('VIEWER');
  student = await makeAccount();
  const id = async (table: string) => (await one<{ id: string }>(`SELECT id FROM ${table} WHERE deleted_at IS NULL LIMIT 1`))!.id;
  const ids: Record<string, string> = {
    '/manage/masters': await optionId('GENDER', 'Male'),
    '/manage/documents': await id('program_documents'),
    '/manage/fields': await id('program_fields'),
    '/manage/states': await id('states'),
    '/manage/districts': await districtId(),
    '/manage/talukas': NOBODY,
    '/manage/centres': await makeCentre(),
  };
  real = (path) =>
    path
      .replace(':kind', 'GENDER')
      .replace(':districtId', ids['/manage/districts']!)
      .replace(':centreId', ids['/manage/centres']!)
      .replace(':stateId', ids['/manage/states']!)
      .replace(':id', ids[/^\/manage\/[a-z]+/.exec(path)?.[0] ?? ''] ?? '');
});
afterAll(closeDatabase);

const counts = () =>
  rows(
    `SELECT (SELECT count(*) FROM program_options) AS options, (SELECT count(*) FROM program_documents) AS documents,
            (SELECT count(*) FROM program_fields) AS fields, (SELECT count(*) FROM states) AS states,
            (SELECT count(*) FROM districts) AS districts, (SELECT count(*) FROM centres) AS centres,
            (SELECT max(updated_at) FROM program_options) AS changed`,
  );

describe('who may call what', () => {
  it('has exactly these endpoints', () => {
    const declared = mastersApis
      .flatMap((a) => a.endpoints)
      .map((e) => [e.method, e.path, e.auth === 'panel' && e.can && e.method !== 'get' ? 'admin' : e.auth, e.can ?? null]);
    expect(declared).toHaveLength(ENDPOINTS.length);
    for (const e of ENDPOINTS) expect(declared).toContainEqual([...e]);
  });

  it.each(ENDPOINTS.filter(([, , auth]) => auth !== 'public'))(
    '%s %s is refused without a panel session',
    async (method, path) => {
      for (const token of [undefined, student.token, 'not-a-token']) {
        const res = await request(method, real(path), token);
        expect(res.status).toBe(401);
        expect(res.body).toMatchObject({ success: false, data: null });
      }
    },
  );

  it.each(ENDPOINTS.filter(([, , auth]) => auth === 'admin'))('%s %s is refused to a VIEWER', async (method, path) => {
    const before = await counts();
    const res = await request(method, real(path), viewer.token).send({ name_en: 'X', is_active: false });
    expect(res.status).toBe(403);
    expect(res.body.message).toBe(NOT_ALLOWED);
    expect(await counts()).toEqual(before);
    expect(await audits('%')).toEqual([]);
  });

  it.each(ENDPOINTS.filter(([, , auth]) => auth === 'panel'))('%s %s is answered to a VIEWER', async (method, path) => {
    const res = await request(method, real(path), viewer.token);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, status: 200 });
  });

  it.each(ENDPOINTS.filter(([, , auth]) => auth === 'public'))('%s %s is answered to everybody', async (method, path) => {
    const res = await request(method, real(path));
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.data)).toBe(true);
  });

  it.each(ENDPOINTS.filter(([, path]) => path.includes(':') && !path.endsWith(':kind')))(
    '%s %s: a malformed id and an unknown one are both a record that does not exist',
    async (method, path) => {
      const words: [string, string][] = [
        ['masters', 'Entry not found in this list'],
        ['technologies', 'Centre not found'],
        ['documents', 'Document not found'],
        ['fields', 'Field not found'],
        ['manage/states', 'State not found'],
        ['manage/districts', 'District not found'],
        ['manage/talukas', 'Taluka not found'],
        ['centres', 'Center not found'],
        ['geography/states', 'State not found'],
        ['geography/districts', 'District not found'],
      ];
      const message = words.find(([w]) => path.includes(w))![1];
      /* What the endpoint accepts, so only the id is wrong. */
      const body = path.endsWith('/technologies') || path.endsWith(':code')
        ? { name_en: 'X' }
        : path.includes('technologies')
          ? { codes: [] }
        : path.endsWith('status')
          ? { isActive: true }
          : path.includes('masters') || path.includes('documents')
            ? { name_en: 'X' }
            : path.includes('fields')
              ? { label_en: 'X' }
              : { name: 'Xx' };
      for (const id of ['not-an-id', '1', NOBODY]) {
        const url = path.replace(':kind', 'GENDER').replace(/:(id|stateId|districtId|centreId)/, id);
        const res = await request(method, url, admin.token).send(method === 'get' || method === 'delete' ? undefined : body);
        expect({ status: res.status, message: res.body.message }).toEqual({ status: 404, message });
        expect(res.body.error.code).toBe('NOT_FOUND');
      }
    },
  );

  it('is in the documentation, with who may call it', async () => {
    const doc = (await supertest(app).get('/api/openapi.json')).body as {
      paths: Record<string, Record<string, { summary: string; description: string }>>;
    };
    for (const [method, path, auth, can] of ENDPOINTS) {
      const entry = doc.paths[path.replace(/:([A-Za-z]+)/g, '{$1}')]?.[method];
      expect(entry?.summary).toBeTruthy();
      expect(entry?.description).toBe(
        auth === 'public' ? 'Public.' : can ? `A panel user. Permission: ${[can].flat().join(' or ')}.` : 'A panel user.',
      );
    }
  });
});

describe('reading the Masters needs its permission', () => {
  /* Every read of the Masters pages, with what it is answered to. */
  const READS = ['/manage/masters', '/manage/masters/GENDER', '/manage/documents', '/manage/fields', '/manage/fields/deleted', '/manage/states', '/manage/districts', '/manage/talukas'];

  it('is refused (403) to a user whose role gives none of the Masters, and nothing is answered', async () => {
    const user = await makePanelUser({ permissions: ['dashboard.view', 'students.view'] });
    const centre = await makeCentre();
    for (const path of [...READS, '/manage/masters/TECHNOLOGY', '/manage/centres', `/manage/centres/${centre}`]) {
      const res = await request('get', path, user.token);
      expect({ path, status: res.status, message: res.body.message, data: res.body.data }).toEqual({ path, status: 403, message: NOT_ALLOWED, data: null });
    }
  });

  it('a Centre Auditor (as on live) keeps the technology list and their own centres for a batch, and nothing else', async () => {
    const mine = await makeCentre({ name: 'Auditor Own Centre' });
    const other = await makeCentre({ name: 'Another Centre' });
    const auditor = await makePanelUser(
      {
        permissions: [
          'approval.approve', 'batches.create', 'batches.edit', 'batches.export', 'batches.run', 'batches.size',
          'batches.view', 'dashboard.view', 'documents.verify', 'documents.view', 'final_approved.view', 'followups.create',
          'followups.view', 'students.create', 'students.edit', 'students.view', 'technologies.edit', 'technologies.view',
        ],
      },
      { centres: [mine] },
    );
    const centres = await request('get', '/manage/centres', auditor.token).query({ limit: 100 });
    expect(centres.status).toBe(200);
    expect(centres.body.data.map((c: { id: string }) => c.id)).toEqual([mine]);
    expect(centres.body.meta.total).toBe(1);
    expect((await request('get', '/manage/masters/TECHNOLOGY', auditor.token)).status).toBe(200);
    expect((await request('get', '/manage/technologies/centres', auditor.token)).status).toBe(200);
    for (const path of [...READS, `/manage/centres/${mine}`, `/manage/centres/${other}`])
      expect({ path, status: (await request('get', path, auditor.token)).status }).toEqual({ path, status: 403 });
  });

  it('a batch viewer (the Documentation Team) sees only their own centres; centres.view sees every centre', async () => {
    const mine = await makeCentre();
    const other = await makeCentre();
    const team = await makePanelUser({ permissions: ['batches.view', 'students.view'] }, { centres: [mine] });
    const ids = async (token: string) =>
      ((await request('get', '/manage/centres', token).query({ limit: 100 })).body.data as { id: string }[]).map((c) => c.id);
    expect(await ids(team.token)).toEqual([mine]);
    const master = await makePanelUser({ permissions: ['centres.view'] }, { centres: [mine] });
    expect(await ids(master.token)).toEqual(expect.arrayContaining([mine, other]));
    expect((await request('get', `/manage/centres/${other}`, master.token)).status).toBe(200);
    expect((await request('get', '/manage/districts', master.token)).status).toBe(200);
    expect((await request('get', '/manage/talukas', master.token)).status).toBe(403);
  });

  it('technologies.view alone reads the TECHNOLOGY list, and no other list', async () => {
    const user = await makePanelUser({ permissions: ['technologies.view'] });
    expect((await request('get', '/manage/masters/TECHNOLOGY', user.token)).status).toBe(200);
    for (const path of ['/manage/masters', '/manage/masters/GENDER', '/manage/masters/CASTE'])
      expect({ path, status: (await request('get', path, user.token)).status }).toEqual({ path, status: 403 });
  });

  it('masters.view reads every list, document, field and place, but not the Center Master', async () => {
    const user = await makePanelUser({ permissions: ['masters.view'] });
    for (const path of [...READS, '/manage/masters/TECHNOLOGY'])
      expect({ path, status: (await request('get', path, user.token)).status }).toEqual({ path, status: 200 });
    expect((await request('get', '/manage/centres', user.token)).status).toBe(403);
  });
});
