# MASTER TRAINER DASHBOARD — INDIVIDUAL HOURS ATTRIBUTION, VALIDATION, PERFORMANCE & SECURITY REPORT

Date: 2026-12-10 · Branch: `feature/mt-individual-hours` (from `main` a640ec7) · Environment: local development (MySQL 9, `reframe_dev`).

Production (MariaDB) was **not** touched. Nothing was merged, pushed, or deployed.

This report **supersedes** one statement in `2027-master-trainer-dashboard-qa-report.md`: "the hours card includes Master Trainers' and guests' hours (whole Group)". The confirmed rule is now **individual hours**.

## 1. Executive Summary

**Rule implemented.**

> `Individual Hours(P, G)` = the valid hours attributed to person P, for trainees of Group G.
>
> Dashboard hours card = `Individual Hours(signed-in person, current Group)`.
>
> Training and supervision are kept separate; card = training + supervision.

**Defects found and fixed (each was reproduced first):**

1. **Dashboard hours card.**
   - Defect: it showed the **whole Group's** hours (every Master Trainer, ToT and guest added together).
   - Test data result: MT1 in Group P saw 21.75. His own hours are 4.50.
   - Fix: the card now shows only the signed-in person's own hours in this Group.
2. **Master Trainer's TOTs list ("Hours delivered").**
   - Defect: legacy typed rows and manual adjustments were added up for the ToT in **every** Group (also before a move). Session credits were not limited to this Group's trainees.
   - Test data result: T1 showed 10.00 training. Correct value for Group P: 9.50 (the 0.50 hour T1 delivered in Group Q was included).
3. **ToT's own Dashboard KPI and the Master Trainer's ToT profile (`computeHoursByType`).**
   - Defect: the same Group leak as defect 2. Also, the ToT's own manual adjustments were missing, so these two views disagreed with the TOTs list and with Admin.
   - Fix: all three now give 10.25 for T1 in P.
4. **Performance root cause in the shared hours engine.**
   - Defect: the "this Group day had an attendee" check made MySQL scan the whole attendance table (239k rows) on every hours query.
   - Fix: rewritten as an equivalent `LIMIT 1` probe. Results are identical; an individual's hours query goes from **841 ms to 25 ms**.

**Verdict: READY WITH LIMITATIONS.** The hour figures are correct, isolated per person and per Group, and reconcile everywhere. Performance with 4 years of data and many users at once is still a limitation (section 11).

## 2. Business Rule and Definitions

| Term | Definition (as implemented) |
|---|---|
| Person | One human. A Master Trainer leading several Groups has one account per Group, linked by `master_trainer_group_accounts` (migration 044). All their accounts are combined into one person. |
| Group of an hour | The Group of the **trainee** the hour was delivered to. It is not the trainer's current Group, so an hour stays in its Group when a trainer moves. |
| Valid hour | Non-cancelled session with present/partial attendance (partial = its own minutes). A Group Session day counts **once**. Each trainer of a multi-trainer day is credited their **own** minutes (never divided). Also: legacy `training_hours`/`supervision_hours` rows, and `trainee_hour_adjustments` the person added. |
| ToT training received | A separate category (`tot_*` tables). It is never added to trainee hours or to the card. |
| Guest trainer | Has their own line in "Training Hours by Provider". It is never added to the person who logged the session. |

No crediting rule was changed. The existing shared formulas are only **filtered** by person and Group.

## 3. Scope and Method

**Audited:**

- `/master-trainer/dashboard-summary` (hours card);
- `/master-trainer/my-hours-by-group`;
- `/supervisor/me/group-training-breakdown`;
- `/master-trainer/tots` and `/tots/:id`;
- the ToT caseload KPI;
- Admin `/admin/trainers/:id/hours-by-group`.

**Method:**

1. A hand-computed fixture: `backend/tests/mt-dashboard-audit.test.js`. Every expected value is written in its header before running.
2. API checks.
3. Admin cross-check.
4. Independent recount on 4-year data.
5. `EXPLAIN ANALYZE` for performance.

## 4. Mathematical Validation — the 10 Required Scenarios

All values are in hours. "Actual" is the API response.

| # | Scenario | Expected | Actual | Result |
|---|---|---:|---:|---|
| 1 | MT1 in P (own sessions + own adjustment) | 4.00 tr / 0.50 sup / **4.50** | 4.50 | PASS |
| 2 | Co-Master Trainer MT2 in the same Group P | **5.50** (1.25 + 0.25 + 4.00) | 5.50 | PASS |
| 3 | Two trainers on one 4 h day (R12) | MT2 4.00, T1 4.00 (not 2 + 2, not 8 for one) | 4 / 4 | PASS |
| 4 | Same person, other Group (MT1's Q account) | **0.75**, none of P | 0.75 | PASS |
| 5 | MT2 added to Q, delivers nothing there | Q 0; P still 5.50 | 0 / 5.50 | PASS |
| 6 | ToT T1 delivers 0.50 to Group Q's trainee | In Q's view only; P's TOTs list training **9.50** | 9.50 | PASS (was 10.00) |
| 7 | ToT T3 moved R → P | R keeps 1.00; P shows 0 | 1.00 / 0 | PASS |
| 8 | Session logged by MT1, delivered by Guest G1 | G1 1.50, MT1 +0 | 1.50 / 0 | PASS |
| 9 | Cancel R2 (T1 1.50) / delete R5 (MT2 1.25) | T1 8.00 in list, 8.75 KPI; MT2 4.25; others unchanged | as expected | PASS |
| 10 | Extra attendee on an existing Group day | Nobody's hours change; attendance 9/9 | unchanged | PASS |

**Reconciliation (Group P):**

- Individuals: MT1 4.50 + MT2 5.50 + T1 10.25 + T2 0 + T3 0 = 20.25.
- Plus guest G1 1.50 = **21.75**.
- Provider total (sessions only) 19.25 + legacy 2.00 + adjustment 0.50 = **21.75**.
- Difference: **0**.

Decimals 0.25 / 0.50 / 0.75 / 1.25 / 1.50 and a partial attendance of 45/60 min are covered. Values are rounded once, from raw sums, to 2 decimals.

## 5. Cross-Module Consistency

| Figure for one person in one Group | Dashboard card | My Hours by Group (this Group's line) | TOTs list | ToT KPI | MT ToT profile | Admin statement |
|---|---:|---:|---:|---:|---:|---:|
| MT1 in P | 4.50 | 4.50 | — | — | — | 4.50 |
| MT2 in P | 5.50 | 5.50 | — | — | — | 5.50 |
| T1 in P | — | — | 9.50 tr + 0.75 sup | 10.25 | 10.25 | 10.25 |
| TQ in Q | — | — | — | — | — | 2.00 |

The card and the statement come from **one function** (`personHours.individualHours`, which shares `personBucket` with `hoursByGroupForPerson`), so they cannot drift apart.

## 6. Group Isolation

- The Group always comes from the signed-in account (`requireMasterTrainer`), never from the browser.
- `?groupId=`, `?personId=`, `?supervisorId=` and `?accountId=` are ignored (the response is byte-identical).
- A ToT of another Group returns 403/404 and no data leaks.
- Another person's statement: 403.
- Switching into another person's account: 403.

## 7. Authorization and IDOR

| Test | Result |
|---|---|
| No token / forged token on 6 Dashboard endpoints | 401 |
| ToT, trainee, suspended Master Trainer | 403 |
| MT1 → ToT of Group Q (`/tots/:id`) | 403/404, no "ZZMD ToT Q" in the body |
| SQL text in parameters | Rejected (400) or inert |
| `Cache-Control` | `private, no-store` on every `/api` response (from the previous audit) |

No security control was weakened.

## 8. Concurrency and Data Integrity

- 40 parallel reads (3 people, 2 Groups) while MT1 is added to Group R: no 5xx, and every figure stays individual.
- A second attendance row for the same session is refused by the database (`ER_DUP_ENTRY`), so it cannot be credited twice.

## 9. Performance — Root Cause

Measured with `EXPLAIN ANALYZE` on the seeded data (section 10).

1. **Main cause (fixed).**
   - In `creditRowsSql`, branches C/D (Group Session days), the check `EXISTS (attended session of this day)` was turned by the MySQL planner into a semijoin that reads the **entire** attendance table (239k rows) before filtering.
   - Rewritten as `(SELECT 1 … LIMIT 1) IS NOT NULL`. It has the same meaning, and the planner now probes each day through the `sessions.occasion_id` index and stops at the first hit.
   - Results were compared across all filter combinations: same row counts and same sums to 4 decimals.

   | Query (250-trainee Group) | Before | After |
   |---|---:|---:|
   | One person's hours (MT) | 841 ms | 25 ms |
   | One person's hours (ToT) | 842 ms | 24 ms |
   | Whole statement (one provider) | 577 ms | 35 ms |
   | Group provider list | 1126 ms | 816 ms |
   | TOTs list credits (provider Group + trainee Group) | 960 ms | 703 ms |

2. **Remaining cause (not fixed; needs a migration).**
   - `session_occasions` has no Group column. A Group-wide list (provider breakdown, TOTs list) must therefore inspect every Group day's session rows (2,609 days × ~46 rows).
   - A pre-filter by Group was tried: same results, but slower (731 vs 578 ms). It was dropped.
3. **Other heavy parts (unchanged, outside the hours rule).**
   - The all-time attendance summary in `dashboard-summary` takes ~2.4 s at 250 trainees.
   - The TOTs list has per-ToT counters (sessions, attendance rate, audit logs).
   - The TOTs list is preloaded on every Dashboard visit.

## 10. Performance — Measurements

**Seeded data (local, tag ZZEN, removed afterwards):**

- 3 Groups of 50 / 100 / 250 trainees, 4 years;
- whole DB about 298k sessions, 239k attendance, 169k assignments, 117k audit rows.

**Method:**

- "Cold" = first call after a server restart (the MySQL buffer pool stays warm).
- p50/p95/p99 are taken over the next 20 calls.
- "Queries" = MySQL `Questions` delta for one request.
- Full page load = the Dashboard's own call order.

The machine is a shared laptop, so run-to-run noise is about ±1–2 s on multi-second endpoints. Compare the trend, not single cells.

**250 trainees, warm p50 / p95 (ms):**

| Endpoint | Before (main) | After (branch) | Queries before → after |
|---|---:|---:|---|
| dashboard-summary | 3485 / 4026 | 2819 / 3457 | 14 → 21 (individual-hours lookups) |
| provider breakdown | 1062 / 1354 | 866 / 1031 | 10 → 10 |
| tots | 1922 / 2295 | 3124 / 3622 | 8 → 8 (see note) |
| my-hours-by-group | 3748 / 4543 | 2540 / 2794 | 22 → 22 |
| schedule | 27 / 32 | 27 / 31 | 14 → 14 |
| activity | 84 / 107 | 75 / 83 | 10 → 10 |
| **Full page load** | **6903 / 9370** | **5412 / 7629** | — |

**50 / 100 trainees, full page load p50 / p95 (ms):**

| Group size | Before | After |
|---|---:|---:|
| 50 | 1354 / 1743 | 1238 / 1493 |
| 100 | 2475 / 3527 | 3129 / 3327 |

**Users opening the Dashboard at the same time (mixed Groups), total time:**

| Users | Before | After | Failures |
|---|---:|---:|---|
| 10 | 19.4 s | 16.2 s | 0 / 0 |
| 25 | 49.8 s | 33.5 s | 0 / 0 |
| 50 | 95.1 s | 69.5 s | 0 / 0 |

**Note on `/tots`.**

- About +0.4 s is real. It comes from the new trainee-Group filter (measured 254 → 664 ms for the credits query), which is what keeps a ToT's other-Group hours out of this Group.
- The added legacy/adjustment Group filters were measured at no cost (846 vs 810 ms).
- The rest of the difference is machine noise.

Raw logs (local only): `dash-before.log` and `dash-after.log` in the session scratchpad.

## 11. Proposed Migration (NOT implemented — needs approval)

**Purpose.** Let Group-wide hour lists find a Group's days and "attended" days without reading every session row. This is the remaining cost in section 9.2.

**Proposal.**

- Add `session_occasions.group_id` (the Group of the day's trainees, backfilled from `sessions → students`).
- Add an indexed `has_attendance` flag maintained by the attendance write paths (or a generated summary table).

**Impact.**

- Two columns and one index.
- Every attendance write path and session-occasion create/edit must keep the flag correct. A missed path would silently drop hours, so this is the main risk.
- Mixed-Group days (trainees from two Groups on one day) need a rule; today they are handled per trainee.

**Backup.** Full `mysqldump` of `u340416395_reframe_mhs` before applying, kept off-server.

**Verification queries (before and after; must be equal):**

```sql
-- per Group, per provider, per type: must be identical before/after
SELECT provider_id, code, ROUND(SUM(hours), 4) FROM (<creditRowsSql {studentGroup}>) x GROUP BY provider_id, code;
-- the flag must equal the truth for every day
SELECT COUNT(*) FROM u340416395_reframe_mhs.session_occasions so
 WHERE so.has_attendance <> EXISTS (SELECT 1 FROM u340416395_reframe_mhs.sessions s
        JOIN u340416395_reframe_mhs.attendance a ON a.session_id = s.id AND a.status IN ('present','partial')
        WHERE s.occasion_id = so.id AND s.status <> 'cancelled');   -- expect 0
```

**Rollback.** Drop the index and the two columns. No existing data is modified, so a rollback loses nothing.

## 12. Code Changes

| File | Change |
|---|---|
| `backend/src/utils/personHours.js` | New `individualHours(db, accountId, groupId)`. The per-Group bucket was extracted to `personBucket`/`shapeBucket` and is shared with `hoursByGroupForPerson`, so the card and the statement use one calculation. Rounding happens once, from raw sums. |
| `backend/src/routes/Mastertrainer.js` | `/dashboard-summary`: the card uses `individualHours`; fields renamed to `myTrainingHours`, `mySupervisionHours`, `myTrainingSupervisionHours` (also in the no-Group shape). `/tots`: legacy rows, adjustments and session credits are limited to this Group's trainees. |
| `backend/src/utils/serializers.js` | `computeHoursByType` for a trainer: limited to the trainer's Group's trainees, and counts the trainer's own adjustments (`added_by`). Used by the ToT KPI, the MT ToT profile and the activities summary. |
| `backend/src/utils/contributions.js` | `attendedOccasion`: `EXISTS` → equivalent `LIMIT 1` probe, with a comment explaining why. |
| `backend/public/masterDashborad.html` | Card label "My training + supervision hours", with a tooltip giving the split and stating that other trainers' hours are never added. Provider list total labelled "Group total (all providers)". |
| `backend/tests/mt-dashboard-audit.test.js` | Rewritten: 26 checks for the individual rule (fixture P/Q/R, guest, moved ToT, multi-trainer day, edits, IDOR, concurrency). |

No schema, migration, index or data change. No hour-crediting rule changed. No timezone setting touched.

## 13. Tests Executed

| Command | Result |
|---|---|
| `node tests/mt-dashboard-audit.test.js` | 26 / 26 |
| `hours-by-group`, `multi-trainer-day`, `guest-trainers`, `mt-reports-consistency`, `training-hours-logged-fix` | all pass |
| `npm test` (full chain, 38 files) | **666 passed, 0 failed** (662 before + 4 new checks in `mt-dashboard-audit`) |
| `tests/attendance-hours-dashboard-audit.test.js` (not in `npm test`) | 21 / 26 on this branch **and** 21 / 26 on `main` a640ec7: the same 5 failures (trainee `trainingHours` includes supervision). Pre-existing, unrelated to this change; left as is. |
| Equivalence of the `LIMIT 1` rewrite | Identical counts and sums (4 dp) in every filter combination on 4-year data |
| Browser (headless Chrome, desktop 1366 px + mobile 390 px, 250-trainee Group) | Card "My training + supervision hours" = **1.5** = API = the person's own provider line (1.5h), not the Group total; 0 console errors; no horizontal overflow |

## 14. Verified and Fixed

- The Dashboard card is individual (defect 1).
- The TOTs list is limited to this Group (defect 2).
- The ToT KPI and MT ToT profile are limited to this Group and include the ToT's adjustments (defect 3).
- The full-attendance-scan planner issue (defect 4).

## 15. Verified but Not Fixed

- Group-wide hour lists are still slow at 4-year scale (section 9.2): needs the migration in section 11.
- The all-time attendance summary in `dashboard-summary` takes ~2.4 s at 250 trainees.
- `/tots` is preloaded on every Dashboard visit and got ~0.4 s slower for correctness.
- 5 pre-existing failures in `attendance-hours-dashboard-audit` (not in the suite).
- ToT console (`Totdashboard.html`, not touched here): "Avg. attendance" shows a literal `&mdash;` when there is no data. Cosmetic, pre-existing, outside this scope.

## 16. Not Tested

- MariaDB query plans (the planner differs from MySQL 9; the `LIMIT 1` form is standard SQL but its speed must be measured on production).
- Real production data volumes.
- Real browsers other than headless Chrome.
- More than 50 simultaneous users.

## 17. Requires a Business Decision

- Should "Trainers in Training" exclude suspended ToTs, and "Trainees in group" exclude withdrawn trainees?
- "Assignments pending" includes "submitted (awaiting review)": split it or keep it?
- "Materials added this week" is a rolling 7 days by uploader's Group: keep it, or use the Friday–Thursday week by trainee's Group?
- The migration in section 11 (and the rule for mixed-Group days).

## 18. Requires Production Verification — and Deployment Status

**After an authorized deploy, verify on production:**

- one real Master Trainer's card equals their own line in "My Hours by Group" and in the Admin statement;
- `/tots` hours for a ToT equal their Admin statement for that Group;
- timing of `/dashboard-summary` and `/tots` on MariaDB.

Migration 045 (report indexes) is still not applied on production.

**Deployment status:** local only, on branch `feature/mt-individual-hours`. **Not** pushed, merged or deployed.
