-- Rollback of 053. WARNING: deletes every Program Plan (the hours themselves are
-- never touched -- they live in their own tables). Run only if really needed.
DROP TABLE IF EXISTS program_plan_items;
