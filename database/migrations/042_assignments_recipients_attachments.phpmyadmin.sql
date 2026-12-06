-- Migration 042 (assignments: chosen recipients, Master Trainer <-> ToT,
-- several attachments, Arabic version, editing) -- phpMyAdmin version.
-- Same statements as 042_assignments_recipients_attachments.sql, every
-- table qualified with u340416395_reframe_mhs (phpMyAdmin can run against
-- information_schema and ignore USE).
--
-- Take a verified backup first. Run STEP 0, read it, then STEP 1, 2, 3.
-- STEP 1 is safe to re-run; STEP 2 is not (run it once).

-- =============================================================================
-- STEP 0: Pre-flight checks
-- =============================================================================
-- 0.2 -- must return 0 rows (not applied yet)
SELECT TABLE_NAME FROM information_schema.TABLES
 WHERE TABLE_SCHEMA = 'u340416395_reframe_mhs' AND TABLE_NAME IN ('assignment_batches', 'assignment_attachments');
-- 0.3 -- write both numbers down; STEP 3 must show the same
SELECT (SELECT COUNT(*) FROM u340416395_reframe_mhs.assignments) AS assignments_before,
       (SELECT COUNT(*) FROM u340416395_reframe_mhs.assignment_submissions) AS submissions_before;

-- =============================================================================
-- STEP 1: New tables
-- =============================================================================
CREATE TABLE IF NOT EXISTS u340416395_reframe_mhs.assignment_batches (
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
  CONSTRAINT fk_abatch_creator FOREIGN KEY (created_by) REFERENCES u340416395_reframe_mhs.supervisors (id) ON DELETE CASCADE,
  CONSTRAINT chk_abatch_kind CHECK (recipient_kind IN ('trainees', 'tots', 'master_trainer'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  COMMENT='One assignment as created (migration 042); assignments keeps one row per recipient, linked by batch_id.';

CREATE TABLE IF NOT EXISTS u340416395_reframe_mhs.assignment_attachments (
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
  CONSTRAINT fk_aattach_batch FOREIGN KEY (batch_id) REFERENCES u340416395_reframe_mhs.assignment_batches (id) ON DELETE CASCADE,
  CONSTRAINT fk_aattach_uploader FOREIGN KEY (uploaded_by) REFERENCES u340416395_reframe_mhs.user_credentials (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  COMMENT='Files attached to an assignment (migration 042); several per assignment.';

-- =============================================================================
-- STEP 2: New columns on the existing tables (run ONCE)
-- =============================================================================
ALTER TABLE u340416395_reframe_mhs.assignments
  MODIFY student_id BIGINT NULL,
  ADD COLUMN recipient_supervisor_id BIGINT NULL AFTER student_id,
  ADD COLUMN batch_id BIGINT NULL AFTER supervisor_id,
  ADD COLUMN title_ar VARCHAR(255) COLLATE utf8mb4_unicode_ci DEFAULT NULL AFTER title,
  ADD COLUMN description_ar TEXT COLLATE utf8mb4_unicode_ci AFTER description,
  ADD KEY idx_assignments_recipient_sup (recipient_supervisor_id),
  ADD UNIQUE KEY uniq_assignments_batch_student (batch_id, student_id),
  ADD UNIQUE KEY uniq_assignments_batch_supervisor (batch_id, recipient_supervisor_id),
  ADD CONSTRAINT fk_assignments_recipient_sup FOREIGN KEY (recipient_supervisor_id) REFERENCES u340416395_reframe_mhs.supervisors (id) ON DELETE CASCADE,
  ADD CONSTRAINT fk_assignments_batch FOREIGN KEY (batch_id) REFERENCES u340416395_reframe_mhs.assignment_batches (id) ON DELETE SET NULL;

ALTER TABLE u340416395_reframe_mhs.assignment_submissions
  MODIFY student_id BIGINT NULL,
  ADD COLUMN submitted_by_supervisor_id BIGINT NULL AFTER student_id,
  ADD KEY idx_asub_sup_submitter (submitted_by_supervisor_id),
  ADD CONSTRAINT fk_asub_sup_submitter FOREIGN KEY (submitted_by_supervisor_id) REFERENCES u340416395_reframe_mhs.supervisors (id) ON DELETE CASCADE;

-- =============================================================================
-- STEP 3: Verification -- one row:
--   new_tables = 2, new_columns = 4,
--   assignments_after / submissions_after = the STEP 0.3 numbers
-- =============================================================================
SELECT
  (SELECT COUNT(*) FROM information_schema.TABLES
    WHERE TABLE_SCHEMA = 'u340416395_reframe_mhs' AND TABLE_NAME IN ('assignment_batches', 'assignment_attachments')) AS new_tables,
  (SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = 'u340416395_reframe_mhs'
      AND ((TABLE_NAME = 'assignments' AND COLUMN_NAME IN ('recipient_supervisor_id', 'batch_id', 'title_ar'))
        OR (TABLE_NAME = 'assignment_submissions' AND COLUMN_NAME = 'submitted_by_supervisor_id'))) AS new_columns,
  (SELECT COUNT(*) FROM u340416395_reframe_mhs.assignments) AS assignments_after,
  (SELECT COUNT(*) FROM u340416395_reframe_mhs.assignment_submissions) AS submissions_after;
