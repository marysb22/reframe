# Master Trainer identity across several Groups: root cause and fix

Branch: `fix/mt-identity-multi-group` (based on `main` 888a8ea). Not merged and not deployed.
Production data: not read and not changed. All evidence comes from the code, from isolated local fixtures (`ZZMI*` in the tests, `ZZMV*` in the browser check, both removed afterwards), and from the reported screenshots.

## 1. Summary

The same Master Trainer (Bernard Filleul, `SUP015`, who leads Group A and Group B) appeared as `SUP015-G10` on one Group page and as `SUP015` everywhere else. This was a **display bug, not a data bug**. There is one person and one sign-in. `SUP015-G10` is the internal member code of the linked "Group account" that migration 044 creates when a Master Trainer leads a second Group. Several read queries returned that raw internal code instead of the person's code. The fix makes every Master Trainer view return the person's code (`SUP015`) and does not change any stored data.

## 2. Verified facts and hypotheses

| # | Statement | Status |
|---|---|---|
| F1 | A Master Trainer who leads an extra Group gets a linked account whose code is `<owner code>-G<groupId>` (`newMemberCode` in `src/utils/masterAccounts.js`). | Verified (code, test 1) |
| F2 | The `-G<id>` format is produced only by `newMemberCode`. Any other code is a manual or `SUP###` code. | Verified (code) |
| F3 | `GET /api/admin/groups` built the Group card from `cred.member_code` (the raw code). The All Trainers list uses `memberCodeSql()` (the owner's code). | Verified (code; before-fix run: Group B card = `ZZMV015-G3264`) |
| F4 | The All Trainers list already shows one row per person, because linked accounts are excluded. | Verified (test 3, screenshot) |
| F5 | The linked account cannot be signed into. Signing in uses the owner's code. | Verified (test 8) |
| F6 | Hours are still computed per Group and are never merged. | Verified (test 16; the hours code is unchanged) |
| H1 | In production, `SUP015-G10` is Bernard's linked account for Group id 10, and its `owner_id` is the `SUP015` account. | **Hypothesis.** Strongly implied by F1/F2 and the screenshots. Confirm with query Q1 below (read-only). |
| H2 | No two separate people share the name "Bernard Filleul" in production. | **Not verified.** Run query Q2 below. The fix does not depend on names. |

## 3. Trace (DB → query → API → frontend → display)

1. **DB:** `user_credentials` has `SUP015` (owner) and `SUP015-G10` (linked). `master_trainer_group_accounts(account_id → owner_id)` links them.
2. **Query (the first point of divergence):** `GET /api/admin/groups` → `master_trainer` / `master_trainers` used `JSON_OBJECT(... 'member_code', cred.member_code ...)`. For the Group B row, `cred` is the linked account, so the result was `SUP015-G10`.
3. **API:** `groups[].masterTrainers[].member_code = "SUP015-G10"`.
4. **Frontend:** `AdminDashboard.html` `renderGroupDetail()` prints `m.member_code` unchanged. There is no transformation on the frontend.
5. **Display:** the Group page card shows "SUP015-G10". The All Trainers list (`GET /api/admin/users`, `memberCodeSql`) shows "SUP015".

## 4. Canonical identity (global rule, every Master Trainer)

**One real Master Trainer = one permanent ID = one login.** The ID is the code the person signs in with: their main account's `member_code`. It does not depend on how many Groups they lead (tested with 1, 2, 5 and 10), and it does not change on Create Group, assignment, Group switching, renaming a Group, removal or re-assignment.

For Bernard this is `SUP015`, his current sign-in. Making `SUP015-G10` his ID instead would change his sign-in code on production (a data change, see section 13). Nothing has been done in that direction.


One person is identified by their **main (owner) account**:
- `ownerOf(accountId)` returns the person's id.
- `memberCodeSql(alias)` returns the person's member code for display.

A linked account's id stays as it is, because it is the account that owns that Group's caseload, sessions and hours. Its own code is internal and must never be displayed.

## 4b. No new ID per Group

- Before: each extra Group created an internal account coded `<ID>-G<groupId>`, which looked like a second ID.
- Now: new internal accounts get a plainly technical code (`MTG` + 10 hex). It is never shown and cannot be signed in with.
- Existing `-G` codes are left untouched (no data rewrite) and are never shown either. Test 7b reproduces production's `SUP015-G10` situation.
- The internal account itself is kept. It holds that Group's caseload, sessions and hours, which is what keeps Groups isolated.

**Concurrency:** the old `-G` code had been an accidental uniqueness guard. It is replaced by an explicit row lock on the person, so simultaneous assignments of the same person to the same Group produce exactly one account and the others get 409 (test 14, 5 concurrent requests, 5 consecutive runs).

## 4c. Final pre-merge review (approved rule: Bernard = `SUP015`)

- **Session identity:** `req.user.member_code` (auth middleware) is now the person's ID. Before this, a message sent from a Group account session was signed with the internal code (test 7c: `MTGF21CA2094B` → `ZZMIMT`). It is display-only everywhere it is used: sender, uploader and announcement author names.
- **No new write statements, no migration, no schema change.** The only additions are `FOR UPDATE` row locks inside the request transaction. Migration 044 is already on production; nothing new needs to run there.
- **Backward compatibility:**
  - existing `-G` Group accounts keep working and stay hidden (7b);
  - existing sessions and tokens are unaffected;
  - single-Group MTs are unchanged (0, 20).
- **Sign-in:** `MTG…` / `-G` codes cannot sign in, even with a known password (test 8). Sign-in itself is unchanged.
- **Assignments, sessions, hours and permissions:** no data is written, so nothing existing can change. Isolation and IDOR are re-verified (9, 10, 21), and hours stay per Group (16).
- **Test-only consequence:** the cleanup in the 6 multi-Group tests found Group accounts by the old code prefix. Each cleanup now first relabels its own Group accounts through `master_trainer_group_accounts`. 183 orphaned fixture accounts left by the earlier runs were removed from the **local** DB.

## 5. Every place that leaked the internal code (all fixed)

| Where | Endpoint / helper | Seen on |
|---|---|---|
| Group card (master_trainer, master_trainers) and member lists | `GET /api/admin/groups` (`src/routes/admin.js`) | Admin → All Groups → Group page (the reported bug) |
| Trainee's Master Trainer(s) | `getTrainersAndHours` → `GET /api/admin/students/:id/profile` | Admin → Trainee Profiles → Trainers & Hours |
| Co-Master Trainers | `GET /api/master-trainer/group` | the co-MT's "My Group" |
| Group Master Trainers | `groupMasterTrainers` (`src/utils/groupTeam.js`) | weekly report reviewers |
| Internal Guest Trainers | `listGroupGuests` (`src/utils/guestTrainers.js`) | Group page → Guest Trainers |

## 6. Related identity and isolation defects found and fixed

- **Guest Trainer candidates listed the same person twice** (the owner and the linked account). The list also offered the person as a "Guest" of a Group they already lead through a linked account.
  - `GET /admin/groups/:id/guest-trainer-candidates` now lists one row per person (the owner account).
  - It leaves the person out if any of their accounts leads the Group or is already its guest.
- **`POST /admin/groups/:id/guest-trainers` checked only the one account id it received.**
  - It now returns 409 when any account of the person leads the Group or is already its guest.
  - Guest associations grant no access, so this rule is about data integrity, not permissions.

## 7. Permissions and Group isolation

Unchanged and re-verified:
- each Group session sees only that Group's trainees (test 9);
- no session of the person opens another Group's trainee (test 10, 4 combinations, 403/404);
- switching Group works only between the person's own accounts (test 10, including a different person with the **same name**, who returns 403).

## 8. Data reconciliation

**None needed, and none was done.**
- The data model is correct by design: one owner account plus one linked account per extra Group.
- Nothing was merged or deleted, no codes were rewritten, and no hours were reassigned. Test 15 confirms that the stored codes are unchanged after removal and re-assignment.

Read-only checks you can run on production (SELECT only) to confirm H1 and H2:

```sql
-- Q1: Bernard's accounts and Groups
SELECT l.account_id, la.member_code AS linked_code, ls.group_id, g.name AS group_name,
       l.owner_id, oa.member_code AS owner_code, os.full_name
  FROM u340416395_reframe_mhs.master_trainer_group_accounts l
  JOIN u340416395_reframe_mhs.user_credentials la ON la.id = l.account_id
  JOIN u340416395_reframe_mhs.supervisors ls ON ls.id = l.account_id
  LEFT JOIN u340416395_reframe_mhs.trainer_groups g ON g.id = ls.group_id
  JOIN u340416395_reframe_mhs.user_credentials oa ON oa.id = l.owner_id
  JOIN u340416395_reframe_mhs.supervisors os ON os.id = l.owner_id
 WHERE oa.member_code = 'SUP015';

-- Q2: different main accounts with the same Master Trainer name (for review only; never merge on name)
SELECT s.full_name, GROUP_CONCAT(uc.member_code) AS codes, COUNT(*) AS n
  FROM u340416395_reframe_mhs.supervisors s
  JOIN u340416395_reframe_mhs.user_credentials uc ON uc.id = s.id
 WHERE s.supervisor_type = 'primary'
   AND s.id NOT IN (SELECT account_id FROM u340416395_reframe_mhs.master_trainer_group_accounts)
 GROUP BY s.full_name HAVING n > 1;

-- Q3: guest associations of a person in a Group they already lead (created before this fix)
SELECT ggt.id, ggt.group_id, ggt.supervisor_id
  FROM u340416395_reframe_mhs.group_guest_trainers ggt
  JOIN u340416395_reframe_mhs.supervisors s ON s.id = ggt.supervisor_id
 WHERE EXISTS (
   SELECT 1 FROM u340416395_reframe_mhs.supervisors s2
    WHERE s2.group_id = ggt.group_id
      AND COALESCE((SELECT owner_id FROM u340416395_reframe_mhs.master_trainer_group_accounts WHERE account_id = s2.id), s2.id)
        = COALESCE((SELECT owner_id FROM u340416395_reframe_mhs.master_trainer_group_accounts WHERE account_id = s.id), s.id));
```

If Q3 returns rows, they are left as they are. Removing one is an Admin decision made through the existing "Remove" button on the Group page.

## 9. Code changes

- `src/routes/admin.js`:
  - `memberCodeSql` in `memberListSql`, `master_trainer` and `master_trainers` (`GET /groups`) and in `getTrainersAndHours`;
  - person-level guest candidates;
  - person-level 409s on guest association.
- `src/utils/masterAccounts.js`: internal code format for new Group accounts; per-person row lock plus `alreadyInGroup` in `groupAccountFor`.
- `src/routes/admin.js` (assignment): 409 when a concurrent request already placed the person in the Group.
- `src/routes/Mastertrainer.js`: `coMasterTrainers` uses `memberCodeSql`.
- `src/utils/groupTeam.js` and `src/utils/guestTrainers.js`: use `memberCodeSql`.
- `src/middleware/auth.js`: `req.user.member_code` = the person's ID.
- `tests/mt-identity-multi-group.test.js`: new, 25 tests; registered in `package.json`. The 5 other multi-Group tests: cleanup only.

What is not touched: no migration, no schema change, the hours rules, milestone rules, role permissions, sign-in, or any stored data.

## 10. Tests

- **New test:** `node tests/mt-identity-multi-group.test.js` → **25/25 passed**, 5 consecutive runs.
- **What it covers:** 1/2/5/10 Groups, Create Group with an existing MT, Group rename, switching, removal and re-assignment, 5-way concurrency, two different MTs, a single-Group MT, isolation and IDOR, legacy `-G` codes, and per-Group hours.
- **Against the old code:** the first version of this test gave 7/16 on the old code. It reproduced the reported `-G` display and the guest duplicates.
- **Full suite:** 39 files, **690/690 passed**, 0 failures. No `MTG` accounts are left behind afterwards.

## 11. Browser check (headless Chrome, Admin)

| View | Before | After |
|---|---|---|
| Group B page, Master Trainer card | `ZZMV015-G3264` | `ZZMV015` |
| Group A page | `ZZMV015` | `ZZMV015` |
| All Trainers | `ZZMV015` (1 row) | `ZZMV015` (1 row) |
| Trainee B → Trainers & Hours | `ZZMV015-G3264` | `ZZMV015` |

There were 0 console exceptions and 0 API errors. Screenshots are in `docs/qa/mt-identity/`.

## 12. Rollback

The change is code-only. To roll back, revert the commit and redeploy. No data or schema needs restoring.

## 13. Open items

- Run Q1–Q3 on production (read-only) to confirm H1 and H2. This needs your approval; I have not touched production.
- **Decided:** Bernard's ID stays `SUP015`, his existing sign-in. No credential or identity change.
- Merging and deploying need your explicit approval.
