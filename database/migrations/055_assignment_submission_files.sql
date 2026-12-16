-- Migration 055: several files in one assignment hand-in (up to 10).
--
-- Additive: one new table. No existing row, column or value is changed or
-- deleted. Each hand-in (an assignment_submissions row) keeps its FIRST
-- file in its own filename / original_name columns, exactly as before, so
-- every existing submission and download link stays the same. Files 2 to
-- 10 of the same hand-in go here, one row each, in the order chosen, and
-- are removed with their hand-in (ON DELETE CASCADE).
-- The app checks for this table and keeps working as before without it
-- (one file per hand-in; several files are refused with a clear message).
-- Local MySQL version. Rollback: 055_assignment_submission_files.rollback.sql

CREATE TABLE assignment_submission_files (
  id             BIGINT NOT NULL AUTO_INCREMENT,
  submission_id  BIGINT NOT NULL,
  filename       VARCHAR(255) COLLATE utf8mb4_unicode_ci NOT NULL,
  original_name  VARCHAR(255) COLLATE utf8mb4_unicode_ci NOT NULL,
  size_bytes     BIGINT DEFAULT NULL,
  position       SMALLINT NOT NULL DEFAULT 2 COMMENT 'order in the hand-in; 1 is the file on the hand-in row itself',
  created_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uniq_asubfile_filename (filename),
  KEY idx_asubfile_submission (submission_id, position),
  CONSTRAINT fk_asubfile_submission FOREIGN KEY (submission_id) REFERENCES assignment_submissions (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  COMMENT='Files 2..10 of one assignment hand-in (migration 055).';
