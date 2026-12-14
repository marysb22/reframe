-- Migration 053: the Program Plan -- what each year of the 4-year program
-- requires, set by the Group's Master Trainer(s), Group by Group.
--
-- Additive: one NEW table. No existing table, row or value is touched.
--   group_id       the Group the plan belongs to (each Group has its own)
--   audience       trainee | tot (two separate plans)
--   program_year   1..4 (each year is 25% of the whole plan)
--   title          what it is, e.g. "Foundation training"
--   hour_kind      which hours count toward it: an hour type code
--                  (training, supervision, ...) for trainees; for ToTs
--                  "tot_training" (ToT training received) or
--                  "delivered:<hour type>" (hours they delivered)
--   required_hours how many hours
--   deleted_at     an item removed from the plan is kept (history), only hidden
-- Progress is never stored: it is computed from the hours already logged.
-- The app checks for this table and keeps working as before without it.
-- phpMyAdmin version (MariaDB): paste all and press Go once. Re-running is harmless (IF NOT EXISTS).
-- Rollback: 053_program_plan.rollback.phpmyadmin.sql

CREATE TABLE IF NOT EXISTS u340416395_reframe_mhs.program_plan_items (
  id              BIGINT AUTO_INCREMENT PRIMARY KEY,
  group_id        BIGINT NOT NULL,
  audience        VARCHAR(10) NOT NULL,
  program_year    TINYINT NOT NULL,
  title           VARCHAR(200) NOT NULL,
  hour_kind       VARCHAR(40) NOT NULL,
  required_hours  DECIMAL(7,2) NOT NULL,
  sort_order      INT NOT NULL DEFAULT 0,
  created_by      BIGINT NULL,
  updated_by      BIGINT NULL,
  created_at      DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at      DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  deleted_at      DATETIME NULL,
  KEY idx_ppi_plan (group_id, audience, program_year, deleted_at, sort_order),
  CONSTRAINT fk_ppi_group FOREIGN KEY (group_id) REFERENCES u340416395_reframe_mhs.trainer_groups(id) ON DELETE CASCADE,
  CONSTRAINT chk_ppi_audience CHECK (audience IN ('trainee', 'tot')),
  CONSTRAINT chk_ppi_year CHECK (program_year BETWEEN 1 AND 4),
  CONSTRAINT chk_ppi_hours CHECK (required_hours > 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Check (should show the table with 0 rows):
SELECT TABLE_NAME, TABLE_ROWS FROM information_schema.TABLES WHERE TABLE_SCHEMA = 'u340416395_reframe_mhs' AND TABLE_NAME = 'program_plan_items';
