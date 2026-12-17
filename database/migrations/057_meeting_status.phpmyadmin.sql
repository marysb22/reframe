-- Migration 057: a meeting can be cancelled (and restored) without deleting it.
--
-- Additive: one new column on meetings. No row or value is changed or
-- deleted: every existing meeting becomes status = 'scheduled', exactly as
-- it is today.
--   status   scheduled | cancelled
-- A cancelled meeting stays on the Meetings page marked "Cancelled" (so
-- everyone invited sees it was called off), leaves the "Today & upcoming"
-- box, and is counted beside "Cancelled training activities".
-- The app checks for this column and keeps working as before without it
-- (the Cancel button simply doesn't show). About a minute after running
-- this, the Cancel button appears by itself: no restart needed.
-- phpMyAdmin version (MariaDB): paste all and press Go once. Re-running is harmless (IF NOT EXISTS).
-- Rollback: 057_meeting_status.rollback.phpmyadmin.sql

ALTER TABLE u340416395_reframe_mhs.meetings
  ADD COLUMN IF NOT EXISTS status VARCHAR(12) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'scheduled' COMMENT 'scheduled | cancelled (057)';

-- Check (should list 1 column, status, default scheduled; and every meeting as scheduled):
SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT
  FROM information_schema.COLUMNS
 WHERE TABLE_SCHEMA = 'u340416395_reframe_mhs' AND TABLE_NAME = 'meetings' AND COLUMN_NAME = 'status';
SELECT status, COUNT(*) AS meetings FROM u340416395_reframe_mhs.meetings GROUP BY status;
