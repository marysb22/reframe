-- Migration 054: a Title and a Description for each document
-- (Documents / Forms page).
--
-- Additive: two new nullable columns on documents. No row or value is
-- changed or deleted; every existing document simply has no title yet and
-- keeps showing its file name.
--   title        short name shown instead of the file name (the app asks
--                for it on every new upload)
--   description  optional longer text shown under the title
-- The app checks for these columns and keeps working as before without them
-- (uploads still work; the Title and Description are just not stored).
-- phpMyAdmin version (MariaDB): paste all and press Go once. Re-running is harmless (IF NOT EXISTS).
-- Rollback: 054_document_title_description.rollback.phpmyadmin.sql

ALTER TABLE u340416395_reframe_mhs.documents
  ADD COLUMN IF NOT EXISTS title VARCHAR(200) NULL COMMENT 'document title shown instead of the file name (054)',
  ADD COLUMN IF NOT EXISTS description TEXT NULL COMMENT 'optional document description (054)';

-- Check (should list the 2 new columns, both nullable):
SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE
  FROM information_schema.COLUMNS
 WHERE TABLE_SCHEMA = 'u340416395_reframe_mhs' AND TABLE_NAME = 'documents'
   AND COLUMN_NAME IN ('title', 'description');
