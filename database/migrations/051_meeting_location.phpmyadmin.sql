-- Migration 051: where a meeting happens -- online, in person, or both.
--
-- Additive: four new columns on meetings, and the link + platform become
-- optional (an in-person meeting has no link). No row or value is changed
-- or deleted: every existing meeting becomes location_type = 'online' and
-- keeps its link and platform exactly as they are.
--   location_type     online | in_person | hybrid
--   location_name     the place, e.g. "Reframe Center"
--   location_address  street / area, used for the "Directions" link
--   location_details  room, floor, how to find it
-- The app checks for these columns and keeps working as before without them.
-- phpMyAdmin version (MariaDB): paste all and press Go once. Re-running is harmless (IF NOT EXISTS).
-- Rollback: 051_meeting_location.rollback.phpmyadmin.sql

ALTER TABLE u340416395_reframe_mhs.meetings
  ADD COLUMN IF NOT EXISTS location_type VARCHAR(12) NOT NULL DEFAULT 'online' COMMENT 'online | in_person | hybrid (051)',
  ADD COLUMN IF NOT EXISTS location_name VARCHAR(255) NULL COMMENT 'place name (051)',
  ADD COLUMN IF NOT EXISTS location_address VARCHAR(500) NULL COMMENT 'street / area (051)',
  ADD COLUMN IF NOT EXISTS location_details VARCHAR(500) NULL COMMENT 'room, floor, directions (051)',
  MODIFY COLUMN platform VARCHAR(20) COLLATE utf8mb4_unicode_ci NULL,
  MODIFY COLUMN meeting_url VARCHAR(2048) COLLATE utf8mb4_unicode_ci NULL;

-- Check (should list the 4 new columns, and platform / meeting_url as YES):
SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT
  FROM information_schema.COLUMNS
 WHERE TABLE_SCHEMA = 'u340416395_reframe_mhs' AND TABLE_NAME = 'meetings'
   AND COLUMN_NAME IN ('location_type', 'location_name', 'location_address', 'location_details', 'platform', 'meeting_url');
