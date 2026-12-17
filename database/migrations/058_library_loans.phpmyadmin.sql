-- Migration 058: Library borrowings ("My Borrowings").
--
-- A ToT (for their own trainees) or an Admin records that a person borrowed
-- a Library book: when, for how long, and the return date. The person sees
-- it under My Borrowings in the Library; it shows as overdue there once the
-- return date has passed, and a reminder goes to the person (2 days before
-- and when overdue) and, when overdue, to their ToT.
-- Modelled on the loan record of Koha, the open-source library system
-- (issues: borrower, item, issue date, due date, return date, renewals).
--
-- Additive: one new table. No existing row, column or value is changed or
-- deleted. A returned loan stays as history. Removing a book from the
-- Library keeps its loans (material_id becomes NULL, the title stays).
-- The app checks for this table and keeps working as before without it
-- (the Borrowings parts of the Library simply do not show). About a minute
-- after running this, they appear by themselves: no restart needed.
-- phpMyAdmin version (MariaDB): paste all and press Go once. Re-running is harmless (IF NOT EXISTS).
-- Rollback: 058_library_loans.rollback.phpmyadmin.sql

CREATE TABLE IF NOT EXISTS u340416395_reframe_mhs.library_loans (
  id                    BIGINT NOT NULL AUTO_INCREMENT,
  material_id           BIGINT NULL COMMENT 'the Library book; NULL once the book is removed (title kept below)',
  book_title            VARCHAR(255) COLLATE utf8mb4_unicode_ci NOT NULL,
  book_author           VARCHAR(255) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  book_category         VARCHAR(100) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  borrower_id           BIGINT NULL,
  borrower_name         VARCHAR(255) COLLATE utf8mb4_unicode_ci NOT NULL,
  borrower_role         VARCHAR(30)  COLLATE utf8mb4_unicode_ci NOT NULL COMMENT 'trainee | tot | master_trainer',
  group_id              BIGINT NULL,
  issued_by             BIGINT NULL,
  issued_by_name        VARCHAR(255) COLLATE utf8mb4_unicode_ci NOT NULL,
  issued_on             DATE NOT NULL,
  due_on                DATE NOT NULL,
  returned_on           DATE NULL,
  returned_by           BIGINT NULL,
  returned_by_name      VARCHAR(255) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  renewals_count        SMALLINT NOT NULL DEFAULT 0,
  last_renewed_on       DATE NULL,
  note                  VARCHAR(500) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  due_soon_notified_at  DATETIME NULL,
  overdue_notified_at   DATETIME NULL,
  created_at            DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at            DATETIME NULL,
  active_key            BIGINT GENERATED ALWAYS AS (CASE WHEN returned_on IS NULL THEN material_id ELSE NULL END) VIRTUAL,
  PRIMARY KEY (id),
  UNIQUE KEY uniq_loan_one_active (borrower_id, active_key),
  KEY idx_loan_borrower (borrower_id, returned_on),
  KEY idx_loan_open_due (returned_on, due_on),
  KEY idx_loan_material (material_id),
  KEY idx_loan_issued_by (issued_by),
  KEY idx_loan_group (group_id),
  KEY idx_loan_returned_by (returned_by),
  CONSTRAINT fk_loan_material    FOREIGN KEY (material_id) REFERENCES u340416395_reframe_mhs.learning_materials (id) ON DELETE SET NULL,
  CONSTRAINT fk_loan_borrower    FOREIGN KEY (borrower_id) REFERENCES u340416395_reframe_mhs.user_credentials (id)   ON DELETE SET NULL,
  CONSTRAINT fk_loan_group       FOREIGN KEY (group_id)    REFERENCES u340416395_reframe_mhs.trainer_groups (id)     ON DELETE SET NULL,
  CONSTRAINT fk_loan_issued_by   FOREIGN KEY (issued_by)   REFERENCES u340416395_reframe_mhs.user_credentials (id)   ON DELETE SET NULL,
  CONSTRAINT fk_loan_returned_by FOREIGN KEY (returned_by) REFERENCES u340416395_reframe_mhs.user_credentials (id)   ON DELETE SET NULL,
  CONSTRAINT chk_loan_dates CHECK (due_on >= issued_on AND (returned_on IS NULL OR returned_on >= issued_on)),
  CONSTRAINT chk_loan_role CHECK (borrower_role IN ('trainee', 'tot', 'master_trainer'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  COMMENT='Library borrowings (migration 058): one row per loan of a Library book to a person. Returned loans stay as history.';

-- Check (should show 1 table with 0 rows, and its 24 columns):
SELECT TABLE_NAME, TABLE_ROWS
  FROM information_schema.TABLES
 WHERE TABLE_SCHEMA = 'u340416395_reframe_mhs' AND TABLE_NAME = 'library_loans';
SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE
  FROM information_schema.COLUMNS
 WHERE TABLE_SCHEMA = 'u340416395_reframe_mhs' AND TABLE_NAME = 'library_loans'
 ORDER BY ORDINAL_POSITION;
