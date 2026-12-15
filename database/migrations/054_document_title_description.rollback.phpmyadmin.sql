-- Rollback of 054. WARNING: deletes every document Title and Description
-- (the documents and their files stay). Run only if really needed.
ALTER TABLE u340416395_reframe_mhs.documents DROP COLUMN title, DROP COLUMN description;
