import { Api } from '../../http/api';
import { panelOf } from '../../http/auth';
import { created, ok } from '../../http/respond';
import { by } from './common.service';
import {
  centreParams,
  centreTechnologiesBody,
  centreTechnologyParams,
  newCentreTechnologyBody,
  renameTechnologyBody,
} from './technologies.schemas';
import { technologiesService } from './technologies.service';

/*
 * Technologies → which ones of the Technology master each centre offers: a student of the centre chooses from these only (a
 * centre with none offers none). Centre-wise: a user (an auditor, the Super Admin) sees and changes only their centres (another
 * centre is answered 404), adds new technologies to a centre and renames the centre's own.
 */
export const technologiesApi = new Api('Masters: technologies');
const CENTRE = 'CentreTechnologies { centre_id, centre, centre_code, district, codes }';
const NOT_FOUND = 'Centre not found';

technologiesApi.get(
  '/manage/technologies/centres',
  {
    auth: 'panel',
    can: 'technologies.view',
    summary:
      "The user's centres that are not deleted, with the technologies each offers; meta.choices = the codes the user may give a centre (null = every technology)",
    returns: `${CENTRE}[]`,
  },
  async ({ res }) => {
    const { items, choices } = await technologiesService.list(panelOf(res).centres);
    ok(res, items, undefined, { choices });
  },
);

technologiesApi.put(
  '/manage/technologies/centres/:centreId',
  {
    auth: 'panel',
    can: 'technologies.edit',
    scope: { centre: 'centreId' },
    summary: "Replaces the technologies a centre offers (none = none); a user of some centres gives only their centres' ones",
    returns: CENTRE,
    params: centreParams,
    notFound: NOT_FOUND,
    body: centreTechnologiesBody,
  },
  async (c) => ok(c.res, await technologiesService.save(by(c), panelOf(c.res).centres, c.params.centreId, c.body), 'Saved'),
);

technologiesApi.post(
  '/manage/technologies/centres/:centreId/technologies',
  {
    auth: 'panel',
    can: 'technologies.edit',
    scope: { centre: 'centreId' },
    summary:
      "Adds a technology to a centre: always a new one, the centre's own (the Super Admin to the centre chosen; 409 when the centre has one of that name)",
    returns: `{ centre: ${CENTRE}, code, new }`,
    params: centreParams,
    notFound: NOT_FOUND,
    body: newCentreTechnologyBody,
    status: 201,
  },
  async (c) => {
    /* A centre's login adds to its own centres; the Super Admin to the centre they chose. */
    created(c.res, await technologiesService.add(by(c), c.params.centreId, c.body), 'Added');
  },
);

technologiesApi.patch(
  '/manage/technologies/centres/:centreId/technologies/:code',
  {
    auth: 'panel',
    can: 'technologies.edit',
    scope: { centre: 'centreId' },
    summary:
      "Renames a technology of the centre: its English and Marathi names only, never its code (404 when the centre has no such technology; 409 when a centre that is not the user's has it too, or the centre has another of that name)",
    returns: `{ centre: ${CENTRE}, code, name_en, name_mr }`,
    params: centreTechnologyParams,
    notFound: NOT_FOUND,
    body: renameTechnologyBody,
  },
  async (c) =>
    ok(
      c.res,
      await technologiesService.rename(by(c), panelOf(c.res).centres, c.params.centreId, c.params.code, c.body),
      'Saved',
    ),
);
