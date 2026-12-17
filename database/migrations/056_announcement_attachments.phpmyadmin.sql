-- Migration 056: files attached to an announcement (up to 10): pictures,
-- videos, audio, PDF, Word, Excel, PowerPoint -- like an assignment's files.
--
-- Additive: one new table. No existing row, column or value is changed or
-- deleted. Each file is one row of its announcement, in the order chosen,
-- and is removed with its announcement (ON DELETE CASCADE).
-- The app checks for this table and keeps working as before without it
-- (announcements post as text only; files are refused with a clear message).
-- phpMyAdmin version (MariaDB): paste all and press Go once. Re-running is harmless (IF NOT EXISTS).
-- Rollback: 056_announcement_attachments.rollback.phpmyadmin.sql

CREATE TABLE IF NOT EXISTS u340416395_reframe_mhs.announcement_attachments (
  id               BIGINT NOT NULL AUTO_INCREMENT,
  announcement_id  BIGINT NOT NULL,
  filename         VARCHAR(255) COLLATE utf8mb4_unicode_ci NOT NULL,
  original_name    VARCHAR(255) COLLATE utf8mb4_unicode_ci NOT NULL,
  size_bytes       BIGINT DEFAULT NULL,
  position         SMALLINT NOT NULL DEFAULT 1 COMMENT 'order on the announcement, from 1',
  uploaded_by      BIGINT DEFAULT NULL,
  created_at       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uniq_annfile_filename (filename),
  KEY idx_annfile_announcement (announcement_id, position),
  CONSTRAINT fk_annfile_announcement FOREIGN KEY (announcement_id) REFERENCES u340416395_reframe_mhs.announcements (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  COMMENT='Files attached to an announcement (migration 056).';

-- Check (should show 1 table with 0 rows, and the 8 columns):
SELECT TABLE_NAME, TABLE_ROWS
  FROM information_schema.TABLES
 WHERE TABLE_SCHEMA = 'u340416395_reframe_mhs' AND TABLE_NAME = 'announcement_attachments';
SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE
  FROM information_schema.COLUMNS
 WHERE TABLE_SCHEMA = 'u340416395_reframe_mhs' AND TABLE_NAME = 'announcement_attachments'
 ORDER BY ORDINAL_POSITION;
