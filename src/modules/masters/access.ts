import type { Permission } from '../../program/permissions';

/*
 * Who may read what the Masters pages show (the portal guards the same pages with the same permissions). Changing is
 * masters.edit / centres.edit, as declared on each endpoint.
 */
/* The dropdown lists, documents, form fields, states, districts and talukas. */
export const MASTERS: Permission[] = ['masters.view', 'masters.edit'];
/* The Center Master: every centre, with its address and contact. */
export const CENTRE_MASTER: Permission[] = ['centres.view', 'centres.edit'];
/* Picking a batch's centre or technology: the batch pages and Technologies, without the rest of the Masters. */
export const BATCH_PICKERS: Permission[] = ['batches.view', 'batches.create', 'batches.edit'];
export const TECHNOLOGY_PICKERS: Permission[] = ['technologies.view', 'technologies.edit', 'batches.create', 'batches.edit'];
