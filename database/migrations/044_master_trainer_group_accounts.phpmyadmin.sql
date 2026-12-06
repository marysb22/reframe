-- Migration 044 (one Master Trainer, several Groups) -- phpMyAdmin version.
-- Every table qualified with u340416395_reframe_mhs. Safe to re-run.
-- Take a verified backup first. Run STEP 0, read it, then STEP 1, then STEP 2.

-- STEP 0 -- must return 0 rows (the table does not exist yet)
SELECT TABLE_NAME FROM information_schema.TABLES
 WHERE TABLE_SCHEMA = 'u340416395_reframe_mhs' AND TABLE_NAME = 'master_trainer_group_accounts';

-- STEP 1
CREATE TABLE IF NOT EXISTS u340416395_reframe_mhs.master_trainer_group_accounts (
  account_id  BIGINT NOT NULL,
  owner_id    BIGINT NOT NULL,
  created_by  BIGINT DEFAULT NULL,
  created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (account_id),
  KEY idx_mtga_owner (owner_id),
  CONSTRAINT fk_mtga_account FOREIGN KEY (account_id) REFERENCES u340416395_reframe_mhs.supervisors (id) ON DELETE CASCADE,
  CONSTRAINT fk_mtga_owner FOREIGN KEY (owner_id) REFERENCES u340416395_reframe_mhs.supervisors (id) ON DELETE RESTRICT,
  CONSTRAINT fk_mtga_created_by FOREIGN KEY (created_by) REFERENCES u340416395_reframe_mhs.user_credentials (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  COMMENT='Migration 044: a Master Trainer''s extra Group accounts, each linked to the one account they sign in with (owner_id).';

-- STEP 2 -- one row: table_exists = 1, links = 0
SELECT
  (SELECT COUNT(*) FROM information_schema.TABLES
    WHERE TABLE_SCHEMA = 'u340416395_reframe_mhs' AND TABLE_NAME = 'master_trainer_group_accounts') AS table_exists,
  (SELECT COUNT(*) FROM u340416395_reframe_mhs.master_trainer_group_accounts) AS links;
