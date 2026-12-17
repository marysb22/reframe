-- Rollback of 057. WARNING: forgets which meetings were cancelled (they
-- show as normal meetings again). Run only if really needed.
ALTER TABLE meetings DROP COLUMN status;
