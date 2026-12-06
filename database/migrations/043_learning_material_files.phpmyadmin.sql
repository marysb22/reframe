-- Migration 043 (several files in one Learning Material) -- phpMyAdmin version.
-- Every table qualified with u340416395_reframe_mhs. Safe to re-run.
-- Take a verified backup first. Run STEP 0, read it, then STEP 1, then STEP 2.

-- STEP 0 -- must return 0 rows; write down materials_before
SELECT TABLE_NAME FROM information_schema.TABLES
 WHERE TABLE_SCHEMA = 'u340416395_reframe_mhs' AND TABLE_NAME = 'learning_material_files';
SELECT COUNT(*) AS materials_before FROM u340416395_reframe_mhs.learning_materials;

-- STEP 1
CREATE TABLE IF NOT EXISTS u340416395_reframe_mhs.learning_material_files (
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
  CONSTRAINT fk_lmfile_material FOREIGN KEY (material_id) REFERENCES u340416395_reframe_mhs.learning_materials (id) ON DELETE CASCADE,
  CONSTRAINT fk_lmfile_uploader FOREIGN KEY (uploaded_by) REFERENCES u340416395_reframe_mhs.user_credentials (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  COMMENT='Files of a Learning Material that has several (migration 043). learning_materials.filename keeps the first one for compatibility.';

-- STEP 2 -- one row: table_exists = 1, files = 0, materials_after = STEP 0's number
SELECT
  (SELECT COUNT(*) FROM information_schema.TABLES
    WHERE TABLE_SCHEMA = 'u340416395_reframe_mhs' AND TABLE_NAME = 'learning_material_files') AS table_exists,
  (SELECT COUNT(*) FROM u340416395_reframe_mhs.learning_material_files) AS files,
  (SELECT COUNT(*) FROM u340416395_reframe_mhs.learning_materials) AS materials_after;
