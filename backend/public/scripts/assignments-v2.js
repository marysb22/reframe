// Assignments v2 (migration 042) -- shared by masterDashborad.html and
// Totdashboard.html (create/edit/sent/received) and PersonalProfile.html
// (attachments + Arabic text in the trainee's own view).
//
// The server decides everything: who may be addressed
// (GET /supervisor/assignment-recipients, re-checked on every save), who
// may edit, who may download a file. This file only shows what the API
// returns and sends what the user chose.
//
// Relies on the host page's globals: apiRequest, escapeHtml, showToast,
// openModal, closeModal, API, UPLOADS, TOKEN_Q, token.
//
//   AssignmentsV2.openCreate({ onDone })
//   AssignmentsV2.openEdit(assignment, { onDone })
//   AssignmentsV2.mountSent(container, {canDelete}) -- "Assignments I sent" + review
//   AssignmentsV2.mountReceived(container)   -- "Assigned to me" + submit
//   AssignmentsV2.attachmentsHtml(a)         -- download list (any role)
//   AssignmentsV2.textHtml(a)                -- English + optional Arabic
//   AssignmentsV2.loadOverviewTable(opts)    -- one row per ASSIGNMENT with
//                                               its recipients' progress and an
//                                               expandable recipient list
//   AssignmentsV2.safeUrl(u)                 -- http(s) link or null
//
// Statuses: the server's `state` (utils/assignmentLifecycle.js) is used
// everywhere it is present; nothing here re-derives it.
(function () {
  const MAX_FILES = 10;
  const KIND_LABEL = { trainees: "Trainees", tots: "ToTs", master_trainer: "My Master Trainer" };
  const RECIPIENT_LABEL = { trainee: "Trainee", tot: "ToT", master_trainer: "Master Trainer" };
  const STATUS_LABEL = { pending: "Pending", submitted: "Submitted", overdue: "Overdue", completed: "Completed", graded: "Graded", returned: "For editing" };
  // Filter options for a recipient's state (labels as on every screen).
  const STATE_FILTERS = [["", "All statuses"], ["pending", "Pending"], ["overdue", "Overdue"], ["submitted", "Submitted (to review)"], ["returned", "For editing"], ["graded", "Graded"], ["completed", "Completed"]];
  const STATUS_PILL = { pending: "pending", submitted: "scheduled", overdue: "overdue", completed: "completed", graded: "completed", returned: "pending" };
  // Grading mode lives in maxScore: > 0 graded out of it, 0 not graded,
  // null = created before this option (score optional, no total).
  const isUngraded = (maxScore) => maxScore != null && maxScore !== "" && Number(maxScore) === 0;
  const stateLabel = (state, maxScore) => (state === "graded" && isUngraded(maxScore) ? "Reviewed" : STATUS_LABEL[state] || state);
  const gradingText = (maxScore) => (isUngraded(maxScore) ? "Not graded" : maxScore != null && maxScore !== "" && Number(maxScore) > 0 ? `Out of ${Number(maxScore)}` : "");
  function gradeCell(state, score, maxScore) {
    if (state !== "graded") return "&mdash;";
    if (isUngraded(maxScore)) return '<span class="av2-sub">Reviewed</span>';
    return `${score != null ? esc(Number(score)) : "&mdash;"}${maxScore ? " / " + esc(Number(maxScore)) : ""}`;
  }

  const esc = (s) => escapeHtml(s == null ? "" : String(s));
  const day = (d) => (d ? String(d).slice(0, 10) : "");
  const displayStatus = (a) => a.state || (a.submission && a.submission.status === "graded" ? "graded" : a.submission && a.submission.status === "returned" ? "returned" : a.status || "pending");
  // ---- Notes on an assignment: one look everywhere ----------------------
  const NOTE_KIND = {
    revision: ["fa-rotate-left", "Changes requested"],
    feedback: ["fa-comment-dots", "Feedback"],
    message: ["fa-message", "Message"],
    sent: ["fa-note-sticky", "Note"],
  };
  /** A note box: kind = revision | feedback | message. */
  function noteHtml(kind, text, heading, opts = {}) {
    if (!text || !String(text).trim()) return "";
    injectCss();
    const [icon, label] = NOTE_KIND[kind] || NOTE_KIND.message;
    return `<div class="av2-note av2-note-${kind}${opts.lead ? " is-lead" : ""}"><div class="av2-note-h"><i class="fa ${icon}" aria-hidden="true"></i> ${esc(heading || label)}</div><div class="av2-note-b" dir="auto">${esc(text)}</div></div>`;
  }
  /** "Original submission" / "Resubmission 1, 2..." by place in the history. */
  function attemptLabel(a, s) {
    const i = (a.submissions || []).findIndex((x) => x.id === s.id);
    return i <= 0 ? "Original submission" : `Resubmission ${i}`;
  }
  /**
   * The one note that matters most right now, for whoever RECEIVED the
   * assignment: changes to make (returned), the changes asked for last time
   * (while a resubmission waits), or the feedback on the approved version.
   */
  function leadNoteHtml(a, fromName) {
    const s = a.submission;
    if (!s) return "";
    const by = fromName ? ` by ${fromName}` : "";
    if (s.status === "returned") return noteHtml("revision", s.feedback, `Changes requested${by}: make these changes, then resubmit`, { lead: true });
    if (s.status === "submitted") {
      const last = (a.submissions || []).filter((x) => !x.isCurrent && x.status === "returned" && x.feedback).pop();
      return last ? noteHtml("revision", last.feedback, `Changes you were asked to make (${attemptLabel(a, last).toLowerCase()})`, { lead: true }) : "";
    }
    if (s.status === "graded") return noteHtml("feedback", s.feedback, `Feedback${by}`, { lead: true });
    return "";
  }

  /** The note the trainer sent WITH the assignment (migration 052). */
  function sentNoteHtml(a, fromName) {
    return noteHtml("sent", a && a.trainerNote, fromName ? `Note from ${fromName}` : "Note from your trainer", { lead: true });
  }

  /** Only http(s) links are ever put in an href (never javascript:, data:). */
  function safeUrl(u) {
    if (!u) return null;
    try {
      const x = new URL(String(u), window.location.href);
      return x.protocol === "http:" || x.protocol === "https:" ? x.href : null;
    } catch (_) {
      return null;
    }
  }
  /** One idempotency key per opened "create" form (see POST /supervisor/assignments). */
  function newRequestKey() {
    if (window.crypto && typeof window.crypto.randomUUID === "function") return window.crypto.randomUUID();
    return "k" + Date.now().toString(36) + Math.random().toString(36).slice(2, 12) + Math.random().toString(36).slice(2, 12);
  }

  function injectCss() {
    if (document.getElementById("av2-css")) return;
    const st = document.createElement("style");
    st.id = "av2-css";
    st.textContent = `
      .av2-seg { display: inline-flex; border: 1px solid var(--border); border-radius: 10px; overflow: hidden; margin-bottom: 10px; flex-wrap: wrap; }
      .av2-seg button { border: 0; background: var(--surface); padding: 8px 14px; font: inherit; font-size: 13px; color: var(--muted); cursor: pointer; }
      .av2-seg button + button { border-inline-start: 1px solid var(--border); }
      .av2-seg button[aria-pressed="true"] { background: var(--primary); color: #fff; font-weight: 600; }
      .av2-pick { border: 1px solid var(--border); border-radius: 10px; max-height: 220px; overflow: auto; }
      .av2-pick-head { display: flex; gap: 8px; align-items: center; padding: 8px 10px; border-bottom: 1px solid var(--border-soft, #eef2f1); background: var(--surface-2, #fafbfa); position: sticky; top: 0; }
      .av2-pick-head input[type=search] { flex: 1; min-width: 0; padding: 6px 9px; border: 1px solid var(--border); border-radius: 8px; font: inherit; font-size: 12.5px; }
      .av2-pick label { display: flex; align-items: center; gap: 9px; padding: 8px 12px; margin: 0; font-weight: 500; font-size: 13px; cursor: pointer; }
      .av2-pick label:hover { background: var(--surface-2, #fafbfa); }
      .av2-pick input[type=checkbox] { width: 16px; height: 16px; margin: 0; flex: none; }
      /* One look for every note on an assignment, on every dashboard:
         changes requested (amber), feedback (green), a submitter's own
         message (neutral). */
      .av2-note { border-left: 3px solid var(--border); background: var(--surface-2, #fafbfa); border-radius: 0 10px 10px 0; padding: 9px 12px; margin: 8px 0; font-size: 13px; line-height: 1.55; text-align: start; }
      .av2-note-h { display: flex; align-items: center; gap: 6px; font-size: 11.5px; font-weight: 700; color: var(--muted); margin-bottom: 3px; }
      .av2-note-b { white-space: pre-wrap; overflow-wrap: anywhere; color: var(--text); }
      .av2-note-revision { border-left-color: #c27a14; background: rgba(194, 122, 20, .07); }
      .av2-note-revision .av2-note-h { color: #9a5f0c; }
      .av2-note-feedback { border-left-color: #1D7A4C; background: rgba(29, 122, 76, .06); }
      .av2-note-feedback .av2-note-h { color: #1D7A4C; }
      .av2-note-sent { border-left-color: var(--primary, #2e7d78); background: rgba(46, 125, 120, .07); }
      .av2-note-sent .av2-note-h { color: var(--primary-dark, var(--primary, #2e7d78)); }
      .av2-note.is-lead { margin: 4px 0 14px; padding: 12px 14px; font-size: 13.5px; }
      .av2-pick.is-all { max-height: none; overflow: visible; padding: 12px 14px; background: var(--surface-2, #fafbfa); }
      .av2-all-h { display: flex; align-items: center; gap: 8px; font-size: 13px; font-weight: 600; color: var(--text); }
      .av2-all-h i { color: var(--primary); }
      .av2-all-sub { font-size: 12px; color: var(--muted); margin: 3px 0 0; }
      .av2-count { font-size: 12px; color: var(--muted); white-space: nowrap; }
      .av2-two { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
      .av2-two textarea { min-height: 90px; }
      .av2-hint { font-size: 11.5px; color: var(--faint, #8b9997); font-weight: 400; }
      .av2-files { list-style: none; margin: 6px 0 0; padding: 0; display: grid; gap: 6px; }
      .av2-files li { display: flex; align-items: center; gap: 8px; padding: 7px 10px; border: 1px solid var(--border); border-radius: 8px; font-size: 12.5px; }
      .av2-files li.removed { opacity: .5; text-decoration: line-through; }
      .av2-files li span { flex: 1; min-width: 0; overflow-wrap: anywhere; }
      .av2-files li span.av2-count { flex: none; }
      .av2-files a { color: var(--primary); text-decoration: none; font-weight: 600; }
      .av2-x { border: 1px solid var(--border); background: var(--surface); border-radius: 6px; padding: 3px 8px; font-size: 11.5px; cursor: pointer; color: var(--danger); }
      .av2-ar { direction: rtl; text-align: right; }
      .av2-text h5 { margin: 0 0 4px; font-size: 12px; color: var(--muted); text-transform: uppercase; letter-spacing: .04em; }
      .av2-text .av2-body { white-space: pre-wrap; font-size: 13.5px; line-height: 1.6; overflow-wrap: anywhere; }
      .av2-text .av2-block + .av2-block { margin-top: 12px; padding-top: 12px; border-top: 1px dashed var(--border); }
      .av2-table { width: 100%; border-collapse: collapse; font-size: 13px; }
      .av2-table th { text-align: start; font-size: 11px; text-transform: uppercase; letter-spacing: .04em; color: var(--faint, #8b9997); padding: 8px 10px; border-bottom: 1px solid var(--border-soft, #eef2f1); }
      .av2-table td { padding: 10px; border-bottom: 1px solid var(--border-soft, #eef2f1); vertical-align: top; }
      .av2-sub { font-size: 11.5px; color: var(--muted); margin-top: 2px; }
      .av2-empty { padding: 18px; text-align: center; color: var(--muted); font-size: 13px; }
      .av2-actions { display: flex; gap: 6px; flex-wrap: wrap; justify-content: flex-end; }
      .av2-actions .btn { width: auto; margin: 0; padding: 7px 12px; font-size: 12.5px; }
      .av2-tools { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin: 0 0 10px; }
      .av2-tools input[type=search], .av2-tools select { padding: 7px 10px; border: 1px solid var(--border); border-radius: 8px; font: inherit; font-size: 12.5px; background: var(--surface); color: inherit; }
      .av2-tools input[type=search] { flex: 1; min-width: 160px; }
      .av2-totals { display: flex; flex-wrap: wrap; gap: 6px 14px; font-size: 12.5px; color: var(--muted); margin: 0 0 10px; }
      .av2-totals strong { color: var(--text, inherit); }
      .av2-pager { display: flex; gap: 8px; align-items: center; justify-content: flex-end; font-size: 12.5px; color: var(--muted); margin-top: 10px; }
      .av2-pager .btn { width: auto; margin: 0; padding: 6px 12px; font-size: 12.5px; }
      .av2-detail > td { background: var(--surface-2, #fafbfa); padding: 10px 12px !important; }
      .av2-late { display: inline-block; margin-inline-start: 6px; font-size: 10.5px; font-weight: 700; color: var(--danger, #b42318); text-transform: uppercase; letter-spacing: .04em; }
      .av2-kpi-note { font-size: 11.5px; color: var(--muted); margin-top: 4px; min-height: 1em; }
      .av2-toggle[aria-expanded="true"] i { transform: rotate(90deg); }
      .av2-toggle i { transition: transform .15s; }
      .btn.av2-del { width: auto; margin: 0; color: var(--danger, #B3372E); }
      @media (max-width: 720px) {
        .av2-two { grid-template-columns: 1fr; }
        .av2-table thead { display: none; }
        .av2-table, .av2-table tbody, .av2-table tr, .av2-table td { display: block; width: 100%; box-sizing: border-box; }
        .av2-table tr { border-bottom: 1px solid var(--border-soft, #eef2f1); padding: 8px 0; }
        .av2-table td { border: 0; padding: 3px 10px; }
        .av2-table td[data-label]::before { content: attr(data-label) ": "; color: var(--faint, #8b9997); font-size: 11.5px; }
        .av2-actions { justify-content: flex-start; }
      }`;
    document.head.appendChild(st);
  }

  // ---------------------------------------------------------------- display

  function attachmentsHtml(a) {
    const list = a.attachments || (a.attachmentFilename ? [{ filename: a.attachmentFilename, originalName: "Attachment" }] : []);
    if (!list.length) return "";
    return `<ul class="av2-files">${list
      .map((f) => `<li><i class="fa fa-paperclip" aria-hidden="true"></i><span>${esc(f.originalName || f.filename)}</span><a href="${UPLOADS}/assignments/${encodeURIComponent(f.filename)}${TOKEN_Q}" target="_blank" rel="noopener">Download</a></li>`)
      .join("")}</ul>`;
  }

  function textHtml(a) {
    injectCss();
    const en = a.description ? `<div class="av2-block"><h5>Instructions</h5><div class="av2-body" dir="auto">${esc(a.description)}</div></div>` : "";
    const ar = a.titleAr || a.descriptionAr
      ? `<div class="av2-block av2-ar" lang="ar" dir="rtl"><h5>بالعربية</h5>${a.titleAr ? `<div style="font-weight:700;margin-bottom:4px;">${esc(a.titleAr)}</div>` : ""}${a.descriptionAr ? `<div class="av2-body">${esc(a.descriptionAr)}</div>` : ""}</div>`
      : "";
    return en || ar ? `<div class="av2-text">${en}${ar}</div>` : "";
  }

  // ---------------------------------------------------------- create / edit

  let recipients = null;
  async function loadRecipients() {
    if (!recipients) recipients = await apiRequest("/supervisor/assignment-recipients");
    return recipients;
  }

  function ensureModal() {
    injectCss();
    if (document.getElementById("av2Modal")) return;
    const m = document.createElement("div");
    m.className = "modal-overlay";
    m.id = "av2Modal";
    m.innerHTML = `
      <div class="modal-box wide" role="dialog" aria-modal="true" aria-labelledby="av2Title">
        <button class="close-modal" type="button" aria-label="Close" onclick="closeModal('av2Modal')">&times;</button>
        <h3 id="av2Title">New assignment</h3>
        <form id="av2Form" novalidate>
          <div id="av2RecipientsBlock">
            <label>Send to</label>
            <div class="av2-seg" role="group" aria-label="Recipient type" id="av2Kinds"></div>
            <div class="av2-pick" id="av2Pick"></div>
          </div>
          <div id="av2RecipientsFixed" style="display:none;font-size:13px;color:var(--muted);margin-bottom:10px;"></div>
          <div class="av2-two">
            <div><label for="av2TitleEn">Title</label><input type="text" id="av2TitleEn" maxlength="255" dir="auto" required></div>
            <div><label for="av2TitleAr">Arabic title <span class="av2-hint">(optional)</span></label><input type="text" id="av2TitleAr" maxlength="255" dir="rtl" lang="ar"></div>
          </div>
          <div class="av2-two">
            <div><label for="av2DescEn">Instructions</label><textarea id="av2DescEn" dir="auto"></textarea></div>
            <div><label for="av2DescAr">Arabic instructions <span class="av2-hint">(optional)</span></label><textarea id="av2DescAr" dir="rtl" lang="ar"></textarea></div>
          </div>
          <div id="av2NoteWrap" style="display:none;"><label for="av2Note">Note to recipients <span class="av2-hint">(optional)</span></label><textarea id="av2Note" dir="auto" maxlength="2000" placeholder="e.g. focus on part 2, or anything they should know before starting"></textarea></div>
          <div class="av2-two">
            <div><label for="av2Due">Deadline</label><input type="date" id="av2Due"></div>
            <div id="av2LinkWrap"><label for="av2Link">Video / resource link <span class="av2-hint">(optional)</span></label><input type="url" id="av2Link" placeholder="https://..."></div>
          </div>
          <div class="av2-two">
            <div>
              <label>Grading</label>
              <div class="av2-seg" role="group" aria-label="Grading" id="av2Grading">
                <button type="button" data-g="points" aria-pressed="true">Graded</button>
                <button type="button" data-g="none" aria-pressed="false">Not graded</button>
              </div>
            </div>
            <div id="av2PointsWrap"><label for="av2Points">Total points</label><input type="number" id="av2Points" min="1" max="999" step="1" value="100" inputmode="numeric"></div>
          </div>
          <label for="av2Files">Attachments <span class="av2-hint">(PDF, Word or images · up to ${MAX_FILES} files, 25 MB each)</span></label>
          <ul class="av2-files" id="av2Existing"></ul>
          <input type="file" id="av2Files" multiple accept=".pdf,.doc,.docx,image/*">
          <div class="modal-actions">
            <button type="button" class="btn btn-secondary" onclick="closeModal('av2Modal')">Cancel</button>
            <button type="submit" class="btn" id="av2Save">Save assignment</button>
          </div>
        </form>
      </div>`;
    document.body.appendChild(m);
    document.getElementById("av2Form").addEventListener("submit", onSave);
    document.querySelectorAll("#av2Grading button").forEach((b) =>
      b.addEventListener("click", () => {
        state.gradingTouched = true;
        setGrading(b.dataset.g);
      })
    );
  }

  function setGrading(mode, points) {
    document.querySelectorAll("#av2Grading button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.g === mode)));
    document.getElementById("av2PointsWrap").style.visibility = mode === "points" ? "" : "hidden";
    if (points !== undefined) document.getElementById("av2Points").value = points;
  }
  const currentGrading = () => (document.querySelector('#av2Grading button[aria-pressed="true"]') || {}).dataset?.g || "points";

  let state = { mode: "create", kind: "trainees", editing: null, onDone: null, remove: new Set() };

  // Older servers sent one masterTrainer; newer ones the whole list.
  function masterList(r) {
    if (r && Array.isArray(r.masterTrainers) && r.masterTrainers.length) return r.masterTrainers;
    return r && r.masterTrainer ? [r.masterTrainer] : [];
  }

  function renderKinds() {
    const r = recipients || { trainees: [], tots: [], masterTrainer: null };
    const kinds = [["trainees", r.trainees.length]];
    if (r.role === "master_trainer") kinds.push(["tots", r.tots.length]);
    const masters = masterList(r);
    if (r.role === "tot" && masters.length) kinds.push(["master_trainer", masters.length]);
    document.getElementById("av2Kinds").innerHTML = kinds
      .map(([k, n]) => `<button type="button" data-kind="${k}" aria-pressed="${state.kind === k}">${k === "master_trainer" && n > 1 ? "My Master Trainers" : KIND_LABEL[k]}${k === "master_trainer" ? "" : ` (${n})`}</button>`)
      .join("");
    document.querySelectorAll("#av2Kinds button").forEach((b) =>
      b.addEventListener("click", () => {
        state.kind = b.dataset.kind;
        renderKinds();
      })
    );
    renderPick();
  }

  // Every kind means "all of them": no names, no picking. Hidden inputs carry the ids.
  function renderPick() {
    const r = recipients;
    const pick = document.getElementById("av2Pick");
    pick.onchange = null;
    const masters = state.kind === "master_trainer" ? masterList(r) : [];
    const people = state.kind === "master_trainer" ? masters : state.kind === "tots" ? r.tots : r.trainees;
    if (!people.length) {
      pick.classList.remove("is-all");
      pick.innerHTML = `<div class="av2-empty">${state.kind === "tots" ? "No ToTs in your Group yet." : "No trainees assigned to you yet."}</div>`;
      return;
    }
    pick.classList.add("is-all");
    const n = people.length;
    const head =
      state.kind === "tots" ? `All ToTs in your Group (${n})`
      : state.kind === "master_trainer" ? (n > 1 ? `All your Master Trainers (${n})` : "Your Master Trainer")
      : `All your trainees (${n})`;
    const sub =
      state.kind === "tots" ? "Every ToT in your Group gets this assignment."
      : state.kind === "master_trainer" ? (n > 1 ? "Each of your Master Trainers gets this assignment." : "Your Master Trainer gets this assignment.")
      : "Every trainee assigned to you gets this assignment.";
    const ids = state.kind === "master_trainer" ? "" : people.map((p) => `<input type="checkbox" class="av2-person" value="${Number(p.id)}" checked hidden>`).join("");
    pick.innerHTML = `
      <div class="av2-all-h"><i class="fa fa-users" aria-hidden="true"></i> ${head}</div>
      <div class="av2-all-sub">${sub}</div>${ids}`;
  }

  async function openCreate(opts = {}) {
    ensureModal();
    await loadRecipients();
    if (!recipients) return;
    state = { mode: "create", kind: "trainees", editing: null, onDone: opts.onDone, remove: new Set(), requestKey: newRequestKey() };
    document.getElementById("av2Form").reset();
    document.getElementById("av2Title").textContent = "New assignment";
    document.getElementById("av2RecipientsBlock").style.display = "";
    document.getElementById("av2RecipientsFixed").style.display = "none";
    document.getElementById("av2LinkWrap").style.display = "";
    // Shown once the site has migration 052.
    document.getElementById("av2NoteWrap").style.display = recipients.noteSupported ? "" : "none";
    document.getElementById("av2Existing").innerHTML = "";
    setGrading("points", 100);
    // Same picker as Learning Materials: "Add files", add more in several
    // steps, remove one, thumbnails -- reset to empty on every open.
    if (window.MaterialFiles) MaterialFiles.enhanceInput(document.getElementById("av2Files"), { noun: "assignment" });
    renderKinds();
    openModal("av2Modal");
    document.getElementById("av2TitleEn").focus();
  }

  function renderExisting() {
    const a = state.editing;
    const list = (a.attachments || []).filter((f) => f.id);
    document.getElementById("av2Existing").innerHTML = list
      .map((f) => `<li class="${state.remove.has(f.id) ? "removed" : ""}"><i class="fa fa-paperclip" aria-hidden="true"></i><span>${esc(f.originalName)}</span><button type="button" class="av2-x" data-id="${Number(f.id)}">${state.remove.has(f.id) ? "Keep" : "Remove"}</button></li>`)
      .join("");
    document.querySelectorAll("#av2Existing .av2-x").forEach((b) =>
      b.addEventListener("click", () => {
        const id = Number(b.dataset.id);
        state.remove.has(id) ? state.remove.delete(id) : state.remove.add(id);
        renderExisting();
      })
    );
  }

  function openEdit(a, opts = {}) {
    ensureModal();
    state = { mode: "edit", kind: null, editing: a, onDone: opts.onDone, remove: new Set() };
    document.getElementById("av2Form").reset();
    document.getElementById("av2Title").textContent = "Edit assignment";
    document.getElementById("av2RecipientsBlock").style.display = "none";
    const fixed = document.getElementById("av2RecipientsFixed");
    fixed.style.display = "";
    fixed.innerHTML = `<i class="fa fa-users" aria-hidden="true"></i> Changes apply to every recipient of this assignment. Submissions, grades and feedback are kept.`;
    document.getElementById("av2LinkWrap").style.display = "none";
    document.getElementById("av2TitleEn").value = a.title || "";
    document.getElementById("av2TitleAr").value = a.titleAr || "";
    document.getElementById("av2DescEn").value = a.description || "";
    document.getElementById("av2DescAr").value = a.descriptionAr || "";
    document.getElementById("av2NoteWrap").style.display = "trainerNote" in a ? "" : "none";
    document.getElementById("av2Note").value = a.trainerNote || "";
    document.getElementById("av2Due").value = day(a.dueDate);
    // Older assignments (maxScore null) keep their mode unless changed here.
    if (isUngraded(a.maxScore)) setGrading("none", 100);
    else setGrading("points", a.maxScore != null && Number(a.maxScore) > 0 ? Number(a.maxScore) : 100);
    // Same picker as Learning Materials: "Add files", add more in several
    // steps, remove one, thumbnails -- reset to empty on every open.
    if (window.MaterialFiles) MaterialFiles.enhanceInput(document.getElementById("av2Files"), { noun: "assignment" });
    renderExisting();
    openModal("av2Modal");
  }

  async function onSave(e) {
    e.preventDefault();
    const title = document.getElementById("av2TitleEn").value.trim();
    if (!title) {
      showToast("Enter a title", "error");
      document.getElementById("av2TitleEn").focus();
      return;
    }
    const files = window.MaterialFiles ? MaterialFiles.files(document.getElementById("av2Files")) : Array.from(document.getElementById("av2Files").files || []);
    const keptExisting = state.mode === "edit" ? (state.editing.attachments || []).filter((f) => f.id && !state.remove.has(f.id)).length : 0;
    if (files.length + keptExisting > MAX_FILES) {
      showToast(`At most ${MAX_FILES} files per assignment`, "error");
      return;
    }
    const form = new FormData();
    form.append("title", title);
    form.append("titleAr", document.getElementById("av2TitleAr").value.trim());
    form.append("description", document.getElementById("av2DescEn").value);
    form.append("descriptionAr", document.getElementById("av2DescAr").value);
    form.append("dueDate", document.getElementById("av2Due").value);
    if (document.getElementById("av2NoteWrap").style.display !== "none") form.append("note", document.getElementById("av2Note").value);
    const legacyUntouched = state.mode === "edit" && state.editing.maxScore == null && !state.gradingTouched;
    if (!legacyUntouched) {
      const mode = currentGrading();
      if (mode === "points") {
        const pts = Number(document.getElementById("av2Points").value);
        if (!Number.isFinite(pts) || pts < 1 || pts > 999) {
          showToast("Total points must be from 1 to 999", "error");
          document.getElementById("av2Points").focus();
          return;
        }
        form.append("maxScore", String(pts));
      }
      form.append("grading", mode);
    }
    files.forEach((f) => form.append("attachments", f));

    let url = `${API}/supervisor/assignments`;
    let method = "POST";
    if (state.mode === "create") {
      const link = document.getElementById("av2Link").value.trim();
      if (link && !safeUrl(link)) {
        showToast("The link must start with http:// or https://", "error");
        document.getElementById("av2Link").focus();
        return;
      }
      form.append("contentUrl", link);
      // Same key for every retry of this form: the server creates the
      // assignment once even if the request is sent again.
      form.append("requestKey", state.requestKey);
      if (state.kind === "master_trainer") form.append("recipients", JSON.stringify({ kind: "master_trainer" }));
      else {
        const ids = Array.from(document.querySelectorAll("#av2Pick .av2-person:checked")).map((c) => Number(c.value));
        if (!ids.length) {
          showToast("Choose at least one recipient", "error");
          return;
        }
        form.append("recipients", JSON.stringify(state.kind === "tots" ? { kind: "tots", totIds: ids } : { kind: "trainees", studentIds: ids }));
      }
    } else {
      url = `${API}/supervisor/assignments/${Number(state.editing.id)}`;
      method = "PUT";
      form.append("removeAttachmentIds", JSON.stringify([...state.remove]));
    }

    const btn = document.getElementById("av2Save");
    if (btn.disabled) return;
    btn.disabled = true;
    try {
      const res = await fetch(url, { method, headers: { Authorization: `Bearer ${token}` }, body: form });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        showToast((body && body.error) || "Could not save the assignment", "error");
        return;
      }
      closeModal("av2Modal");
      showToast(
        state.mode === "create"
          ? body.duplicate
            ? "This assignment was already sent -- nothing was duplicated"
            : `Assignment sent to ${body.createdIds.length} recipient${body.createdIds.length === 1 ? "" : "s"}`
          : "Assignment updated",
        "success"
      );
      if (typeof state.onDone === "function") state.onDone(body);
      refreshMounted();
    } finally {
      btn.disabled = false;
    }
  }

  // ------------------------------------------------------------- sent list

  let sentHost = null;
  let receivedHost = null;

  function refreshMounted() {
    if (sentHost && sentHost.isConnected) loadSent();
    if (receivedHost && receivedHost.isConnected) loadReceived();
  }

  async function mountSent(host, opts = {}) {
    injectCss();
    sentHost = host;
    sentCanDelete = !!opts.canDelete;
    host.innerHTML = `
      <div class="card-title">
        <div class="card-title-left"><i class="fa fa-paper-plane"></i><h2>${esc(opts.title || "Assignments I sent")}</h2></div>
        <button class="btn" type="button" id="av2NewBtn"><i class="fa fa-plus"></i><span>New assignment</span></button>
      </div>
      <p class="card-subtitle">${esc(opts.subtitle || "Send to chosen trainees or ToTs, review what they submit, and grade.")}</p>
      <div class="av2-totals" id="av2SentTotals"></div>
      <div class="av2-tools">
        <input type="search" id="av2SentSearch" placeholder="Search by title..." aria-label="Search assignments by title">
        <select id="av2SentState" aria-label="Filter by recipient status">${STATE_FILTERS.map(([v, l]) => `<option value="${v}">${esc(l)}</option>`).join("")}</select>
      </div>
      <table class="av2-table">
        <thead><tr><th>Title</th><th>Recipients</th><th>Deadline</th><th>Progress</th><th></th></tr></thead>
        <tbody id="av2SentBody"><tr><td colspan="5"><div class="av2-empty">Loading...</div></td></tr></tbody>
      </table>
      <div class="av2-pager" id="av2SentPager"></div>`;
    host.querySelector("#av2NewBtn").addEventListener("click", () => openCreate());
    let t = null;
    host.querySelector("#av2SentSearch").addEventListener("input", () => {
      clearTimeout(t);
      t = setTimeout(() => { sentPage = 1; loadSent(); }, 250);
    });
    host.querySelector("#av2SentState").addEventListener("change", () => { sentPage = 1; loadSent(); });
    await loadSent();
  }

  let sentPage = 1;
  // Pages that pass canDelete show a Delete button on each sent assignment.
  // The server decides: the sender or their Master Trainer may delete, and
  // only while nobody has handed in work.
  let sentCanDelete = false;
  async function loadSent() {
    if (!sentHost || !sentHost.isConnected) return;
    await loadOverviewTable({
      base: "/supervisor/assignment-overview",
      tbody: sentHost.querySelector("#av2SentBody"),
      pager: sentHost.querySelector("#av2SentPager"),
      colspan: 5,
      page: sentPage,
      onPage: (p) => { sentPage = p; loadSent(); },
      q: sentHost.querySelector("#av2SentSearch").value,
      state: sentHost.querySelector("#av2SentState").value,
      canManage: true,
      emptyText: "You haven't sent any assignments yet.",
      onTotals: (t) => { const el = sentHost.querySelector("#av2SentTotals"); if (el) el.innerHTML = totalsHtml(t); },
      rowHtml: (a) => `
        <td><strong dir="auto">${esc(a.title)}</strong>${a.titleAr ? `<div class="av2-sub" dir="rtl" lang="ar">${esc(a.titleAr)}</div>` : ""}<div class="av2-sub">Sent ${esc(day(a.createdAt))}${a.legacy ? " · earlier format" : ""}</div></td>
        <td data-label="Recipients">${recipientsLabel(a)}</td>
        <td data-label="Deadline">${esc(a.dueDate || "") || "&mdash;"}</td>
        <td data-label="Progress">${progressHtml(a.counts, a)}</td>
        <td><div class="av2-actions">
          ${toggleButtonHtml(a)}
          <button class="btn btn-secondary" type="button" data-av2-edit="${Number(a.sampleAssignmentId)}">Edit</button>
          ${sentCanDelete ? deleteButtonHtml(a) : ""}
        </div></td>`,
      onChanged: () => loadSent(),
    });
  }

  // ------------------------------------------------------ assignment overview

  function recipientsLabel(a) {
    const n = a.counts.assigned;
    const kind = a.recipientKind === "trainees" ? (n === 1 ? "trainee" : "trainees") : a.recipientKind === "supervisors" ? (n === 1 ? "trainer" : "trainers") : "people";
    const g = gradingText(a.maxScore);
    return `<strong>${n}</strong> ${kind}${g ? `<div class="av2-sub">${esc(g)}</div>` : ""}`;
  }

  /** "8/12 submitted" + what still needs attention. */
  function progressHtml(c, a) {
    const parts = [];
    if (c.awaitingReview) parts.push(`${c.awaitingReview} to review`);
    if (c.returned) parts.push(`${c.returned} for editing`);
    if (c.graded) parts.push(`${c.graded} ${a && isUngraded(a.maxScore) ? "reviewed" : "graded"}`);
    if (c.overdue) parts.push(`${c.overdue} overdue`);
    if (c.lateSubmissions) parts.push(`${c.lateSubmissions} late`);
    return `<strong>${c.submitted}/${c.assigned}</strong> submitted${parts.length ? `<div class="av2-sub">${esc(parts.join(" · "))}</div>` : ""}`;
  }

  function totalsHtml(t) {
    if (!t) return "";
    return [
      [t.assignments, t.assignments === 1 ? "assignment" : "assignments"],
      [t.assignedRecipients, "assigned"],
      [t.submittedRecipients, "submitted"],
      [t.notSubmitted, "not submitted"],
      [t.awaitingReview, "to review"],
      [t.overdue, "overdue"],
    ].map(([n, l]) => `<span><strong>${Number(n) || 0}</strong> ${esc(l)}</span>`).join("");
  }

  /** Delete for a whole assignment (every recipient). The server decides
   *  whether it is allowed; this button only asks. */
  function deleteButtonHtml(a) {
    return `<button class="btn btn-secondary av2-del" type="button" title="Delete this assignment" data-av2-delete="${Number(a.sampleAssignmentId)}"><i class="fa fa-trash" aria-hidden="true"></i> Delete</button>`;
  }

  function toggleButtonHtml(a) {
    return `<button class="btn av2-toggle" type="button" data-av2-toggle="${esc(a.key)}" aria-expanded="false"><i class="fa fa-chevron-right" aria-hidden="true"></i> Recipients</button>`;
  }

  function pagerHtml(d) {
    if (!d || d.pages <= 1) return d && d.total ? `<span>${d.total} assignment${d.total === 1 ? "" : "s"}</span>` : "";
    return `<span>Page ${d.page} of ${d.pages} · ${d.total} assignments</span>
      <button class="btn btn-secondary" type="button" data-av2-page="${d.page - 1}" ${d.page <= 1 ? "disabled" : ""}>Previous</button>
      <button class="btn btn-secondary" type="button" data-av2-page="${d.page + 1}" ${d.page >= d.pages ? "disabled" : ""}>Next</button>`;
  }

  /**
   * Renders one row per assignment into opts.tbody (the host's own table)
   * from GET <opts.base>?page&q&state[&creatorId]. Each row may contain a
   * [data-av2-toggle] button (expands the recipient list under the row) and
   * a [data-av2-edit=<assignment id>] button.
   */
  async function loadOverviewTable(opts) {
    injectCss();
    const params = new URLSearchParams({ page: String(opts.page || 1), pageSize: String(opts.pageSize || 20) });
    if (opts.q) params.set("q", opts.q);
    if (opts.state) params.set("state", opts.state);
    if (opts.creatorId) params.set("creatorId", opts.creatorId);
    const data = await apiRequest(`${opts.base}?${params}`);
    if (!data || !opts.tbody.isConnected) return null;
    if (opts.onTotals) opts.onTotals(data.totals, data);
    if (opts.pager) {
      opts.pager.innerHTML = pagerHtml(data);
      opts.pager.querySelectorAll("[data-av2-page]").forEach((b) => b.addEventListener("click", () => opts.onPage && opts.onPage(Number(b.dataset.av2Page))));
    }
    const items = data.assignments || [];
    if (!items.length) {
      const filtered = opts.q || opts.state || opts.creatorId;
      opts.tbody.innerHTML = `<tr><td colspan="${opts.colspan}"><div class="av2-empty">${esc(filtered ? "No assignments match your filters." : opts.emptyText || "No assignments yet.")}</div></td></tr>`;
      return data;
    }
    opts.tbody.innerHTML = items.map((a) => `<tr data-av2-row="${esc(a.key)}">${opts.rowHtml(a)}</tr>`).join("");
    opts.tbody.querySelectorAll("[data-av2-toggle]").forEach((b) =>
      b.addEventListener("click", () => {
        const tr = b.closest("tr");
        const next = tr.nextElementSibling;
        if (next && next.classList.contains("av2-detail")) {
          next.remove();
          b.setAttribute("aria-expanded", "false");
          return;
        }
        b.setAttribute("aria-expanded", "true");
        const d = document.createElement("tr");
        d.className = "av2-detail";
        d.innerHTML = `<td colspan="${opts.colspan}"><div class="av2-empty">Loading recipients...</div></td>`;
        tr.after(d);
        const base = opts.base.replace(/\/$/, "");
        recipientsPanel(d.firstElementChild, { url: `${base}/${encodeURIComponent(b.dataset.av2Toggle)}/recipients`, canManage: opts.canManage, onChanged: opts.onChanged, statePreset: opts.state });
      })
    );
    opts.tbody.querySelectorAll("[data-av2-edit]").forEach((b) =>
      b.addEventListener("click", async () => {
        const item = await apiRequest(`/supervisor/assignments/${Number(b.dataset.av2Edit)}`);
        if (item) openEdit(item, { onDone: opts.onChanged });
      })
    );
    opts.tbody.querySelectorAll("[data-av2-delete]").forEach((b) =>
      b.addEventListener("click", async () => {
        // Title and count come from the loaded data, not from the markup.
        const item = items.find((x) => Number(x.sampleAssignmentId) === Number(b.dataset.av2Delete));
        if (!item) return;
        const n = item.counts ? Number(item.counts.assigned) || 0 : 0;
        const who = n === 1 ? "its 1 recipient" : `all ${n} recipients`;
        if (!window.confirm(`Delete "${item.title || "Untitled"}" for ${who}? It disappears from their lists, with its files. This can't be undone.`)) return;
        b.disabled = true;
        const r = await apiRequest(`/supervisor/assignments/${Number(b.dataset.av2Delete)}`, { method: "DELETE" });
        if (r && r.success) {
          showToast("Assignment deleted", "success");
          if (opts.onChanged) opts.onChanged();
        } else b.disabled = false;
      })
    );
    return data;
  }

  /** The recipient list of one assignment, with its own filter + search. */
  async function recipientsPanel(cell, { url, canManage, onChanged, statePreset }) {
    // canManage: Review, and Remove for a trainee who has submitted nothing
    // (the server refuses removing anyone with submissions -- history is kept).
    cell.innerHTML = `
      <div class="av2-tools">
        <input type="search" placeholder="Search by name..." aria-label="Search recipients by name" data-r="q">
        <select aria-label="Filter recipients by status" data-r="state">${STATE_FILTERS.map(([v, l]) => `<option value="${v}" ${v === (statePreset || "") ? "selected" : ""}>${esc(l)}</option>`).join("")}</select>
      </div>
      <div data-r="body"><div class="av2-empty">Loading recipients...</div></div>`;
    const q = cell.querySelector('[data-r="q"]');
    const st = cell.querySelector('[data-r="state"]');
    const body = cell.querySelector('[data-r="body"]');
    const load = async () => {
      const p = new URLSearchParams();
      if (st.value) p.set("state", st.value);
      if (q.value.trim()) p.set("q", q.value.trim());
      const data = await apiRequest(`${url}${p.toString() ? "?" + p : ""}`);
      if (!data) {
        body.innerHTML = `<div class="av2-empty">Could not load the recipients.</div>`;
        return;
      }
      const c = data.counts;
      const head = `<div class="av2-totals"><span><strong>${c.assigned}</strong> assigned</span><span><strong>${c.submitted}</strong> submitted</span><span><strong>${c.notSubmitted}</strong> not submitted</span><span><strong>${c.awaitingReview}</strong> to review</span><span><strong>${c.returned}</strong> for editing</span><span><strong>${c.graded}</strong> graded</span><span><strong>${c.overdue}</strong> overdue</span></div>`;
      if (!data.recipients.length) {
        body.innerHTML = head + `<div class="av2-empty">No recipients match.</div>`;
        return;
      }
      body.innerHTML = head + `
        <table class="av2-table">
          <thead><tr><th>Recipient</th><th>Status</th><th>Submitted</th><th>Versions</th><th>Grade</th><th>Updated</th><th></th></tr></thead>
          <tbody>${data.recipients
            .map((r) => `<tr>
              <td><span dir="auto">${esc(r.name)}</span><div class="av2-sub">${esc(RECIPIENT_LABEL[r.recipientKind] || "")}${r.group ? " · " + esc(r.group) : ""}</div></td>
              <td data-label="Status"><span class="pill ${STATUS_PILL[r.state] || "pending"}">${esc(stateLabel(r.state, r.maxScore))}</span>${r.late ? '<span class="av2-late">Late</span>' : ""}</td>
              <td data-label="Submitted">${r.submittedAt ? esc(new Date(String(r.submittedAt).replace(" ", "T")).toLocaleString()) : "&mdash;"}</td>
              <td data-label="Versions">${r.versions || "&mdash;"}</td>
              <td data-label="Grade">${gradeCell(r.state, r.score, r.maxScore)}${r.feedback ? `<div class="av2-sub" dir="auto" title="${esc(r.feedback)}">${esc(r.feedback.length > 60 ? r.feedback.slice(0, 60) + "…" : r.feedback)}</div>` : ""}</td>
              <td data-label="Updated">${esc(day(r.gradedAt || r.submittedAt || r.updatedAt))}</td>
              <td><div class="av2-actions">${canManage && r.submissionId ? `<button class="btn" type="button" data-review-id="${Number(r.assignmentId)}">Review</button>` : ""}${canManage && !r.versions && r.recipientKind === "trainee" ? `<button class="btn btn-secondary" type="button" data-remove-id="${Number(r.assignmentId)}" data-name="${esc(r.name)}">Remove</button>` : ""}</div></td>
            </tr>`)
            .join("")}</tbody>
        </table>`;
      body.querySelectorAll("[data-review-id]").forEach((b) =>
        b.addEventListener("click", async () => {
          const item = await apiRequest(`/supervisor/assignments/${Number(b.dataset.reviewId)}`);
          if (item) openReview(item, { onDone: () => { load(); if (onChanged) onChanged(); } });
        })
      );
      body.querySelectorAll("[data-remove-id]").forEach((b) =>
        b.addEventListener("click", async () => {
          if (!window.confirm(`Remove this assignment from ${b.dataset.name}? They have not submitted anything.`)) return;
          b.disabled = true;
          const r = await apiRequest(`/supervisor/records/assignment/${Number(b.dataset.removeId)}`, { method: "DELETE" });
          if (r) {
            showToast("Removed", "success");
            load();
            if (onChanged) onChanged();
          } else b.disabled = false;
        })
      );
    };
    let t = null;
    q.addEventListener("input", () => { clearTimeout(t); t = setTimeout(load, 250); });
    st.addEventListener("change", load);
    await load();
  }

  // ------------------------------------------------------------------ review

  // Every file of one hand-in, in the order chosen: one file, or up to 10
  // (migration 055). Older data without `files` has its one file.
  const MAX_SUBMISSION_FILES = 10;
  const MAX_SUBMISSION_BYTES = 25 * 1024 * 1024;
  const SUBMISSION_ACCEPT = ".pdf,.doc,.docx,.jpg,.jpeg,.png";
  function submissionFiles(s) {
    if (!s) return [];
    if (Array.isArray(s.files) && s.files.length) return s.files;
    return s.filename ? [{ filename: s.filename, originalName: s.originalName }] : [];
  }
  function submissionFilesHtml(s) {
    return submissionFiles(s)
      .map((f) => `<a href="${UPLOADS}/submissions/${encodeURIComponent(f.filename)}${TOKEN_Q}" target="_blank" rel="noopener" style="display:block;overflow-wrap:anywhere;"><i class="fa fa-file-arrow-down"></i> ${esc(f.originalName)}</a>`)
      .join("");
  }
  // Checks the chosen files (count, size) and builds the upload form: one
  // file goes as "submission" (as always), several as "submissions".
  function submissionForm(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return { error: "Choose a file first" };
    if (files.length > MAX_SUBMISSION_FILES) return { error: `You can send at most ${MAX_SUBMISSION_FILES} files` };
    const big = files.find((f) => f.size > MAX_SUBMISSION_BYTES);
    if (big) return { error: `"${big.name}" is larger than 25 MB` };
    const form = new FormData();
    if (files.length === 1) form.append("submission", files[0]);
    else files.forEach((f) => form.append("submissions", f));
    return { form };
  }

  // opts.a: the assignment (for "Original submission" / "Resubmission N");
  // opts.messageHeading: whose message s.notes is ("Your message"...).
  function submissionHtml(s, maxScore, opts = {}) {
    return `
      <div class="record-item" style="margin-bottom:6px;">
        <div style="min-width:0;flex:1;">
          ${submissionFilesHtml(s)}
          <div class="av2-sub">${opts.a ? esc(attemptLabel(opts.a, s)) + " · " : ""}Submitted ${esc(new Date(s.submittedAt).toLocaleString())}</div>
          ${noteHtml("message", s.notes, opts.messageHeading || "Message with this submission")}
          ${s.status === "graded" ? `<div class="av2-sub">${isUngraded(maxScore) ? "Reviewed" : `Grade: ${s.score != null ? esc(s.score) : "&mdash;"}${maxScore ? ` / ${esc(maxScore)}` : ""}`}</div>${noteHtml("feedback", s.feedback, "Feedback")}` : ""}
          ${s.status === "returned" ? noteHtml("revision", s.feedback, "Changes requested on this version") : ""}
        </div>
        <span class="pill ${STATUS_PILL[s.status] || "scheduled"}">${esc(stateLabel(s.status, maxScore))}</span>
      </div>`;
  }

  function ensureReviewModal() {
    if (document.getElementById("av2Review")) return;
    const m = document.createElement("div");
    m.className = "modal-overlay";
    m.id = "av2Review";
    m.innerHTML = `
      <div class="modal-box wide" role="dialog" aria-modal="true" aria-labelledby="av2ReviewTitle">
        <button class="close-modal" type="button" aria-label="Close" onclick="closeModal('av2Review')">&times;</button>
        <h3 id="av2ReviewTitle">Review submission</h3>
        <div id="av2ReviewInfo"></div>
        <div class="av2-two" style="margin-top:12px;">
          <div id="av2ScoreWrap"><label for="av2Score" id="av2ScoreLabel">Score</label><input type="number" id="av2Score" step="0.5" min="0"></div>
          <div></div>
        </div>
        <label for="av2Feedback">Feedback</label>
        <textarea id="av2Feedback" dir="auto"></textarea>
        <div class="modal-actions">
          <button type="button" class="btn btn-secondary" id="av2Return">Return for editing</button>
          <button type="button" class="btn" id="av2Grade">Save grade</button>
        </div>
      </div>`;
    document.body.appendChild(m);
  }

  function openReview(a, opts = {}) {
    ensureReviewModal();
    const prior = (a.submissions || []).filter((s) => !s.isCurrent).reverse();
    document.getElementById("av2ReviewInfo").innerHTML = `
      <strong dir="auto">${esc(a.title)}</strong>
      <div class="av2-sub">${esc(a.recipientName)} · due ${esc(day(a.dueDate)) || "no date"}</div>
      <div style="margin-top:10px;">${submissionHtml(a.submission, a.maxScore, { a, messageHeading: `Message from ${a.recipientName || "the recipient"}` })}</div>
      ${a.submission.status === "submitted" ? (() => { const last = prior.find((x) => x.status === "returned" && x.feedback); return last ? noteHtml("revision", last.feedback, "Changes you requested last time") : ""; })() : ""}
      ${prior.length ? `<div class="av2-sub" style="margin:8px 0 4px;font-weight:600;">Previous attempts (${prior.length})</div>${prior.map((s) => submissionHtml(s, a.maxScore, { a, messageHeading: `Message from ${a.recipientName || "the recipient"}` })).join("")}` : ""}`;
    document.getElementById("av2Score").value = a.submission.score != null ? a.submission.score : "";
    const ungraded = isUngraded(a.maxScore);
    const total = a.maxScore != null && Number(a.maxScore) > 0 ? Number(a.maxScore) : null;
    document.getElementById("av2ScoreWrap").style.display = ungraded ? "none" : "";
    document.getElementById("av2ScoreLabel").innerHTML = total ? `Score <span class="av2-hint">(out of ${esc(total)})</span>` : 'Score <span class="av2-hint">(optional)</span>';
    if (total) document.getElementById("av2Score").max = String(total); else document.getElementById("av2Score").removeAttribute("max");
    document.getElementById("av2Grade").textContent = ungraded ? "Mark as reviewed" : "Save grade";
    document.getElementById("av2Feedback").value = a.submission.feedback || "";
    const buttons = [document.getElementById("av2Grade"), document.getElementById("av2Return")];
    buttons.forEach((b) => (b.disabled = false));
    const send = async (path, payload, okMsg) => {
      if (buttons.some((b) => b.disabled)) return;
      buttons.forEach((b) => (b.disabled = true));
      try {
        const r = await apiRequest(`/supervisor/assignments/${Number(a.id)}/${path}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
        if (r) {
          closeModal("av2Review");
          showToast(r.unchanged ? "Nothing changed" : okMsg, "success");
          if (typeof opts.onDone === "function") opts.onDone();
          refreshMounted();
        }
      } finally {
        buttons.forEach((b) => (b.disabled = false));
      }
    };
    document.getElementById("av2Grade").onclick = () => {
      const v = document.getElementById("av2Score").value;
      if (total && (v === "" || Number(v) < 0 || Number(v) > total)) {
        showToast(`Enter a score from 0 to ${total}`, "error");
        document.getElementById("av2Score").focus();
        return;
      }
      send("grade", { score: ungraded || v === "" ? null : Number(v), feedback: document.getElementById("av2Feedback").value }, ungraded ? "Marked as reviewed" : "Grade saved");
    };
    document.getElementById("av2Return").onclick = () => {
      const fb = document.getElementById("av2Feedback").value.trim();
      if (!fb) return showToast("Write what needs to change before returning it", "error");
      send("return", { feedback: fb }, "Returned for editing");
    };
    openModal("av2Review");
  }

  // ---------------------------------------------------------------- received

  let receivedItems = [];

  async function mountReceived(host) {
    injectCss();
    receivedHost = host;
    host.innerHTML = `
      <div class="card-title"><div class="card-title-left"><i class="fa fa-inbox"></i><h2>Assigned to me</h2></div></div>
      <p class="card-subtitle">Assignments your Master Trainer or your ToT sent you.</p>
      <div id="av2RecBody"><div class="av2-empty">Loading...</div></div>`;
    await loadReceived();
  }

  async function loadReceived() {
    const body = receivedHost && receivedHost.querySelector("#av2RecBody");
    if (!body) return;
    const data = await apiRequest("/supervisor/received-assignments");
    if (!data) return;
    receivedItems = data.assignments;
    if (!receivedItems.length) {
      body.innerHTML = `<div class="av2-empty">Nothing assigned to you.</div>`;
      return;
    }
    body.innerHTML = `
      <table class="av2-table">
        <thead><tr><th>Title</th><th>From</th><th>Deadline</th><th>Status</th><th></th></tr></thead>
        <tbody>${receivedItems
          .map((a) => {
            const s = displayStatus(a);
            return `<tr>
              <td><strong dir="auto">${esc(a.title)}</strong>${a.titleAr ? `<div class="av2-sub" dir="rtl" lang="ar">${esc(a.titleAr)}</div>` : ""}</td>
              <td><span dir="auto">${esc(a.trainerName)}</span></td>
              <td data-label="Deadline">${esc(day(a.dueDate)) || "&mdash;"}</td>
              <td><span class="pill ${STATUS_PILL[s] || "pending"}">${esc(stateLabel(s, a.maxScore))}</span>${a.late ? '<span class="av2-late">Late</span>' : ""}</td>
              <td><div class="av2-actions"><button class="btn" type="button" data-open="${Number(a.id)}">Open</button></div></td>
            </tr>`;
          })
          .join("")}</tbody>
      </table>`;
    body.querySelectorAll("[data-open]").forEach((b) => b.addEventListener("click", () => openReceived(receivedItems.find((x) => x.id === Number(b.dataset.open)))));
  }

  function ensureReceivedModal() {
    if (document.getElementById("av2Rec")) return;
    const m = document.createElement("div");
    m.className = "modal-overlay";
    m.id = "av2Rec";
    m.innerHTML = `
      <div class="modal-box wide" role="dialog" aria-modal="true" aria-labelledby="av2RecTitle">
        <button class="close-modal" type="button" aria-label="Close" onclick="closeModal('av2Rec')">&times;</button>
        <h3 id="av2RecTitle" dir="auto"></h3>
        <div id="av2RecInfo"></div>
      </div>`;
    document.body.appendChild(m);
  }

  function openReceived(a) {
    ensureReceivedModal();
    const s = displayStatus(a);
    const canSubmit = !a.submission || a.submission.status === "returned";
    const history = (a.submissions || []).slice().reverse();
    document.getElementById("av2RecTitle").textContent = a.title;
    document.getElementById("av2RecInfo").innerHTML = `
      <div class="av2-sub" style="margin-bottom:10px;">From ${esc(a.trainerName)} · due ${esc(day(a.dueDate)) || "no deadline"} · <span class="pill ${STATUS_PILL[s] || "pending"}">${esc(stateLabel(s, a.maxScore))}</span></div>
      ${leadNoteHtml(a, a.trainerName)}
      ${sentNoteHtml(a, a.trainerName)}
      ${textHtml(a)}
      ${safeUrl(a.contentUrl) ? `<p style="margin:10px 0 0;"><a href="${esc(safeUrl(a.contentUrl))}" target="_blank" rel="noopener noreferrer"><i class="fa fa-play-circle"></i> Open resource link</a></p>` : ""}
      ${(a.attachments || []).length ? `<h5 style="margin:14px 0 4px;font-size:12px;color:var(--muted);text-transform:uppercase;letter-spacing:.04em;">Attachments</h5>${attachmentsHtml(a)}` : ""}
      ${history.length ? `<h5 style="margin:16px 0 6px;font-size:12px;color:var(--muted);text-transform:uppercase;letter-spacing:.04em;">Your submissions</h5>${history.map((x) => submissionHtml(x, a.maxScore, { a, messageHeading: "Your message" })).join("")}` : ""}
      ${canSubmit ? `
        <h5 style="margin:16px 0 6px;font-size:12px;color:var(--muted);text-transform:uppercase;letter-spacing:.04em;">${a.submission ? "Resubmit" : "Submit"}</h5>
        <input type="file" id="av2RecFile" multiple accept="${SUBMISSION_ACCEPT}" aria-label="Files to submit">
        <div class="av2-hint" style="margin:4px 0 8px;">Up to ${MAX_SUBMISSION_FILES} files: PDF, Word, JPG or PNG, 25 MB each.</div>
        <label for="av2RecNotes">Message to ${esc(a.trainerName || "your trainer")} <span class="av2-hint">(optional)</span></label>
        <textarea id="av2RecNotes" dir="auto" placeholder="e.g. what you changed in this version"></textarea>
        <div class="modal-actions"><button type="button" class="btn" id="av2RecSubmit"><i class="fa fa-upload"></i> Submit</button></div>` : ""}`;
    const btn = document.getElementById("av2RecSubmit");
    if (btn) {
      btn.addEventListener("click", async () => {
        const picked = submissionForm(document.getElementById("av2RecFile").files);
        if (picked.error) return showToast(picked.error, "error");
        if (btn.disabled) return;
        const form = picked.form;
        form.append("notes", document.getElementById("av2RecNotes").value);
        btn.disabled = true;
        try {
          const res = await fetch(`${API}/supervisor/received-assignments/${Number(a.id)}/submission`, { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: form });
          const body = await res.json().catch(() => null);
          if (!res.ok) return showToast((body && body.error) || "Submission failed", "error");
          closeModal("av2Rec");
          showToast(body && body.alreadySubmitted ? "Already submitted -- your earlier submission is kept" : "Submitted", "success");
          loadReceived();
        } finally {
          btn.disabled = false;
        }
      });
    }
    openModal("av2Rec");
  }

  window.AssignmentsV2 = { submissionFiles, submissionFilesHtml, submissionForm, SUBMISSION_ACCEPT, MAX_SUBMISSION_FILES, noteHtml, attemptLabel, leadNoteHtml, sentNoteHtml, openCreate, openEdit, mountSent, mountReceived, deleteButtonHtml, attachmentsHtml, textHtml, safeUrl, loadOverviewTable, progressHtml, totalsHtml, toggleButtonHtml, recipientsLabel, STATE_FILTERS, STATUS_LABEL, STATUS_PILL, isUngraded, stateLabel, gradingText, openReceivedById: (id) => { const a = receivedItems.find((x) => x.id === Number(id)); if (a) openReceived(a); }, reloadReceived: loadReceived };
})();
