import { Api } from '../../http/api';
import { panelOf } from '../../http/auth';
import { ok } from '../../http/respond';
import { applyNowState } from '../../program/apply-now';
import { applyNowBody } from './apply-now.schemas';
import { setApplyNow } from './apply-now.service';

/* The website's Apply Now button: on or off and its address (program/apply-now.ts), the Super Admin's only. */
export const applyNowApi = new Api('Panel: Apply Now button');
const STATE = '{ enabled, url, updated_at, updated_by }';

applyNowApi.get(
  '/manage/settings/apply-now',
  {
    auth: 'super',
    summary: "The website's Apply Now button: whether it is shown, and the form it goes to (Super Admin)",
    returns: STATE,
  },
  async ({ res }) => ok(res, await applyNowState()),
);

applyNowApi.put(
  '/manage/settings/apply-now',
  {
    auth: 'super',
    summary:
      "Shows or hides the website's Apply Now button and sets the form it goes to: a full https:// address, needed while it is shown (Super Admin)",
    returns: STATE,
    body: applyNowBody,
  },
  async ({ req, res, body }) => {
    const saved = await setApplyNow(req, panelOf(res), body);
    ok(res, saved, saved.enabled ? 'The Apply Now button is shown on the website' : 'The Apply Now button is hidden');
  },
);
