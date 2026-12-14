-- The start and end history of a batch (batch_runs) also keeps the batch's dates as they were set at that start or end: its
-- start date and end date (days, no time). Starting a batch sets both; ending it sets its end date, the day it really ended.
--
-- Two new columns, empty on the rows there are now: they cannot be filled in afterwards (batch_runs is append-only), and the
-- history shows "—" for them. No row is added, changed or deleted.
ALTER TABLE batch_runs
  ADD COLUMN start_date date,
  ADD COLUMN end_date   date;

COMMENT ON COLUMN batch_runs.start_date IS 'The batch''s start date as set at this start or end (empty on rows made before 0028).';
COMMENT ON COLUMN batch_runs.end_date IS 'The batch''s end date as set at this start or end (empty on rows made before 0028).';
COMMENT ON COLUMN batch_runs.at IS 'When the start or end was done (an END before 0028: the date and time the Auditor typed).';
