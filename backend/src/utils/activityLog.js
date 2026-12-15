// "Your activity" (Settings, every role): the person's own audit trail as
// plain sentences -- sign-ins with the device they used, security changes,
// and the work they did -- newest first, one page at a time.
//
// Only safe facts leave the server: what happened, when, and the name of
// the thing it happened to (a trainee, an assignment title...). Stored
// old/new values are never sent; the one exception is the browser of a
// sign-in, recorded for exactly this page.
const { TRAINEE_ACTIVITY_ENTITY_TYPES } = require("./recordsQuery");

const SIGN_IN_ACTIONS = ["login", "switched_group"];
const SECURITY_ACTIONS = [
  "password_changed", "password_reset_requested", "password_reset_completed",
  "email_change_requested", "email_changed",
];

// action -> [sentence, icon (Font Awesome), area]
const LABELS = {
  login: ["Signed in", "fa-right-to-bracket", "signin"],
  switched_group: ["Switched to another Group", "fa-shuffle", "signin"],
  password_changed: ["Changed your password", "fa-key", "security"],
  password_reset_requested: ["Asked for a password reset link", "fa-key", "security"],
  password_reset_completed: ["Reset your password", "fa-key", "security"],
  email_change_requested: ["Asked to change your email address", "fa-envelope", "security"],
  email_changed: ["Changed your email address", "fa-envelope", "security"],
  password_reset_by_admin: ["Reset a user's password", "fa-key", "people"],
  admin_permissions_updated: ["Changed admin permissions", "fa-user-shield", "people"],

  account_created: ["Created an account", "fa-user-plus", "people"],
  account_updated: ["Updated an account", "fa-user-pen", "people"],
  account_suspended: ["Suspended an account", "fa-user-lock", "people"],
  account_activated: ["Reactivated an account", "fa-user-check", "people"],
  account_deleted: ["Deleted an account", "fa-user-xmark", "people"],
  account_permanently_deleted: ["Permanently deleted an account", "fa-user-xmark", "people"],
  profile_updated: ["Updated a profile", "fa-id-card", "people"],
  training_info_updated: ["Updated training information", "fa-id-card", "people"],
  health_info_updated: ["Updated health information", "fa-notes-medical", "people"],
  trainee_status_updated: ["Changed a trainee's status", "fa-user-gear", "people"],
  trainee_tots_reassigned: ["Changed a trainee's ToTs", "fa-people-arrows", "people"],
  milestone_marked_completed: ["Marked a milestone as completed", "fa-flag-checkered", "training"],

  "assignment added": ["Added an assignment", "fa-list-check", "assignments"],
  "assignment created": ["Created an assignment", "fa-list-check", "assignments"],
  "assignment edited": ["Edited an assignment", "fa-list-check", "assignments"],
  "assignment updated": ["Edited an assignment", "fa-list-check", "assignments"],
  "assignment deleted": ["Deleted an assignment", "fa-list-check", "assignments"],
  "assignment graded": ["Graded an assignment", "fa-clipboard-check", "assignments"],
  "assignment returned for editing": ["Returned an assignment for changes", "fa-rotate-left", "assignments"],
  assignment_submitted: ["Submitted an assignment", "fa-paper-plane", "assignments"],

  "book added": ["Added a book to the Library", "fa-book", "library"],
  "book edited": ["Edited a Library book", "fa-book", "library"],
  "book deleted": ["Removed a book from the Library", "fa-book", "library"],
  "material added": ["Added learning material", "fa-book-open", "library"],
  "material deleted": ["Removed learning material", "fa-book-open", "library"],
  "team space item updated": ["Updated a Trainer Space item", "fa-folder-open", "library"],
  "library download requested": ["Asked to download a Library item", "fa-download", "library"],
  "library download approved": ["Approved a download request", "fa-download", "library"],
  "library download rejected": ["Declined a download request", "fa-download", "library"],
  document_approved: ["Approved a document", "fa-file-circle-check", "library"],
  document_deleted: ["Deleted a document", "fa-file-circle-xmark", "library"],
  document_details_updated: ["Edited a document's title or description", "fa-file-pen", "library"],

  "meeting scheduled": ["Scheduled a meeting", "fa-video", "meetings"],
  "meeting updated": ["Changed a meeting", "fa-video", "meetings"],
  "meeting deleted": ["Deleted a meeting", "fa-video", "meetings"],

  "training session added": ["Logged a training activity", "fa-chalkboard-user", "training"],
  "training session updated": ["Edited a training activity", "fa-chalkboard-user", "training"],
  "training session deleted": ["Deleted a training activity", "fa-chalkboard-user", "training"],
  "supervision session added": ["Logged a supervision session", "fa-user-group", "training"],
  "hour session added": ["Logged hours", "fa-clock", "training"],
  "note added": ["Added a note", "fa-note-sticky", "training"],
  session_attendance_recorded: ["Recorded attendance", "fa-clipboard-user", "training"],
  tot_session_attendance_recorded: ["Recorded ToT attendance", "fa-clipboard-user", "training"],
  tot_training_session_added: ["Added a ToT training session", "fa-chalkboard", "training"],
  tot_training_session_updated: ["Edited a ToT training session", "fa-chalkboard", "training"],
  tot_training_session_deleted: ["Deleted a ToT training session", "fa-chalkboard", "training"],
  hour_adjustment_added: ["Adjusted hours", "fa-scale-balanced", "training"],
  tot_hour_adjustment_added: ["Adjusted a ToT's hours", "fa-scale-balanced", "training"],

  group_created: ["Created a Group", "fa-people-group", "groups"],
  group_updated: ["Updated a Group", "fa-people-group", "groups"],
  group_deleted: ["Deleted a Group", "fa-people-group", "groups"],
  group_cohort_set: ["Set a Group's cohort", "fa-people-group", "groups"],
  master_trainer_group_added: ["Added a Master Trainer to a Group", "fa-people-group", "groups"],
  guest_trainer_created: ["Added a guest trainer", "fa-user-tie", "groups"],
  guest_trainer_updated: ["Updated a guest trainer", "fa-user-tie", "groups"],
  guest_trainer_associated: ["Linked a guest trainer to a Group", "fa-user-tie", "groups"],
  guest_trainer_removed: ["Removed a guest trainer from a Group", "fa-user-tie", "groups"],
  external_trainer_created: ["Added an external trainer", "fa-user-tie", "groups"],
  external_trainer_updated: ["Updated an external trainer", "fa-user-tie", "groups"],
  trainer_title_created: ["Created a trainer title", "fa-tag", "groups"],
  trainer_title_updated: ["Updated a trainer title", "fa-tag", "groups"],

  payment_recorded: ["Recorded a payment", "fa-receipt", "payments"],
  payment_year_status_changed: ["Changed a payment year's status", "fa-receipt", "payments"],
  smtp_test_requested: ["Sent a test email", "fa-paper-plane", "system"],
};

/** "assignment_batches" / "book added" -> "Book added" for actions not listed above. */
function fallbackLabel(action) {
  const s = String(action || "Activity").replace(/[_.]+/g, " ").trim();
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function describe(row, viewerIds) {
  const hit = LABELS[row.action];
  let [text, icon, area] = hit || [fallbackLabel(row.action), "fa-circle-dot", "other"];
  // Your own profile, said as such.
  if (row.action === "profile_updated" && row.subject_is_self) text = "Updated your profile";
  if (row.action === "account_updated" && viewerIds.includes(Number(row.entity_id)) && row.entity_type === "user_credentials") text = "Updated your account";
  const kind = SIGN_IN_ACTIONS.includes(row.action) ? "signin" : SECURITY_ACTIONS.includes(row.action) ? "security" : "change";
  return { text, icon, area, kind };
}

/**
 * The browser and device of a sign-in from its User-Agent -- a short,
 * readable name, never the raw string. Order matters: Edge and Opera also
 * say "Chrome", and every iOS browser says "Safari".
 */
function deviceOf(ua) {
  if (!ua) return null;
  const s = String(ua);
  const browser =
    /Edg(e|A|iOS)?\//.test(s) ? "Edge"
    : /OPR\/|Opera/.test(s) ? "Opera"
    : /SamsungBrowser\//.test(s) ? "Samsung Internet"
    : /CriOS\//.test(s) ? "Chrome"
    : /FxiOS\//.test(s) ? "Firefox"
    : /Firefox\//.test(s) ? "Firefox"
    : /Chrome\//.test(s) ? "Chrome"
    : /Safari\//.test(s) && /Version\//.test(s) ? "Safari"
    : null;
  const os =
    /iPad/.test(s) ? "iPad"
    : /iPhone|iPod/.test(s) ? "iPhone"
    : /Android/.test(s) ? "Android"
    : /CrOS/.test(s) ? "ChromeOS"
    : /Windows/.test(s) ? "Windows"
    : /Macintosh|Mac OS X/.test(s) ? "Mac"
    : /Linux/.test(s) ? "Linux"
    : null;
  const type = /iPad|Tablet/.test(s) || (/Android/.test(s) && !/Mobile/.test(s)) ? "tablet"
    : /Mobi|iPhone|iPod|Android/.test(s) ? "mobile" : "desktop";
  if (!browser && !os) return { name: "Unknown browser", type };
  return { name: browser && os ? `${browser} on ${os}` : browser || os, type };
}

/** All accounts of the person behind `userId`: a Master Trainer's extra
 *  Group accounts (migration 044) are the same person. */
async function personIds(db, userId) {
  const id = Number(userId);
  try {
    const { rows } = await db.query(
      `SELECT owner_id AS id FROM master_trainer_group_accounts WHERE account_id = ?
       UNION SELECT account_id FROM master_trainer_group_accounts
              WHERE owner_id = COALESCE((SELECT owner_id FROM master_trainer_group_accounts WHERE account_id = ? LIMIT 1), ?)`,
      [id, id, id]
    );
    const ids = new Set([id, ...rows.map((r) => Number(r.id))]);
    return [...ids];
  } catch (err) {
    return [id]; // table not there (before 044): a single account
  }
}

const STUDENT_ENTITY_TYPES = [...TRAINEE_ACTIVITY_ENTITY_TYPES, "students", "supervisor_students", "payment_transactions", "student_health_info", "trainee_milestone_progress"];
const PAGE = 20;
const DEVICE_DAYS = 30;

/**
 * "Your devices": each browser + device that signed in to this person's
 * account in the last DEVICE_DAYS days -- once, with its latest sign-in --
 * not one line per sign-in. The device in use now comes first, marked; it
 * is recognised by this sign-in's id in the token, or else by the browser
 * of the request itself (tokens from before sign-ins were recorded).
 */
async function recentDevices(db, { userId, sessionId = null, currentUa = "" }) {
  const ids = await personIds(db, userId);
  const { rows } = await db.query(
    `SELECT id, created_at, JSON_UNQUOTE(JSON_EXTRACT(new_values, '$.userAgent')) AS ua
       FROM audit_logs
      WHERE actor_id IN (${ids.map(() => "?").join(",")}) AND action = 'login'
        AND created_at >= NOW() - INTERVAL ${DEVICE_DAYS} DAY
      ORDER BY created_at DESC, id DESC
      LIMIT 2000`,
    ids
  );
  const byName = new Map();
  let currentName = null;
  for (const r of rows) {
    const d = deviceOf(r.ua);
    if (!d) continue; // sign-ins from before devices were recorded
    if (sessionId && Number(r.id) === Number(sessionId)) currentName = d.name;
    if (!byName.has(d.name)) byName.set(d.name, { name: d.name, type: d.type, lastAt: r.created_at });
  }
  if (!currentName) { const now = deviceOf(currentUa); if (now) currentName = now.name; }
  const list = [...byName.values()];
  if (currentName) {
    const i = list.findIndex((x) => x.name === currentName);
    const cur = i >= 0 ? list.splice(i, 1)[0] : { ...deviceOf(currentUa), lastAt: null };
    list.unshift({ ...cur, current: true });
  }
  return list.slice(0, 10);
}

/**
 * One page of the person's activity. `before` is the cursor returned with
 * the previous page ("YYYY-MM-DD HH:MM:SS|id"). Uses the (actor_id,
 * created_at) index, so it stays quick however long the history gets.
 */
async function activityPage(db, { userId, before = null, limit = PAGE }) {
  const ids = await personIds(db, userId);
  // Sign-ins are summed up per device (recentDevices), not listed one by one.
  const where = [`al.actor_id IN (${ids.map(() => "?").join(",")})`, `al.action NOT IN (${SIGN_IN_ACTIONS.map(() => "?").join(",")})`];
  const params = [...ids, ...SIGN_IN_ACTIONS];
  if (before) {
    const m = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\|(\d+)$/.exec(String(before));
    if (m) { where.push("(al.created_at < ? OR (al.created_at = ? AND al.id < ?))"); params.push(m[1], m[1], Number(m[2])); }
  }
  const n = Math.min(Math.max(Number(limit) || PAGE, 1), 100);
  const st = STUDENT_ENTITY_TYPES.map((t) => `'${t}'`).join(",");
  const { rows } = await db.query(
    `SELECT al.id, al.action, al.entity_type, al.entity_id, al.created_at,
            CASE WHEN al.action = 'switched_group' THEN sg.name ELSE COALESCE(
              st.full_name,
              CASE WHEN al.entity_type = 'user_credentials' AND al.action <> 'login' THEN COALESCE(pa.full_name, ps.full_name, pt.full_name, pd.full_name) END,
              ab.title, asg.title, lm.title, mt.title, tg.name, tts.title, doc.original_name, gt.full_name, et.full_name
            ) END AS subject
       FROM audit_logs al
       LEFT JOIN students st ON al.entity_type IN (${st}) AND st.id = al.entity_id
       LEFT JOIN admin_users pa ON al.entity_type = 'user_credentials' AND pa.id = al.entity_id
       LEFT JOIN supervisors ps ON al.entity_type = 'user_credentials' AND ps.id = al.entity_id
       LEFT JOIN students pt ON al.entity_type = 'user_credentials' AND pt.id = al.entity_id
       LEFT JOIN designers pd ON al.entity_type = 'user_credentials' AND pd.id = al.entity_id
       LEFT JOIN trainer_groups sg ON al.action = 'switched_group' AND sg.id = ps.group_id
       LEFT JOIN assignment_batches ab ON al.entity_type = 'assignment_batches' AND ab.id = al.entity_id
       LEFT JOIN assignments asg ON al.entity_type = 'assignment' AND asg.id = al.entity_id
       LEFT JOIN learning_materials lm ON al.entity_type = 'learning_materials' AND lm.id = al.entity_id
       LEFT JOIN meetings mt ON al.entity_type = 'meetings' AND mt.id = al.entity_id
       LEFT JOIN trainer_groups tg ON al.entity_type = 'trainer_groups' AND tg.id = al.entity_id
       LEFT JOIN tot_training_sessions tts ON al.entity_type = 'tot_training_sessions' AND tts.id = al.entity_id
       LEFT JOIN documents doc ON al.entity_type = 'documents' AND doc.id = al.entity_id
       LEFT JOIN guest_trainers gt ON al.entity_type = 'guest_trainers' AND gt.id = al.entity_id
       LEFT JOIN external_trainers et ON al.entity_type = 'external_trainers' AND et.id = al.entity_id
      WHERE ${where.join(" AND ")}
      ORDER BY al.created_at DESC, al.id DESC
      LIMIT ${n + 1}`,
    params
  );
  const more = rows.length > n;
  const page = rows.slice(0, n);
  const items = page.map((r) => {
    const d = describe({ ...r, subject_is_self: ids.includes(Number(r.entity_id)) }, ids);
    const item = { id: Number(r.id), at: r.created_at, kind: d.kind, area: d.area, icon: d.icon, text: d.text };
    // Your own account is "you", not a name.
    const aboutMe = ids.includes(Number(r.entity_id)) && (r.entity_type === "user_credentials" || r.action === "profile_updated");
    if (r.subject && (!aboutMe || r.action === "switched_group")) item.subject = r.subject;
    return item;
  });
  const last = page[page.length - 1];
  return { items, next: more && last ? `${String(last.created_at).slice(0, 19)}|${last.id}` : null };
}

module.exports = { activityPage, recentDevices, deviceOf, describe, personIds, LABELS, SIGN_IN_ACTIONS, SECURITY_ACTIONS };
