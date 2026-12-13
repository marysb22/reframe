-- Rollback of 052. WARNING: deletes every note sent with an assignment.
-- Run only if really needed.
ALTER TABLE u340416395_reframe_mhs.assignments DROP COLUMN trainer_note, DROP COLUMN trainer_note_at;
