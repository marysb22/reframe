/**
 * All of these expect the *joined* row shape produced by the queries in
 * routes/admin.js (user_credentials LEFT JOIN supervisors LEFT JOIN
 * students LEFT JOIN cohorts), not a raw single-table row -- see the
 * SELECT list in admin.js's `USER_SELECT` constant for the exact columns
 * these read.
 */

const { TRAINING_DURATION_YEARS, calculateTrainingProgress } = require("./trainingTimeline");
const { creditRowsSql } = require("./contributions");

/** Event forms send either a real array or newline-separated bullet text -- normalize to an array either way. Shared by admin.js and designer.js, both of which manage the `events` table. */
function toArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === "string") {
    return value.split("\n").map((s) => s.trim()).filter(Boolean);
  }
  return [];
}

// USER_SELECT's `supervisors` column is a JSON_ARRAYAGG(JSON_OBJECT(...))
// result. On real MySQL that comes back already parsed into a JS array;
// on MariaDB (what production runs) the JSON type is really just LONGTEXT,
// so mysql2 hands it back as a raw JSON string that still needs parsing.
// Handles both, and sorts alphabetically here since neither engine
// supports an inline ORDER BY on JSON_ARRAYAGG.
function parseSupervisorsField(value) {
  let arr = value;
  if (typeof arr === "string") {
    try {
      arr = JSON.parse(arr);
    } catch {
      arr = [];
    }
  }
  if (!Array.isArray(arr)) arr = [];
  return [...arr].sort((a, b) => String(a.full_name || "").localeCompare(String(b.full_name || "")));
}

/** Same MariaDB/MySQL-tolerant JSON parse, for a list sorted by groupName. */
function parseJsonList(value) {
  let arr = value;
  if (typeof arr === "string") {
    try {
      arr = JSON.parse(arr);
    } catch {
      arr = [];
    }
  }
  if (!Array.isArray(arr)) return [];
  return [...arr].sort((a, b) => String(a.groupName || "").localeCompare(String(b.groupName || "")));
}

function toPublicUser(row) {
  // currentYear: the same computed training-program year toProfileResponse()
  // calls `trainingYear` (Start Date + "today", via trainingTimeline.js) --
  // this list endpoint (GET /admin/users) never exposed either cohort or a
  // year at all before, so the Admin Dashboard's own Trainees table always
  // showed "--" for both regardless of real data, same root cause as
  // toStudentSummary's identical fix (a dead students.current_year column
  // was never the actual gap here -- this function just never read any
  // year-shaped field). `row.training_start_date` undefined (a query that
  // didn't select it) falls back to trainingYear: null, same as before.
  const progress =
    row.training_start_date === undefined
      ? { trainingYear: null }
      : calculateTrainingProgress(
          row.training_start_date,
          row.training_today,
          row.training_duration_years || TRAINING_DURATION_YEARS
        );
  return {
    id: row.id,
    memberCode: row.member_code,
    role: row.role,
    status: row.status,
    full_name: row.full_name, // NOTE: snake_case deliberately -- the Admin
    // Dashboard reads u.full_name, u.created_at, u.must_change_password
    // directly (confirmed by grepping dashboard.html), same mixed
    // convention as toStudentSummary's full_name field. Sending fullName
    // here produced a blank Name column; sending createdAt/
    // mustChangePassword camelCase produced "Invalid Date" everywhere
    // and a broken "First login pending" indicator.
    email: row.email,
    must_change_password: row.must_change_password,
    created_at: row.created_at,
    supervisors: parseSupervisorsField(row.supervisors), // [] for supervisors/admins, real list for trainees
    supervisorType: row.supervisor_type, // 'primary' (Master Trainer) | 'in_training' (Trainer/ToT); null for trainees/admins
    groupId: row.group_id, // this account's own trainer_groups row (via sup.group_id or st.group_id), null if unassigned
    groupName: row.group_name,
    // CV-content fields, promoted up from toProfileResponse so the single
    // already-loaded GET /users list (not just single-record GET /users/:id)
    // carries everything the Trainers list and CVs grid need -- no extra
    // per-row fetch just to know "does this person have a bio yet?".
    // Student-only (null for a supervisor/admin row)
    highestDegree: row.highest_degree,
    institution: row.institution,
    certifications: row.certifications,
    cvFile: row.cv_file,
    cohort: row.cohort_name,
    currentYear: progress.trainingYear,
    // Supervisor-only (null for a student/admin row)
    specialization: row.specialization,
    bio: row.bio,
    // Migration 044 -- a Master Trainer leading several Groups: on one of
    // their extra Group accounts, the main account it belongs to; on the
    // main account, the further Groups they lead. Undefined when the query
    // didn't select them.
    linkedOwnerId: row.linked_owner_id == null ? null : Number(row.linked_owner_id),
    otherGroups: row.other_groups === undefined ? undefined : parseJsonList(row.other_groups),
  };
}

function toProfileResponse(row) {
  // Training Start Date -> End Date/Year/Status are all derived here, once,
  // from row.training_start_date + row.training_today (CURDATE(), selected
  // alongside the row itself -- see PROFILE_SELECT/USER_SELECT/
  // STUDENT_PROFILE_SELECT). This is the one place every profile-detail
  // view in the app computes these fields; nothing else recomputes them
  // separately. `undefined` (not null) on any query that didn't select
  // these columns, matching the same convention used elsewhere in this file.
  const trainingStartDate = row.training_start_date;
  // A Trainee's own explicit training_duration_years (set from their My
  // Profile) takes over from the 4-year constant once they have one -- a
  // Supervisor row, or a Trainee who hasn't set one yet, both leave this
  // undefined/null and fall back to TRAINING_DURATION_YEARS exactly as
  // before. Queries that never select training_duration_years at all
  // (row.training_duration_years === undefined) also fall back the same
  // way, so this is a no-op for every existing caller that hasn't been
  // updated to select the new column.
  const effectiveDurationYears = row.training_duration_years || TRAINING_DURATION_YEARS;
  const progress =
    trainingStartDate === undefined
      ? { status: undefined, trainingYear: undefined, endDate: undefined }
      : calculateTrainingProgress(trainingStartDate, row.training_today, effectiveDurationYears);

  return {
    ...toPublicUser(row),
    phone: row.phone,
    photo: row.photo,
    updatedAt: row.updated_at,
    // Student-only fields (null for a supervisor/admin row)
    gender: row.gender,
    dateOfBirth: row.date_of_birth,
    maritalStatus: row.marital_status,
    address: row.address,
    cohort: row.cohort_name,
    cohortId: row.cohort_id,
    // currentYear used to read the dead students.current_year column here
    // (nothing in the app ever wrote to it -- see toStudentSummary's own
    // identical fix) and silently overwrote the already-correct value
    // toPublicUser(row) had just set via the spread above with that same
    // always-null one. Every consumer of this response (Admin's CV panel
    // and profile KPI, PersonalProfile.html, a ToT's per-student detail
    // panel) reads `currentYear`, not `trainingYear`, so this was the one
    // remaining place still serving the broken value even after
    // toPublicUser/toStudentSummary were fixed.
    currentYear: progress.trainingYear,
    // Administrative training-lifecycle status (undefined for a
    // supervisor/admin row, whose queries never select it).
    lifecycleStatus: row.lifecycle_status,
    // Trainee/Supervisor only (undefined for admin/designer rows, whose
    // queries never select training_start_date at all).
    trainingStartDate: trainingStartDate === undefined ? undefined : trainingStartDate || null,
    trainingDurationYears: trainingStartDate ? effectiveDurationYears : trainingStartDate === undefined ? undefined : null,
    trainingEndDate: progress.endDate,
    trainingStatus: progress.status,
    trainingYear: progress.trainingYear,
  };
}

/**
 * Converts an `events` row (JSONB columns already arrive as real JS
 * arrays via node-postgres -- no JSON.parse needed, unlike the old
 * SQLite-era TEXT-storing-JSON columns) into the nested
 * { date, image, status, fee, register, english: {...}, arabic: {...} }
 * shape that both events.html (public site) and the Admin Dashboard's
 * event list already expect. The create/edit FORM still posts flat
 * field names (englishTitle, arabicTitle, ...) -- see the route handlers.
 */
function toPublicEvent(row) {
  return {
    id: row.id,
    slug: row.slug,
    date: row.event_date,
    image: row.image,
    status: row.status,
    fee: row.fee,
    register: row.register_url,
    english: {
      title: row.title_en,
      format: row.format_en,
      facilitator: row.facilitator_en,
      about: row.about_en,
      learn: row.learn_en || [],
      who: row.who_en || [],
      outcomes: row.outcomes_en || [],
      facilitatorBio: row.facilitator_bio_en,
      credits: row.credits_en,
    },
    arabic: {
      title: row.title_ar,
      format: row.format_ar,
      facilitator: row.facilitator_ar,
      about: row.about_ar,
      learn: row.learn_ar || [],
      who: row.who_ar || [],
      outcomes: row.outcomes_ar || [],
      facilitatorBio: row.facilitator_bio_ar,
      credits: row.credits_ar,
    },
  };
}

/**
 * Full single-event shape for the authenticated designer/admin editor --
 * unlike toPublicEvent, always includes every child collection (speakers/
 * agenda/sponsors/gallery) regardless of the show_* toggles, so switching a
 * section back on in the editor never loses previously-entered data. The
 * public single-event route (GET /api/events/:slug) starts from this same
 * shape and then deletes whichever child keys correspond to an OFF toggle --
 * see routes/public.js.
 */
function toEventDetail(row, children) {
  return {
    ...toPublicEvent(row),
    toggles: {
      speakers: !!row.show_speakers,
      agenda: !!row.show_agenda,
      sponsors: !!row.show_sponsors,
      gallery: !!row.show_gallery,
      registration: !!row.show_registration,
    },
    speakers: children.speakers,
    agenda: children.agenda,
    sponsors: children.sponsors,
    gallery: children.gallery,
  };
}

/**
 * `transactions` is an array of raw payment_transactions rows (amount_cents
 * as signed integers -- refunds/adjustments are negative). Computes paid/
 * remaining/status live from the ledger rather than trusting the stored
 * payments.status column, which the route handlers also keep in sync but
 * shouldn't be the source of truth for a value this cheap to recompute.
 */
function toPaymentSummary(userRow, paymentsRow, transactions) {
  const totalFeeCents = paymentsRow?.total_fee_cents || 0;
  const discountCents = paymentsRow?.discount_cents || 0;
  const paidCents = transactions.reduce((sum, t) => sum + t.amount_cents, 0);
  const netFeeCents = Math.max(totalFeeCents - discountCents, 0);
  const remainingCents = netFeeCents - paidCents;

  let status = "unpaid";
  if (paidCents > 0 && remainingCents <= 0) status = "paid";
  else if (paidCents > 0) status = "partial";

  return {
    userId: userRow.id,
    fullName: userRow.full_name,
    memberCode: userRow.member_code,
    totalFee: totalFeeCents / 100,
    discount: discountCents / 100,
    paid: paidCents / 100,
    remaining: Math.max(remainingCents, 0) / 100,
    status,
    paymentPlan: paymentsRow?.payment_plan || null,
    nextDueDate: paymentsRow?.next_due_date || null,
  };
}

function toPaymentTransaction(row) {
  return {
    id: row.id,
    amount: row.amount_cents / 100,
    transactionType: row.transaction_type,
    date: row.payment_date,
    method: row.method,
    notes: row.notes,
    addedByName: row.added_by_name,
    invoiceId: row.invoice_id,
    createdAt: row.created_at,
  };
}

function toRecord(row) {
  return {
    id: row.id,
    recordType: row.record_type,
    date: row.record_date,
    time: row.record_time,
    durationMinutes: row.duration_minutes,
    status: row.status,
    title: row.title,
    content: row.content,
    score: row.score,
    supervisorId: row.supervisor_id,
    supervisorName: row.supervisor_name,
    // Session rows only: who actually delivered it (may differ from
    // supervisorName, who logged it) -- undefined for other record types.
    providedByName: row.provided_by_name ?? undefined,
    providedByKind: row.provided_by_kind ?? undefined,
    createdAt: row.created_at,
    hourTypeCode: row.hour_type_code,
    // Session-type rows only: the linked attendance row's real status/
    // minutes, distinct from the session's own lifecycle status above.
    attendanceStatus: row.attendance_status,
    attendanceMinutesCompleted: row.attendance_minutes_completed,
    // 'note' rows only -- the record's own optional "Memo" attachment.
    attachmentFilename: row.attachment_filename,
    attachmentOriginalName: row.attachment_original_name,
  };
}

// Role label for whoever uploaded a document -- needs row.uploaded_by_role
// (a joined user_credentials.role) and, for a supervisor uploader,
// row.uploaded_by_supervisor_type to tell Master Trainer apart from ToT.
// Undefined (not a guess) when the query didn't select those columns.
function documentUploaderRole(row) {
  if (row.uploaded_by_role === undefined) return undefined;
  if (row.uploaded_by_role === "admin") return "Admin";
  if (row.uploaded_by_role === "trainee") return "Trainee";
  if (row.uploaded_by_role === "designer") return "Designer";
  if (row.uploaded_by_role === "supervisor") {
    return row.uploaded_by_supervisor_type === "primary" ? "Master Trainer" : "ToT";
  }
  return undefined;
}

// Who a document is shared with, beyond the existing isGroupShared flag --
// a named group (row.shared_group_name) or a specific supervisor
// (row.shared_supervisor_name/_type, e.g. a Trainee's "My ToT" share).
// Undefined when neither was selected -- a plain personal student_id share,
// which every existing caller already knows the recipient of from context.
function documentSharedWith(row) {
  if (row.shared_group_name) return { type: "group", name: row.shared_group_name };
  if (row.shared_supervisor_name) {
    return {
      type: "supervisor",
      name: row.shared_supervisor_name,
      role: row.shared_supervisor_type === "primary" ? "Master Trainer" : "ToT",
    };
  }
  return undefined;
}

function toDocument(row) {
  return {
    id: row.id,
    filename: row.filename,
    originalName: row.original_name,
    // Migration 054: the uploader's own Title/Description. null on older
    // documents (and before the migration); pages show the file name then.
    title: row.title || null,
    description: row.description || null,
    uploadedByName: row.uploaded_by_name,
    uploadedByRole: documentUploaderRole(row),
    sharedWith: documentSharedWith(row),
    // Same convention as toMaterial()'s isGroupShared: undefined (not just
    // false) on any query that doesn't select student_id.
    isGroupShared: row.student_id === undefined ? undefined : row.student_id === null,
    // 'pending'/'approved' -- only ever 'pending' for a Trainee's "share with
    // My Group" upload before a responsible ToT approves it; every other
    // share type/uploader is 'approved' immediately. Undefined when the
    // query didn't select it (older callers that never asked for it).
    approvalStatus: row.approval_status,
    approvedByName: row.approved_by_name || undefined,
    approvedAt: row.approved_at || undefined,
    createdAt: row.created_at,
  };
}

// Chat 2027: an unsent message (deleted_at, migration 048) is never served --
// every pre-2027 DM / MT<->ToT route goes through this one function.
const UNSENT_TEXT = "Message unsent";
function toMessage(row, viewerId) {
  const unsent = !!row.deleted_at;
  return {
    id: row.id,
    content: unsent ? UNSENT_TEXT : row.content,
    unsent,
    edited: !unsent && !!row.edited_at,
    senderName: row.sender_name,
    isMine: Number(row.sender_id) === Number(viewerId),
    isRead: row.is_read,
    createdAt: row.created_at,
  };
}

// Who a material is shared with, beyond the existing isGroupShared flag --
// a named Group (row.shared_group_name) or a specific supervisor/ToT
// (row.shared_supervisor_name/_type) -- added alongside Master Trainer
// Group/ToT sharing. Undefined when neither was selected (the existing
// trainee-facing student_id/whole-caseload case), same convention as
// documentSharedWith().
function materialSharedWith(row) {
  if (row.shared_group_name) return { type: "group", name: row.shared_group_name };
  if (row.shared_supervisor_name) {
    return {
      type: "supervisor",
      name: row.shared_supervisor_name,
      role: row.shared_supervisor_type === "primary" ? "Master Trainer" : "ToT",
    };
  }
  return undefined;
}

function toMaterial(row) {
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    materialType: row.material_type,
    filename: row.filename,
    originalName: row.original_name,
    externalUrl: row.external_url,
    supervisorName: row.supervisor_name,
    // NULL student_id means the supervisor shared it with their whole
    // caseload rather than one trainee -- see learning_materials' schema
    // comment. A trainee's own caseload/group is effectively the same set
    // of people, so the frontend can safely label this "your group".
    // (undefined, not just false, on any query that doesn't select student_id.)
    isGroupShared: row.student_id === undefined ? undefined : row.student_id === null,
    sharedWith: materialSharedWith(row),
    // 'trainees' or 'training_team' (private Trainer Space, migration 040).
    visibility: row.visibility,
    createdAt: row.created_at,
    // Best-effort link from an 'assignment'-tagged material to a real row in
    // the separate `assignments` table -- there is no actual foreign key
    // between the two features, so callers match by title (see the
    // matched_assignment_id subquery in each /materials route). Undefined
    // (not just null) on any query that doesn't select that column.
    matchedAssignmentId: row.matched_assignment_id != null ? row.matched_assignment_id : null,
  };
}

function toAnnouncement(row) {
  return {
    id: row.id,
    title: row.title,
    content: row.content,
    supervisorName: row.supervisor_name,
    createdAt: row.created_at,
  };
}

function toStudentSummary(row) {
  // currentYear here is the computed training-program year (Start Date +
  // "today", via trainingTimeline.js) -- the exact same value
  // toProfileResponse() calls `trainingYear`, and the one every other
  // trainee-facing view in the app already shows. row.current_year (the
  // raw students.current_year column) is a *different*, separate field
  // that nothing in the app ever writes to through any real UI -- no
  // create-trainee or edit-trainee form sends it, so it's permanently
  // NULL in practice. Reading that dead column here (as this function
  // used to) is why the Trainee Profiles table's "Year" showed "--" for
  // every trainee even when they had a real, populated training start
  // date -- confirmed live: switching to the computed value immediately
  // showed the correct year. Callers must select training_start_date
  // (+ optionally training_duration_years) and `CURDATE() AS training_today`
  // alongside the usual columns for this to resolve; both are undefined
  // (not null) for a query that doesn't select them, in which case this
  // silently falls back to null exactly like the dead column did before.
  const progress =
    row.training_start_date === undefined
      ? { trainingYear: null }
      : calculateTrainingProgress(
          row.training_start_date,
          row.training_today,
          row.training_duration_years || TRAINING_DURATION_YEARS
        );
  return {
    id: row.id,
    memberCode: row.member_code,
    full_name: row.full_name, // NOTE: snake_case here deliberately -- the
    // Supervisor Dashboard frontend (already built, not something to
    // change here) consistently reads `s.full_name` in this one spot
    // (student list, assign-by-ID toast, session/assignment/document
    // panels), even though every other field on this object is
    // camelCase. Sending `fullName` instead produced "undefined added
    // to your students" on assignment -- reproduced and confirmed live.
    status: row.status,
    cohort: row.cohort_name,
    currentYear: progress.trainingYear,
    photo: row.photo,
  };
}

/**
 * Computes the numbers behind the profile-completion / progress cards via
 * SQL aggregates against the normalized tables, rather than fetching every
 * row and reducing in JS like the old flexible-table version did.
 */
// Hours = attendance-derived session hours (the source of truth going
// forward) + frozen legacy training_hours/supervision_hours rows (typed
// directly before this redesign, never re-derived, never deleted) +
// trainee_hour_adjustments (the new audited manual-exception ledger). A
// session only contributes hours when it has a linked, present attendance
// row and isn't cancelled -- absent/excused/cancelled always contribute 0.
// Nothing here is cached; every read recomputes from source rows, so an
// attendance correction changes the total on the very next read.
/**
 * Computes total hours per active hour_types row for either a Trainee
 * (studentId) or a Trainer/ToT's own hours delivered (supervisorId) --
 * pass exactly one. Legacy training_hours/supervision_hours are frozen
 * (no new inserts, see supervisor.js) so they only ever contribute to
 * their original two codes, but the query itself doesn't hardcode that --
 * sessions and trainee_hour_adjustments are summed with a plain GROUP BY,
 * which is naturally generic over however many active hour_types exist.
 * Adding a new hour type never requires touching this function.
 *
 * The `sessions`-derived portion means two different things depending on
 * which id was passed, and is deliberately NOT the same query for both:
 *   - studentId: "hours THIS TRAINEE received" -- inherently one row per
 *     trainee already (their own sessions row), so summing every row's
 *     attendance-weighted duration is correct as-is, no grouping needed.
 *   - supervisorId: "hours THIS SUPERVISOR delivered" -- a Group Session
 *     occasion creates ONE sessions row PER ATTENDEE (see migration 024 /
 *     utils/groupSessions.js), so naively summing every row here would
 *     multiply a single delivered session by its trainee count (a
 *     2-hour session for 17 trainees becoming 34 "delivered" hours,
 *     rather than the 2 hours the supervisor actually spent). This counts
 *     an occasion's own duration exactly once instead, gated on at least
 *     one attendee actually being present/partial (an occasion nobody
 *     attended delivers nothing) -- standalone (non-occasion) sessions are
 *     untouched, still summed per row exactly as before.
 */
async function computeHoursByType(db, { studentId, supervisorId } = {}) {
  const idCol = studentId != null ? "student_id" : "supervisor_id";
  const id = studentId != null ? studentId : supervisorId;

  // A trainer's hours are Individual Hours(trainer, their Group): only what
  // they delivered to their OWN Group's trainees -- hours they delivered to
  // another Group (as a guest) or before being moved belong to that Group,
  // exactly as in their statement (utils/personHours.js) and Admin's view.
  // With no Group, nothing is filtered.
  let trainerGroup = null;
  if (studentId == null) {
    const { rows } = await db.query("SELECT group_id FROM supervisors WHERE id = ?", [id]);
    trainerGroup = rows.length && rows[0].group_id != null ? Number(rows[0].group_id) : null;
  }
  const inGroup = trainerGroup == null ? "" : " AND student_id IN (SELECT gs.id FROM students gs WHERE gs.group_id = ?)";
  const groupParam = trainerGroup == null ? [] : [trainerGroup];

  const derivedQuery =
    studentId != null
      ? {
          sql: `SELECT s.session_type AS code,
                       SUM(CASE WHEN a.status = 'present' THEN s.duration_minutes
                                WHEN a.status = 'partial' THEN COALESCE(a.minutes_completed, 0)
                                ELSE 0 END) / 60 AS hours
                FROM sessions s
                JOIN attendance a ON a.session_id = s.id AND a.status IN ('present', 'partial')
                WHERE s.student_id = ? AND s.status != 'cancelled'
                GROUP BY s.session_type`,
          params: [id],
        }
      : {
          // Attributed by WHO PROVIDED the hours (migration 035), not who
          // created the row -- COALESCE falls back to supervisor_id (the
          // creator) for any row with no explicit provider, which is every
          // row that existed before this migration (backfilled identically)
          // and the default for every new row where the creator didn't pick
          // someone else. This is the one place "hours I delivered" is
          // computed from, so a ToT logging a session on her Master
          // Trainer's behalf correctly stops counting toward the ToT's own
          // delivered-hours total and starts counting toward the Master
          // Trainer's.
          // Since migration 040 a day can have several trainers: the
          // shared credit rows (utils/contributions.js) give each trainer
          // only their own minutes, and fall back to the single legacy
          // provider for a day/session with no contributions -- same totals
          // as before for every existing record.
          ...(() => {
            const credits = trainerGroup == null
              ? creditRowsSql({ internalProviderId: true }, { internalProviderId: id })
              : creditRowsSql({ internalProviderId: true, studentGroup: true }, { internalProviderId: id, studentGroup: trainerGroup });
            return { sql: `SELECT code, SUM(hours) AS hours FROM (${credits.sql}) combined GROUP BY code`, params: credits.params };
          })(),
        };

  const [legacyRes, derivedRes, adjRes, typesRes] = await Promise.all([
    db.query(
      `SELECT 'training' AS code, COALESCE(SUM(hours), 0) AS hours FROM training_hours WHERE ${idCol} = ?${inGroup}
       UNION ALL
       SELECT 'supervision' AS code, COALESCE(SUM(hours), 0) AS hours FROM supervision_hours WHERE ${idCol} = ?${inGroup}`,
      [id, ...groupParam, id, ...groupParam]
    ),
    db.query(derivedQuery.sql, derivedQuery.params),
    studentId != null
      ? db.query(`SELECT hour_type AS code, SUM(hours) AS hours FROM trainee_hour_adjustments WHERE student_id = ? GROUP BY hour_type`, [id])
      : // A trainer's own manual hour adjustments count as their hours, as in
        // their statement and the Master Trainer's TOTs list.
        db.query(`SELECT hour_type AS code, SUM(hours) AS hours FROM trainee_hour_adjustments WHERE added_by = ?${inGroup} GROUP BY hour_type`, [id, ...groupParam]),
    db.query("SELECT code, label, is_primary FROM hour_types WHERE is_active = 1 ORDER BY sort_order"),
  ]);

  const totals = new Map();
  const add = (code, hours) => {
    if (!code) return;
    totals.set(code, (totals.get(code) || 0) + Number(hours));
  };
  legacyRes.rows.forEach((r) => add(r.code, r.hours));
  derivedRes.rows.forEach((r) => add(r.code, r.hours));
  adjRes.rows.forEach((r) => add(r.code, r.hours));

  // Explicit product decision: "Training Hours" (the 'training' code) is the
  // one headline number shown everywhere (ToT activities summary, the top
  // KPI strip, a Trainee's own dashboard), and must reflect ALL hours
  // logged under ANY hour type -- Supervision, Application, a future
  // custom type like "Group Session", all of it -- not just hours whose
  // session_type literally equals 'training'. A session logged under a
  // newly-added type was otherwise invisible from this number entirely.
  // Every other type's own entry below is untouched (still its own
  // category total) for whatever reports break hours down by type --
  // only the 'training' entry's total is widened to the grand total.
  const grandTotal = [...totals.values()].reduce((sum, h) => sum + h, 0);

  return typesRes.rows.map((t) => ({
    code: t.code,
    label: t.label,
    isPrimary: !!t.is_primary,
    hours: t.code === "training" ? grandTotal : totals.get(t.code) || 0,
  }));
}

async function computeProgressSummary(db, studentId) {
  // MySQL has no FILTER (WHERE ...) clause (Postgres-only) -- every
  // COUNT(*) FILTER (WHERE cond) below becomes COUNT(CASE WHEN cond THEN 1 END),
  // which only counts rows where cond is true, same result.
  const [hoursByType, attendanceRes, sessionsRes, assignmentsRes, evalRes] = await Promise.all([
    computeHoursByType(db, { studentId }),
    db.query(
      // A partially-attended session still counts as "attended" for the
      // rate -- they did show up, just not for the full duration (that
      // nuance shows up in the hours total instead, via computeHoursByType).
      `SELECT
         COUNT(CASE WHEN status IN ('present', 'partial') THEN 1 END) AS present,
         COUNT(*) AS total
       FROM attendance WHERE student_id = ?`,
      [studentId]
    ),
    db.query(
      // A multi-day Session gives this trainee one `sessions` row PER DAY
      // they're part of (each day is its own session_occasions row, fanned
      // out per attendee -- see migration 024/030), so counting raw
      // `sessions` rows here counted every day of a 5-day Session as 5
      // separate "Training activities" instead of 1 -- the same
      // occasion/series distinction the ToT Dashboard's own
      // "activities conducted" count already had to make (see
      // supervisor.js's training-delivered route). Standalone sessions
      // (occasion_id IS NULL) count one-for-one; a single-day occasion
      // counts once via DISTINCT occasion_id; a multi-day series' several
      // days all collapse into one DISTINCT series_id.
      `SELECT
         (
           (SELECT COUNT(*) FROM sessions s WHERE s.student_id = ? AND s.session_type = 'training' AND s.occasion_id IS NULL) +
           (SELECT COUNT(DISTINCT s.occasion_id) FROM sessions s JOIN session_occasions so ON so.id = s.occasion_id
              WHERE s.student_id = ? AND s.session_type = 'training' AND so.series_id IS NULL) +
           (SELECT COUNT(DISTINCT so.series_id) FROM sessions s JOIN session_occasions so ON so.id = s.occasion_id
              WHERE s.student_id = ? AND s.session_type = 'training' AND so.series_id IS NOT NULL)
         ) AS training_sessions,
         (
           (SELECT COUNT(*) FROM sessions s WHERE s.student_id = ? AND s.session_type = 'supervision' AND s.occasion_id IS NULL) +
           (SELECT COUNT(DISTINCT s.occasion_id) FROM sessions s JOIN session_occasions so ON so.id = s.occasion_id
              WHERE s.student_id = ? AND s.session_type = 'supervision' AND so.series_id IS NULL) +
           (SELECT COUNT(DISTINCT so.series_id) FROM sessions s JOIN session_occasions so ON so.id = s.occasion_id
              WHERE s.student_id = ? AND s.session_type = 'supervision' AND so.series_id IS NOT NULL)
         ) AS supervision_sessions`,
      [studentId, studentId, studentId, studentId, studentId, studentId]
    ),
    db.query(
      `SELECT COUNT(*) AS total, COUNT(CASE WHEN status = 'completed' THEN 1 END) AS completed
       FROM assignments WHERE student_id = ?`,
      [studentId]
    ),
    db.query(`SELECT AVG(score) AS avg_score FROM evaluations WHERE student_id = ? AND score IS NOT NULL`, [
      studentId,
    ]),
  ]);

  const attendance = attendanceRes.rows[0];
  const sessions = sessionsRes.rows[0];
  const assignments = assignmentsRes.rows[0];
  const avgScore = evalRes.rows[0].avg_score;

  const trainingHours = hoursByType.find((h) => h.code === "training")?.hours || 0;
  const supervisionHours = hoursByType.find((h) => h.code === "supervision")?.hours || 0;

  // trainingHours (the 'training' entry) is itself the grand total across
  // every hour type now (see computeHoursByType) -- it already includes
  // supervisionHours, so adding it again here would double-count it.
  return {
    clinicalHours: trainingHours,
    trainingHours,
    supervisionHours,
    hoursByType,
    primaryHourType: hoursByType.find((h) => h.isPrimary) || null,
    attendanceRate: Number(attendance.total) > 0 ? Math.round((Number(attendance.present) / Number(attendance.total)) * 100) : null,
    trainingSessions: Number(sessions.training_sessions),
    supervisionSessions: Number(sessions.supervision_sessions),
    assignmentsTotal: Number(assignments.total),
    assignmentsCompleted: Number(assignments.completed),
    averageEvaluationScore: avgScore != null ? Math.round(Number(avgScore) * 10) / 10 : null,
  };
}

// "Training progress %" has no single stored source -- it's milestone
// completion when milestones are configured, and assignment completion
// otherwise. `basis` tells the caller (and the UI) which one produced
// `value`, so a fallback percentage never gets presented as if it were
// the real milestone-based figure. Returns { value: null, basis: null }
// only when NEITHER source has any denominator to work with at all.
function computeTrainingProgress({ milestonesCompleted, milestonesTotal, assignmentsCompleted, assignmentsTotal }) {
  if (Number(milestonesTotal) > 0) {
    return {
      value: Math.round((Number(milestonesCompleted) / Number(milestonesTotal)) * 1000) / 10,
      basis: "milestones",
    };
  }
  if (Number(assignmentsTotal) > 0) {
    return {
      value: Math.round((Number(assignmentsCompleted) / Number(assignmentsTotal)) * 1000) / 10,
      basis: "assignments",
    };
  }
  return { value: null, basis: null };
}

module.exports = {
  toArray,
  toPublicUser,
  toProfileResponse,
  toPublicEvent,
  toEventDetail,
  toPaymentSummary,
  toPaymentTransaction,
  toRecord,
  toDocument,
  toMessage,
  toMaterial,
  toAnnouncement,
  toStudentSummary,
  computeProgressSummary,
  computeTrainingProgress,
  computeHoursByType,
};