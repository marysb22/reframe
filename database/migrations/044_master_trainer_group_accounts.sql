-- Migration 044: one Master Trainer leading several Groups.
--
-- A Master Trainer signs in with ONE account (their "owner" account). For
-- every further Group they lead, Admin adds a linked "group account": its
-- own supervisors row (supervisor_type 'primary', group_id = that Group),
-- carrying the same name/photo/profile. The Master Trainer switches between
-- their Groups from the console header without signing in again.
--
-- Why a linked account per Group instead of several groups on one row: every
-- existing rule that scopes a Master Trainer's work (sessions, hours,
-- materials, reports, chat, permissions) is keyed on supervisors.group_id.
-- One account per Group keeps every one of those rules -- and every Group's
-- data -- exactly as separate as today. Nothing existing changes.
--
-- Only rows for LINKED accounts live here; an owner account has no row.

CREATE TABLE IF NOT EXISTS master_trainer_group_accounts (
  account_id  BIGINT NOT NULL,
  owner_id    BIGINT NOT NULL,
  created_by  BIGINT DEFAULT NULL,
  created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (account_id),
  KEY idx_mtga_owner (owner_id),
  CONSTRAINT fk_mtga_account FOREIGN KEY (account_id) REFERENCES supervisors (id) ON DELETE CASCADE,
  CONSTRAINT fk_mtga_owner FOREIGN KEY (owner_id) REFERENCES supervisors (id) ON DELETE RESTRICT,
  CONSTRAINT fk_mtga_created_by FOREIGN KEY (created_by) REFERENCES user_credentials (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  COMMENT='Migration 044: a Master Trainer''s extra Group accounts, each linked to the one account they sign in with (owner_id).';
