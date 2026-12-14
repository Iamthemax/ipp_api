-- The centre's bell also tells of the officers' decisions that are not the final approval: an approval that sends forms on to
-- the next level (OFFICER_APPROVED) and a rejection that sends them back (OFFICER_REJECTED). One notification per kind, batch,
-- day and deciding role (the old index was per kind, batch and day). No row is added, changed or deleted: every row there is
-- (all FINAL_APPROVED) fits the new check and the new, looser index. Safe to run again.
ALTER TABLE panel_notifications DROP CONSTRAINT IF EXISTS panel_notifications_kind_check;
ALTER TABLE panel_notifications ADD CONSTRAINT panel_notifications_kind_check
  CHECK (kind IN ('FINAL_APPROVED', 'OFFICER_APPROVED', 'OFFICER_REJECTED'));

DROP INDEX IF EXISTS ux_panel_notifications_batch_day;
CREATE UNIQUE INDEX ux_panel_notifications_batch_day ON panel_notifications (kind, batch_id, day, by_role);
