# Migration 042: Assignments to chosen recipients, Master Trainer ↔ ToT, several files, Arabic, editing

Requires the existing `assignments` and `assignment_submissions` tables. This migration only adds things: two columns become NULLable and new columns and tables are added. No row is changed or deleted.

## Files
- `042_assignments_recipients_attachments.sql`: the migration, using `DATABASE()`.
- `042_assignments_recipients_attachments.phpmyadmin.sql`: the same statements with every table qualified as `u340416395_reframe_mhs.…`. STEP 1 can be re-run. STEP 2 must run only once.
- `042_assignments_recipients_attachments.rollback.sql`: undo. It is lossless only while no assignment has been sent to a supervisor (its STEP 0 must show 0 / 0).

## Apply order
1. Take a verified backup.
2. Run STEP 0 and write down the two counts.
3. Run STEP 1, then STEP 2 once.
4. Run STEP 3. It must show `new_tables = 2` and `new_columns = 4`, and the two counts must equal STEP 0.
5. **Only then** deploy the code. The new code reads `assignments.batch_id`, `recipient_supervisor_id` and `title_ar` on every assignment page, so deploying first breaks Assignments.

## Data model
| Table / column | Meaning |
|---|---|
| `assignment_batches` | One assignment **as created**: `title`, `title_ar`, `description`, `description_ar`, `due_date`, `recipient_kind` (`trainees`, `tots` or `master_trainer`), `created_by` (the Master Trainer or ToT; FK `supervisors`, CASCADE -- a creator who still has assignments can never be deleted anyway, because `assignments.supervisor_id` is RESTRICT, exactly as before). |
| `assignments` (existing) | Still **one row per recipient**. That gives each recipient an independent status, submission, feedback and grade, and keeps every existing report working. |
| `assignments.batch_id` | Links a recipient row to its assignment. FK `assignment_batches`, `ON DELETE SET NULL`. NULL for older assignments until they are first edited. |
| `assignments.recipient_supervisor_id` | An assignment addressed to a supervisor: a Master Trainer → their ToT, or a ToT → their own Master Trainer. FK `supervisors`, CASCADE. Exactly one of `student_id` / `recipient_supervisor_id` is set; the application enforces this, because MySQL 3823 forbids a CHECK on FK action columns. |
| `assignments.title_ar`, `description_ar` | Optional Arabic version, shown alongside the English text. Nothing is auto-translated. |
| `assignment_submissions.submitted_by_supervisor_id` | The submitter when the recipient is a supervisor. FK `supervisors`, CASCADE. |
| `assignment_attachments` | Any number of files per assignment, stored once per assignment (not per recipient). `filename` is UNIQUE, so a removed attachment's file is referenced by nothing else and can be deleted safely. |

Unique keys `(batch_id, student_id)` and `(batch_id, recipient_supervisor_id)` stop the same recipient from appearing twice on one assignment.

Edit history goes to the existing `audit_logs` table: `assignment created` / `assignment edited`, with the old and new title, Arabic text, instructions, deadline and attachments, plus who made the change and when. Submissions keep their own `submitted_at`, so every attempt can be matched to the instructions that were current at the time.

## Rules the code enforces (`backend/src/utils/assignmentBatches.js`)
| Action | Master Trainer | ToT | Trainee |
|---|---|---|---|
| Create assignment | Yes | Yes | No |
| Send to trainees | Own Group's trainees + own caseload | Own caseload only | — |
| Send to ToTs | Own ToTs (`primary_supervisor_id` = them, or same Group) | No | — |
| Send to a Master Trainer | No | **Own** Master Trainer only (`primary_supervisor_id`) | — |
| Edit (text, deadline, files) | Own assignments only | Own assignments only | No |
| Review / grade / return | What they sent | What they sent, including their Master Trainer's response | Own submission only |
| Submit | When they are the recipient | When they are the recipient | When they are the recipient |

- Suspended accounts are never offered and never accepted.
- Every recipient id is re-checked on the server.
- A request without a `recipients` field still goes to the whole caseload, as it did before.

Trainee statistics (Master Trainer dashboard, ToT table, weekly report, calendars) count only rows with `student_id`. An assignment sent to a supervisor never changes a trainee number.

## Applied where
- Local development database (`reframe_dev`, MySQL): applied and verified on 2026-12-05. STEP 3 showed 2 tables and 6 columns (the `.sql` version's 3.2 lists 6 rows), with the counts unchanged.
- Production: **not applied.**
