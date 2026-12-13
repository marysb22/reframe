-- Migration 052: a note sent with an assignment ("Note to recipients").
--
-- Additive: two new nullable columns on assignments. No row or value is
-- changed or deleted; every existing assignment simply has no note.
--   trainer_note     what the trainer wrote to the recipients (optional)
--   trainer_note_at  when that note was written or last changed (for the
--                    dashboards' "Notes this week" box)
-- The app checks for these columns and keeps working as before without them
-- (the note field is just not shown).
-- phpMyAdmin version (MariaDB): paste all and press Go once. Re-running is harmless (IF NOT EXISTS).
-- Rollback: 052_assignment_note.rollback.phpmyadmin.sql

ALTER TABLE u340416395_reframe_mhs.assignments
  ADD COLUMN IF NOT EXISTS trainer_note TEXT NULL COMMENT 'note sent with the assignment (052)',
  ADD COLUMN IF NOT EXISTS trainer_note_at DATETIME NULL COMMENT 'when the note was written or changed (052)';

-- Check (should list the 2 new columns, both nullable):
SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE
  FROM information_schema.COLUMNS
 WHERE TABLE_SCHEMA = 'u340416395_reframe_mhs' AND TABLE_NAME = 'assignments'
   AND COLUMN_NAME IN ('trainer_note', 'trainer_note_at');
