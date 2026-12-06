-- Rollback for migration 043. Roll the APPLICATION CODE back first.
-- Each material keeps its first file (learning_materials.filename); its
-- other files are no longer listed or served -- export this table first if
-- STEP 0 is not 0. The files stay on disk.

-- 0 -- materials that have several files
SELECT COUNT(DISTINCT material_id) AS multi_file_materials FROM learning_material_files;

DROP TABLE IF EXISTS learning_material_files;
