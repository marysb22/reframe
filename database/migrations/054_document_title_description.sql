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
-- Local MySQL version. Rollback: 054_document_title_description.rollback.sql

ALTER TABLE documents
  ADD COLUMN title VARCHAR(200) NULL COMMENT 'document title shown instead of the file name (054)',
  ADD COLUMN description TEXT NULL COMMENT 'optional document description (054)';
