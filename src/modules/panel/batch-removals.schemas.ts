import { z } from 'zod';
import { content } from '../../lib/text';
import { BATCH_SIZE } from '../../program/constants';
import { panelListQuery, studentIds } from './common';

/* Why students are taken out of a batch, or the batch dissolved: always given, 3 to 500 characters (batch_removals.reason). */
export const REMOVAL_REASON_MIN = 3;
export const REMOVAL_REASON_MAX = 500;
const reason = content('Reason', REMOVAL_REASON_MAX, REMOVAL_REASON_MIN);

/* Remove from batch: students of the batch (their account IDs, as the batch lists them) and the reason. */
export const removeMembersBody = z
  .object({
    ids: studentIds({ max: BATCH_SIZE.MAX, twice: 'Each student may be listed only once', list: 'Students must be a list' }),
    reason,
  })
  .strict();
export type RemoveMembersBody = z.infer<typeof removeMembersBody>;

export const dissolveBatchBody = z.object({ reason }).strict();
export type DissolveBatchBody = z.infer<typeof dissolveBatchBody>;

/* The records, newest first; search by the batch's code or name, the centre, the student or the reason. */
export const removalListQuery = panelListQuery(['createdAt'] as const);
export type RemovalListQuery = z.infer<typeof removalListQuery>;

export const removalsSettingBody = z.object({ visible: z.boolean() }).strict();
