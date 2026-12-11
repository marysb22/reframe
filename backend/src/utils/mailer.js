// Reusable SMTP mail transport. Nothing in here knows about assignments,
// trainees, or any other app concept -- see emailTemplates.js for content
// and notifications.js for who gets emailed and when. Kept intentionally
// silent-by-default: if SMTP isn't configured, the app must keep working
// exactly as it did before this feature existed (in-app notifications
// only), not crash or block the action that triggered the email.
const nodemailer = require("nodemailer");

const REQUIRED_ENV_VARS = ["SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_PASS"];

let transporter = null;
let warnedNotConfigured = false;

function isEmailConfigured() {
  return REQUIRED_ENV_VARS.every((key) => !!process.env[key]);
}

function getTransporter() {
  if (!isEmailConfigured()) return null;
  if (!transporter) {
    transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT),
      secure: process.env.SMTP_SECURE === "true", // true for port 465, false for 587/25 (STARTTLS)
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    });
  }
  return transporter;
}

/**
 * Sends one email. Never throws -- a failed or unconfigured email must
 * never break the database action that triggered it (creating an
 * assignment, grading a submission, etc. always succeeds regardless of
 * email delivery). Callers that care can inspect the returned `sent` flag;
 * nothing in this codebase currently needs to.
 */
async function sendEmail({ to, subject, text, html }) {
  if (!to) return { sent: false, reason: "no_recipient" };

  const t = getTransporter();
  if (!t) {
    if (!warnedNotConfigured) {
      console.warn(
        `[mailer] Email notifications are disabled: set ${REQUIRED_ENV_VARS.join(", ")} ` +
          "(and optionally SMTP_SECURE, SMTP_FROM) to enable outbound email."
      );
      warnedNotConfigured = true;
    }
    return { sent: false, reason: "not_configured" };
  }

  try {
    await t.sendMail({
      from: process.env.SMTP_FROM || `"Training System" <${process.env.SMTP_USER}>`,
      to,
      subject,
      text,
      html,
    });
    return { sent: true };
  } catch (err) {
    console.error(`[mailer] Failed to send email to ${maskAddress(to)}:`, redactSecrets(err.message));
    return { sent: false, reason: "send_error", error: redactSecrets(err.message) };
  }
}

/** Removes the SMTP user/password from any text that may be shown or stored. */
function redactSecrets(text) {
  let s = String(text == null ? "" : text);
  for (const key of ["SMTP_PASS", "SMTP_USER"]) {
    const v = process.env[key];
    if (v && v.length >= 3) s = s.split(v).join("[redacted]");
  }
  return s;
}

function maskAddress(addr) {
  const s = String(addr || "");
  const at = s.lastIndexOf("@");
  if (at < 1) return s ? s.slice(0, 1) + "***" : "";
  return s.slice(0, Math.min(2, at)) + "***" + s.slice(at);
}

/**
 * What this process will use, WITHOUT any secret: which variables exist, the
 * parsed host/port/secure, and masked user/sender. For the admin email check.
 */
function emailConfigSummary() {
  const present = {};
  for (const k of [...REQUIRED_ENV_VARS, "SMTP_SECURE", "SMTP_FROM"]) present[k] = !!process.env[k];
  const port = Number(process.env.SMTP_PORT);
  const secure = process.env.SMTP_SECURE === "true";
  const warnings = [];
  if (process.env.SMTP_PORT && !Number.isInteger(port)) warnings.push("SMTP_PORT is not a number");
  if (port === 465 && !secure) warnings.push("Port 465 normally needs SMTP_SECURE=true");
  if ((port === 587 || port === 25) && secure) warnings.push(`Port ${port} normally needs SMTP_SECURE=false (STARTTLS)`);
  if (process.env.SMTP_SECURE && !["true", "false"].includes(process.env.SMTP_SECURE)) warnings.push("SMTP_SECURE should be exactly true or false");
  return {
    configured: isEmailConfigured(),
    present,
    host: process.env.SMTP_HOST || null,
    port: Number.isInteger(port) ? port : null,
    secure,
    user: maskAddress(process.env.SMTP_USER),
    from: process.env.SMTP_FROM ? redactSecrets(process.env.SMTP_FROM).replace(/[^<\s]+@[^>\s]+/,(m) => maskAddress(m)) : `(default) "Training System" <${maskAddress(process.env.SMTP_USER)}>`,
    warnings,
  };
}

/**
 * Opens a connection and logs in (nodemailer verify), sends nothing.
 * Never throws; error text is redacted.
 */
async function verifyConnection({ timeoutMs = 15000 } = {}) {
  const t = getTransporter();
  if (!t) return { ok: false, code: "not_configured", message: "SMTP_HOST/PORT/USER/PASS are not all set" };
  const started = Date.now();
  try {
    await Promise.race([
      t.verify(),
      new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error(`No answer within ${timeoutMs / 1000}s`), { code: "TIMEOUT" })), timeoutMs)),
    ]);
    return { ok: true, ms: Date.now() - started };
  } catch (err) {
    return { ok: false, code: err.code || err.responseCode || "error", message: redactSecrets(err.message).slice(0, 300), ms: Date.now() - started };
  }
}

module.exports = { sendEmail, isEmailConfigured, emailConfigSummary, verifyConnection, redactSecrets, maskAddress };
