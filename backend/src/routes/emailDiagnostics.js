// Admin-only email delivery check. Lets an administrator confirm, on the
// deployed server, that (1) the SMTP environment variables are read, (2) the
// SMTP server accepts the connection and login, (3) the outbox worker is
// running, and (4) one real message reaches an address the admin owns.
//
// Never returns or logs SMTP_USER / SMTP_PASS. Never sends to a trainee: the
// test message goes only to the address typed in the request, and through the
// same outbox path the Assignments emails use, so a "sent" here proves that
// path works end to end (SMTP accepted it; delivery to the inbox is confirmed
// by the admin opening it).
const express = require("express");
const { requireAuth, requireAdmin, asyncRoute } = require("../middleware/auth");
const { emailConfigSummary, verifyConnection, sendEmail, maskAddress } = require("../utils/mailer");
const { enqueueEmail, kickOutboxAfter, workerStatus, TEST_TO } = require("../utils/emailOutbox");
const { schemaFeatures } = require("../utils/assignmentLifecycle");
const { renderEmailTemplate } = require("../utils/emailTemplates");
const { checkAndRecord } = require("../utils/rateLimit");

const router = express.Router();
router.use(requireAuth, requireAdmin);

async function outboxSummary(db) {
  const features = await schemaFeatures(db);
  if (!features.outbox) return { tableExists: false };
  const { rows: byStatus } = await db.query(
    `SELECT status, COUNT(*) AS n FROM email_outbox GROUP BY status`
  );
  const { rows: [due] } = await db.query(
    `SELECT COUNT(*) AS n, MIN(created_at) AS oldest
       FROM email_outbox WHERE status IN ('pending','failed') AND attempts < 5`
  );
  const { rows: recentErrors } = await db.query(
    `SELECT id, template, status, attempts, last_error, updated_at
       FROM email_outbox WHERE status IN ('failed','skipped')
      ORDER BY updated_at DESC LIMIT 5`
  );
  const counts = {};
  for (const r of byStatus) counts[r.status] = Number(r.n);
  return { tableExists: true, counts, waiting: Number(due.n), oldestWaitingSince: due.oldest, recentErrors };
}

// GET /api/admin/email/status            -- config + outbox, no network
// GET /api/admin/email/status?verify=1   -- also connects and logs in to SMTP
router.get(
  "/status",
  asyncRoute(async (req, res, db) => {
    const verify = req.query.verify === "1";
    if (verify) {
      const rate = checkAndRecord(`smtp-verify:${req.user.id}`, { max: 10, windowMs: 10 * 60 * 1000 });
      if (rate.blocked) return res.status(429).json({ error: `Too many checks -- try again in ${rate.retryAfterSeconds}s.` });
    }
    res.json({
      config: emailConfigSummary(),
      connection: verify ? await verifyConnection() : { checked: false, hint: "add ?verify=1 to test the SMTP login" },
      worker: workerStatus(),
      outbox: await outboxSummary(db),
      serverTime: new Date().toISOString(),
    });
  })
);

// POST /api/admin/email/test  { to }  -- one real message to the admin's own address
router.post(
  "/test",
  asyncRoute(async (req, res, db) => {
    const to = String((req.body && req.body.to) || "").trim();
    if (!TEST_TO.test(to) || to.length > 254) return res.status(400).json({ error: "Enter one valid email address." });
    const rate = checkAndRecord(`smtp-test:${req.user.id}`, { max: 3, windowMs: 60 * 60 * 1000 });
    if (rate.blocked) return res.status(429).json({ error: `Test limit reached -- try again in ${rate.retryAfterSeconds}s.` });

    const data = { to, requestedBy: `admin #${req.user.id}`, requestedAt: new Date().toISOString() };
    const features = await schemaFeatures(db);
    await db.query(
      "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id) VALUES (?, 'smtp_test_requested', 'email', NULL)",
      [req.user.id]
    );

    if (!features.outbox) {
      // Before migration 047 there is no outbox: send now and report the
      // SMTP answer directly, so the check is still meaningful.
      const rendered = renderEmailTemplate("smtpTest", { recipientName: "Administrator", ...data });
      const r = await sendEmail({ to, subject: rendered.subject, text: rendered.text, html: rendered.html });
      return res.json({ via: "direct", to: maskAddress(to), accepted: !!r.sent, reason: r.sent ? null : r.reason, error: r.error || null });
    }

    const eventKey = `smtp-test:${req.user.id}:${Date.now()}`;
    await enqueueEmail(db, { eventKey, recipientId: req.user.id, template: "smtpTest", data });
    const { rows: [row] } = await db.query("SELECT id FROM email_outbox WHERE event_key = ?", [eventKey]);
    kickOutboxAfter(res);
    res.status(202).json({ via: "outbox", to: maskAddress(to), outboxId: row ? row.id : null, check: row ? `/api/admin/email/outbox/${row.id}` : null });
  })
);

// GET /api/admin/email/outbox/:id -- status of one outbox row (no payload)
router.get(
  "/outbox/:id",
  asyncRoute(async (req, res, db) => {
    const features = await schemaFeatures(db);
    if (!features.outbox) return res.status(404).json({ error: "email_outbox does not exist yet (migration 047)." });
    const { rows: [row] } = await db.query(
      `SELECT id, event_key, template, status, attempts, last_error, next_attempt_at, sent_at, created_at, updated_at
         FROM email_outbox WHERE id = ?`,
      [Number(req.params.id) || 0]
    );
    if (!row) return res.status(404).json({ error: "Not found." });
    res.json(row);
  })
);

module.exports = router;
