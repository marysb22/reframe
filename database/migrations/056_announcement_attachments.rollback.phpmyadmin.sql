-- Rollback of 056. WARNING: forgets every file attached to an announcement
-- (the announcements themselves stay; the files stay on disk but are no
-- longer listed or downloadable). Run only if really needed.
DROP TABLE IF EXISTS u340416395_reframe_mhs.announcement_attachments;
