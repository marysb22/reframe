# Migration 046: Trainer (ToT) Weekly Reports

Adds five **new** tables. **No existing table, column, index or row is changed.**

| Table | What it holds |
|---|---|
| `weekly_report_config` | One row: the first reporting week (a Friday). Weeks before it are never counted as "missing". |
| `tot_weekly_reports` | One report per ToT per week (Friday to Thursday): the text the ToT writes, the status (`draft`, `submitted`, `under_review`, `changes_requested`, `reviewed`), the review comment and who reviewed it. |
| `tot_weekly_report_files` | The photos and documents attached to a report: random file name on disk, original name, type, size, caption, order. `first_version` is set when a file is first submitted. Until then only the author can open it. |
| `tot_weekly_report_versions` | Every submission, frozen as JSON: the text, the figures from the records, and the list of files, exactly as they were when submitted. Never updated. |
| `tot_weekly_report_events` | The history: created, submitted, resubmitted, review started, changes requested, reviewed. Who, when, and any comment. |

## Why
- ToTs submit a weekly report to their Master Trainer.
- The Master Trainer reviews it. They either mark it reviewed or ask for changes, with a comment.
- The ToT corrects the report and submits it again.
- Every submitted version stays readable.
- The figures in a report (activities, attendance, assignments) are calculated from the training records at submission. They are frozen in the version, so later edits to the records do not change a report that has already been reviewed.

The code is in:
- `backend/src/routes/weeklyReports.js` (`/api/weekly-reports`);
- `backend/src/utils/totWeeklyReports.js`;
- the `weekly-reports` entry in `backend/src/routes/files.js`.

## Effects on the rest of the application
- **Deleting a ToT account that has weekly reports is refused.**
  - `author_id` is `ON DELETE RESTRICT`. The admin route turns this into the existing 409 "has recorded history … Suspend it instead" message.
  - This is the policy already applied to supervisors with sessions, materials or meetings.
  - Tested in `backend/tests/weekly-reports.test.js`.
- **Deleting a Master Trainer account that has reviewed reports is refused** for the same reason: the history (`tot_weekly_report_events.actor_id`) keeps who reviewed what. `reviewed_by` on the report itself is `SET NULL`.
- **Deleting a Group** keeps its reports, with `group_id` set to NULL.
- **Uploaded files** go to `uploads/weekly-reports/`. The folder is created on the first upload. Include it in file backups.
- **Notifications** use the existing `system` type with `related_entity_type = 'weekly_report'`. No change to the `notifications` table.

## The first reporting week
- STEP 1 sets `reports_start_week` to the Friday of the week in which the migration runs.
- It uses the database's `CURDATE()`, so it depends on the database server's time zone.
- **The production time zone has not been confirmed yet** (open item). Check the value STEP 2 shows before using the feature.
- If it is not the intended week, it is changed with one statement. Use this, for example, to start on Friday 11 Dec 2026:
  ```sql
  UPDATE u340416395_reframe_mhs.weekly_report_config SET reports_start_week = '2026-12-11' WHERE id = 1;
  ```
  The date must be a Friday.

## Measured on a local copy
Synthetic data, removed afterwards:
- 2 Groups and 120 ToTs;
- 5,760 reports over a year, with 5,760 versions, 23,040 file rows and 5,760 history rows;
- 46,801 sessions and 43,201 attendance rows.

Figures for the Group with 80 ToTs and 300 trainees (3,840 reports), median of 15 calls:

| Request | Time |
|---|---|
| Master Trainer: this week's overview | 20 ms |
| Master Trainer: archive, page 1 / page 150 | 90 ms / 108 ms |
| Master Trainer: archive search in the text | 121 ms |
| Master Trainer: one report | 13 ms |
| ToT: list of weeks (52) | 24 ms |
| ToT: this week, with live figures | 112 ms |

- 50 parallel requests: 0 errors, all done in 0.7 s.
- The counts in the overview matched an independent SQL count.
- No report from the other Group was visible.

## Safety
- New tables only. Nothing that exists today reads or writes them.
- The feature runs only after this migration and the new code are both deployed. **Deploy the code after the migration.** The new routes fail with "table doesn't exist" if the code arrives first.
- Rollback: `046_tot_weekly_reports.rollback.sql`.
  - It deletes every weekly report, version and history row.
  - Its STEP 0 shows how many there are. Export the five tables first if any count is not 0.
  - It does not delete the files in `uploads/weekly-reports/`.

## Apply
1. Take a verified backup.
2. In phpMyAdmin, run `046_tot_weekly_reports.phpmyadmin.sql`:
   1. Run STEP 0. It must return **0 rows**.
   2. Run STEP 1 **once**.
   3. Run STEP 2. It must show **`tables_created = 5`**, **`config_rows = 1`**, **`start_weekday = 4`** (Friday), and the expected `reports_start_week`.

## Checked locally
- Rolled back and applied again from scratch on 2026-12-10: STEP 2 gave 5 / 1 / Friday 2026-12-04.
- `046_tot_weekly_reports.phpmyadmin.sql` is identical to `046_tot_weekly_reports.sql` apart from the `u340416395_reframe_mhs` schema name.
- The local database is MySQL 9 and production is MariaDB.
  - The SQL uses only features MariaDB supports: CHECK constraints, and JSON (stored by MariaDB as validated LONGTEXT).
  - The code reads the snapshot as either an object or a string.
  - **It has not been run on MariaDB.**

## Applied where
- Local development database (`reframe_dev`): applied on 2026-12-10.
- Production: **not applied.**
