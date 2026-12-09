# Migration 045: covering indexes for the Master Trainer reports

Adds four indexes. **No row, column or existing index is changed.**

| Table | New index | Columns |
|---|---|---|
| `sessions` | `idx_sessions_report` | `student_id, session_date, status, occasion_id` |
| `assignments` | `idx_assignments_report` | `student_id, due_date, status, supervisor_id, batch_id, created_at` |
| `audit_logs` | `idx_audit_logs_entity_time` | `entity_type, entity_id, created_at` |
| `attendance` | `idx_attendance_student_status` | `student_id, attendance_date, status` |

## Why
Analytics, Weekly Reports and the Master Trainer Dashboard all use `backend/src/utils/mtAnalytics.js`. Every one of its queries starts from a Group's trainees and reads their session and assignment rows by `(student_id, date)`. The existing indexes find those rows, but each row then has to be read back from the table for `status`/`occasion_id` or `status`/sender/batch. The first two indexes carry those columns, so the queries read the index alone.

The Activity feed shows the actions taken on a Group's trainees in one week. The existing `(entity_type, entity_id)` index had no date, so the feed read each trainee's whole log history.

## Measured on a local copy
The copy had 3 Groups of 50, 100 and 250 trainees, with four years of data: 298k sessions and 169k assignments. Figures are for the 250-trainee Group, all time:

| Query | Before | After |
|---|---|---|
| Activities | 2,116 ms | 834 ms |
| Assignments | 1,741 ms | 943 ms |
| Activity feed, one week (117k log rows) | 286 ms | 52 ms |
| Per-trainee attendance rates (155k attendance rows) | 1,581 ms | 186 ms |

Building them on that copy took 3.2 s for `sessions`, 1.9 s for `assignments`, 1.6 s for `audit_logs` and 2.1 s for `attendance`. On today's production tables (a few hundred rows) the build is instant.

## Safety
- The code does not depend on the indexes. It never names them. Without them the same queries return the same results, only slower.
- The indexes add a small cost to each insert and update of a session or assignment row.
- Rollback: `045_report_covering_indexes.rollback.sql`.

## Apply
1. Take a backup.
2. In phpMyAdmin, run `045_report_covering_indexes.phpmyadmin.sql`:
   1. Run STEP 0. It must return **0 rows**. Note the two counts.
   2. Run STEP 1 **once**.
   3. Run STEP 2. It must show **`indexes = 4`**, with the same row counts as STEP 0.

## Applied where
- Local development database (`reframe_dev`): applied on 2026-12-09.
- Production: **not applied.**
