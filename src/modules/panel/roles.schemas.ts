import { z } from 'zod';
import { content, uuid } from '../../lib/text';
import { isPermission, isRetiredPermission } from '../../program/permissions';

/*
 * A retired key is dropped, not refused: a role saved before it was retired (as on live) still has it stored, and the panel
 * sends the role's list back. Saving the role so leaves its row out; it gave nothing anyway. Any other unknown key is refused.
 */
const permissions = z
  .array(z.string().refine((k) => isPermission(k) || isRetiredPermission(k), 'Unknown permission'), {
    invalid_type_error: 'Permissions must be a list',
  })
  .max(200)
  .transform((a) => [...new Set(a.filter((k) => !isRetiredPermission(k)))]);

const fields = {
  name: content('Role name', 80, 2),
  description: z.union([content('Description', 300), z.null()]),
  is_active: z.boolean({ invalid_type_error: 'is_active must be true or false' }),
  permissions,
};

export const newRoleBody = z
  .object(fields)
  .partial({ description: true, is_active: true })
  .strict();
export type NewRoleBody = z.infer<typeof newRoleBody>;

export const updateRoleBody = z
  .object(fields)
  .partial()
  .strict()
  .refine((b) => Object.keys(b).length > 0, 'Nothing to change');
export type UpdateRoleBody = z.infer<typeof updateRoleBody>;

export const roleParams = z.object({ id: uuid() });
