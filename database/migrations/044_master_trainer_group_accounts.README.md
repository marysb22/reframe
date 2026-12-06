# Migration 044: One Master Trainer leading several Groups

Before this migration, `supervisors.group_id` held **one** Group per Master Trainer. Assigning a Master Trainer to Group B silently took them out of Group A, and unlinked them from A's trainees. Their console therefore only ever showed one Group.

After it, a Master Trainer can lead any number of Groups. They sign in **once** and switch between their Groups from a **Group menu** in the console header.

## Design
Each further Group a person leads has its **own linked "Group account"**. It is a normal Master Trainer `supervisors` row with `group_id` set to that Group, carrying the same name, photo and profile. The link is recorded in the one new table:

| `master_trainer_group_accounts` | |
|---|---|
| `account_id` (PK, FK → supervisors, CASCADE) | the extra Group account |
| `owner_id` (FK → supervisors, RESTRICT) | the account the person signs in with |
| `created_by`, `created_at` | who added the Group, and when |

### Why one account per Group
Every existing rule that scopes a Master Trainer's work is keyed on `supervisors.group_id`. That covers:
- sessions, hours and attendance
- materials and documents
- reports and statistics
- chat and notifications
- every permission check

With one account per Group, all of these keep working **unchanged**, and each Group's data stays exactly as separate as today. Nothing a Master Trainer does in Group B can be counted in Group A.

### Person-level rules
| | |
|---|---|
| **Sign-in** | Only with the main account. A Group account has a random password that is never shown, and the login route also refuses it. Password reset can't reach it, because it has no email. |
| **Switching** | `GET /api/auth/my-groups` lists the person's Groups, with unread notifications per Group. `POST /api/auth/switch-group {accountId}` checks that the account is the same person's, active, and in a Group, then issues a session for it. |
| **Password** | Changing it from any Group changes the main account's password. An Admin reset from any of the accounts resets the main one. |
| **Profile** (name, phone, photo, CV, bio, specialization, training dates) | Edited on the main account and copied to every Group account. The Group account's own `email` stays NULL (the column is UNIQUE); emails and the shown email use the main account's. |
| **Status** | Suspending or activating the person applies to every Group account. |
| **Training Materials notice** | Accepting it in one Group counts for all of them. |
| **Admin list** | `GET /admin/users` shows the person **once**, with `otherGroups`. Filtering by any of their Groups finds them. The Groups view shows them as each Group's Master Trainer. |
| **Delete** | Refused while the person still leads another Group (409 names it). Group accounts left without a Group are deleted with the person, under the same history rules. Shared photo and CV files are never removed while another row uses them. |

### Admin flow
Open a Group with no Master Trainer, then **Add Trainer → Assign existing**. Master Trainers who already lead a Group are listed. Choosing one **adds** this Group: `POST /api/admin/groups/:id/master-trainer`. A Master Trainer with no Group is simply placed in it. Unassigning a Group account works exactly like unassigning any Master Trainer, and is still refused while ToTs report to it. Adding the same Group again reuses that account, so its history comes back with it.

## Hours, Group by Group (what pay is based on)
Shown in two places, for the chosen period (this month, last month, all time, or From–To):
- `GET /api/admin/trainers/:id/hours-by-group`, under Admin → All Trainers → the clock button;
- `GET /api/master-trainer/my-hours-by-group`, the "My Hours by Group" card on the Master Trainer's own dashboard.

Both use `utils/personHours.js`, which produces one line per Group. Each line's columns are:
- one column per hour type;
- ToT training;
- the line's total.

| Rule | |
|---|---|
| Same formulas | **Hours to trainees** use the shared credit rows (`creditRowsSql`), filtered to the person's accounts **and** the trainees of that Group. This is the same filter as that Group's own "Training Hours by Provider" card, so the line matches it exactly. **Legacy typed rows and hour adjustments** are added the same way as in the ToT "Hours delivered" figure. |
| Where an hour counts | In the Group of the **trainee (or ToT) it was delivered to**, never "the Group of the account". Hours from before a Master Trainer was moved stay with their Group. Hours delivered to another Group as a guest are listed under that Group, tagged "not their Group". |
| Several trainers at the same time | Each trainer gets their own minutes; nothing is divided (migration 040). A Group day counts once, not once per trainee. |
| ToT training | New `totCreditRowsSql`, the exact mirror of the trainee-side rules for the ToT tables. It is counted in the ToTs' Group. |
| Self-check | The per-Group lines plus "Trainees with no Group" must equal the totals computed with **no** Group filter. If an hour ever appeared under two Groups, `consistent` is false and the page shows a red warning not to use the figures. |
| Who can see it | Admin sees anyone's statement. A Master Trainer sees only their own. ToTs and trainees can't see it. |

`tests/hours-by-group.test.js` checks every number against a hand-calculated fixture covering all of the above. It covers several groups, a moved Master Trainer, the same-time rule, partial attendance, a cancelled session, legacy rows, adjustments, ToT training, a trainee with no group, date ranges, and access.

## Files
- `044_master_trainer_group_accounts.sql`: the migration, using the current database.
- `044_master_trainer_group_accounts.phpmyadmin.sql`: qualified with `u340416395_reframe_mhs`, and safe to re-run.
- `044_master_trainer_group_accounts.rollback.sql`: drops the table, which removes the links and the switcher.

## Apply order
1. Take a backup.
2. Run STEP 0.
3. Run STEP 1.
4. Run STEP 2. It must show `table_exists = 1` and `links = 0`.
5. **Only then** deploy the code. The login, profile, notice and admin routes read this table.

No existing row is changed. Groups that already have a second Master Trainer account for the same person (created by hand before this) can be linked afterwards with a reviewed, person-by-person SQL.

## Applied where
- Local development database (`reframe_dev`): applied and verified on 2026-12-06.
- Production: **not applied.**
