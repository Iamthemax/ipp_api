import { returnsOf } from '../../program/returns';
import { applicationOf, studentAccount } from './common';

/*
 * The returns of a student's form to the candidate, made before sending back was taken out (latest first), and the one
 * still open. Nothing writes a return any more.
 */
export async function returnsOfStudent(accountId: string) {
  await studentAccount(accountId);
  const p = await applicationOf(accountId);
  const list = p ? await returnsOf(p.id) : [];
  return { open: list.find((r) => !r.resubmitted_at) ?? null, returns: list };
}
