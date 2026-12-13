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
-- Local MySQL version. Rollback: 051_meeting_location.rollback.sql

ALTER TABLE meetings
  ADD COLUMN location_type VARCHAR(12) NOT NULL DEFAULT 'online' COMMENT 'online | in_person | hybrid (051)',
  ADD COLUMN location_name VARCHAR(255) NULL COMMENT 'place name (051)',
  ADD COLUMN location_address VARCHAR(500) NULL COMMENT 'street / area (051)',
  ADD COLUMN location_details VARCHAR(500) NULL COMMENT 'room, floor, directions (051)',
  MODIFY COLUMN platform VARCHAR(20) COLLATE utf8mb4_unicode_ci NULL,
  MODIFY COLUMN meeting_url VARCHAR(2048) COLLATE utf8mb4_unicode_ci NULL;
