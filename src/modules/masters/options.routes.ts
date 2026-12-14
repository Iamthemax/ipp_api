import { Api } from '../../http/api';
import { can, NOT_ALLOWED, panelOf } from '../../http/auth';
import { AppError } from '../../http/errors';
import { created, ok } from '../../http/respond';
import { MASTERS, TECHNOLOGY_PICKERS } from './access';
import { by } from './common.service';
import { kindParams, newOptionBody, optionListQuery, optionParams, updateOptionBody } from './options.schemas';
import { optionsService } from './options.service';

/* Masters → Dropdown lists (and Technologies, and the choices of an own dropdown field). */
export const optionsApi = new Api('Masters: dropdown lists');
const OPTION = 'MasterOption { id, value, code, name_en, name_mr, order, is_active, is_system, in_use }';
const NOT_FOUND = 'Entry not found in this list';

optionsApi.get(
  '/manage/masters',
  {
    auth: 'panel',
    can: MASTERS,
    summary: 'The dropdown lists of the form, with how many entries each has',
    returns: 'MasterKind[] { kind, name, count, active, can_add, can_delete, stored_as }',
  },
  async ({ res }) => ok(res, await optionsService.kinds()),
);

optionsApi.get(
  '/manage/masters/:kind',
  {
    auth: 'panel',
    can: [...MASTERS, ...TECHNOLOGY_PICKERS],
    summary:
      'The choices of a list (CASTE, GENDER, …, or FIELD:<key> of an own dropdown field). Without masters.view or ' +
      "masters.edit: the TECHNOLOGY list only (Technologies and the batch pages), and of a user of some centres their centres' technologies only",
    returns: `${OPTION}[], with paging`,
    params: kindParams,
    notFound: 'List not found',
    query: optionListQuery,
  },
  async ({ res, params, query }) => {
    const user = panelOf(res);
    if (params.kind !== 'TECHNOLOGY' && !MASTERS.some((p) => can(user, p))) throw AppError.forbidden(NOT_ALLOWED);
    /* Without the Masters (masters.view, masters.edit: the whole master), a user of some centres sees only their centres' technologies. */
    const masters = MASTERS.some((p) => can(user, p));
    const { items, meta } = await optionsService.list(params.kind, query, masters ? null : user.centres);
    ok(res, items, undefined, meta);
  },
);

optionsApi.post(
  '/manage/masters/:kind',
  {
    auth: 'panel', can: 'masters.edit',
    summary: 'Adds a choice to a list',
    returns: OPTION,
    params: kindParams,
    notFound: 'List not found',
    body: newOptionBody,
    status: 201,
  },
  async (c) => created(c.res, await optionsService.create(by(c), c.params.kind, c.body), 'Added'),
);

optionsApi.patch(
  '/manage/masters/:kind/:id',
  {
    auth: 'panel', can: 'masters.edit',
    summary: 'Renames, orders or switches a choice on or off; what forms store stays the same',
    returns: OPTION,
    params: optionParams,
    notFound: NOT_FOUND,
    body: updateOptionBody,
  },
  async (c) => ok(c.res, await optionsService.update(by(c), c.params.kind, c.params.id, c.body), 'Saved'),
);

optionsApi.delete(
  '/manage/masters/:kind/:id',
  {
    auth: 'panel', can: 'masters.edit',
    summary: 'Deletes a choice; forms that hold it still show its name',
    returns: 'null',
    params: optionParams,
    notFound: NOT_FOUND,
  },
  async (c) => {
    await optionsService.remove(by(c), c.params.kind, c.params.id);
    ok(c.res, null, 'Deleted');
  },
);
