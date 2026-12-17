-- Rollback of 058. WARNING: forgets every Library borrowing, open and
-- returned (the books themselves stay in the Library). Run only if really needed.
DROP TABLE IF EXISTS u340416395_reframe_mhs.library_loans;
