# Production email verification plan and duplicate cleanup (prepared, not run)

Status on 2026-12-11: everything below is code and scripts on branch
`fix/assignments-audit-2027`, not pushed. Nothing has run against
production. No email has been sent. Each step needs the owner's explicit approval.

## A. Email verification

Hostinger shows that `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS` and
`SMTP_SECURE` are set. That only proves the variables exist. It does not show
that the app reads them, that the server accepts the login, or that mail
arrives. The steps below check those three things in order. Each step only
reads, except E4, which sends one message to an address the owner chooses.

### What was added (admin only, behind `requireAuth` + `requireAdmin`)

| Endpoint | Does | Sends mail? |
|---|---|---|
| `GET /api/admin/email/status` | Shows which variables are present, host, port, secure, a masked user (`se***@domain`), sender, port/secure warnings, worker state, outbox counts and the last 5 errors. | No, and it makes no network call |
| `GET /api/admin/email/status?verify=1` | Same, plus an SMTP connect + login (nodemailer `verify()`, 15 s timeout). Limited to 10 per 10 min. | No |
| `POST /api/admin/email/test {"to": "..."}` | Queues one `smtpTest` message to that single address through the same outbox the Assignments emails use. Writes the audit entry `smtp_test_requested`. Limited to 3 per hour. | Yes, only to the typed address |
| `GET /api/admin/email/outbox/:id` | Status of one outbox row: status, attempts, last_error, sent_at. Does not return the payload. | No |

Safety properties, covered by `tests/email-diagnostics.test.js` (7/7 locally):

- The password and full user never appear in any response.
- SMTP error text is cleaned: any occurrence of `SMTP_USER` or `SMTP_PASS` is replaced by `[redacted]` before it is returned, logged or stored in `email_outbox.last_error`.
- The mailer's own failure log now masks the recipient and redacts the error.
- Non-admins get 403.
- The test address must be exactly one address. Lists, display names and spaces are rejected.
- No trainee or user record is created. The outbox row's `recipient_id` is the admin who asked; the address comes only from the request.

### Steps (after deploy approval; run in the browser console on AdminDashboard while logged in as admin)

**E1. Does the deployed app read the variables?**

```js
await apiRequest("/admin/email/status")
```

Expected:

- `config.configured: true`, with all four `present.*` true.
- `host` and `port` match Hostinger.
- `warnings: []`.

A warning such as "Port 465 normally needs SMTP_SECURE=true" means
`SMTP_SECURE` does not match the port. Fix the variable in Hostinger; do not
change the code.

**E2. Can the app connect and log in?**

```js
await apiRequest("/admin/email/status?verify=1")
```

Expected: `connection.ok: true`. If it fails, `connection.code` and the
redacted `message` show the cause:

| Code | Meaning |
|---|---|
| `EAUTH` / 535 | Wrong user or password |
| `ETIMEDOUT` / `TIMEOUT` | Port blocked, or wrong port |
| `ESOCKET` / SSL error | `SMTP_SECURE` does not match the port |
| `EDNS` | Wrong host |

**E3. Is the outbox worker running?** This works after migration 047 is applied.

In the E1 output, check:

- `worker.started: true` and `worker.pollSeconds: 30`;
- `worker.lastRun.at` is within the last minute;
- `outbox.tableExists: true`.

Before 047, `tableExists` is `false`. That is expected: emails then use the
previous untracked path.

**E4. Real delivery.** Run this only after the owner gives a test address they own.

```js
await apiRequest("/admin/email/test", { method: "POST", body: JSON.stringify({ to: "<owner address>" }) })
// -> { via: "outbox", outboxId: N }
await apiRequest("/admin/email/outbox/N")   // repeat after ~30 s
```

Expected:

- The row shows `status: "sent"` with `sent_at` set. This means the SMTP server accepted the message.
- The owner confirms the message, "Reframe MHS: email delivery test", reached the inbox or the spam folder. That is the delivery evidence.

Before 047 the response is `via: "direct"`, and `accepted: true/false`
comes straight from SMTP.

### Retry behaviour (unchanged; this is how the outbox already works)

Rows stay in the outbox until they finish; the worker handles them as follows.

- **Claiming:** the worker polls every 30 s and also right after any request that queued mail. A row is claimed with a conditional UPDATE, so it is sent once even with several workers.
- **Failure:** the row is set to `failed` and retried after 2, 4, 8 and 16 minutes, up to 5 attempts. It then stays `failed` with `last_error` kept.
- **Crash during a send:** a row stuck in `sending` for 10 minutes is put back for retry.
- **Skipped:** missing SMTP gives `skipped: smtp_not_configured`, and a recipient without an address gives `skipped: recipient_has_no_email`. Neither is ever reported as sent.
- **Admin visibility:** E1's `outbox.counts`, `waiting`, `oldestWaitingSince` and `recentErrors` show the backlog and failures.

Note: `failed` rows created while SMTP was broken retry on their own once
SMTP works, but only while attempts < 5. Rows that are already `skipped`
are not retried.

## B. Duplicate assignments 111–114 (prepared, not run)

Files are in `database/maintenance/`:

1. `2026-12-11_duplicate_hi_assignments.1_precheck.sql` is read-only (P1–P8). It shows:
   - the six rows;
   - that each duplicate is identical to its original (P2);
   - that there are 0 submissions (P3);
   - linked calendar entries (P4) and notifications (P5);
   - existing audit history (P6);
   - shared attachment files (P7);
   - every foreign key into `assignments` (P8).
2. `2026-12-11_duplicate_hi_assignments.2_cleanup.sql` is a single MariaDB `BEGIN NOT ATOMIC` block that runs as one transaction:
   - **Guards G1–G5:** it locks 109–114 and the related rows, then checks:
     - the exact 4 duplicates are present;
     - both originals still exist;
     - each duplicate's content matches its original;
     - there are 0 submissions;
     - only `assignment` calendar entries are linked.

     Any failure ends with ROLLBACK and an `ABORT Gn` message.
   - **Archive:** every removed row (4 assignments plus their calendar entries and notifications) is stored in `audit_logs` with the full row in `old_values`. Existing audit rows are never deleted.
   - **Deletes:** notifications, then calendar entries, then assignments, each checked against the archived count.
   - **Dry run by default:** `v_apply = 0` reports the counts and rolls back. Only `v_apply = 1` commits.
   - **What it does not do:** no `FOREIGN_KEY_CHECKS` change, no DDL, no file deletion, and assignments 109 and 110 are not touched.

How the logic was checked: MariaDB is not available locally (the local
server is MySQL). The same block body was run as a stored procedure on
throwaway `zzc_` tables that copy the production column definitions and FKs.
Result: 10/10.

- The dry run changes nothing.
- The real run removes exactly 111–114 plus their 4 calendar entries and 4 notifications, keeps 109, 110 and the submission on 109, and adds 12 archive rows.
- A second run aborts at G1.
- Each guard (G1–G5) aborts with everything rolled back.

The tables were dropped afterwards. Not yet run: the `BEGIN NOT ATOMIC` /
`DELIMITER` wrapper itself in phpMyAdmin on MariaDB. The dry run (`v_apply = 0`)
is the first thing to run there.

Order once approved:

1. Run P1–P8 and compare with "Expected".
2. Run step 2 with `v_apply = 0` and compare the counts with P4/P5.
3. Set `v_apply = 1` and run again.
4. Check with the read-only SELECTs at the end of the file.
