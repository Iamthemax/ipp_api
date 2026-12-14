-- Removing students from a batch, or dissolving a whole batch, before it starts (the Centre Auditor, with a reason). Each
-- student taken out is kept here: one row per student, with the batch, what was done (REMOVE or DISSOLVE), the reason, who and
-- when. A batch dissolved with no student left in it gets one DISSOLVE row without a student. Append-only, as approval_events.
-- The batch row itself stays (batches.deleted_at marks a dissolved one), and so does every student's form and history.
--
-- The new permission batches.remove ("Remove students and dissolve") is given to every role that has batches.edit now (on
-- live: the Centre Auditor alone, one row). No other row is added, changed or deleted.
CREATE TABLE batch_removals (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq            bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  batch_id       uuid NOT NULL REFERENCES batches (id) ON DELETE RESTRICT,
  application_id uuid REFERENCES applications (id) ON DELETE RESTRICT,
  action         varchar(10) NOT NULL CHECK (action IN ('REMOVE', 'DISSOLVE')),
  reason         varchar(500) NOT NULL CHECK (length(btrim(reason)) >= 3),
  panel_user_id  uuid NOT NULL REFERENCES panel_users (id) ON DELETE RESTRICT,
  actor_name     varchar(150) NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  CHECK (action = 'DISSOLVE' OR application_id IS NOT NULL)
);
CREATE INDEX ix_batch_removals_batch ON batch_removals (batch_id, seq);
CREATE INDEX ix_batch_removals_application ON batch_removals (application_id, seq);
CREATE INDEX ix_batch_removals_created ON batch_removals (created_at DESC, seq DESC);
CREATE TRIGGER batch_removals_append_only BEFORE UPDATE OR DELETE ON batch_removals FOR EACH ROW EXECUTE FUNCTION refuse_change();

INSERT INTO role_permissions (role_id, permission)
SELECT role_id, 'batches.remove' FROM role_permissions WHERE permission = 'batches.edit'
ON CONFLICT DO NOTHING;
