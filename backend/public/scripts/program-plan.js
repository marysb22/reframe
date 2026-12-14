// Master Trainer -> Insights -> Program Plan (migration 053).
//
// Two plans (Trainees / ToTs), four years each (25% each). The Master
// Trainer writes each year's requirements -- a title, which hours count, how
// many hours -- and sees everyone's progress, computed by the server from the
// hours already logged (src/utils/programPlan.js). Nothing is computed here
// except the live checks while typing (the server checks everything again).
//
// ProgramPlan.mount(container, { api, token })
(function () {
  "use strict";
  const esc = (v) => String(v == null ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const num = (n) => (Number(n) || 0).toLocaleString("en-US", { maximumFractionDigits: 2 });
  const pctText = (p) => (p == null ? "—" : `${Number(p).toLocaleString("en-US", { maximumFractionDigits: 1 })}%`);
  const clamp = (p) => Math.max(0, Math.min(100, Number(p) || 0));
  const toast = (msg, type) => (typeof window.showToast === "function" ? window.showToast(msg, type) : alert(msg));
  const AUD = { trainee: "Trainees", tot: "ToTs" };
  const STATUS = {
    completed: ["Completed", "pp-s-done"],
    on_track: ["On track", "pp-s-ok"],
    behind: ["Behind", "pp-s-behind"],
    not_started: ["Not started", "pp-s-wait"],
    no_plan: ["No plan yet", "pp-s-wait"],
  };
  const MAX_TITLE = 200;
  const MAX_HOURS = 5000;

  function injectCss() {
    if (document.getElementById("pp-css")) return;
    const st = document.createElement("style");
    st.id = "pp-css";
    st.textContent = `
      .pp { display: flex; flex-direction: column; gap: 16px; }
      .pp-card { background: var(--surface); border: 1px solid var(--border-soft, var(--border)); border-radius: var(--radius-lg, 22px); box-shadow: var(--shadow-card); padding: 20px 22px; min-width: 0; }
      .pp-head h2 { margin: 0; font-size: 19px; display: flex; align-items: center; gap: 10px; }
      .pp-head h2 i { color: var(--primary); }
      .pp-sub { margin: 6px 0 0; font-size: 13px; color: var(--muted); line-height: 1.55; }
      .pp-bar-row { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; justify-content: space-between; margin-top: 14px; }
      .pp-seg { display: inline-flex; background: var(--surface-2); border: 1px solid var(--border); border-radius: 999px; padding: 3px; gap: 2px; }
      .pp-seg button { margin: 0; width: auto; border: 0; background: transparent; color: var(--muted); font: inherit; font-size: 13px; font-weight: 700; padding: 7px 14px; border-radius: 999px; cursor: pointer; }
      .pp-seg button[aria-pressed="true"] { background: var(--surface); color: var(--text); box-shadow: 0 1px 3px rgba(0,0,0,.08); }
      .pp-years { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; }
      .pp-year { all: unset; box-sizing: border-box; cursor: pointer; background: var(--surface); border: 1.5px solid var(--border); border-radius: 14px; padding: 12px 14px; display: flex; flex-direction: column; gap: 4px; min-width: 0; }
      .pp-year:hover { border-color: var(--primary); }
      .pp-year:focus-visible { outline: 2px solid var(--primary); outline-offset: 2px; }
      .pp-year[aria-selected="true"] { border-color: var(--primary); background: rgba(46,125,120,.06); }
      .pp-year b { font-size: 14px; color: var(--text); }
      .pp-year span { font-size: 12px; color: var(--muted); }
      .pp-year .pp-share { font-size: 11px; font-weight: 700; color: var(--primary); }
      .pp-badge { display: inline-block; font-size: 10.5px; font-weight: 700; border-radius: 999px; padding: 1px 8px; background: var(--surface-2); color: var(--muted); border: 1px solid var(--border); width: fit-content; }
      .pp-badge.warn { background: #FCF0DC; color: #95600C; border-color: #F2D9A9; }
      .pp-table { width: 100%; border-collapse: collapse; font-size: 13.5px; }
      .pp-table th { text-align: left; font-size: 11px; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); font-weight: 700; padding: 8px 6px; border-bottom: 1px solid var(--border); white-space: nowrap; }
      .pp-table td { padding: 8px 6px; border-bottom: 1px solid var(--border-soft, var(--border)); vertical-align: top; }
      .pp-table input, .pp-table select { width: 100%; margin: 0; padding: 9px 10px; border: 1px solid var(--border); border-radius: 10px; font: inherit; font-size: 13.5px; background: var(--surface); color: var(--text); box-sizing: border-box; }
      .pp-table input.pp-bad, .pp-table select.pp-bad { border-color: var(--danger, #B3372E); background: var(--danger-bg, #FBEAE8); }
      .pp-err { color: var(--danger, #B3372E); font-size: 11.5px; margin-top: 3px; }
      .pp-num { width: 110px; }
      .pp-act { width: 1%; white-space: nowrap; }
      .pp-icon { margin: 0; width: 32px; height: 32px; border: 1px solid var(--border); background: var(--surface); border-radius: 9px; cursor: pointer; color: var(--muted); display: inline-grid; place-items: center; }
      .pp-icon:hover { color: var(--text); border-color: var(--text); }
      .pp-icon:disabled { opacity: .35; cursor: default; }
      .pp-icon.pp-del:hover { color: var(--danger, #B3372E); border-color: var(--danger, #B3372E); }
      .pp-tools { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-top: 12px; }
      .pp-btn { margin: 0; width: auto; border: 1px solid var(--border); background: var(--surface); color: var(--text); font: inherit; font-size: 13px; font-weight: 700; padding: 9px 14px; border-radius: 10px; cursor: pointer; display: inline-flex; gap: 7px; align-items: center; }
      .pp-btn:hover { border-color: var(--text); }
      .pp-btn.primary { background: var(--primary); border-color: var(--primary); color: #fff; }
      .pp-btn.primary:hover { filter: brightness(.95); }
      .pp-btn:disabled { opacity: .55; cursor: default; }
      .pp-total { margin-left: auto; font-size: 13px; color: var(--muted); }
      .pp-total b { color: var(--text); font-size: 15px; }
      .pp-note { font-size: 12.5px; color: var(--muted); display: flex; gap: 8px; align-items: flex-start; line-height: 1.5; margin-top: 10px; }
      .pp-note i { color: var(--primary); margin-top: 2px; }
      .pp-note.warn i { color: #B5730F; }
      .pp-dirty { font-size: 12px; font-weight: 700; color: #95600C; }
      .pp-preview { margin-top: 10px; padding: 10px 12px; border-radius: 10px; background: rgba(46,125,120,.07); font-size: 13px; }
      .pp-empty { text-align: center; color: var(--muted); padding: 26px 10px; font-size: 13.5px; }
      .pp-kpis { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 10px; }
      .pp-kpi { background: var(--surface); border: 1px solid var(--border-soft, var(--border)); border-radius: 14px; padding: 12px 14px; }
      .pp-kpi label { font-size: 11px; font-weight: 700; color: var(--muted); text-transform: uppercase; letter-spacing: .05em; }
      .pp-kpi div { font-size: 24px; font-weight: 800; margin-top: 4px; font-variant-numeric: tabular-nums; }
      .pp-prog { display: flex; align-items: center; gap: 8px; min-width: 110px; }
      .pp-prog .pp-track { flex: 1; height: 7px; border-radius: 999px; background: var(--border-soft, #eef2f1); overflow: hidden; position: relative; }
      .pp-prog .pp-fill { display: block; height: 100%; background: var(--primary); border-radius: 999px; }
      .pp-prog .pp-exp { position: absolute; top: -2px; bottom: -2px; width: 2px; background: var(--text); opacity: .45; }
      .pp-prog b { font-size: 12.5px; font-variant-numeric: tabular-nums; min-width: 42px; text-align: right; }
      .pp-yr { font-size: 12px; font-variant-numeric: tabular-nums; color: var(--muted); text-align: center; }
      .pp-pill { display: inline-block; font-size: 11.5px; font-weight: 700; border-radius: 999px; padding: 2px 9px; white-space: nowrap; }
      .pp-s-done { background: #E4F5EA; color: #1D7A4C; }
      .pp-s-ok { background: #E8F1FB; color: #2563a8; }
      .pp-s-behind { background: #FCF0DC; color: #95600C; }
      .pp-s-wait { background: var(--surface-2); color: var(--muted); }
      .pp-tag { display: inline-block; margin-left: 6px; font-size: 10.5px; font-weight: 600; color: var(--muted); border: 1px solid var(--border); border-radius: 999px; padding: 0 7px; }
      .pp-person { all: unset; cursor: pointer; font-weight: 700; color: var(--text); }
      .pp-person:hover, .pp-person:focus-visible { text-decoration: underline; color: var(--primary); }
      .pp-filters { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin: 4px 0 10px; }
      .pp-filters input, .pp-filters select { margin: 0; padding: 8px 11px; border: 1px solid var(--border); border-radius: 10px; font: inherit; font-size: 13px; background: var(--surface); color: var(--text); }
      .pp-filters input { flex: 1 1 200px; min-width: 0; }
      .pp-pager { display: flex; justify-content: space-between; align-items: center; margin-top: 10px; font-size: 12.5px; color: var(--muted); gap: 8px; flex-wrap: wrap; }
      .pp-detail-year { border: 1px solid var(--border); border-radius: 14px; padding: 12px 14px; margin-top: 10px; }
      .pp-detail-year h4 { margin: 0 0 8px; font-size: 14px; display: flex; justify-content: space-between; gap: 8px; }
      .pp-req { display: grid; grid-template-columns: minmax(0, 1fr) 160px; gap: 10px; align-items: center; padding: 6px 0; border-top: 1px solid var(--border-soft, var(--border)); font-size: 13px; }
      .pp-req small { display: block; color: var(--muted); font-size: 11.5px; }
      .pp-wrap { overflow-x: auto; }
      @media (max-width: 900px) { .pp-years { grid-template-columns: repeat(2, minmax(0, 1fr)); } .pp-kpis { grid-template-columns: repeat(2, minmax(0, 1fr)); } .pp-hide-sm { display: none; } }
    `;
    document.head.appendChild(st);
  }

  function mount(root, { api, token }) {
    injectCss();
    const st = {
      audience: "trainee",
      view: "plan",
      year: 1,
      plan: null, // server plan for the audience
      rows: null, // the year being edited: [{ id, title, hourKind, requiredHours }]
      base: null, // version the edit started from
      errors: [], // [{ index, field, message }]
      dirty: false,
      preview: null,
      saving: false,
      progress: null,
      q: { search: "", status: "", page: 1 },
      detail: null,
      seq: 0,
    };

    async function call(path, opts = {}) {
      const res = await fetch(`${api}/master-trainer${path}`, {
        method: opts.method || "GET",
        headers: { Authorization: `Bearer ${token}`, ...(opts.body ? { "Content-Type": "application/json" } : {}) },
        body: opts.body ? JSON.stringify(opts.body) : undefined,
      });
      let body = null;
      try { body = await res.json(); } catch (_) { /* empty */ }
      return { status: res.status, body: body || {} };
    }

    const kindLabel = (code) => {
      const k = (st.plan && st.plan.hourKinds || []).find((x) => x.code === code);
      return k ? k.label + (k.active ? "" : " (no longer used)") : code;
    };

    // ---- leaving with unsaved changes ---------------------------------------
    function okToLeave() {
      return !st.dirty || window.confirm(`Year ${st.year} has changes that aren't saved. Leave without saving?`);
    }
    window.addEventListener("beforeunload", (e) => {
      if (st.dirty && root.isConnected) { e.preventDefault(); e.returnValue = ""; }
    });

    // ---- loading ------------------------------------------------------------
    async function loadPlan() {
      const seq = ++st.seq;
      root.innerHTML = `<div class="pp"><div class="pp-card pp-empty">Loading the plan...</div></div>`;
      const r = await call(`/program-plan?audience=${st.audience}`);
      if (seq !== st.seq) return;
      if (r.status !== 200) return renderError(r.body.error || "Couldn't load the plan. Please try again.");
      st.plan = r.body;
      if (st.plan.supported === false) return renderError(st.plan.error || "The Program Plan isn't available yet.");
      startEdit(st.year);
      render();
    }
    async function loadProgress() {
      const seq = ++st.seq;
      const q = new URLSearchParams({ audience: st.audience, page: String(st.q.page), pageSize: "25" });
      if (st.q.search) q.set("search", st.q.search);
      if (st.q.status) q.set("status", st.q.status);
      const r = await call(`/program-plan/progress?${q}`);
      if (seq !== st.seq) return;
      if (r.status !== 200) return renderError(r.body.error || "Couldn't load the progress. Please try again.");
      if (r.body.supported === false) return renderError(r.body.error);
      st.progress = r.body;
      render();
    }

    function startEdit(year) {
      st.year = year;
      const y = st.plan.years[year - 1];
      st.rows = y.items.map((i) => ({ id: i.id, title: i.title, hourKind: i.hourKind, requiredHours: String(i.requiredHours) }));
      st.base = y.version;
      st.errors = [];
      st.dirty = false;
      st.preview = null;
    }

    // ---- live checks (the same rules as the server) ---------------------------
    function check(rows) {
      const errs = [];
      const seen = new Map();
      const kinds = new Set((st.plan.hourKinds || []).map((k) => k.code));
      rows.forEach((r, index) => {
        const t = String(r.title || "").replace(/\s+/g, " ").trim();
        if (!t) errs.push({ index, field: "title", message: "Write a title" });
        else if (t.length > MAX_TITLE) errs.push({ index, field: "title", message: `At most ${MAX_TITLE} characters` });
        else {
          const k = t.toLocaleLowerCase();
          if (seen.has(k)) errs.push({ index, field: "title", message: `Same title as row ${seen.get(k) + 1}` });
          else seen.set(k, index);
        }
        if (!r.hourKind) errs.push({ index, field: "hourKind", message: "Choose which hours count" });
        else if (!kinds.has(r.hourKind)) errs.push({ index, field: "hourKind", message: "This kind of hours isn't available" });
        const raw = String(r.requiredHours == null ? "" : r.requiredHours).trim().replace(",", ".");
        const h = Number(raw);
        if (!raw || !Number.isFinite(h)) errs.push({ index, field: "requiredHours", message: "Write the number of hours" });
        else if (h <= 0) errs.push({ index, field: "requiredHours", message: "Hours must be more than 0" });
        else if (h > MAX_HOURS) errs.push({ index, field: "requiredHours", message: `At most ${MAX_HOURS} hours` });
        else if (Math.abs(Math.round(h * 100) / 100 - h) > 1e-9) errs.push({ index, field: "requiredHours", message: "Use at most 2 decimals (e.g. 1.5)" });
      });
      return errs;
    }
    const payload = () => st.rows.map((r) => ({ id: r.id || null, title: r.title, hourKind: r.hourKind, requiredHours: String(r.requiredHours).trim().replace(",", ".") }));
    const total = () => st.rows.reduce((s, r) => s + (Number(String(r.requiredHours).replace(",", ".")) || 0), 0);

    // ---- rendering ------------------------------------------------------------
    function renderError(msg) {
      root.innerHTML = `<div class="pp">${headHtml()}<div class="pp-card pp-empty"><i class="fa fa-circle-info"></i> ${esc(msg)}</div></div>`;
      bindHead();
    }

    function headHtml() {
      const g = st.plan && st.plan.groupName ? ` · <b>${esc(st.plan.groupName)}</b>` : "";
      return `<div class="pp-card pp-head">
        <h2><i class="fa fa-route" aria-hidden="true"></i> Program Plan</h2>
        <p class="pp-sub">What each year of the 4-year program requires${g}. Each year is <b>25%</b> of the plan. Progress is counted automatically from the hours already logged -- nobody has to enter anything extra.</p>
        <div class="pp-bar-row">
          <div class="pp-seg" role="group" aria-label="Whose plan">
            ${Object.entries(AUD).map(([k, l]) => `<button type="button" data-pp-aud="${k}" aria-pressed="${st.audience === k}">${l}</button>`).join("")}
          </div>
          <div class="pp-seg" role="group" aria-label="View">
            <button type="button" data-pp-view="plan" aria-pressed="${st.view === "plan"}"><i class="fa fa-pen-to-square"></i> Plan</button>
            <button type="button" data-pp-view="progress" aria-pressed="${st.view === "progress"}"><i class="fa fa-chart-line"></i> Progress</button>
          </div>
        </div>
      </div>`;
    }

    function render() {
      if (st.view === "progress") return renderProgress();
      const years = st.plan.years;
      const yearCards = years
        .map((y) => {
          const isSel = y.year === st.year;
          const n = isSel ? st.rows.length : y.items.length;
          const hrs = isSel ? total() : y.totalHours;
          return `<button type="button" class="pp-year" role="tab" aria-selected="${isSel}" data-pp-year="${y.year}">
            <b>Year ${y.year}${isSel && st.dirty ? ' <span class="pp-dirty">• unsaved</span>' : ""}</b>
            <span class="pp-share">25% of the plan</span>
            ${n ? `<span>${n} requirement${n === 1 ? "" : "s"} · ${num(hrs)} h</span>` : `<span class="pp-badge warn">Not set yet</span>`}
          </button>`;
        })
        .join("");
      const errAt = (i, f) => st.errors.find((e) => e.index === i && e.field === f);
      const kinds = st.plan.hourKinds || [];
      const sharedKinds = new Set();
      const countByKind = {};
      st.rows.forEach((r) => { if (r.hourKind) countByKind[r.hourKind] = (countByKind[r.hourKind] || 0) + 1; });
      Object.entries(countByKind).forEach(([k, c]) => { if (c > 1) sharedKinds.add(k); });
      const rowsHtml = st.rows
        .map((r, i) => {
          const et = errAt(i, "title"), ek = errAt(i, "hourKind"), eh = errAt(i, "requiredHours");
          const opts = [`<option value="">Choose...</option>`]
            .concat(kinds.map((k) => `<option value="${esc(k.code)}"${k.code === r.hourKind ? " selected" : ""}>${esc(k.label)}${k.active ? "" : " (no longer used)"}</option>`))
            .join("");
          return `<tr data-pp-row="${i}">
            <td><input type="text" data-pp-f="title" maxlength="${MAX_TITLE}" dir="auto" value="${esc(r.title)}" placeholder="e.g. Foundation training" aria-label="Title of requirement ${i + 1}" class="${et ? "pp-bad" : ""}">${et ? `<div class="pp-err">${esc(et.message)}</div>` : ""}</td>
            <td><select data-pp-f="hourKind" aria-label="Which hours count for requirement ${i + 1}" class="${ek ? "pp-bad" : ""}">${opts}</select>${ek ? `<div class="pp-err">${esc(ek.message)}</div>` : ""}</td>
            <td class="pp-num"><input type="number" inputmode="decimal" min="0.25" max="${MAX_HOURS}" step="0.25" data-pp-f="requiredHours" value="${esc(r.requiredHours)}" placeholder="Hours" aria-label="Hours for requirement ${i + 1}" class="${eh ? "pp-bad" : ""}">${eh ? `<div class="pp-err">${esc(eh.message)}</div>` : ""}</td>
            <td class="pp-act">
              <button type="button" class="pp-icon" data-pp-move="-1" title="Move up" aria-label="Move up"${i === 0 ? " disabled" : ""}><i class="fa fa-arrow-up"></i></button>
              <button type="button" class="pp-icon" data-pp-move="1" title="Move down" aria-label="Move down"${i === st.rows.length - 1 ? " disabled" : ""}><i class="fa fa-arrow-down"></i></button>
              <button type="button" class="pp-icon pp-del" data-pp-del title="Remove" aria-label="Remove requirement ${i + 1}"><i class="fa fa-trash"></i></button>
            </td>
          </tr>`;
        })
        .join("");
      const prev = st.year > 1 ? st.plan.years[st.year - 2] : null;
      const others = st.plan.otherGroups || [];
      const generalErr = st.errors.find((e) => e.index == null);
      root.innerHTML = `<div class="pp">${headHtml()}
        <div class="pp-years" role="tablist" aria-label="Program years">${yearCards}</div>
        <div class="pp-card">
          <h3 style="margin:0 0 4px;font-size:15.5px;">Year ${st.year} requirements <span style="font-weight:600;color:var(--muted);font-size:13px;">(${AUD[st.audience]})</span></h3>
          <p class="pp-sub" style="margin:0 0 8px;">Counted in each person's own Year ${st.year}, from their training start date.</p>
          ${st.rows.length ? `<div class="pp-wrap"><table class="pp-table">
            <thead><tr><th>Title</th><th>Hours that count</th><th class="pp-num">Hours</th><th class="pp-act"><span class="pp-hide-sm">Order</span></th></tr></thead>
            <tbody>${rowsHtml}</tbody></table></div>`
            : `<div class="pp-empty">No requirements for Year ${st.year} yet.<br><br>
                <button type="button" class="pp-btn" data-pp-starter><i class="fa fa-wand-magic-sparkles"></i> Start with Training + Supervision</button></div>`}
          ${sharedKinds.size ? `<div class="pp-note"><i class="fa fa-circle-info"></i><span>${[...sharedKinds].map((k) => `<b>${esc(kindLabel(k))}</b>`).join(", ")}: several requirements use the same hours -- they are filled from the top down, so an hour is never counted twice. Use the arrows to set the order.</span></div>` : ""}
          ${generalErr ? `<div class="pp-err" style="margin-top:8px;">${esc(generalErr.message)}</div>` : ""}
          <div class="pp-tools">
            <button type="button" class="pp-btn" data-pp-add><i class="fa fa-plus"></i> Add requirement</button>
            ${prev && prev.items.length ? `<button type="button" class="pp-btn" data-pp-copy-year><i class="fa fa-copy"></i> Copy Year ${st.year - 1}</button>` : ""}
            ${others.length ? `<select class="pp-btn" data-pp-copy-group aria-label="Copy this year from another Group"><option value="">Copy from another Group...</option>${others.map((g) => `<option value="${Number(g.groupId)}">${esc(g.groupName || "Group " + g.groupId)}</option>`).join("")}</select>` : ""}
            <span class="pp-total">Total <b>${num(total())} h</b></span>
          </div>
          <div class="pp-tools">
            <button type="button" class="pp-btn" data-pp-preview${st.rows.length ? "" : " disabled"}><i class="fa fa-eye"></i> See the effect</button>
            ${st.dirty ? `<button type="button" class="pp-btn" data-pp-undo><i class="fa fa-rotate-left"></i> Undo changes</button>` : ""}
            <button type="button" class="pp-btn primary" data-pp-save${st.dirty && !st.saving ? "" : " disabled"}><i class="fa fa-floppy-disk"></i> ${st.saving ? "Saving..." : `Save Year ${st.year}`}</button>
            ${st.dirty ? `<span class="pp-dirty">Changes not saved yet</span>` : ""}
          </div>
          ${st.preview ? `<div class="pp-preview" data-pp-preview-out>${st.preview}</div>` : ""}
        </div>
      </div>`;
      bindHead();
      bindPlan();
    }

    function renderProgress() {
      const d = st.progress;
      if (!d) {
        root.innerHTML = `<div class="pp">${headHtml()}<div class="pp-card pp-empty">Loading progress...</div></div>`;
        bindHead();
        return;
      }
      const s = d.summary || {};
      const warn = [];
      if (!d.planned) warn.push(`No plan for ${AUD[st.audience]} yet. Open <b>Plan</b> and set the requirements of each year.`);
      else if (s.yearsNotSet && s.yearsNotSet.length) warn.push(`Year ${s.yearsNotSet.join(", Year ")} ${s.yearsNotSet.length === 1 ? "has" : "have"} no requirements yet -- ${s.yearsNotSet.length === 1 ? "it adds" : "they add"} nothing until you set ${s.yearsNotSet.length === 1 ? "it" : "them"}.`);
      if (s.noStartDate) warn.push(`${s.noStartDate} ${s.noStartDate === 1 ? "person has" : "people have"} no training start date, so all their hours count in Year 1. Add the start date on their profile.`);
      const kpi = (label, v) => `<div class="pp-kpi"><label>${label}</label><div>${v}</div></div>`;
      const nowIn = (y) => (y == null ? "—" : y === 0 ? "Not started" : y > 4 ? "Finished" : `Year ${y}`);
      const bar = (p, e) => `<div class="pp-prog"><div class="pp-track"><span class="pp-fill" style="width:${clamp(p)}%"></span>${e != null ? `<span class="pp-exp" style="left:${clamp(e)}%" title="Expected by now: ${pctText(e)}"></span>` : ""}</div><b>${pctText(p)}</b></div>`;
      const rows = (d.items || [])
        .map((p) => {
          // Withdrawn / inactive / suspended people are listed but left out of the averages.
          const [lbl, cls] = p.counted === false ? ["Not counted", "pp-s-wait"] : STATUS[p.status] || ["", ""];
          return `<tr>
            <td><button type="button" class="pp-person" data-pp-person="${Number(p.id)}" dir="auto">${esc(p.name)}</button>${p.tag ? `<span class="pp-tag">${esc(p.tag)}</span>` : ""}${!p.startDate ? `<span class="pp-tag">no start date</span>` : ""}</td>
            <td style="white-space:nowrap;">${nowIn(p.currentYear)}</td>
            <td>${bar(p.overallPct, p.expectedPct)}</td>
            ${p.years.map((y) => `<td class="pp-yr pp-hide-sm">${y.set ? pctText(y.pct) : "—"}</td>`).join("")}
            <td><span class="pp-pill ${cls}">${lbl}</span></td>
          </tr>`;
        })
        .join("");
      const by = (s.byYear || []).map((y) => `<div class="pp-year" style="cursor:default;"><b>Year ${y.year}</b>${y.set ? `<span>Average ${pctText(y.averagePct)}</span><span>${y.completed} completed</span>` : `<span class="pp-badge warn">Not set yet</span>`}</div>`).join("");
      root.innerHTML = `<div class="pp">${headHtml()}
        ${warn.map((w) => `<div class="pp-card" style="padding:12px 16px;"><div class="pp-note warn" style="margin:0;"><i class="fa fa-triangle-exclamation"></i><span>${w}</span></div></div>`).join("")}
        <div class="pp-kpis">${kpi(AUD[st.audience] + " counted", num(s.people || 0))}${kpi("Average progress", pctText(s.averagePct))}${kpi("On track", num(s.onTrack || 0))}${kpi("Behind", num(s.behind || 0))}${kpi("Completed", num(s.completed || 0))}</div>
        <div class="pp-years">${by}</div>
        <div class="pp-card">
          <div class="pp-filters">
            <input type="search" data-pp-search placeholder="Search a name" value="${esc(st.q.search)}" aria-label="Search a name">
            <select data-pp-status aria-label="Filter by status"><option value="">Everyone</option>${Object.entries(STATUS).map(([k, [l]]) => `<option value="${k}"${st.q.status === k ? " selected" : ""}>${l}</option>`).join("")}</select>
          </div>
          ${(d.items || []).length ? `<div class="pp-wrap"><table class="pp-table">
            <thead><tr><th>Name</th><th>Now in</th><th>Progress <span style="text-transform:none;font-weight:600;">(| = expected by now)</span></th><th class="pp-hide-sm" style="text-align:center;">Y1</th><th class="pp-hide-sm" style="text-align:center;">Y2</th><th class="pp-hide-sm" style="text-align:center;">Y3</th><th class="pp-hide-sm" style="text-align:center;">Y4</th><th>Status</th></tr></thead>
            <tbody>${rows}</tbody></table></div>
            <div class="pp-pager"><span>${num(d.total)} ${d.total === 1 ? "person" : "people"}</span><span>
              <button type="button" class="pp-btn" data-pp-page="-1"${d.page <= 1 ? " disabled" : ""}>Previous</button>
              Page ${d.page} of ${d.pages}
              <button type="button" class="pp-btn" data-pp-page="1"${d.page >= d.pages ? " disabled" : ""}>Next</button></span></div>`
            : `<div class="pp-empty">${st.q.search || st.q.status ? "Nobody matches." : `No ${AUD[st.audience].toLowerCase()} in your Group yet.`}</div>`}
        </div>
        <div data-pp-detail></div>
      </div>`;
      bindHead();
      bindProgress();
    }

    async function openPerson(id) {
      const box = root.querySelector("[data-pp-detail]");
      box.innerHTML = `<div class="pp-card pp-empty">Loading...</div>`;
      const r = await call(`/program-plan/progress/${st.audience}/${Number(id)}`);
      if (r.status !== 200) { box.innerHTML = `<div class="pp-card pp-empty">${esc(r.body.error || "Couldn't load.")}</div>`; return; }
      const p = r.body.person;
      const label = (code) => { const k = (r.body.hourKinds || []).find((x) => x.code === code); return k ? k.label : code; };
      box.innerHTML = `<div class="pp-card">
        <h3 style="margin:0;font-size:16px;display:flex;justify-content:space-between;gap:8px;"><span dir="auto">${esc(p.name)}</span><span>${pctText(p.overallPct)} <span style="font-weight:600;color:var(--muted);font-size:12.5px;">of the whole plan${p.expectedPct != null ? ` · expected by now ${pctText(p.expectedPct)}` : ""}</span></span></h3>
        ${p.years.map((y) => `<div class="pp-detail-year">
          <h4><span>Year ${y.year}${p.currentYear === y.year ? ` <span class="pp-badge">now</span>` : ""}</span><span>${y.set ? pctText(y.pct) : `<span class="pp-badge warn">Not set yet</span>`}</span></h4>
          ${y.items.map((it) => `<div class="pp-req"><div><span dir="auto">${esc(it.title)}</span><small>${esc(label(it.hourKind))}</small></div>
            <div class="pp-prog"><div class="pp-track"><span class="pp-fill" style="width:${clamp((it.done / it.required) * 100)}%"></span></div><b style="min-width:70px;">${num(it.done)} / ${num(it.required)} h</b></div></div>`).join("")}
        </div>`).join("")}
      </div>`;
      box.scrollIntoView({ behavior: "smooth", block: "start" });
    }

    // ---- events ---------------------------------------------------------------
    function bindHead() {
      root.querySelectorAll("[data-pp-aud]").forEach((b) => b.addEventListener("click", () => {
        if (st.saving || b.dataset.ppAud === st.audience || !okToLeave()) return;
        st.audience = b.dataset.ppAud;
        st.year = 1;
        st.dirty = false;
        st.q = { search: "", status: "", page: 1 };
        if (st.view === "plan") return loadPlan();
        st.progress = null;
        renderProgress();
        loadProgress();
      }));
      root.querySelectorAll("[data-pp-view]").forEach((b) => b.addEventListener("click", () => {
        if (st.saving || b.dataset.ppView === st.view) return;
        if (b.dataset.ppView === "progress" && !okToLeave()) return;
        st.view = b.dataset.ppView;
        if (st.view === "progress") { st.dirty = false; st.progress = null; renderProgress(); loadProgress(); }
        else loadPlan();
      }));
    }

    function readRow(tr) {
      const i = Number(tr.dataset.ppRow);
      const r = st.rows[i];
      tr.querySelectorAll("[data-pp-f]").forEach((el) => { r[el.dataset.ppF] = el.value; });
      return i;
    }

    function bindPlan() {
      root.querySelectorAll("[data-pp-year]").forEach((b) => b.addEventListener("click", () => {
        const y = Number(b.dataset.ppYear);
        if (st.saving || y === st.year || !okToLeave()) return;
        startEdit(y);
        render();
      }));
      root.querySelectorAll("tr[data-pp-row]").forEach((tr) => {
        tr.querySelectorAll("[data-pp-f]").forEach((el) => {
          el.addEventListener("input", () => {
            readRow(tr);
            st.dirty = true;
            st.preview = null;
            const bar = root.querySelector(".pp-total b");
            if (bar) bar.textContent = `${num(total())} h`;
            const save = root.querySelector("[data-pp-save]");
            if (save) save.disabled = false;
          });
          // Only a choice in a list redraws (the "same hours" note may change);
          // redrawing on a text field's change would drop the cursor on Tab.
          if (el.tagName === "SELECT") el.addEventListener("change", () => { readRow(tr); st.dirty = true; if (st.errors.length) st.errors = check(st.rows); render(); });
        });
        tr.querySelectorAll("[data-pp-move]").forEach((b) => b.addEventListener("click", () => {
          const i = readRow(tr);
          const j = i + Number(b.dataset.ppMove);
          if (j < 0 || j >= st.rows.length) return;
          [st.rows[i], st.rows[j]] = [st.rows[j], st.rows[i]];
          st.dirty = true; st.preview = null; st.errors = st.errors.length ? check(st.rows) : [];
          render();
        }));
        tr.querySelector("[data-pp-del]").addEventListener("click", () => {
          const i = readRow(tr);
          st.rows.splice(i, 1);
          st.dirty = true; st.preview = null; st.errors = st.errors.length ? check(st.rows) : [];
          render();
        });
      });
      const add = root.querySelector("[data-pp-add]");
      if (add) add.addEventListener("click", () => {
        const def = (st.plan.hourKinds || [])[0];
        st.rows.push({ id: null, title: "", hourKind: def ? def.code : "", requiredHours: "" });
        st.dirty = true; st.preview = null;
        render();
        const inputs = root.querySelectorAll('[data-pp-f="title"]');
        if (inputs.length) inputs[inputs.length - 1].focus();
      });
      const starter = root.querySelector("[data-pp-starter]");
      if (starter) starter.addEventListener("click", () => {
        const kinds = (st.plan.hourKinds || []).map((k) => k.code);
        const pick = st.audience === "tot" ? [["ToT training", "tot_training"], ["Supervision delivered", "delivered:supervision"]] : [["Training", "training"], ["Supervision", "supervision"]];
        st.rows = pick.filter(([, k]) => kinds.includes(k)).map(([t, k]) => ({ id: null, title: t, hourKind: k, requiredHours: "" }));
        st.dirty = true;
        render();
        const h = root.querySelector('[data-pp-f="requiredHours"]');
        if (h) h.focus();
      });
      const copyYear = root.querySelector("[data-pp-copy-year]");
      if (copyYear) copyYear.addEventListener("click", () => {
        const from = st.plan.years[st.year - 2].items;
        if (st.rows.length && !window.confirm(`Replace the ${st.rows.length} requirement(s) of Year ${st.year} with the ${from.length} of Year ${st.year - 1}? Nothing is saved until you press Save.`)) return;
        st.rows = from.map((i) => ({ id: null, title: i.title, hourKind: i.hourKind, requiredHours: String(i.requiredHours) }));
        keepIds();
        st.dirty = true; st.preview = null; st.errors = [];
        render();
      });
      const copyGroup = root.querySelector("[data-pp-copy-group]");
      if (copyGroup) copyGroup.addEventListener("change", async () => {
        const gid = Number(copyGroup.value);
        if (!gid) return;
        const r = await call(`/program-plan/copy-source?audience=${st.audience}&groupId=${gid}`);
        copyGroup.value = "";
        if (r.status !== 200 || !r.body.years) return toast(r.body.error || "Couldn't read that Group's plan", "error");
        const from = r.body.years[st.year - 1].items;
        if (!from.length) return toast(`That Group has nothing in Year ${st.year} yet`, "error");
        if (st.rows.length && !window.confirm(`Replace the ${st.rows.length} requirement(s) of Year ${st.year} with the ${from.length} from the other Group? Nothing is saved until you press Save.`)) return;
        st.rows = from.map((i) => ({ id: null, title: i.title, hourKind: i.hourKind, requiredHours: String(i.requiredHours) }));
        keepIds();
        st.dirty = true; st.preview = null; st.errors = [];
        render();
      });
      const undo = root.querySelector("[data-pp-undo]");
      if (undo) undo.addEventListener("click", () => { startEdit(st.year); render(); });
      const preview = root.querySelector("[data-pp-preview]");
      if (preview) preview.addEventListener("click", async () => {
        st.errors = check(st.rows);
        if (st.errors.length) return render();
        preview.disabled = true;
        const r = await call(`/program-plan/${st.audience}/${st.year}/preview`, { method: "POST", body: { items: payload() } });
        if (r.status === 400 && r.body.errors) { st.errors = r.body.errors; return render(); }
        if (r.status !== 200) { preview.disabled = false; return toast(r.body.error || "Couldn't calculate", "error"); }
        const b = r.body;
        st.preview = b.people
          ? `<i class="fa fa-eye"></i> With these requirements, your ${AUD[st.audience].toLowerCase()} would be on average <b>${pctText(b.averagePct)}</b> through Year ${st.year}, and <b>${b.completed} of ${b.people}</b> would have completed it. Nothing is saved yet.`
          : `<i class="fa fa-eye"></i> No ${AUD[st.audience].toLowerCase()} in your Group yet.`;
        render();
      });
      const save = root.querySelector("[data-pp-save]");
      if (save) save.addEventListener("click", doSave);
    }

    // A copied list keeps the ids of the rows it replaces where the title matches,
    // so a re-copy edits them instead of hiding and re-adding.
    function keepIds() {
      const cur = st.plan.years[st.year - 1].items;
      const byTitle = new Map(cur.map((i) => [i.title.toLocaleLowerCase(), i.id]));
      st.rows.forEach((r) => { const id = byTitle.get(String(r.title).toLocaleLowerCase()); r.id = id || null; });
    }

    async function doSave() {
      if (st.saving) return;
      const year = st.year; // the year being saved, whatever happens on screen meanwhile
      st.errors = check(st.rows);
      if (st.errors.length) { render(); toast("Please fix the marked rows", "error"); return; }
      const removed = st.plan.years[st.year - 1].items.filter((i) => !st.rows.some((r) => r.id === i.id));
      if (removed.length && !window.confirm(`Remove ${removed.map((i) => `"${i.title}"`).join(", ")} from Year ${st.year}? Logged hours are never touched.`)) return;
      st.saving = true;
      render();
      const audience = st.audience;
      const r = await call(`/program-plan/${audience}/${year}`, { method: "PUT", body: { items: payload(), baseVersion: st.base } });
      st.saving = false;
      if (audience !== st.audience) return; // switched plan meanwhile: that view reloaded itself
      if (r.status === 200) {
        st.plan.years[year - 1] = r.body.year;
        startEdit(year);
        render();
        toast(`Year ${year} saved`, "success");
        return;
      }
      if (r.status === 400 && r.body.errors) { st.errors = r.body.errors; render(); toast(r.body.error || "Please fix the marked rows", "error"); return; }
      if (r.status === 409) {
        render();
        if (window.confirm(`${r.body.error}\n\nReload Year ${st.year} now? (Your unsaved changes will be lost.)`)) { st.dirty = false; loadPlan(); }
        return;
      }
      render();
      toast(r.body.error || "Couldn't save. Please try again.", "error");
    }

    function bindProgress() {
      const s = root.querySelector("[data-pp-search]");
      let t = null;
      if (s) s.addEventListener("input", () => {
        clearTimeout(t);
        t = setTimeout(() => { st.q.search = s.value.trim(); st.q.page = 1; loadProgress().then(() => { const x = root.querySelector("[data-pp-search]"); if (x) { x.focus(); x.setSelectionRange(x.value.length, x.value.length); } }); }, 300);
      });
      const f = root.querySelector("[data-pp-status]");
      if (f) f.addEventListener("change", () => { st.q.status = f.value; st.q.page = 1; loadProgress(); });
      root.querySelectorAll("[data-pp-page]").forEach((b) => b.addEventListener("click", () => { st.q.page += Number(b.dataset.ppPage); loadProgress(); }));
      root.querySelectorAll("[data-pp-person]").forEach((b) => b.addEventListener("click", () => openPerson(b.dataset.ppPerson)));
    }

    loadPlan();
    return {
      reload: () => (st.view === "plan" ? (st.dirty ? null : loadPlan()) : loadProgress()),
      hasUnsavedChanges: () => st.dirty,
    };
  }

  window.ProgramPlan = { mount };
})();
