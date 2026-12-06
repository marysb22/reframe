-- Several files in one Learning Material (migration 043).
--
-- A material (learning_materials row) could hold exactly one file
-- (filename / original_name). It can now hold up to 10 -- e.g. five photos
-- or two PDFs shared together under one title -- stored one row per file
-- in learning_material_files.
--
-- Backward compatible by design: for a material with several files the
-- existing learning_materials.filename / original_name / file_hash still
-- hold its FIRST file, so every existing screen, link, report, calendar
-- entry and permission check keeps working unchanged. A material from
-- before this migration has no rows here and keeps its single file.
--
-- Who may read a file is unchanged: routes/files.js resolves a file to its
-- material (through this table when needed) and applies exactly the same
-- rules as for the material's main file.
--
-- Purely additive: one new table. No existing row is changed or deleted.
--
-- HOW TO APPLY: verified backup first; STEP 0, 1, 2 in order.
-- phpMyAdmin: use 043_learning_material_files.phpmyadmin.sql.

-- =============================================================================
-- STEP 0: Pre-flight
-- =============================================================================
SELECT DATABASE() AS target_database;
-- must return 0 rows (not applied yet)
SELECT TABLE_NAME FROM information_schema.TABLES
 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'learning_material_files';
-- keep this number; STEP 2 must show the same
SELECT COUNT(*) AS materials_before FROM learning_materials;

-- =============================================================================
-- STEP 1: New table
-- =============================================================================
CREATE TABLE IF NOT EXISTS learning_material_files (
  id             BIGINT NOT NULL AUTO_INCREMENT,
  material_id    BIGINT NOT NULL,
  filename       VARCHAR(255) COLLATE utf8mb4_unicode_ci NOT NULL,
  original_name  VARCHAR(255) COLLATE utf8mb4_unicode_ci NOT NULL,
  size_bytes     BIGINT DEFAULT NULL,
  file_hash      VARCHAR(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  sort_order     INT NOT NULL DEFAULT 0,
  uploaded_by    BIGINT DEFAULT NULL,
  created_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uniq_lmfile_filename (filename),
  KEY idx_lmfile_material (material_id, sort_order),
  CONSTRAINT fk_lmfile_material FOREIGN KEY (material_id) REFERENCES learning_materials (id) ON DELETE CASCADE,
  CONSTRAINT fk_lmfile_uploader FOREIGN KEY (uploaded_by) REFERENCES user_credentials (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  COMMENT='Files of a Learning Material that has several (migration 043). learning_materials.filename keeps the first one for compatibility.';

-- =============================================================================
-- STEP 2: Verification
-- =============================================================================
-- table_exists = 1, files = 0, materials_after = STEP 0's number
SELECT
  (SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'learning_material_files') AS table_exists,
  (SELECT COUNT(*) FROM learning_material_files) AS files,
  (SELECT COUNT(*) FROM learning_materials) AS materials_after;
