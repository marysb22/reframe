# MASTER TRAINER DASHBOARD — 2027 PRODUCTION QA & DATA-INTEGRITY REPORT

Date: 2026-12-10 · Environment: local development (MySQL 9, `reframe_dev`) · Production (MariaDB) was **not** touched.

## A. Executive Summary

**What was audited.** Every element of the Master Trainer Dashboard section (`masterDashborad.html`, `#section-dashboard`):

- the 4 header cards;
- Training Hours by Provider;
- My Hours by Group;
- the 10 Training-performance cards;
- Today & upcoming;
- Recent activity.

These are served by 7 endpoints, each traced through its SQL to the source tables:

- `/master-trainer/me`
- `/master-trainer/tots`
- `/master-trainer/dashboard-summary`
- `/supervisor/me/group-training-breakdown`
- `/master-trainer/my-hours-by-group`
- `/master-trainer/schedule`
- `/master-trainer/activity`

**What was fixed (4 defects, all reproduced before fixing):**

1. **"Training + supervision hours" card was wrong.**
   - Defect: it added up ToTs only (Master Trainers' own hours were missing). It also placed hours in the trainer's *current* Group, so a moved ToT took their history into the new Group, and hours a ToT delivered to another Group's trainees were counted here. It rounded to 1 decimal, so 0.25 h was shown as 0.3.
   - Test data result: Group P showed **6.3**; correct value **10.75**.
2. **"Training activities logged" card was wrong.**
   - Defect: it counted raw per-trainee session rows *created by a ToT*. That counted a Group Session once per trainee, included cancelled and future rows, excluded everything a Master Trainer logged, and followed moved ToTs.
   - Test data result: **5** shown; correct **9**.
3. **Today & upcoming.**
   - Cancelled sessions were listed as upcoming.
   - A Group Session day appeared once per trainee (duplicates).
   - Scope was the creator's current Group, not the trainees' Group.
   - Any non-training type was labelled "Supervision".
4. **API responses had no `Cache-Control`.** Per-user JSON could in principle be stored by a browser or proxy cache.

**Overall result.**

- Hour calculations, Group isolation and authorization pass every check.
- At scale, the Dashboard reconciles exactly with an independent recount, but it is **slow** (see G). That is a pre-existing cost of the data model; fixing it needs a migration.

**Verdict: READY WITH LIMITATIONS** (performance at multi-year scale).

## B. Group Relationship Audit

**Model (existing, kept).** Each Master Trainer × Group pair is its own account (`supervisors.group_id`). A person's accounts are linked through `master_trainer_group_accounts` (migration 044), and several Master Trainers can share one Group (co-Master Trainers). The server takes the Group from the signed-in account; no Dashboard endpoint accepts a Group id from the browser.

| Scenario | Evidence | Result |
|---|---|---|
| One MT, two Groups (P, Q via Admin "add Group") | `mt-dashboard-audit`: P card 12.25, Q card 3.25; neither contains the other's hours | PASS |
| One MT, 3+ Groups | `hours-by-group`, `create-group-existing-master`, `multi-group-master-trainer` tests | PASS |
| Two MTs in one Group | MT2 receives a byte-identical P breakdown to MT1 | PASS |
| ToT moved R → P | T3's Group R hour stays in R (P shows T3 0 h) | PASS (was FAIL on the hours card) |
| ToT of P delivering to Q's trainee | 0.5 h appears in Q as "Other Trainer", not in P | PASS (was FAIL on the hours card) |
| `?groupId=` of another Group | Ignored: identical response | PASS |
| Switch into another person's account / a ToT account | 403 | PASS |
| Suspended MT account | 403 on every Dashboard endpoint | PASS |
| Concurrent membership changes | Not tested in this phase | NOT TESTED |

## C. Hour Reconciliation

The fixture is described in the header of `backend/tests/mt-dashboard-audit.test.js`. All Expected values were worked out by hand before running.

- Admin comparison = the sum of each Group member's `/admin/trainers/:id/hours-by-group` line for that Group.
- "Source count" = credited records.

| Group | Hour Category | Source Count | Expected Hours | Backend Hours | Dashboard Hours | Admin Comparison | Difference | Result |
|---|---|---:|---:|---:|---:|---:|---:|---|
| P | Delivered (provider breakdown, all types) | 6 | 9.75 | 9.75 | 9.75 | 9.75 | 0 | PASS |
| P | Training + supervision card (delivered + legacy 2.00 + adjustment 0.50) | 8 | 12.25 | 12.25 | 12.25 | 12.25 | 0 | PASS |
| P | MT1 own: training / supervision / ToT training | 1 / 1 / 1 | 4.00 / 0.50 / 1.50 | same | same | same | 0 | PASS |
| P | After cancelling R2 (−1.50) | 7 | 10.75 | 10.75 | 10.75 (browser) | — | 0 | PASS |
| Q | Delivered | 3 | 3.25 | 3.25 | 3.25 | — | 0 | PASS |
| Q | MT1 own | 1 | 0.75 | 0.75 | 0.75 | 0.75 | 0 | PASS |
| ZZEN-50 (4 years) | Training + supervision | 792 days | 1221 | 1221 | — | — | 0 | PASS |
| ZZEN-100 (4 years) | Training + supervision | 870 days | 1357.5 | 1357.5 | — | — | 0 | PASS |
| ZZEN-250 (4 years) | Training + supervision | 947 days | 1405.5 | 1405.5 | — | — | 0 | PASS |

The two hours figures differ for a documented reason:

- **Provider breakdown** = delivered session hours of every type.
- **Hours card** = training + supervision only, *plus* legacy typed rows and manual adjustments.

Decimals tested: 0.25, 0.50, 0.75, 1.25, 1.50, and a partial attendance of 45 of 60 minutes. No float drift appeared; values are rounded once, to 2 decimals, for display.

## D. Dashboard Metrics Audit

| Card / section | Definition (as implemented after this audit) | Status |
|---|---|---|
| Trainers in Training | ToTs whose account is in this Group, any status (suspended included) | PASS: matches code; **open question** in J |
| Trainees in group | Trainees in this Group, any lifecycle (withdrawn included) | PASS: **open question** in J |
| Training + supervision hours | All training+supervision hours for this Group's trainees, any provider: credits + legacy rows + adjustments | FIXED |
| Training activities logged | All activities of the Group's trainees, a Group Session day once, any status; = completed + upcoming + not marked + cancelled | FIXED |
| Training Hours by Provider | Shared credit rows, trainee's Group; each trainer of a multi-trainer day gets their own minutes; former members shown as "Other Trainer"; rows add up to Total | PASS |
| My Hours by Group | The person's own hours, Group by Group, by trainee's Group; reconciles (`consistent: true`) | PASS |
| Completed / upcoming / cancelled | `mtAnalytics` service (shared with Analytics and Weekly Reports) | PASS |
| Attendance rate | attended / recorded, non-cancelled, up to today | PASS (85.7% → 100% after an edit) |
| Assignments completed / overdue / completion rate | `mtAnalytics.assignmentSummary` | PASS (covered by `mt-reports-consistency`) |
| Assignments pending | Page shows total − completed − overdue, which **includes "submitted"** | Open question in J |
| Materials added this week | Rolling 7 days, uploader's current Group | Open question in J |
| Training progress | Milestones (withdrawn/inactive excluded), else assignments | PASS (`mt-milestones` tests) |
| Today & upcoming | Trainees' Group; cancelled excluded; Group day once with trainee count; real hour type | FIXED |
| Recent activity | Friday–Thursday week; actions by the Group's trainers or on its trainees | PASS; `switched_group` appears by design (it is an action by a Group trainer); left unchanged |
| Time | Server dates come from the DB `CURDATE()`; the header clock shows Asia/Beirut | PASS (no timezone setting changed) |

## E. Cross-Module Verification

- **Verified source behaviour:**
  - Training, the provider credit rules and multi-trainer days: `contributions.js` and the existing tests.
  - ToT training: a separate category (`tot_*` tables), never mixed into trainee hours.
  - Attendance:
    - absent adds 0;
    - partial adds its own minutes;
    - marking an extra attendee on a Group day adds no delivered hours;
    - cancelling removes hours everywhere.
  - Admin statements: consistent with the Dashboard.
- **Not independently re-tested in this phase:** assignment status transitions, materials, and milestone recalculation. Their existing suites pass (`assignments-v2`, `mt-milestones`).

## F. Security Results

| Test | Result |
|---|---|
| No token / forged token on all 6 MT endpoints | 401 |
| ToT, trainee, suspended MT | 403 |
| Group id tampering (`?groupId=`) | Ignored |
| Cross-person switch-group | 403 |
| SQL injection in `from` and the activity cursor | 400 (validated); `week` handled |
| Cache headers | **Fixed**: all `/api` responses now send `Cache-Control: private, no-store` |
| Stored XSS | Dashboard renders through `escapeHtml`; not fuzzed in this phase |
| Known, unchanged | Tokens appear in image URLs (`?token=`), recorded earlier; CSRF does not apply (bearer header, no cookies) |

## G. Performance Results

Measured locally on MySQL 9, not on production MariaDB. Seeded:

- 3 Groups of 50, 100 and 250 trainees, 4 years;
- 298k sessions, 239k attendance rows, 169k assignments, 117k audit rows.

| Endpoint (median, 250 trainees) | Time |
|---|---:|
| me / schedule / activity | 8 / 30 / 88 ms |
| provider breakdown | 1.6 s |
| tots (preloaded for other sections) | 2.2 s |
| dashboard-summary | 5.4 s (was 3.7 s before this change: +~1.6 s for the corrected hours card) |
| my-hours-by-group | 4.6 s (27 s on one cold run for the 50 Group) |
| 50 users opening the Dashboard at once (350 requests) | 237 s total, 0 errors |

**Root cause (measured with EXPLAIN ANALYZE).** In the shared hours engine, the check "this Group day had an attendee" makes the planner scan the **whole** attendance table (239k rows) on every request. `session_occasions` has no Group column, so a Group's days cannot be found without reading all of its session rows. The existing all-time attendance summary costs another 2.4 s.

**Not changed in this phase** (it would touch the shared engine used by many pages, and MariaDB plans can't be verified locally). See J for the next step.

## H. Regression Results

| Command | Result |
|---|---|
| `npm test` (38 files) | **662 passed, 0 failed, 0 skipped** |
| `node tests/mt-dashboard-audit.test.js` (new) | 22 / 22 |
| Large-data reconciliation (local, temporary script) | 21 / 21 MATCH |
| Browser (headless Chrome, desktop 1366 px + mobile 390 px) | Cards show 10.75 / 9 / 4 / 2 / 3 / 100%; no horizontal overflow; 0 console errors |

One run had a single failure in `calendar-notes`, while a bulk delete of the test data was still running. Rerun alone it passed 23/23, and the full rerun passed 662/662.

## I. Code and Database Changes

| File | Change | Reason |
|---|---|---|
| `backend/src/routes/Mastertrainer.js` | `/dashboard-summary` returns `trainingHours`, `supervisionHours`, `trainingSupervisionHours`, `activitiesLogged` | Defects 1–2 |
| `backend/src/routes/Mastertrainer.js` | `/schedule` rewritten: trainees' Group, cancelled excluded, Group day once (`traineeCount`), `sessionType` | Defect 3 |
| `backend/public/masterDashborad.html` | The two cards read the new fields; 2-decimal hours with a training/supervision tooltip; schedule badge shows the real type | Defects 1–3 |
| `backend/src/server.js` | `Cache-Control: private, no-store` on `/api` | Defect 4 |
| `backend/tests/mt-dashboard-audit.test.js` (new) and `package.json` | 22 checks added to `npm test` | Evidence and regression guard |

No migration, index, schema or data change. No hour-crediting rule was changed: every number uses the existing shared formulas.

## J. Remaining Issues

| Severity | Issue | Evidence | Next action |
|---|---|---|---|
| High (scale) | Hours queries grow with the whole attendance table; Dashboard load is seconds at 4-year scale, and minutes with 50 simultaneous users | Section G | Approve a migration: store each Group day's Group, or an "attended" flag maintained on write; then re-measure on MariaDB |
| Medium | `/tots` (2.2 s) is still preloaded on every Dashboard visit, for other sections | Section G | Load it lazily; this touches Chat, Meetings and ToT pickers, so it needs its own test pass |
| Decision | Should "Trainers in Training" exclude suspended ToTs, and "Trainees in group" exclude withdrawn trainees? | Section D | Business decision |
| Decision | "Assignments pending" currently includes "submitted (awaiting review)" | Section D | Business decision: split or keep |
| Decision | "Materials added this week" = rolling 7 days by uploader's Group, not the Friday–Thursday week by trainee's Group | Section D | Business decision |
| Decision | Hours card now **includes Master Trainers' and guests' hours** (whole Group). If a ToT-only figure was intended, it should get its own label | Section A | Confirm |
| Info | Migration 045 (report indexes) is still not applied on production | Earlier session | Apply when convenient |

## K. Deployment Status

Local only, committed to branch `feature/mt-dashboard-audit`. **Not** pushed, merged, deployed, or verified in production.

## L. Final Verdict

**READY WITH LIMITATIONS.** All hour calculations, Group isolation, authorization and data-integrity checks pass, and reconcile with an independent recount and the Admin statements. Performance at multi-year, multi-user scale is the limitation, and it needs the migration listed in J.
