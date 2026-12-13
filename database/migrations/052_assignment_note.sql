-- Migration 052: a note sent with an assignment ("Note to recipients").
--
-- Additive: two new nullable columns on assignments. No row or value is
-- changed or deleted; every existing assignment simply has no note.
--   trainer_note     what the trainer wrote to the recipients (optional)
--   trainer_note_at  when that note was written or last changed (for the
--                    dashboards' "Notes this week" box)
-- The app checks for these columns and keeps working as before without them
-- (the note field is just not shown).
-- Local MySQL version. Rollback: 052_assignment_note.rollback.sql

ALTER TABLE assignments
  ADD COLUMN trainer_note TEXT NULL COMMENT 'note sent with the assignment (052)',
  ADD COLUMN trainer_note_at DATETIME NULL COMMENT 'when the note was written or changed (052)';
