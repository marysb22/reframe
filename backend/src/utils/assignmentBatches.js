// Assignments with chosen recipients, Master Trainer <-> ToT assignments,
// several attachments, an optional Arabic version and editing (migration 042).
//
// The `assignments` table keeps ONE ROW PER RECIPIENT (so each recipient has
// an independent status, submission, feedback and grade, and every existing
// trainee report keeps working); an `assignment_batches` row holds the
// shared text/deadline, and `assignment_attachments` its files.
//
// Who may send to whom -- computed only from real relationships, re-checked
// on the server for every id the client sends:
//   Master Trainer (supervisor_type 'primary'):
//     - trainees of their own Group (students.group_id) or caseload
//     - ToTs whose primary_supervisor_id is them, or who are in their Group
//   ToT (supervisor_type 'in_training'):
//     - trainees in their own caseload (supervisor_students)
//     - their Group's Master Trainers (a Group may have several, as equals;
//       an assignment "to the Master Trainer" goes to each of them, and each
//       answers their own copy), or their own primary_supervisor_id
// Suspended accounts are never offered and never accepted.
// A batch goes to ONE kind of recipient: 'trainees' | 'tots' | 'master_trainer'.

const MAX_ATTACHMENTS = 10;

async function whoAmI(db, supervisorId) {
  const { rows } = await db.query(
    "SELECT id, full_name, supervisor_type, group_id, primary_supervisor_id FROM supervisors WHERE id = ?",
    [supervisorId]
  );
  if (!rows.length) return null;
  const r = rows[0];
  return {
    id: Number(r.id),
    name: r.full_name,
    isMaster: r.supervisor_type === "primary",
    groupId: r.group_id != null ? Number(r.group_id) : null,
    masterId: r.primary_supervisor_id != null ? Number(r.primary_supervisor_id) : null,
  };
}

/** Every recipient this supervisor may address, by kind. */
async function allowedRecipients(db, me) {
  const out = { trainees: [], tots: [], masterTrainer: null, masterTrainers: [] };
  if (me.isMaster) {
    const { rows } = await db.query(
      `SELECT DISTINCT st.id, st.full_name
         FROM students st
         JOIN user_credentials uc ON uc.id = st.id AND uc.status = 'active'
        WHERE (st.group_id IS NOT NULL AND st.group_id = ?)
           OR st.id IN (SELECT student_id FROM supervisor_students WHERE supervisor_id = ?)
        ORDER BY st.full_name`,
      [me.groupId, me.id]
    );
    out.trainees = rows.map((r) => ({ id: Number(r.id), name: r.full_name }));
    const { rows: tots } = await db.query(
      `SELECT s.id, s.full_name
         FROM supervisors s
         JOIN user_credentials uc ON uc.id = s.id AND uc.status = 'active'
        WHERE s.supervisor_type = 'in_training' AND s.id <> ?
          AND (s.primary_supervisor_id = ? OR (s.group_id IS NOT NULL AND s.group_id = ?))
        ORDER BY s.full_name`,
      [me.id, me.id, me.groupId]
    );
    out.tots = tots.map((r) => ({ id: Number(r.id), name: r.full_name }));
  } else {
    const { rows } = await db.query(
      `SELECT st.id, st.full_name
         FROM supervisor_students ss
         JOIN students st ON st.id = ss.student_id
         JOIN user_credentials uc ON uc.id = st.id AND uc.status = 'active'
        WHERE ss.supervisor_id = ?
        ORDER BY st.full_name`,
      [me.id]
    );
    out.trainees = rows.map((r) => ({ id: Number(r.id), name: r.full_name }));
    if (me.masterId || me.groupId) {
      const { rows: mt } = await db.query(
        `SELECT s.id, s.full_name FROM supervisors s
           JOIN user_credentials uc ON uc.id = s.id AND uc.status = 'active'
          WHERE s.supervisor_type = 'primary'
            AND (s.id = ? OR (s.group_id IS NOT NULL AND s.group_id = ?))
          ORDER BY s.id`,
        [me.masterId || 0, me.groupId || 0]
      );
      out.masterTrainers = mt.map((r) => ({ id: Number(r.id), name: r.full_name }));
      out.masterTrainer = out.masterTrainers[0] || null;
    }
  }
  return out;
}

function parseJsonField(v) {
  if (v == null || v === "") return undefined;
  if (typeof v !== "string") return v;
  try {
    return JSON.parse(v);
  } catch {
    return { __invalid: true };
  }
}

function idList(v) {
  if (!Array.isArray(v)) return null;
  const out = [];
  for (const x of v) {
    const n = Number(x);
    if (!Number.isInteger(n) || n <= 0) return null;
    if (!out.includes(n)) out.push(n);
  }
  return out;
}

/**
 * Validates the requested recipients against what this supervisor may
 * address. Returns { kind, studentIds, supervisorIds } or { error }.
 * `raw` undefined = the old request shape (no recipients field): the whole
 * caseload, exactly as before this feature.
 */
async function resolveRecipients(db, me, raw) {
  const allowed = await allowedRecipients(db, me);
  const req = parseJsonField(raw);
  if (req === undefined) {
    if (!allowed.trainees.length) return { error: "You don't have any trainees assigned yet" };
    return { kind: "trainees", studentIds: allowed.trainees.map((t) => t.id), supervisorIds: [] };
  }
  if (!req || typeof req !== "object" || req.__invalid) return { error: "recipients must be valid JSON" };
  const kind = req.kind;
  if (kind === "trainees") {
    const ids = idList(req.studentIds);
    if (!ids || !ids.length) return { error: "Choose at least one trainee" };
    const ok = new Set(allowed.trainees.map((t) => t.id));
    const bad = ids.filter((id) => !ok.has(id));
    if (bad.length) return { error: "One or more selected trainees are not in your Group", status: 403 };
    return { kind, studentIds: ids, supervisorIds: [] };
  }
  if (kind === "tots") {
    if (!me.isMaster) return { error: "Only a Master Trainer can send an assignment to ToTs", status: 403 };
    const ids = idList(req.totIds);
    if (!ids || !ids.length) return { error: "Choose at least one ToT" };
    const ok = new Set(allowed.tots.map((t) => t.id));
    const bad = ids.filter((id) => !ok.has(id));
    if (bad.length) return { error: "One or more selected ToTs are not in your Group", status: 403 };
    return { kind, studentIds: [], supervisorIds: ids };
  }
  if (kind === "master_trainer") {
    if (me.isMaster) return { error: "A Master Trainer can't send an assignment to a Master Trainer", status: 403 };
    if (!allowed.masterTrainer) return { error: "You don't have an active Master Trainer to send this to", status: 403 };
    return { kind, studentIds: [], supervisorIds: allowed.masterTrainers.map((m) => m.id) };
  }
  return { error: "recipients.kind must be 'trainees', 'tots' or 'master_trainer'" };
}

/** Text fields shared by create and edit. Returns values or { error }. */
function readText(body, { partial } = {}) {
  const b = body || {};
  const out = {};
  const str = (v) => (v == null ? null : String(v).trim());
  if (!partial || b.title !== undefined) {
    const title = str(b.title);
    if (!title) return { error: "title is required" };
    if (title.length > 255) return { error: "Title must be 255 characters or fewer" };
    out.title = title;
  }
  if (!partial || b.titleAr !== undefined) {
    const t = str(b.titleAr);
    if (t && t.length > 255) return { error: "Arabic title must be 255 characters or fewer" };
    out.titleAr = t || null;
  }
  if (!partial || b.description !== undefined) out.description = str(b.description) || null;
  if (!partial || b.descriptionAr !== undefined) out.descriptionAr = str(b.descriptionAr) || null;
  if (!partial || b.dueDate !== undefined) {
    const d = str(b.dueDate);
    if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) return { error: "dueDate must be YYYY-MM-DD" };
    out.dueDate = d || null;
  }
  // "Note to recipients" (migration 052), optional.
  if (!partial || b.note !== undefined) {
    const n = str(b.note);
    if (n && n.length > 2000) return { error: "The note must be 2000 characters or fewer" };
    out.note = n || null;
  }
  return out;
}

/** Adds attachments / Arabic text / recipient info to API items (batched). */
async function attachBatchInfo(db, items) {
  const batchIds = [...new Set(items.map((i) => i.batchId).filter(Boolean))];
  const byBatch = new Map();
  if (batchIds.length) {
    const { rows } = await db.query(
      "SELECT id, batch_id, filename, original_name, size_bytes FROM assignment_attachments WHERE batch_id IN (?) ORDER BY id",
      [batchIds]
    );
    for (const r of rows) {
      const k = Number(r.batch_id);
      if (!byBatch.has(k)) byBatch.set(k, []);
      byBatch.get(k).push({ id: r.id, filename: r.filename, originalName: r.original_name, sizeBytes: r.size_bytes != null ? Number(r.size_bytes) : null });
    }
  }
  for (const item of items) {
    const list = item.batchId ? byBatch.get(Number(item.batchId)) || [] : [];
    // An assignment from before migration 042 keeps its single file.
    if (!list.length && item.attachmentFilename) list.push({ id: null, filename: item.attachmentFilename, originalName: item.attachmentFilename });
    item.attachments = list;
  }
  return items;
}

module.exports = { MAX_ATTACHMENTS, whoAmI, allowedRecipients, resolveRecipients, readText, attachBatchInfo };
