-- Rollback of 051. WARNING: deletes the location of every meeting. In-person
-- meetings (no link) are given an empty link and platform "other" so the
-- columns can become required again -- they would then show as online
-- meetings with no link. Run only if really needed.
UPDATE u340416395_reframe_mhs.meetings SET meeting_url = '' WHERE meeting_url IS NULL;
UPDATE u340416395_reframe_mhs.meetings SET platform = 'other' WHERE platform IS NULL;
ALTER TABLE u340416395_reframe_mhs.meetings
  MODIFY COLUMN platform VARCHAR(20) COLLATE utf8mb4_unicode_ci NOT NULL,
  MODIFY COLUMN meeting_url VARCHAR(2048) COLLATE utf8mb4_unicode_ci NOT NULL,
  DROP COLUMN location_type, DROP COLUMN location_name, DROP COLUMN location_address, DROP COLUMN location_details;
