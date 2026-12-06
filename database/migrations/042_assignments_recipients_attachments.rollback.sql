-- Rollback for migration 042. Roll the APPLICATION CODE back first.
--
-- It is lossless only while no assignment has been sent to a supervisor
-- (Master Trainer -> ToT, ToT -> Master Trainer): those rows have
-- student_id NULL and can't exist once student_id is NOT NULL again.
-- STEP 0 must return 0 and 0; otherwise export those rows first and stop.
-- Attachments added with 042 (assignment_attachments) are dropped with the
-- table -- export it first; the files stay on disk.

-- 0 -- both must be 0
SELECT (SELECT COUNT(*) FROM assignments WHERE student_id IS NULL) AS supervisor_assignments,
       (SELECT COUNT(*) FROM assignment_submissions WHERE student_id IS NULL) AS supervisor_submissions;

ALTER TABLE assignment_submissions
  DROP FOREIGN KEY fk_asub_sup_submitter,
  DROP KEY idx_asub_sup_submitter,
  DROP COLUMN submitted_by_supervisor_id,
  MODIFY student_id BIGINT NOT NULL;

ALTER TABLE assignments
  DROP FOREIGN KEY fk_assignments_recipient_sup,
  DROP FOREIGN KEY fk_assignments_batch,
  DROP KEY uniq_assignments_batch_student,
  DROP KEY uniq_assignments_batch_supervisor,
  DROP KEY idx_assignments_recipient_sup,
  DROP COLUMN recipient_supervisor_id,
  DROP COLUMN batch_id,
  DROP COLUMN title_ar,
  DROP COLUMN description_ar,
  MODIFY student_id BIGINT NOT NULL;

DROP TABLE IF EXISTS assignment_attachments;
DROP TABLE IF EXISTS assignment_batches;
