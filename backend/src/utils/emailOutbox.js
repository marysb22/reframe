// Durable email outbox (migration 047). Replaces "fire-and-forget and hope"
// for the events that opt in (the Assignments lifecycle): the email is
// recorded as a row INSIDE the same transaction as the business change, so
// it exists if and only if that change committed, and a background worker
// delivers it afterwards with tracked status / attempts / last error.
//
// Status meanings (email_outbox.status) -- deliberately honest:
//   pending  -- recorded, not yet attempted (or waiting for its retry time)
//   sending  -- claimed by a worker right now
//   sent     -- the SMTP server ACCEPTED the message (sent_at is set). This
//               is "handed to the mail server", not "read by the person".
//   failed   -- SMTP refused / errored; retried with backoff until
//               MAX_ATTEMPTS, after which it stays failed (last_error kept)
//   skipped  -- never attempted because delivery is impossible: SMTP is not
//               configured on this server, or the recipient has no email
//               address. last_error says which. NOT a delivery.
//
// A notification row in `notifications` is never treated as proof that an
// email went out -- only status='sent' is.
//
// Fallback: before migration 047 is applied the table does not exist, and
// enqueueEmail() degrades to the previous behaviour (resolve contact now,
// send without awaiting) so deploying the code before the migration cannot
// break anything.

const { pool } = require("../db");
const { sendEmail, isEmailConfigured, redactSecrets } = require("./mailer");
const { renderEmailTemplate } = require("./emailTemplates");
const { schemaFeatures } = require("./assignmentLifecycle");

const MAX_ATTEMPTS = 5;
const BATCH_SIZE = 20;
const POLL_MS = 30 * 1000;
const STALE_SENDING_MINUTES = 10;

function trimError(msg) {
  return redactSecrets(String(msg || "")).slice(0, 500);
}

const TEST_TO = /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]+$/;

async function contactFor(db, userId) {
  // Required lazily: notifications.js requires this module.
  const { getUserContactInfo } = require("./notifications");
  return getUserContactInfo(db, userId);
}

/**
 * Records one email for delivery. Idempotent on eventKey: the same business
 * event (e.g. "asg-new:<assignmentId>") can never produce two emails, even
 * if the request that caused it is retried.
 * Returns { queued, duplicate, legacy }.
 */
async function enqueueEmail(db, { eventKey, recipientId, template, data }) {
  const features = await schemaFeatures(db);
  if (!features.outbox) {
    // Pre-047 behaviour (see header): best effort, untracked.
    try {
      const contact = await contactFor(db, recipientId);
      if (contact && contact.email) {
        const rendered = renderEmailTemplate(template, { recipientName: contact.fullName || "there", ...(data || {}) });
        if (rendered) sendEmail({ to: contact.email, subject: rendered.subject, text: rendered.text, html: rendered.html }).catch(() => {});
      }
    } catch (err) {
      console.error("[emailOutbox] legacy send failed:", err.message);
    }
    return { queued: false, duplicate: false, legacy: true };
  }
  const r = await db.query(
    `INSERT IGNORE INTO email_outbox (event_key, recipient_id, template, payload, status, attempts, next_attempt_at)
     VALUES (?, ?, ?, ?, 'pending', 0, NOW())`,
    [String(eventKey).slice(0, 191), recipientId, template, JSON.stringify(data || {})]
  );
  return { queued: r.affectedRows === 1, duplicate: r.affectedRows === 0, legacy: false };
}

async function deliverOne(row) {
  let data = {};
  try {
    data = JSON.parse(row.payload || "{}");
  } catch (_) {
    data = {};
  }
  if (!isEmailConfigured()) {
    return { status: "skipped", error: "smtp_not_configured: SMTP_HOST/PORT/USER/PASS are not set on this server" };
  }
  // The admin delivery check goes to the address the admin typed (validated
  // again here); every other template goes to the recipient's own address.
  const contact = row.template === "smtpTest"
    ? (TEST_TO.test(String(data.to || "")) ? { email: String(data.to), fullName: "Administrator" } : null)
    : await contactFor(pool, row.recipient_id);
  if (!contact || !contact.email) return { status: "skipped", error: "recipient_has_no_email" };
  const rendered = renderEmailTemplate(row.template, { recipientName: contact.fullName || "there", ...data });
  if (!rendered) return { status: "skipped", error: `unknown_template: ${row.template}` };
  const res = await sendEmail({ to: contact.email, subject: rendered.subject, text: rendered.text, html: rendered.html });
  if (res.sent) return { status: "sent" };
  if (res.reason === "not_configured") return { status: "skipped", error: "smtp_not_configured" };
  return { status: "failed", error: res.error || res.reason || "send_error" };
}

let running = false;
let lastRun = null; // { at, result } -- shown by the admin email check

/**
 * Processes one batch of due rows. Safe to run from several processes at
 * once: each row is claimed with a conditional UPDATE and only the worker
 * whose UPDATE affected the row sends it.
 */
async function processOutbox({ limit = BATCH_SIZE } = {}) {
  const features = await schemaFeatures(pool);
  if (!features.outbox) return { processed: 0 };
  // A worker that crashed mid-send leaves rows in 'sending'; give them back.
  await pool.query(
    `UPDATE email_outbox SET status = 'failed', last_error = 'worker_interrupted', next_attempt_at = NOW()
      WHERE status = 'sending' AND updated_at < (NOW() - INTERVAL ${STALE_SENDING_MINUTES} MINUTE)`
  );
  const { rows } = await pool.query(
    `SELECT id FROM email_outbox
      WHERE status IN ('pending','failed') AND attempts < ? AND next_attempt_at <= NOW()
      ORDER BY next_attempt_at, id LIMIT ?`,
    [MAX_ATTEMPTS, limit]
  );
  const out = { processed: 0, sent: 0, failed: 0, skipped: 0 };
  for (const { id } of rows) {
    const claim = await pool.query(
      `UPDATE email_outbox SET status = 'sending', attempts = attempts + 1
        WHERE id = ? AND status IN ('pending','failed') AND attempts < ?`,
      [id, MAX_ATTEMPTS]
    );
    if (claim.affectedRows !== 1) continue;
    const { rows: [row] } = await pool.query(`SELECT * FROM email_outbox WHERE id = ?`, [id]);
    let result;
    try {
      result = await deliverOne(row);
    } catch (err) {
      result = { status: "failed", error: err.message };
    }
    out.processed += 1;
    out[result.status] += 1;
    if (result.status === "sent") {
      await pool.query(`UPDATE email_outbox SET status = 'sent', sent_at = NOW(), last_error = NULL WHERE id = ?`, [id]);
    } else if (result.status === "skipped") {
      await pool.query(`UPDATE email_outbox SET status = 'skipped', last_error = ? WHERE id = ?`, [trimError(result.error), id]);
    } else {
      // Exponential backoff: 2, 4, 8, 16 minutes.
      const delay = Math.pow(2, Math.min(row.attempts, 6));
      await pool.query(
        `UPDATE email_outbox SET status = 'failed', last_error = ?, next_attempt_at = NOW() + INTERVAL ? MINUTE WHERE id = ?`,
        [trimError(result.error), delay, id]
      );
    }
  }
  return out;
}

async function runOnce() {
  if (running) return null;
  running = true;
  try {
    const result = await processOutbox();
    lastRun = { at: new Date().toISOString(), result };
    return result;
  } catch (err) {
    console.error("[emailOutbox] worker error:", err.message);
    lastRun = { at: new Date().toISOString(), error: redactSecrets(err.message).slice(0, 200) };
    return null;
  } finally {
    running = false;
  }
}

/** Ask the worker to run soon (called after a commit that queued email). */
function kickOutbox() {
  setImmediate(() => {
    runOnce();
  });
}

/**
 * Run the worker once the response has gone out. asyncRoute sends the
 * response only after COMMIT, so the queued rows are visible by then.
 */
function kickOutboxAfter(res) {
  res.once("finish", kickOutbox);
}

let timer = null;
function startOutboxWorker() {
  if (timer) return;
  timer = setInterval(runOnce, POLL_MS);
  if (timer.unref) timer.unref();
  setTimeout(runOnce, 5000).unref?.();
}

function workerStatus() {
  return { started: !!timer, pollSeconds: POLL_MS / 1000, maxAttempts: MAX_ATTEMPTS, lastRun };
}

module.exports = { enqueueEmail, processOutbox, kickOutbox, kickOutboxAfter, startOutboxWorker, workerStatus, MAX_ATTEMPTS, TEST_TO };
