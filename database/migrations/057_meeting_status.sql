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
-- Local MySQL version. Rollback: 057_meeting_status.rollback.sql

ALTER TABLE meetings
  ADD COLUMN status VARCHAR(12) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'scheduled' COMMENT 'scheduled | cancelled (057)';
