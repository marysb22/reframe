-- Assignments: chosen recipients, Master Trainer <-> ToT assignments,
-- several attachments, an optional Arabic version, and editing (migration 042).
--
-- (1) assignment_batches -- one row per assignment AS CREATED (title,
--     Arabic title, instructions, Arabic instructions, deadline). The
--     existing `assignments` table keeps ONE ROW PER RECIPIENT, exactly as
--     today, so every recipient keeps an independent status, submission,
--     feedback and grade, and every existing report keeps working. The new
--     batch_id ties a recipient row to the assignment it came from, so an
--     edit or an attachment applies to the whole assignment once.
--     Existing assignments have no batch (batch_id NULL) and are unchanged.
--
-- (2) assignments.recipient_supervisor_id -- an assignment can now be
--     addressed to a SUPERVISOR (a Master Trainer -> their ToT, or a ToT ->
--     their own Master Trainer). Exactly one of student_id /
--     recipient_supervisor_id is set (enforced by the application: a CHECK
--     is impossible on columns with FK referential actions, MySQL 3823).
--     student_id therefore becomes NULLable. Every trainee-facing count and
--     report filters on student_id, so a supervisor-addressed row is never
--     counted as a trainee assignment.
--
-- (3) assignment_submissions.submitted_by_supervisor_id -- the matching
--     submitter column for a supervisor recipient; student_id becomes
--     NULLable the same way.
--
-- (4) assignment_attachments -- any number of files per assignment (batch).
--     The old single assignments.attachment_filename stays as it is for
--     existing assignments.
--
-- Edit history is written to the existing audit_logs table (old and new
-- values, who, when) -- no separate history table.
--
-- Purely additive: two columns made NULLable, new columns and tables. No
-- existing row is changed or deleted.
--
-- HOW TO APPLY: verified backup of the TARGET database first; then STEP 0,
-- 1, 2, 3 in order. phpMyAdmin: use 042_assignments_recipients_attachments.phpmyadmin.sql.

-- =============================================================================
-- STEP 0: Pre-flight checks
-- =============================================================================
SELECT DATABASE() AS target_database;
-- 0.2 -- must return 0 rows (not applied yet)
SELECT TABLE_NAME FROM information_schema.TABLES
 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('assignment_batches', 'assignment_attachments');
-- 0.3 -- keep these two numbers; STEP 3 must show the same
SELECT (SELECT COUNT(*) FROM assignments) AS assignments_before,
       (SELECT COUNT(*) FROM assignment_submissions) AS submissions_before;

-- =============================================================================
-- STEP 1: New tables
-- =============================================================================
CREATE TABLE IF NOT EXISTS assignment_batches (
  id                    BIGINT NOT NULL AUTO_INCREMENT,
  created_by            BIGINT NOT NULL,
  title                 VARCHAR(255) COLLATE utf8mb4_unicode_ci NOT NULL,
  title_ar              VARCHAR(255) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  description           TEXT COLLATE utf8mb4_unicode_ci,
  description_ar        TEXT COLLATE utf8mb4_unicode_ci,
  due_date              DATE DEFAULT NULL,
  recipient_kind        VARCHAR(20) COLLATE utf8mb4_unicode_ci NOT NULL,
  created_at            DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at            DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_abatch_creator (created_by, created_at),
  CONSTRAINT fk_abatch_creator FOREIGN KEY (created_by) REFERENCES supervisors (id) ON DELETE CASCADE,
  CONSTRAINT chk_abatch_kind CHECK (recipient_kind IN ('trainees', 'tots', 'master_trainer'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  COMMENT='One assignment as created (migration 042); assignments keeps one row per recipient, linked by batch_id.';

CREATE TABLE IF NOT EXISTS assignment_attachments (
  id             BIGINT NOT NULL AUTO_INCREMENT,
  batch_id       BIGINT NOT NULL,
  filename       VARCHAR(255) COLLATE utf8mb4_unicode_ci NOT NULL,
  original_name  VARCHAR(255) COLLATE utf8mb4_unicode_ci NOT NULL,
  size_bytes     BIGINT DEFAULT NULL,
  uploaded_by    BIGINT DEFAULT NULL,
  created_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uniq_aattach_filename (filename),
  KEY idx_aattach_batch (batch_id),
  CONSTRAINT fk_aattach_batch FOREIGN KEY (batch_id) REFERENCES assignment_batches (id) ON DELETE CASCADE,
  CONSTRAINT fk_aattach_uploader FOREIGN KEY (uploaded_by) REFERENCES user_credentials (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  COMMENT='Files attached to an assignment (migration 042); several per assignment.';

-- =============================================================================
-- STEP 2: New columns on the existing tables
-- =============================================================================
ALTER TABLE assignments
  MODIFY student_id BIGINT NULL,
  ADD COLUMN recipient_supervisor_id BIGINT NULL AFTER student_id,
  ADD COLUMN batch_id BIGINT NULL AFTER supervisor_id,
  ADD COLUMN title_ar VARCHAR(255) COLLATE utf8mb4_unicode_ci DEFAULT NULL AFTER title,
  ADD COLUMN description_ar TEXT COLLATE utf8mb4_unicode_ci AFTER description,
  ADD KEY idx_assignments_recipient_sup (recipient_supervisor_id),
  ADD UNIQUE KEY uniq_assignments_batch_student (batch_id, student_id),
  ADD UNIQUE KEY uniq_assignments_batch_supervisor (batch_id, recipient_supervisor_id),
  ADD CONSTRAINT fk_assignments_recipient_sup FOREIGN KEY (recipient_supervisor_id) REFERENCES supervisors (id) ON DELETE CASCADE,
  ADD CONSTRAINT fk_assignments_batch FOREIGN KEY (batch_id) REFERENCES assignment_batches (id) ON DELETE SET NULL;

ALTER TABLE assignment_submissions
  MODIFY student_id BIGINT NULL,
  ADD COLUMN submitted_by_supervisor_id BIGINT NULL AFTER student_id,
  ADD KEY idx_asub_sup_submitter (submitted_by_supervisor_id),
  ADD CONSTRAINT fk_asub_sup_submitter FOREIGN KEY (submitted_by_supervisor_id) REFERENCES supervisors (id) ON DELETE CASCADE;

-- =============================================================================
-- STEP 3: Verification
-- =============================================================================
-- 3.1 -- must return 2 rows
SELECT TABLE_NAME FROM information_schema.TABLES
 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('assignment_batches', 'assignment_attachments');
-- 3.2 -- must return 6 rows
SELECT TABLE_NAME, COLUMN_NAME, IS_NULLABLE FROM information_schema.COLUMNS
 WHERE TABLE_SCHEMA = DATABASE()
   AND ((TABLE_NAME = 'assignments' AND COLUMN_NAME IN ('student_id', 'recipient_supervisor_id', 'batch_id', 'title_ar'))
     OR (TABLE_NAME = 'assignment_submissions' AND COLUMN_NAME IN ('student_id', 'submitted_by_supervisor_id')));
-- 3.3 -- must equal STEP 0.3 (nothing lost)
SELECT (SELECT COUNT(*) FROM assignments) AS assignments_after,
       (SELECT COUNT(*) FROM assignment_submissions) AS submissions_after;
