-- Rollback of 053. WARNING: deletes every Program Plan (the hours themselves are
-- never touched -- they live in their own tables). Run only if really needed.
DROP TABLE IF EXISTS u340416395_reframe_mhs.program_plan_items;
