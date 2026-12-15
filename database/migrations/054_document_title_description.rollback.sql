-- Rollback of 054. WARNING: deletes every document Title and Description
-- (the documents and their files stay). Run only if really needed.
ALTER TABLE documents DROP COLUMN title, DROP COLUMN description;
