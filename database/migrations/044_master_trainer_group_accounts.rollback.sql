-- Rollback for migration 044. Roll the APPLICATION CODE back first.
-- Linked Group accounts stay as ordinary (unusable-password) Master Trainer
-- accounts of their Group; only the link -- and so the switcher -- is gone.
-- Check STEP 0 first: if it is not 0, write the list down.

-- 0 -- linked Group accounts that exist
SELECT account_id, owner_id FROM master_trainer_group_accounts;

DROP TABLE IF EXISTS master_trainer_group_accounts;
