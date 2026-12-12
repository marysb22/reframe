// Shared checks for profile fields -- My Profile (routes/profile.js), the
// Admin account forms (routes/admin.js) and the Master Trainer's training
// edits (routes/Mastertrainer.js) all use these, so a value is judged the
// same way wherever it is saved.
//
// Every limit below matches the real column it is stored in
// (database/reframe_mhs_schema.CURRENT.sql): VARCHAR(255) names/emails/
// specialization/degree/institution, VARCHAR(50) phones, TEXT bio/address.
// A value over the column size used to reach MariaDB and come back as a
// bare 500 ("Data too long"); it is now a clear 400 before any write.

const LIMITS = {
  fullName: 255,
  email: 254, // RFC 5321 path limit, inside the VARCHAR(255) column
  phone: 50,
  specialization: 255,
  bio: 2000,
  address: 1000,
  highestDegree: 255,
  institution: 255,
  emergencyName: 255,
  relationship: 100,
  medicalConditions: 2000,
};

const EMAIL_RE = /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/;
// Digits with the usual separators, an optional leading "+". 6-15 digits
// (E.164 caps a full international number at 15).
const PHONE_CHARS_RE = /^\+?[0-9\s().\-/]+$/;

/** Trimmed, lower-cased email, or null when empty. Email columns use a
 *  case-insensitive collation, so lower-casing only makes storage tidy --
 *  comparisons are already case-insensitive in SQL. */
function normalizeEmail(value) {
  if (value === undefined || value === null) return null;
  const v = String(value).trim().toLowerCase();
  return v || null;
}

function isValidEmail(value) {
  const v = normalizeEmail(value);
  return !!v && v.length <= LIMITS.email && EMAIL_RE.test(v);
}

/** Trimmed phone with Arabic-Indic (٠-٩) and Persian (۰-۹) digits turned
 *  into 0-9, so a number typed on an Arabic keyboard is accepted and
 *  stored in one form. null when empty. */
function normalizePhone(value) {
  if (value === undefined || value === null) return null;
  const v = String(value)
    .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[\u06F0-\u06F9]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .trim();
  return v || null;
}

/** Empty is allowed (phone is optional); otherwise digits + separators,
 *  6-15 digits in total. */
function isValidPhone(value) {
  if (value === undefined || value === null) return true;
  const v = normalizePhone(value) || "";
  if (!v) return true;
  if (v.length > LIMITS.phone || !PHONE_CHARS_RE.test(v)) return false;
  const digits = v.replace(/\D/g, "").length;
  return digits >= 6 && digits <= 15;
}

/** A real calendar day in YYYY-MM-DD form -- "2026-02-31" is rejected
 *  (the old regex-only check let it through to MariaDB). */
function isRealDate(value) {
  const v = String(value == null ? "" : value).trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (y < 1900 || y > 2200) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

/** Whole years, 1-10 -- the same rule My Profile always used. */
function isValidDurationYears(value) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= 10;
}

/**
 * First length problem among [label, value, max] triples, or null.
 * Undefined/null values are skipped (the field wasn't sent).
 */
function firstTooLong(checks) {
  for (const [label, value, max] of checks) {
    if (value === undefined || value === null) continue;
    if (String(value).trim().length > max) return `${label} must be ${max} characters or fewer`;
  }
  return null;
}

/**
 * Which account, in ANY role table, already uses this email -- or null.
 * Every role table has its own UNIQUE email column, but nothing stopped the
 * same address existing once per table (a ToT and a trainee sharing one),
 * which left Forgot Password resolving the address to an arbitrary one of
 * them. `exceptIds` are the caller's own account ids (a Master Trainer's
 * main account; their Group accounts keep email NULL so never match).
 */
async function findEmailOwner(db, email, exceptIds = []) {
  const v = normalizeEmail(email);
  if (!v) return null;
  const except = (Array.isArray(exceptIds) ? exceptIds : [exceptIds]).map(Number).filter(Boolean);
  const notIn = except.length ? ` AND id NOT IN (${except.map(() => "?").join(",")})` : "";
  const { rows } = await db.query(
    `SELECT id, 'admin' AS role FROM admin_users WHERE email = ?${notIn}
     UNION ALL SELECT id, 'supervisor' FROM supervisors WHERE email = ?${notIn}
     UNION ALL SELECT id, 'trainee' FROM students WHERE email = ?${notIn}
     UNION ALL SELECT id, 'designer' FROM designers WHERE email = ?${notIn}
     LIMIT 1`,
    [v, ...except, v, ...except, v, ...except, v, ...except]
  );
  return rows[0] || null;
}

const EMAIL_IN_USE = "That email is already used by another account";

module.exports = {
  LIMITS,
  EMAIL_IN_USE,
  normalizeEmail,
  isValidEmail,
  normalizePhone,
  isValidPhone,
  isRealDate,
  isValidDurationYears,
  firstTooLong,
  findEmailOwner,
};
