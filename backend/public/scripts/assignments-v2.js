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
//   AssignmentsV2.mountSent(container)       -- "Assignments I sent" + review
//   AssignmentsV2.mountReceived(container)   -- "Assigned to me" + submit
//   AssignmentsV2.attachmentsHtml(a)         -- download list (any role)
//   AssignmentsV2.textHtml(a)                -- English + optional Arabic
(function () {
  const MAX_FILES = 10;
  const KIND_LABEL = { trainees: "Trainees", tots: "ToTs", master_trainer: "My Master Trainer" };
  const RECIPIENT_LABEL = { trainee: "Trainee", tot: "ToT", master_trainer: "Master Trainer" };
  const STATUS_LABEL = { pending: "Pending", submitted: "Submitted", overdue: "Overdue", completed: "Completed", graded: "Graded", returned: "For editing" };
  const STATUS_PILL = { pending: "pending", submitted: "scheduled", overdue: "overdue", completed: "completed", graded: "completed", returned: "pending" };

  const esc = (s) => escapeHtml(s == null ? "" : String(s));
  const day = (d) => (d ? String(d).slice(0, 10) : "");
  const displayStatus = (a) => (a.submission && a.submission.status === "graded" ? "graded" : a.submission && a.submission.status === "returned" ? "returned" : a.status || "pending");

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
          <div class="av2-two">
            <div><label for="av2Due">Deadline</label><input type="date" id="av2Due"></div>
            <div id="av2LinkWrap"><label for="av2Link">Video / resource link <span class="av2-hint">(optional)</span></label><input type="url" id="av2Link" placeholder="https://..."></div>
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
  }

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

  function renderPick() {
    const r = recipients;
    const pick = document.getElementById("av2Pick");
    if (state.kind === "master_trainer") {
      // A Group may have several Master Trainers; each one gets their own copy.
      pick.innerHTML = masterList(r)
        .map((m) => `<label><input type="checkbox" checked disabled> <span dir="auto">${esc(m.name)}</span></label>`)
        .join("");
      return;
    }
    const people = state.kind === "tots" ? r.tots : r.trainees;
    if (!people.length) {
      pick.innerHTML = `<div class="av2-empty">${state.kind === "tots" ? "No ToTs in your Group yet." : "No trainees assigned to you yet."}</div>`;
      return;
    }
    pick.innerHTML = `
      <div class="av2-pick-head">
        <label style="padding:0;"><input type="checkbox" id="av2All" checked> All</label>
        <input type="search" id="av2Search" placeholder="Search names" aria-label="Search names">
        <span class="av2-count" id="av2Count"></span>
      </div>
      ${people.map((p) => `<label data-name="${esc(p.name.toLowerCase())}"><input type="checkbox" class="av2-person" value="${Number(p.id)}" checked> <span dir="auto">${esc(p.name)}</span></label>`).join("")}`;
    const count = () => {
      const all = pick.querySelectorAll(".av2-person");
      const on = pick.querySelectorAll(".av2-person:checked").length;
      document.getElementById("av2Count").textContent = `${on} of ${all.length} selected`;
      document.getElementById("av2All").checked = on === all.length;
      document.getElementById("av2All").indeterminate = on > 0 && on < all.length;
    };
    pick.onchange = (e) => {
      if (e.target.id === "av2All") pick.querySelectorAll(".av2-person").forEach((c) => (c.checked = e.target.checked));
      count();
    };
    document.getElementById("av2Search").addEventListener("input", (e) => {
      const q = e.target.value.trim().toLowerCase();
      pick.querySelectorAll("label[data-name]").forEach((l) => (l.style.display = !q || l.dataset.name.includes(q) ? "" : "none"));
    });
    count();
  }

  async function openCreate(opts = {}) {
    ensureModal();
    await loadRecipients();
    if (!recipients) return;
    state = { mode: "create", kind: "trainees", editing: null, onDone: opts.onDone, remove: new Set() };
    document.getElementById("av2Form").reset();
    document.getElementById("av2Title").textContent = "New assignment";
    document.getElementById("av2RecipientsBlock").style.display = "";
    document.getElementById("av2RecipientsFixed").style.display = "none";
    document.getElementById("av2LinkWrap").style.display = "";
    document.getElementById("av2Existing").innerHTML = "";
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
    document.getElementById("av2Due").value = day(a.dueDate);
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
    files.forEach((f) => form.append("attachments", f));

    let url = `${API}/supervisor/assignments`;
    let method = "POST";
    if (state.mode === "create") {
      form.append("contentUrl", document.getElementById("av2Link").value.trim());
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
    btn.disabled = true;
    try {
      const res = await fetch(url, { method, headers: { Authorization: `Bearer ${token}` }, body: form });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        showToast((body && body.error) || "Could not save the assignment", "error");
        return;
      }
      closeModal("av2Modal");
      showToast(state.mode === "create" ? `Assignment sent to ${body.createdIds.length} recipient${body.createdIds.length === 1 ? "" : "s"}` : "Assignment updated", "success");
      if (typeof state.onDone === "function") state.onDone(body);
      refreshMounted();
    } finally {
      btn.disabled = false;
    }
  }

  // ------------------------------------------------------------- sent list

  let sentItems = [];
  let sentHost = null;
  let receivedHost = null;

  function refreshMounted() {
    if (sentHost && sentHost.isConnected) loadSent();
    if (receivedHost && receivedHost.isConnected) loadReceived();
  }

  async function mountSent(host, opts = {}) {
    injectCss();
    sentHost = host;
    host.innerHTML = `
      <div class="card-title">
        <div class="card-title-left"><i class="fa fa-paper-plane"></i><h2>${esc(opts.title || "Assignments I sent")}</h2></div>
        <button class="btn" type="button" id="av2NewBtn"><i class="fa fa-plus"></i><span>New assignment</span></button>
      </div>
      <p class="card-subtitle">${esc(opts.subtitle || "Send to chosen trainees or ToTs, review what they submit, and grade.")}</p>
      <div id="av2SentBody"><div class="av2-empty">Loading...</div></div>`;
    host.querySelector("#av2NewBtn").addEventListener("click", () => openCreate());
    await loadSent();
  }

  async function loadSent() {
    const body = sentHost && sentHost.querySelector("#av2SentBody");
    if (!body) return;
    const data = await apiRequest("/supervisor/assignments");
    if (!data) return;
    sentItems = data.assignments;
    if (!sentItems.length) {
      body.innerHTML = `<div class="av2-empty">You haven't sent any assignments yet.</div>`;
      return;
    }
    body.innerHTML = `
      <table class="av2-table">
        <thead><tr><th>Title</th><th>Recipient</th><th>Deadline</th><th>Files</th><th>Status</th><th></th></tr></thead>
        <tbody>${sentItems
          .map((a) => {
            const s = displayStatus(a);
            return `<tr>
              <td><strong dir="auto">${esc(a.title)}</strong>${a.titleAr ? `<div class="av2-sub" dir="rtl" lang="ar">${esc(a.titleAr)}</div>` : ""}</td>
              <td><span dir="auto">${esc(a.recipientName)}</span><div class="av2-sub">${esc(RECIPIENT_LABEL[a.recipientKind] || "")}</div></td>
              <td data-label="Deadline">${esc(day(a.dueDate)) || "&mdash;"}</td>
              <td data-label="Files">${(a.attachments || []).length || "&mdash;"}</td>
              <td><span class="pill ${STATUS_PILL[s] || "pending"}">${esc(STATUS_LABEL[s] || s)}</span></td>
              <td><div class="av2-actions">
                ${a.submission ? `<button class="btn" type="button" data-review="${Number(a.id)}">Review</button>` : ""}
                <button class="btn btn-secondary" type="button" data-edit="${Number(a.id)}">Edit</button>
              </div></td>
            </tr>`;
          })
          .join("")}</tbody>
      </table>`;
    body.querySelectorAll("[data-edit]").forEach((b) => b.addEventListener("click", () => openEdit(sentItems.find((x) => x.id === Number(b.dataset.edit)), { onDone: loadSent })));
    body.querySelectorAll("[data-review]").forEach((b) => b.addEventListener("click", () => openReview(sentItems.find((x) => x.id === Number(b.dataset.review)))));
  }

  // ------------------------------------------------------------------ review

  function submissionHtml(s, maxScore) {
    return `
      <div class="record-item" style="margin-bottom:6px;">
        <div style="min-width:0;">
          <a href="${UPLOADS}/submissions/${encodeURIComponent(s.filename)}${TOKEN_Q}" target="_blank" rel="noopener"><i class="fa fa-file-arrow-down"></i> ${esc(s.originalName)}</a>
          <div class="av2-sub">Submitted ${esc(new Date(s.submittedAt).toLocaleString())}</div>
          ${s.notes ? `<div class="av2-body" dir="auto" style="margin-top:4px;">${esc(s.notes)}</div>` : ""}
          ${s.status === "graded" ? `<div class="av2-sub">Grade: ${s.score != null ? esc(s.score) : "&mdash;"}${maxScore ? ` / ${esc(maxScore)}` : ""}${s.feedback ? ` · ${esc(s.feedback)}` : ""}</div>` : ""}
          ${s.status === "returned" && s.feedback ? `<div class="av2-sub">Changes requested: ${esc(s.feedback)}</div>` : ""}
        </div>
        <span class="pill ${STATUS_PILL[s.status] || "scheduled"}">${esc(STATUS_LABEL[s.status] || s.status)}</span>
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
          <div><label for="av2Score">Score <span class="av2-hint">(optional)</span></label><input type="number" id="av2Score" step="0.5" min="0"></div>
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

  function openReview(a) {
    ensureReviewModal();
    const prior = (a.submissions || []).filter((s) => !s.isCurrent).reverse();
    document.getElementById("av2ReviewInfo").innerHTML = `
      <strong dir="auto">${esc(a.title)}</strong>
      <div class="av2-sub">${esc(a.recipientName)} · due ${esc(day(a.dueDate)) || "no date"}</div>
      <div style="margin-top:10px;">${submissionHtml(a.submission, a.maxScore)}</div>
      ${prior.length ? `<div class="av2-sub" style="margin:8px 0 4px;font-weight:600;">Previous attempts (${prior.length})</div>${prior.map((s) => submissionHtml(s, a.maxScore)).join("")}` : ""}`;
    document.getElementById("av2Score").value = a.submission.score != null ? a.submission.score : "";
    document.getElementById("av2Feedback").value = a.submission.feedback || "";
    const send = async (path, payload, okMsg) => {
      const r = await apiRequest(`/supervisor/assignments/${Number(a.id)}/${path}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
      if (r) {
        closeModal("av2Review");
        showToast(okMsg, "success");
        refreshMounted();
      }
    };
    document.getElementById("av2Grade").onclick = () => {
      const v = document.getElementById("av2Score").value;
      send("grade", { score: v === "" ? null : Number(v), feedback: document.getElementById("av2Feedback").value }, "Grade saved");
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
              <td><span class="pill ${STATUS_PILL[s] || "pending"}">${esc(STATUS_LABEL[s] || s)}</span></td>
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
      <div class="av2-sub" style="margin-bottom:10px;">From ${esc(a.trainerName)} · due ${esc(day(a.dueDate)) || "no deadline"} · <span class="pill ${STATUS_PILL[s] || "pending"}">${esc(STATUS_LABEL[s] || s)}</span></div>
      ${textHtml(a)}
      ${a.contentUrl ? `<p style="margin:10px 0 0;"><a href="${esc(a.contentUrl)}" target="_blank" rel="noopener"><i class="fa fa-play-circle"></i> Open resource link</a></p>` : ""}
      ${(a.attachments || []).length ? `<h5 style="margin:14px 0 4px;font-size:12px;color:var(--muted);text-transform:uppercase;letter-spacing:.04em;">Attachments</h5>${attachmentsHtml(a)}` : ""}
      ${history.length ? `<h5 style="margin:16px 0 6px;font-size:12px;color:var(--muted);text-transform:uppercase;letter-spacing:.04em;">Your submissions</h5>${history.map((x) => submissionHtml(x, a.maxScore)).join("")}` : ""}
      ${canSubmit ? `
        <h5 style="margin:16px 0 6px;font-size:12px;color:var(--muted);text-transform:uppercase;letter-spacing:.04em;">${a.submission ? "Resubmit" : "Submit"}</h5>
        <input type="file" id="av2RecFile" accept=".pdf,.doc,.docx,image/*" aria-label="File to submit">
        <label for="av2RecNotes">Notes <span class="av2-hint">(optional)</span></label>
        <textarea id="av2RecNotes" dir="auto"></textarea>
        <div class="modal-actions"><button type="button" class="btn" id="av2RecSubmit"><i class="fa fa-upload"></i> Submit</button></div>` : ""}`;
    const btn = document.getElementById("av2RecSubmit");
    if (btn) {
      btn.addEventListener("click", async () => {
        const f = document.getElementById("av2RecFile").files[0];
        if (!f) return showToast("Choose a file first", "error");
        const form = new FormData();
        form.append("submission", f);
        form.append("notes", document.getElementById("av2RecNotes").value);
        btn.disabled = true;
        try {
          const res = await fetch(`${API}/supervisor/received-assignments/${Number(a.id)}/submission`, { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: form });
          const body = await res.json().catch(() => null);
          if (!res.ok) return showToast((body && body.error) || "Submission failed", "error");
          closeModal("av2Rec");
          showToast("Submitted", "success");
          loadReceived();
        } finally {
          btn.disabled = false;
        }
      });
    }
    openModal("av2Rec");
  }

  window.AssignmentsV2 = { openCreate, openEdit, mountSent, mountReceived, attachmentsHtml, textHtml, openReceivedById: (id) => { const a = receivedItems.find((x) => x.id === Number(id)); if (a) openReceived(a); }, reloadReceived: loadReceived };
})();
