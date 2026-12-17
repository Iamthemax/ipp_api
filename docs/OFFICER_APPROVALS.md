# Officer approvals in IPP (Divisional Officer → COEP → Head Office)

The officers' approval chain that ran in Sarthi (`sarthi_api/docs/ipp-approvals.md`) runs in IPP itself. The rules, the
screens and the answers are Sarthi's, unchanged: an officer sees and does in IPP exactly what they saw and did in Sarthi. The
only difference: a decision is written straight to `applications.approval_stage` and `approval_events` in the same
transaction, with no link, queue or retry.

The link to Sarthi is removed: the officers always decide here.

## Stages

`Stage = 'AUDITOR' | 'DIVISION' | 'COEP' | 'HEAD_OFFICE' | 'SUPER_ADMIN' | 'APPROVED'` (Sarthi's names). In the database:
`AUDITOR` = `approval_stage` NULL (a form in a batch, sent back to the Auditor), `SUPER_ADMIN` = `ADMIN`; the others are the same.
`stageLabel`: With TP Auditor, With Divisional Officer, With COEP, With Head Office, With Super Admin, Final approved.

With every level on (a level that is off is skipped both ways; see "Approval chain switches" below):

| Stage | Who | Approve → | Reject (reason required) → |
|---|---|---|---|
| `DIVISION` | permission `officer.division`, batches of the user's districts | `COEP` | `AUDITOR` |
| `COEP` | `officer.coep` | `HEAD_OFFICE` | `DIVISION` |
| `HEAD_OFFICE` | `officer.head_office` | `APPROVED` | `COEP` |
| `SUPER_ADMIN` (old) | the Super Admin, only for forms still left there | `APPROVED` | the last level before it that is on |

- The approval of the **last level that is on** is the final one (`finalLevel`, src/program/chain.ts): COEP while the Head
  Office is off, the Divisional Officer while COEP and the Head Office are off. At least one level is always on.
- `SUPER_ADMIN` (`ADMIN`) is no longer reached. It was the final step while Head Office approval was off; forms left there
  stay the Super Admin's to decide, and move to `HEAD_OFFICE` when the Head Office is switched on again.
- A reason (3–500 characters after trim) is required to reject, and to approve at a level that approved the form before (the
  events of that level not cleared): `reasonRequired`.
- The Super Admin sees everything and decides only forms at `SUPER_ADMIN`.
- `reached` (internal) = the highest level the form has reached: 1 DIVISION, 2 COEP, 3 HEAD_OFFICE / SUPER_ADMIN, 4 APPROVED,
  from its current stage and its approval events that are not cleared. 0 = nobody sees it.
- Who sees what: `officer.division` = forms of batches of the user's districts with `reached` ≥ 1; `officer.coep` = `reached` ≥ 2;
  `officer.head_office` = `reached` ≥ 3; the Super Admin and `officer.view` alone = every form with `reached` ≥ 1. More than one
  permission = all of what each allows. Anything else answers 404.
- Head Office approval is the `head_office` switch of `settings.officer_chain` (default on); see "Approval chain switches".

## Permissions (module `officer`, catalogue src/program/permissions.ts)

`officer.view` (the officer screens, read-only), `officer.division`, `officer.coep`, `officer.head_office`. Migration 0018 makes
the roles Divisional Officer, COEP and Head Officer (view + their level); the Super Admin can change them like any role.
`officer.batch_dates`: a batch's start and end dates (planned, started, ended) on the officer screens; without it GET
/batches and /batches/:id send them as null and the batch page shows the status alone. Role-wise on Roles, user-wise as the
user's own grant or denial on Users (`user_permissions`); no role has it until the Super Admin gives it; the Super Admin always
sees them. The officer exports are not changed by it.
A Divisional Officer's districts: `panel_user_districts` (Users page, Super Admin only).

Batch Approval Status (`approvalStatus` on GET /batches and /batches/:id; `approval_status` on the centre's /manage/batches;
program/approval.ts `batchApproval`): `lines`, one per level that has approved students now in the batch, in order. First
always "TP Auditor Approved" (the Auditor's latest approval or sending on of one of them; the batch's creation if none is
recorded); then each officer level with at least one approval: "COEP Approved" and the latest of its approvals once it has
approved them all (`at`), "COEP: 12/30" while only some (`at` null). A level with no approval, or switched off now, has no
line (shown again once on; the old ADMIN level, which has no switch, while it has approvals). An approval counts while not
cleared, also after a later rejection; MOVE is no approval. Counted over every student of the batch, whatever the user may
see, so every login shows the same. Read only: worked out from `approval_events`, nothing is stored. The Batches pages show
a whole level with the day and 24-hour time of `at` in Asia/Kolkata, "COEP Approved – 20/01/2027, 14:35" (portal ui.tsx
`fmtDateTime24`; the day and the time are kept on one line), and a partial one with no date, "COEP: 12/30". The PDF of the
Batches list (the centre's /manage/batches/export.pdf and the officers' /batches/export.pdf) has it as a column in the same
place, the same lines (export-common `approvalStatusText`, APP_TIMEZONE); the Excel workbooks do not.

A batch's district is its students' district (all of one; the centre's only when none of them has one), not the centre's,
and the Divisional Officer of that district decides it. So students of another district than their centre's go in a batch of
their own. Kept so on purpose (decided 2026-12-12), not an oversight.

## API (`/api/v1/ipp/manage/officer`, also served under `/api/v1/edp`; panel session)

Answers and shapes are those of Sarthi's `/api/v1/ipp-approvals` (`sarthi_admin/src/modules/ipp-approvals/types`):

| | Who | |
|---|---|---|
| `GET /summary` | an officer | `{ stages, districts, headOfficeEnabled, chain, toDecide, sentBack, counts, views }` |
| `GET /dashboard?centreCode` | an officer | pipeline, batches, inTraining, courses, centres, open |
| `GET /applications` | an officer | `ApplicationRow[]` + meta; query `page, limit, search, view, stage, past, batchStatus, course, batchId, districtId, centreCode, sortBy=stageUpdatedAt\|name\|registrationId, sortOrder` |
| `GET /applications/:id` | an officer | `ApplicationDetail` |
| `GET /applications/:id/documents/:code` | an officer | the file |
| `POST /approve` | a level | `{ ids, reason? }` → `{ approved, skipped, applications }` |
| `POST /batches/:id/approve` | a level | `{ reason? }` → same |
| `POST /applications/:id/approve` | a level | `{ reason? }` → detail; 409 `NOT_YOURS_TO_DECIDE` |
| `POST /applications/:id/reject` | a level | `{ reason }` → detail |
| `GET /batches`, `GET /batches/:id` | an officer | `BatchRow` |
| `GET /districts`, `GET /centres` | an officer | for filters |
| `GET /head-office` | an officer | `{ enabled, updatedAt, updatedBy }` |
| `PUT /head-office` | Super Admin | `{ enabled }` → same + `moved` |
| `GET /officers` | Super Admin | `{ officers, withoutOfficer }` |
| `PUT /officers/:userId/districts` | Super Admin | `{ districtIds }` → the officer |

"An officer" = the Super Admin or anyone with a permission of module `officer`.

## The officers' logins

The Super Admin creates the DO, COEP and HO logins under Manage → Users (Add user: the role and, for a Divisional Officer,
the districts). See docs/RUNBOOK_OFFICERS.md.

## Approval chain switches (added)

`settings.officer_chain` = `{ division, coep, head_office }`, all `true` by default. A level that is off is skipped in both
directions: an approval goes to the next level that is on, and a rejection goes to the previous level that is on, or to the
Auditor. The Auditor is never skipped, and at least one level stays on (409 `CHAIN_EMPTY` otherwise). The last level that is
on gives the final approval. New batches, and forms the Auditor approves again after a rejection, go to the first level that
is on.

- `GET /manage/officer/chain` returns `{ division, coep, headOffice, updatedAt, updatedBy }`.
- `PUT /manage/officer/chain` (Super Admin) takes any of `{ division?, coep?, headOffice? }` and returns the same plus
  `moved`.
  - Forms waiting at a level switched off move, in the same transaction, to where an approval from that level would go now.
    The move is recorded as a `MOVE` event with the role "Super Admin".
  - Where that is the final approval (the level switched off was the last one on), only the forms an officer's approval
    brought there are final approved (and the centre is told); the others go back to the last level before it that is on,
    to decide. No form is final approved without an officer's approval.
  - Forms left at `ADMIN` move to `HEAD_OFFICE` when the Head Office is switched on again.
  - A level switched back on takes no form back.
- `GET`/`PUT /manage/officer/head-office` still work; they are the `headOffice` switch.
- `GET /manage/officer/summary` also has `chain`.

## The Auditor's notifications (added)

The centre of the batch is told of every officer decision on the forms of its batches (migration 0026 added the last two;
forms outside a batch give none):

- `FINAL_APPROVED`: forms got the final approval, from the last level that is on or by a chain switch. "Final approval
  received — IPP-B-0007" / "2 forms of batch Pune 1 were finally approved by Head Office."
- `OFFICER_APPROVED`: an officer approved forms and sent them on to the next level. "Approved by Divisional Officer —
  IPP-B-0007" / "30 forms of batch Pune 1 were approved by Divisional Officer and sent on for the next approval."
- `OFFICER_REJECTED`: an officer rejected forms and sent them back (to the level before, or to the Auditor). "Rejected by
  COEP — IPP-B-0007" / "1 form of batch Pune 1 was rejected by COEP and sent back."

There is one notification per kind, batch, day and deciding level; its count grows during the day, and it becomes unread
again for everybody when it does. Officers and the Super Admin (when they have `final_approved.view`) see only
`FINAL_APPROVED`; the centre's logins see all three. Moving forms by a chain switch tells only of final approvals.

- `GET /manage/notifications?page&limit` (`final_approved.view`, the user's centres only) returns
  `{ id, kind, title, body, batch: { id, code, name }, createdAt, read }[]`, the latest first. `meta.unread` is the
  number of unread notifications.
- `POST /manage/notifications/read` with `{ ids? }` marks them read; no ids means all. It returns `{ unread }`.

## The officers' "To decide" (added)

An officer who decides sees **To decide** in the top bar of their screen, with the number of forms waiting for their
decision now (the dashboard's To decide, from `GET /manage/officer/summary`; part of it may be forms sent back to them).
It is asked again every minute while the tab is shown and after each decision, and opens the To decide list. Nothing is
stored for it: no notification rows, no read marks, no e-mail. A login that only reads (`officer.view` alone) does not see it.
Officers are not e-mailed about forms waiting for them (decided 2026-12-12).

## Forms filled at the centre (added)

Permission `students.create`. Migration 0019 gives it to the roles that already have `students.edit`.

- `POST /manage/applicants/new` with `{ first_name, middle_name?, last_name, email, mobile_number, centre_id? }`.
  - It makes a verified account with no known password. Students do not log in while self-registration is closed; if it is
    opened, the student can set a password with "Forgot password".
  - The centre is the user's only centre, or `centre_id`, which must be one of the user's centres.
  - An e-mail or mobile number that is already registered gets 409 `STUDENT_EXISTS`.
- `/manage/applicants/:id/draft` (`GET`), `…/steps/:step` (`PUT`), `…/documents` (`POST`), `…/documents/:docType`
  (`DELETE`), `…/documents/:docType/file` (`GET`) and `…/submit` (`POST`) behave exactly like the student's own
  `/application…` endpoints. The form's centre is always the account's.
- `GET /manage/settings/registration` returns `{ open }`. `PUT` (Super Admin) changes it. When it is closed:
  - `POST /auth/register` gets 403 `REGISTRATION_CLOSED`;
  - `GET /options` returns `registration_open: false`.

## No sending back to the candidate

The centre fills in the students' forms and the students do not sign in, so a form is never sent back to the candidate. The
Auditor corrects a form with **Edit form** while it is with them or waits for a batch, and approves it. A form an officer
rejects back to the Auditor (the first officer level that is on rejects it) is still in its batch: the Auditor corrects it and
**Resubmits it to the officers** (the same approval, with what was corrected as its reason), and it goes straight back to the
first officer level that is on, in that batch. A later level's rejection goes to the level before it, not to the Auditor.

The old "Reject and send back to candidate" (`POST /manage/applicants/:id/return`, the permission `approval.return` and the
centre setting `rejection`) was taken out. A role that still has `approval.return` in `role_permissions` keeps the row, which
is ignored; the `rejection` rows of `centre_settings` stay unused. A return made before is still shown in the student's
history. If one were still open, its form would stay with the candidate: check before deploying that none is
(`SELECT count(*) FROM application_returns WHERE resubmitted_at IS NULL`, expected 0).
