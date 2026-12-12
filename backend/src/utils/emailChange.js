// Changing your own email address -- every role, one implementation.
//
// The email on an account is where Forgot Password sends its code, so
// changing it is treated like changing the password:
//   1. requestEmailChange: the person proves who they are with their
//      CURRENT password, the new address must be well-formed and not used by
//      any other account in any role table, and a confirmation link is sent
//      to the NEW address. Nothing on the account changes yet.
//   2. confirmEmailChange: opening that link applies the change, after the
//      same checks are made again (the address may have been taken since).
//      The old address, if there was one, is told about the change.
//
// No new table: the link carries a short-lived signed token (JWT, same
// secret as sessions, its own `purpose` so a session token can never be used
// here or the other way round). It names the address the account had when
// the change was asked for; once the change is applied that no longer
// matches, so each link works once, and an older link stops working as soon
// as any change goes through. Requests are rate-limited from audit_logs.

const jwt = require("jsonwebtoken");
const config = require("../config");
const { verifyPassword } = require("./authUtils");
const { sendEmail, isEmailConfigured } = require("./mailer");
const { renderEmailTemplate } = require("./emailTemplates");
const { ownerOf } = require("./masterAccounts");
const { normalizeEmail, isValidEmail, findEmailOwner, EMAIL_IN_USE } = require("./profileValidation");

const PURPOSE = "email_change";
const LINK_EXPIRY_MINUTES = 60;
const MAX_REQUESTS_PER_WINDOW = 3;
const WINDOW_MINUTES = 15;

const TABLE_FOR_ROLE = { trainee: "students", supervisor: "supervisors", designer: "designers", admin: "admin_users" };

class EmailChangeError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** The account whose email this person owns: for a Master Trainer working in
 *  one of their Group accounts, their main account (Group accounts keep
 *  email NULL and read the owner's -- see supervisorEmailSql). */
async function emailHolder(db, userId, role) {
  const table = TABLE_FOR_ROLE[role] || "admin_users";
  const holderId = table === "supervisors" ? await ownerOf(db, userId) : Number(userId);
  const { rows } = await db.query(
    `SELECT t.id, t.full_name, t.email, uc.status, uc.password_hash
       FROM ${table} t JOIN user_credentials uc ON uc.id = t.id
      WHERE t.id = ?`,
    [holderId]
  );
  if (!rows.length) throw new EmailChangeError(404, "Profile not found");
  return { table, ...rows[0] };
}

function confirmLink(baseUrl, token) {
  // Fragment, not query string: the token never reaches a server log or a
  // Referer header -- the page reads it and posts it to the API.
  return `${String(baseUrl).replace(/\/+$/, "")}/confirm-email.html#token=${encodeURIComponent(token)}`;
}

/**
 * Step 1. Throws EmailChangeError (status + message) on any refusal;
 * resolves { pending: true, email } once the link has been sent.
 */
async function requestEmailChange(db, { userId, role, newEmail, currentPassword, baseUrl }) {
  if (!currentPassword) throw new EmailChangeError(400, "Enter your current password to change your email");
  if (!isValidEmail(newEmail)) throw new EmailChangeError(400, "Enter a valid email address");
  const email = normalizeEmail(newEmail);

  const holder = await emailHolder(db, userId, role);
  if (holder.status !== "active") throw new EmailChangeError(403, "This account is not active");
  if (!(await verifyPassword(String(currentPassword), holder.password_hash))) {
    throw new EmailChangeError(401, "Current password is incorrect", "wrong_password");
  }
  if (normalizeEmail(holder.email) === email) throw new EmailChangeError(400, "That is already your email address");
  if (await findEmailOwner(db, email, [holder.id])) throw new EmailChangeError(409, EMAIL_IN_USE, "email_in_use");

  const { rows: recent } = await db.query(
    `SELECT COUNT(*) AS n FROM audit_logs
      WHERE actor_id = ? AND action = 'email_change_requested'
        AND created_at > DATE_SUB(NOW(), INTERVAL ? MINUTE)`,
    [Number(userId), WINDOW_MINUTES]
  );
  if (Number(recent[0].n) >= MAX_REQUESTS_PER_WINDOW) {
    throw new EmailChangeError(429, `Too many requests. Please wait ${WINDOW_MINUTES} minutes and try again.`);
  }

  if (!isEmailConfigured()) {
    throw new EmailChangeError(503, "Email confirmation is currently unavailable, so your email can't be changed right now. Please contact your administrator.");
  }

  const token = jwt.sign(
    { purpose: PURPOSE, uid: holder.id, table: holder.table, oldEmail: normalizeEmail(holder.email), newEmail: email },
    config.jwtSecret,
    { expiresIn: `${LINK_EXPIRY_MINUTES}m` }
  );
  const rendered = renderEmailTemplate("emailChangeConfirm", {
    recipientName: holder.full_name || "there",
    link: confirmLink(baseUrl, token),
    expiresInMinutes: LINK_EXPIRY_MINUTES,
  });
  let sent = false;
  try {
    sent = (await sendEmail({ to: email, subject: rendered.subject, text: rendered.text, html: rendered.html })).sent === true;
  } catch (err) {
    console.error("[emailChange] Could not send confirmation email:", err.message);
  }
  if (!sent) throw new EmailChangeError(502, "We couldn't send the confirmation email. Please check the address and try again in a few minutes.");

  // Logged only once the link really left (so a failed send doesn't use up
  // the person's request allowance). Never stores the token.
  await db.query(
    "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, new_values) VALUES (?, 'email_change_requested', ?, ?, ?)",
    [Number(userId), holder.table, holder.id, JSON.stringify({ newEmail: email })]
  );
  return { pending: true, email, expiresInMinutes: LINK_EXPIRY_MINUTES };
}

/** Step 2. Throws EmailChangeError on an invalid/used/expired link. */
async function confirmEmailChange(db, { token }) {
  const INVALID = "This confirmation link is invalid, has expired, or has already been used. Request a new one from My Profile.";
  let payload;
  try {
    payload = jwt.verify(String(token || ""), config.jwtSecret);
  } catch (err) {
    throw new EmailChangeError(400, INVALID, "invalid_link");
  }
  if (!payload || payload.purpose !== PURPOSE || !Object.values(TABLE_FOR_ROLE).includes(payload.table)) {
    throw new EmailChangeError(400, INVALID, "invalid_link");
  }

  const { rows } = await db.query(
    `SELECT t.id, t.full_name, t.email, uc.status FROM ${payload.table} t JOIN user_credentials uc ON uc.id = t.id WHERE t.id = ? FOR UPDATE`,
    [payload.uid]
  );
  const holder = rows[0];
  if (!holder || holder.status !== "active") throw new EmailChangeError(400, INVALID, "invalid_link");
  // The account's email must still be what it was when the change was
  // asked for -- this is what makes the link single-use.
  if (normalizeEmail(holder.email) !== (payload.oldEmail || null)) throw new EmailChangeError(400, INVALID, "invalid_link");
  if (await findEmailOwner(db, payload.newEmail, [holder.id])) throw new EmailChangeError(409, EMAIL_IN_USE, "email_in_use");

  await db.query(`UPDATE ${payload.table} SET email = ?, updated_at = NOW() WHERE id = ?`, [payload.newEmail, holder.id]);
  await db.query(
    "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, old_values, new_values) VALUES (?, 'email_changed', ?, ?, ?, ?)",
    [holder.id, payload.table, holder.id, JSON.stringify({ email: payload.oldEmail || null }), JSON.stringify({ email: payload.newEmail })]
  );

  // Heads-up to the old address -- if the change wasn't theirs, they know to
  // act. Best effort: the change itself is already confirmed.
  if (payload.oldEmail) {
    try {
      const rendered = renderEmailTemplate("emailChangedNotice", { recipientName: holder.full_name || "there", newEmail: payload.newEmail });
      await sendEmail({ to: payload.oldEmail, subject: rendered.subject, text: rendered.text, html: rendered.html });
    } catch (err) {
      console.error("[emailChange] Could not notify the previous address:", err.message);
    }
  }
  return { success: true, email: payload.newEmail };
}

/** Public origin for the link: PUBLIC_APP_URL when set, else this request's
 *  own origin (X-Forwarded-Proto is read directly because trust proxy is
 *  deliberately off -- see server.js). */
function publicBaseUrl(req) {
  if (process.env.PUBLIC_APP_URL) return process.env.PUBLIC_APP_URL;
  const fwd = String(req.get("x-forwarded-proto") || "").split(",")[0].trim();
  const proto = fwd === "https" || fwd === "http" ? fwd : req.protocol;
  return `${proto}://${req.get("host")}`;
}

module.exports = { requestEmailChange, confirmEmailChange, publicBaseUrl, EmailChangeError, LINK_EXPIRY_MINUTES };
