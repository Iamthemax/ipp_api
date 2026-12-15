import { z } from 'zod';
import { APPLY_NOW_MAX, isApplyAddress } from '../../program/apply-now';

const ON_OFF = 'Must be on or off';
export const URL_TEXT = 'Enter a full address starting with https://, e.g. https://forms.gle/…';
export const URL_NEEDED = 'Enter the address of the form to switch the button on';

/*
 * The website's Apply Now button (PUT /manage/settings/apply-now): on or off, and where it goes. The address is needed while
 * the button is on; while it is off it may be left empty (or kept for later).
 */
export const applyNowBody = z
  .object({
    enabled: z.boolean({ required_error: ON_OFF, invalid_type_error: ON_OFF }),
    url: z
      .string({ invalid_type_error: 'The address must be text' })
      .trim()
      .max(APPLY_NOW_MAX, `The address must be at most ${APPLY_NOW_MAX} characters`)
      .refine((v) => v === '' || isApplyAddress(v), URL_TEXT)
      .default(''),
  })
  .strict()
  .superRefine((b, ctx) => {
    if (b.enabled && !b.url) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['url'], message: URL_NEEDED });
  });
export type ApplyNowBody = z.infer<typeof applyNowBody>;
