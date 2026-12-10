// Master Trainer -> Insights -> Milestones: where the Group's trainees stand
// on each Admin-defined training stage. Read-only; ToTs mark progress
// (routes/supervisor.js), Admin defines the stages (routes/admin.js).
//
// Rules (all existing ones, unchanged):
//   * Stages: training_milestones with is_active = TRUE, in sort_order --
//     Admin's definitions are the only source. A deactivated stage, and any
//     progress on it, is left out everywhere here.
//   * Trainees: everyone currently in the Group (students.group_id) -- the
//     same set the Dashboard's milestone progress and the Group views use.
//     A trainee who moved Group takes their progress with them.
//   * A trainee's status on a stage: their trainee_milestone_progress row
//     (completed / in_progress / not_started); no row = not started.
//     (student_id, milestone_id) is UNIQUE, so a trainee is counted at most
//     once per stage.
//   * Percentages: completed trainees / trainees in the Group, per stage.
//
// One read of the Group's progress rows (trainees x stages: 1,250 rows for
// 250 trainees), aggregated here on the server. The browser gets the five
// stage totals, a summary and ONE page of trainees -- never the whole list.

const STATUSES = ["not_started", "in_progress", "completed"];
const pct = (part, whole) => (whole > 0 ? Math.round((part / whole) * 1000) / 10 : null);

async function activeMilestones(db) {
  const { rows } = await db.query(
    "SELECT id, code, name_en, name_ar, sort_order FROM training_milestones WHERE is_active = TRUE ORDER BY sort_order ASC, id ASC"
  );
  return rows.map((m) => ({ id: Number(m.id), code: m.code, nameEn: m.name_en, nameAr: m.name_ar, sortOrder: Number(m.sort_order) }));
}

/**
 * @param {{groupId:number, search?:string, page?:number, pageSize?:number,
 *          stageId?:number|null, status?:string|null}} opts
 *   stageId + status filter the trainee list (e.g. who hasn't completed
 *   Assessment); they never change the totals.
 */
async function groupMilestoneOverview(db, { groupId, search = "", page = 1, pageSize = 25, stageId = null, status = null }) {
  const [stages, { rows: trainees }] = await Promise.all([
    activeMilestones(db),
    db.query(
      `SELECT st.id, st.full_name, uc.member_code, uc.status AS account_status, st.lifecycle_status
         FROM students st JOIN user_credentials uc ON uc.id = st.id
        WHERE st.group_id = ?
        ORDER BY st.full_name ASC, st.id ASC`,
      [groupId]
    ),
  ]);
  const stageIds = stages.map((s) => s.id);
  const ids = trainees.map((t) => Number(t.id));

  // Every progress row of these trainees on the active stages, in one query.
  const progress = new Map(); // studentId -> Map(milestoneId -> {status, completedAt, updatedAt})
  let lastUpdatedAt = null;
  if (ids.length && stageIds.length) {
    const { rows } = await db.query(
      `SELECT student_id, milestone_id, status, completed_at, updated_at
         FROM trainee_milestone_progress
        WHERE student_id IN (?) AND milestone_id IN (?)`,
      [ids, stageIds]
    );
    for (const r of rows) {
      const sid = Number(r.student_id);
      if (!progress.has(sid)) progress.set(sid, new Map());
      progress.get(sid).set(Number(r.milestone_id), { status: r.status, completedAt: r.completed_at, updatedAt: r.updated_at });
      if (!lastUpdatedAt || String(r.updated_at) > String(lastUpdatedAt)) lastUpdatedAt = r.updated_at;
    }
  }
  const statusOf = (sid, mid) => {
    const p = progress.get(sid) && progress.get(sid).get(mid);
    return p && STATUSES.includes(p.status) ? p.status : "not_started";
  };

  // Per stage.
  const traineeCount = ids.length;
  const stageOut = stages.map((s) => {
    let completed = 0, inProgress = 0, lastCompletedAt = null;
    for (const sid of ids) {
      const st = statusOf(sid, s.id);
      if (st === "completed") {
        completed += 1;
        const at = progress.get(sid).get(s.id).completedAt;
        if (at && (!lastCompletedAt || String(at) > String(lastCompletedAt))) lastCompletedAt = at;
      } else if (st === "in_progress") inProgress += 1;
    }
    return {
      ...s,
      traineeCount,
      completed,
      inProgress,
      notStarted: traineeCount - completed - inProgress,
      completionPct: pct(completed, traineeCount),
      lastCompletedAt,
      // older field names, for a page loaded before this release
      completedCount: completed,
    };
  });

  // Per trainee: how many stages done; where they are now.
  const perTrainee = trainees.map((t) => {
    const sid = Number(t.id);
    const st = {};
    let done = 0, started = false;
    for (const s of stages) {
      const v = statusOf(sid, s.id);
      const p = progress.get(sid) && progress.get(sid).get(s.id);
      st[s.id] = { status: v, completedAt: v === "completed" && p ? p.completedAt : null };
      if (v === "completed") done += 1;
      if (v !== "not_started") started = true;
    }
    const current = stages.find((s) => st[s.id].status !== "completed");
    return {
      id: sid,
      fullName: t.full_name,
      memberCode: t.member_code,
      accountActive: t.account_status === "active",
      lifecycleStatus: t.lifecycle_status,
      stages: st,
      completedStages: done,
      completionPct: pct(done, stages.length),
      currentStageId: current ? current.id : null,
      overall: stages.length && done === stages.length ? "all_completed" : started ? "in_progress" : "not_started",
    };
  });

  const summary = {
    traineeCount,
    stageCount: stages.length,
    allCompleted: perTrainee.filter((t) => t.overall === "all_completed").length,
    inProgress: perTrainee.filter((t) => t.overall === "in_progress").length,
    notStarted: perTrainee.filter((t) => t.overall === "not_started").length,
    // Share of all trainee x stage pairs that are completed (the Dashboard's
    // "Training progress (milestones)" figure, same formula).
    overallCompletionPct: pct(perTrainee.reduce((n, t) => n + t.completedStages, 0), traineeCount * stages.length),
    lastUpdatedAt,
  };

  // The trainee list: filtered, then one page.
  const q = String(search || "").trim().toLowerCase();
  let list = perTrainee;
  if (q) list = list.filter((t) => t.fullName.toLowerCase().includes(q) || String(t.memberCode || "").toLowerCase().includes(q));
  if (stageId != null && status) list = list.filter((t) => t.stages[stageId] && t.stages[stageId].status === status);
  const size = Math.min(Math.max(Number(pageSize) || 25, 1), 100);
  const pages = Math.max(1, Math.ceil(list.length / size));
  const current = Math.min(Math.max(Number(page) || 1, 1), pages);

  return {
    stages: stageOut,
    summary,
    trainees: { total: list.length, page: current, pageSize: size, pages, items: list.slice((current - 1) * size, current * size) },
    // older field names, for a page loaded before this release
    milestones: stageOut,
    traineeCount,
  };
}

module.exports = { STATUSES, activeMilestones, groupMilestoneOverview };
