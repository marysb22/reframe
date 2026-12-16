-- Rollback of 055. WARNING: forgets files 2 to 10 of every hand-in that had
-- several files (the first file of each hand-in stays; the extra files stay
-- on disk but are no longer listed or downloadable). Run only if really needed.
DROP TABLE IF EXISTS u340416395_reframe_mhs.assignment_submission_files;
