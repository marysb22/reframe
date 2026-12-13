const express = require("express");
const jwt = require("jsonwebtoken");
const config = require("../config");
const { pool } = require("../db");
const { requireAuth, asyncRoute } = require("../middleware/auth");
const { verifyPassword, hashPassword } = require("../utils/authUtils");
const { requestReset, checkCode, completeReset } = require("../utils/passwordReset");
const { checkLoginRateLimit, recordFailedLogin, clearLoginAttempts } = require("../utils/loginRateLimit");
const { ownerOf, isLinkedAccount, accountsOf } = require("../utils/masterAccounts");
const { confirmEmailChange, EmailChangeError } = require("../utils/emailChange");

const router = express.Router();

// Safe, generic strings only -- never surface DB/SMTP internals here (see
// server.js's global error handler for the same principle on unexpected
// failures).
const RESET_ERROR_MESSAGES = {
  invalid: "The verification code is incorrect or has expired. Only the code in the most recent email works.",
  expired: "The verification code is incorrect or has expired. Only the code in the most recent email works.",
  no_active_code: "The verification code is incorrect or has expired. Only the code in the most recent email works.",
  too_many_attempts: "Too many attempts. Please request a new verification code.",
};

// POST /api/auth/login  { memberCode, password }
// No requireAuth here -- this IS how you get authenticated.
router.post("/login", async (req, res, next) => {
  try {
    const { memberCode, password } = req.body || {};
    if (!memberCode || !password) {
      return res.status(400).json({ error: "Member ID and password are required" });
    }

    const rateCheck = checkLoginRateLimit(req.ip, memberCode);
    if (rateCheck.blocked) {
      res.set("Retry-After", String(rateCheck.retryAfterSeconds));
      return res.status(429).json({ error: "Too many attempts. Please try again later." });
    }

    // LEFT JOIN supervisors so a role='supervisor' login also gets back
    // supervisor_type ('primary' = Master Trainer, 'in_training' = ToT) --
    // the frontend needs this to send the two supervisor sub-roles to
    // their own dashboards (masterDashborad.html vs Totdashboard.html)
    // instead of lumping them together. NULL for every other role.
    const { rows } = await pool.query(
      `SELECT uc.id, uc.member_code, uc.password_hash, uc.role, uc.status, uc.must_change_password,
              sup.supervisor_type
         FROM user_credentials uc
         LEFT JOIN supervisors sup ON sup.id = uc.id
        WHERE uc.member_code = ?`,
      [String(memberCode).trim().toUpperCase()]
    );
    const user = rows[0];

    // Deliberately identical error for "no such ID" and "wrong password" --
    // distinguishing them lets an attacker enumerate valid member codes.
    if (!user || !(await verifyPassword(password, user.password_hash))) {
      recordFailedLogin(req.ip, memberCode);
      return res.status(401).json({ error: "Invalid ID or password" });
    }
    if (user.status !== "active") {
      return res.status(403).json({ error: "This account has been suspended. Contact your administrator." });
    }
    // A Master Trainer's extra Group account (migration 044) is never signed
    // into directly -- only switched into from their main account. Its
    // password is random and never shown; this is the second lock.
    if (await isLinkedAccount(pool, user.id)) {
      recordFailedLogin(req.ip, memberCode);
      return res.status(401).json({ error: "Invalid ID or password" });
    }
    clearLoginAttempts(req.ip, memberCode);

    await pool.query("UPDATE user_credentials SET last_login_at = NOW() WHERE id = ?", [user.id]);
    // The browser is kept for the person's own "Your activity" page in
    // Settings (which device signed in, and when). The sign-in row's id
    // travels in the token as "sid" so that page can mark "This device".
    const signIn = await pool.query(
      "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, new_values) VALUES (?, 'login', 'user_credentials', ?, ?)",
      [user.id, user.id, JSON.stringify({ userAgent: String(req.get("user-agent") || "").slice(0, 400) })]
    );

    const token = jwt.sign({ id: user.id, role: user.role, sid: signIn.insertId }, config.jwtSecret, {
      expiresIn: config.jwtExpiresIn,
    });

    res.json({
      token,
      user: {
        id: user.id,
        memberCode: user.member_code,
        role: user.role,
        mustChangePassword: user.must_change_password,
        supervisorType: user.supervisor_type,
      },
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/auth/change-password  { currentPassword, newPassword }
// Any authenticated role. Clears must_change_password, so this is also
// how a first-login forced reset gets satisfied.
router.post(
  "/change-password",
  requireAuth,
  asyncRoute(async (req, res, db) => {
    const { currentPassword, newPassword } = req.body || {};

    if (!newPassword || String(newPassword).length < 8) {
      return res.status(400).json({ error: "New password must be at least 8 characters" });
    }

    // From one of a Master Trainer's Group accounts (migration 044) this
    // changes the password they actually sign in with: their main account's.
    const accountId = await ownerOf(db, req.user.id);
    const { rows } = await db.query("SELECT password_hash FROM user_credentials WHERE id = ?", [accountId]);
    const valid = await verifyPassword(currentPassword || "", rows[0].password_hash);
    if (!valid) {
      return res.status(401).json({ error: "Current password is incorrect" });
    }

    const newHash = await hashPassword(newPassword);
    await db.query(
      "UPDATE user_credentials SET password_hash = ?, must_change_password = FALSE, updated_at = NOW() WHERE id = ?",
      [newHash, accountId]
    );
    await db.query(
      "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id) VALUES (?, 'password_changed', 'user_credentials', ?)",
      [req.user.id, accountId]
    );

    res.json({ success: true });
  })
);

// ---- One Master Trainer, several Groups (migration 044) ------------------

/** The Groups the signed-in person leads as Master Trainer, one entry per
 *  account, with that account's unread notifications. */
async function myGroupAccounts(db, userId) {
  const { rows: me } = await db.query("SELECT supervisor_type FROM supervisors WHERE id = ?", [userId]);
  if (!me.length || me[0].supervisor_type !== "primary") return [];
  const accounts = (await accountsOf(db, userId)).filter((a) => a.groupId != null && a.status === "active");
  if (!accounts.length) return [];
  const { rows: unread } = await db.query(
    `SELECT recipient_id, COUNT(*) AS n FROM notifications
      WHERE is_read = 0 AND recipient_id IN (${accounts.map(() => "?").join(",")})
      GROUP BY recipient_id`,
    accounts.map((a) => a.accountId)
  );
  const unreadBy = new Map(unread.map((r) => [Number(r.recipient_id), Number(r.n)]));
  return accounts.map((a) => ({
    accountId: a.accountId,
    groupId: a.groupId,
    groupName: a.groupName,
    current: a.accountId === Number(userId),
    unreadNotifications: unreadBy.get(a.accountId) || 0,
  }));
}

// GET /api/auth/my-groups -- [] for anyone who isn't a Master Trainer.
router.get(
  "/my-groups",
  requireAuth,
  asyncRoute(async (req, res, db) => {
    res.json({ groups: await myGroupAccounts(db, req.user.id) });
  })
);

// POST /api/auth/switch-group { accountId } -- a new session token for
// another of the SAME person's Master Trainer Group accounts. Only an
// account of this person, active, and in a Group. Same lifetime as login.
router.post(
  "/switch-group",
  requireAuth,
  asyncRoute(async (req, res, db) => {
    const accountId = Number((req.body || {}).accountId);
    if (!Number.isInteger(accountId) || accountId <= 0) return res.status(400).json({ error: "Choose a Group" });
    const groups = await myGroupAccounts(db, req.user.id);
    const target = groups.find((g) => g.accountId === accountId);
    if (!target) return res.status(403).json({ error: "You are not the Master Trainer of this Group" });

    const ownerId = await ownerOf(db, req.user.id);
    const { rows } = await db.query(
      `SELECT uc.id, uc.role, uc.status, sup.supervisor_type, o.member_code AS owner_code, o.must_change_password AS owner_must_change
         FROM user_credentials uc
         JOIN supervisors sup ON sup.id = uc.id
         JOIN user_credentials o ON o.id = ?
        WHERE uc.id = ?`,
      [ownerId, accountId]
    );
    const acc = rows[0];
    if (!acc || acc.status !== "active" || acc.supervisor_type !== "primary") {
      return res.status(403).json({ error: "This Group account is not available" });
    }
    await db.query(
      "INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, new_values) VALUES (?, 'switched_group', 'user_credentials', ?, ?)",
      [req.user.id, accountId, JSON.stringify({ groupId: target.groupId })]
    );
    // Same sign-in, another Group: it keeps its "This device" marker.
    const token = jwt.sign({ id: acc.id, role: acc.role, ...(req.user.sessionId ? { sid: req.user.sessionId } : {}) }, config.jwtSecret, { expiresIn: config.jwtExpiresIn });
    res.json({
      token,
      user: {
        id: acc.id,
        // The member code they know and sign in with -- not the internal one
        // of the Group account.
        memberCode: acc.owner_code,
        role: acc.role,
        mustChangePassword: acc.owner_must_change,
        supervisorType: acc.supervisor_type,
      },
      group: { id: target.groupId, name: target.groupName },
    });
  })
);

// POST /api/auth/forgot-password  { identifier }
// identifier is a Member ID or email address. Always resolves with the same
// generic response regardless of whether the identifier matched a real
// account -- see passwordReset.js's requestReset for why.
router.post(
  "/forgot-password",
  asyncRoute(async (req, res, db) => {
    const { identifier } = req.body || {};
    if (!identifier || !String(identifier).trim()) {
      return res.status(400).json({ error: "Enter your email address or Member ID" });
    }
    const { message, status, error } = await requestReset(db, { identifier, ip: req.ip });
    if (error) return res.status(status || 400).json({ error });
    res.json({ message });
  })
);

// POST /api/auth/confirm-email-change  { token }
// Step 2 of changing your email: the link emailed to the NEW address by
// POST /api/profile/email-change opens confirm-email.html, which posts the
// token here. No session needed -- holding the link proves the person owns
// the new mailbox, and the current password was already checked in step 1.
// See utils/emailChange.js for why each link works once.
router.post(
  "/confirm-email-change",
  asyncRoute(async (req, res, db) => {
    try {
      res.json(await confirmEmailChange(db, { token: (req.body || {}).token }));
    } catch (err) {
      if (err instanceof EmailChangeError) return res.status(err.status).json({ error: err.message, code: err.code });
      throw err;
    }
  })
);

// POST /api/auth/verify-reset-code  { identifier, code }
router.post(
  "/verify-reset-code",
  asyncRoute(async (req, res, db) => {
    const { identifier, code } = req.body || {};
    if (!identifier || !code) {
      return res.status(400).json({ error: "The verification code is incorrect or has expired." });
    }
    const { result } = await checkCode(db, { identifier, code });
    if (result !== "valid") {
      return res.status(400).json({ error: RESET_ERROR_MESSAGES[result] || RESET_ERROR_MESSAGES.invalid });
    }
    res.json({ valid: true });
  })
);

// POST /api/auth/reset-password  { identifier, code, newPassword }
router.post(
  "/reset-password",
  asyncRoute(async (req, res, db) => {
    const { identifier, code, newPassword } = req.body || {};
    if (!identifier || !code) {
      return res.status(400).json({ error: "The verification code is incorrect or has expired." });
    }
    if (!newPassword || String(newPassword).length < 8) {
      return res.status(400).json({ error: "Please meet all password requirements." });
    }
    const { result } = await completeReset(db, { identifier, code, newPassword: String(newPassword) });
    if (result !== "valid") {
      return res.status(400).json({ error: RESET_ERROR_MESSAGES[result] || RESET_ERROR_MESSAGES.invalid });
    }
    res.json({ success: true });
  })
);

module.exports = router;
