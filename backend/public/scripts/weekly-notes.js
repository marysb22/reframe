// "Notes this week" -- the same box on every dashboard that receives notes
// (trainee: trainer notes + assignment notes + Calendar notes; ToT: notes
// on the assignments their Master Trainer sent them + their Master
// Trainers' Calendar notes; Master Trainer: their Group's ToTs' Calendar
// notes + notes on assignments sent to them). One Friday->Thursday week
// at a time: a new week starts every Friday, older weeks stay one click
// away (nothing is deleted). A few notes at a time, each clamped to two
// lines. Data: GET /api/profile/weekly-notes?week=YYYY-MM-DD.
//
//   WeeklyNotes.mount(el, {
//     onOpenAssignment(id),          // "Open assignment" on an assignment note
//     allNotes: { label, onClick },  // optional footer link
//     emptyText,                     // optional sentence under "No notes this week"
//   })
(function () {
  "use strict";

  const KINDS = {
    trainer: { label: "Trainer note", icon: "fa-comment-dots" },
    revision: { label: "Changes requested", icon: "fa-pen-to-square" },
    feedback: { label: "Feedback", icon: "fa-circle-check" },
    assignment: { label: "Assignment note", icon: "fa-note-sticky" },
    calendar: { label: "Calendar note", icon: "fa-calendar-day" },
  };
  const PAGE = 3;
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  function injectCss() {
    if (document.getElementById("wn-css")) return;
    const st = document.createElement("style");
    st.id = "wn-css";
    st.textContent = `
      .wn-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin-bottom: 14px; }
      .wn-head h3 { margin: 0; font-size: 14.5px; font-weight: 700; display: flex; align-items: center; gap: 9px; }
      .wn-head h3 i { color: var(--primary); font-size: 13px; }
      .wn-count { font-size: 11px; font-weight: 700; color: var(--primary-dark, var(--primary)); background: rgba(46,125,120,.1); padding: 3px 8px; border-radius: 20px; }
      .wn-nav { display: inline-flex; align-items: center; gap: 2px; background: var(--surface-2, #fafbfa); border: 1px solid var(--border-soft, #eef2f1); border-radius: 999px; padding: 3px; }
      .wn-nav button { width: 28px; height: 28px; border: 0; border-radius: 50%; background: transparent; color: var(--muted); cursor: pointer; font-size: 12px; display: grid; place-items: center; }
      .wn-nav button:hover:not(:disabled) { background: var(--surface, #fff); color: var(--primary); box-shadow: 0 1px 3px rgba(15,27,30,.08); }
      .wn-nav button:disabled { opacity: .35; cursor: default; }
      .wn-week { font-size: 12px; font-weight: 600; color: var(--text); padding: 0 8px; white-space: nowrap; text-align: center; min-width: 150px; }
      .wn-week small { display: block; font-size: 10px; font-weight: 600; letter-spacing: .04em; text-transform: uppercase; color: var(--faint, var(--muted)); line-height: 1.2; }
      .wn-chips { display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 12px; }
      .wn-chip { border: 1px solid var(--border); background: var(--surface, #fff); color: var(--muted); border-radius: 999px; padding: 5px 11px; font-size: 12px; font-weight: 600; cursor: pointer; display: inline-flex; align-items: center; gap: 6px; font-family: inherit; }
      .wn-chip b { font-weight: 700; color: var(--faint, var(--muted)); }
      .wn-chip[aria-pressed="true"] { background: var(--ink, #0F1B1E); border-color: var(--ink, #0F1B1E); color: #fff; }
      .wn-chip[aria-pressed="true"] b { color: rgba(255,255,255,.7); }
      .wn-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; }
      .wn-item { display: grid; grid-template-columns: 34px 1fr; gap: 12px; padding: 13px 2px; border-top: 1px solid var(--border-soft, #eef2f1); }
      .wn-item:first-child { border-top: 0; padding-top: 2px; }
      .wn-ico { width: 34px; height: 34px; border-radius: 10px; display: grid; place-items: center; font-size: 13px; }
      .wn-k-trainer .wn-ico { background: rgba(46,125,120,.1); color: var(--primary); }
      .wn-k-revision .wn-ico { background: var(--warning-bg, #FCF0DC); color: var(--warning, #B5730F); }
      .wn-k-feedback .wn-ico { background: var(--success-bg, #E4F5EA); color: var(--success, #1D7A4C); }
      .wn-main { min-width: 0; }
      .wn-meta { display: flex; align-items: baseline; gap: 6px 8px; flex-wrap: wrap; font-size: 12px; color: var(--faint, var(--muted)); }
      .wn-kind { font-weight: 700; font-size: 11.5px; }
      .wn-k-trainer .wn-kind { color: var(--primary-dark, var(--primary)); }
      .wn-k-revision .wn-kind { color: var(--warning, #B5730F); }
      .wn-k-feedback .wn-kind { color: var(--success, #1D7A4C); }
      .wn-k-assignment .wn-ico { background: rgba(46,125,120,.1); color: var(--primary); }
      .wn-k-assignment .wn-kind { color: var(--primary-dark, var(--primary)); }
      .wn-k-calendar .wn-ico { background: #EEF2FF; color: #4553B5; }
      .wn-k-calendar .wn-kind { color: #4553B5; }
      .wn-on { display: inline-flex; align-items: center; gap: 5px; font-weight: 600; color: var(--text); }
      .wn-modal-bg { position: fixed; inset: 0; background: rgba(16,33,31,.35); z-index: 2000; display: grid; place-items: center; padding: 16px; animation: wn-fade .18s ease; }
      .wn-modal { background: var(--surface, #fff); border-radius: 18px; width: min(480px, 100%); max-height: 86vh; overflow: auto; box-shadow: 0 24px 60px -20px rgba(16,33,31,.45); padding: 22px 22px 18px; color: var(--text); }
      .wn-modal-h { display: flex; gap: 12px; align-items: flex-start; }
      .wn-modal-h .wn-ico { flex: none; background: #EEF2FF; color: #4553B5; }
      .wn-modal-h h3 { margin: 0; font-size: 17px; line-height: 1.35; overflow-wrap: anywhere; }
      .wn-modal-h p { margin: 3px 0 0; font-size: 12.5px; color: var(--muted); }
      .wn-modal-x { margin-left: auto; border: 0; background: transparent; width: 32px; height: 32px; border-radius: 8px; cursor: pointer; color: var(--muted); font-size: 16px; flex: none; }
      .wn-modal-x:hover { background: var(--surface-2, #fafbfa); color: var(--text); }
      .wn-modal-body { margin-top: 14px; font-size: 14px; line-height: 1.6; white-space: pre-wrap; overflow-wrap: anywhere; }
      .wn-modal-empty { margin-top: 14px; font-size: 13px; color: var(--muted); }
      @keyframes wn-fade { from { opacity: 0; } }
      @media (prefers-reduced-motion: reduce) { .wn-modal-bg { animation: none; } }
      .wn-src { color: var(--text); font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%; }
      .wn-time { margin-left: auto; white-space: nowrap; }
      .wn-text { margin-top: 4px; font-size: 13px; line-height: 1.55; color: var(--text); white-space: pre-wrap; overflow-wrap: anywhere; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
      .wn-item.is-open .wn-text { display: block; -webkit-line-clamp: unset; }
      .wn-foot { display: flex; align-items: center; gap: 4px 12px; flex-wrap: wrap; margin-top: 6px; font-size: 12px; color: var(--faint, var(--muted)); }
      .wn-link { border: 0; background: none; padding: 0; color: var(--primary); font: inherit; font-weight: 600; cursor: pointer; }
      .wn-link:hover { text-decoration: underline; }
      .wn-score { font-size: 11px; font-weight: 700; color: var(--success, #1D7A4C); background: var(--success-bg, #E4F5EA); border-radius: 6px; padding: 1px 6px; }
      .wn-more { width: 100%; margin-top: 8px; border: 1px dashed var(--border); background: var(--surface-2, #fafbfa); color: var(--muted); border-radius: 10px; padding: 9px; font-size: 12.5px; font-weight: 600; cursor: pointer; font-family: inherit; }
      .wn-more:hover { color: var(--primary); border-color: var(--primary); }
      .wn-empty { text-align: center; padding: 18px 10px 10px; color: var(--muted); }
      .wn-empty i { font-size: 20px; color: var(--faint, var(--muted)); display: block; margin-bottom: 8px; }
      .wn-empty strong { display: block; color: var(--text); font-size: 13.5px; margin-bottom: 3px; }
      .wn-empty span { font-size: 12.5px; }
      .wn-bottom { display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap; margin-top: 12px; padding-top: 10px; border-top: 1px solid var(--border-soft, #eef2f1); font-size: 11.5px; color: var(--faint, var(--muted)); }
      @media (max-width: 560px) {
        .wn-nav { width: 100%; justify-content: space-between; }
        .wn-week { min-width: 0; flex: 1; }
        .wn-time { margin-left: 0; width: 100%; }
      }`;
    document.head.appendChild(st);
  }

  function parseAt(at) {
    const m = String(at || "").match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/);
    return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) : null;
  }
  function when(at) {
    const d = parseAt(at);
    if (!d) return "";
    return d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" }) + " · " + d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  }
  function dayText(date, time) {
    const m = String(date || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (!m) return "";
    const d = new Date(+m[1], +m[2] - 1, +m[3]);
    let t = d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", year: d.getFullYear() === new Date().getFullYear() ? undefined : "numeric" });
    const tm = String(time || "").match(/^(\d{2}):(\d{2})/);
    if (tm) t += " · " + new Date(2000, 0, 1, +tm[1], +tm[2]).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
    return t;
  }

  // A Calendar note, read in full (title, day, who wrote it, every word).
  function showNote(n) {
    injectCss();
    const prev = document.activeElement;
    const bg = document.createElement("div");
    bg.className = "wn-modal-bg";
    const sub = [dayText(n.date, n.time), n.by ? "by " + n.by : ""].filter(Boolean).join(" · ");
    bg.innerHTML = `<div class="wn-modal" role="dialog" aria-modal="true" aria-labelledby="wn-modal-t">
      <div class="wn-modal-h"><span class="wn-ico"><i class="fa fa-calendar-day"></i></span>
        <div style="min-width:0;"><h3 id="wn-modal-t" dir="auto">${esc(n.title || "Note")}</h3>${sub ? `<p>${esc(sub)}</p>` : ""}</div>
        <button type="button" class="wn-modal-x" aria-label="Close"><i class="fa fa-xmark"></i></button></div>
      ${n.description ? `<div class="wn-modal-body" dir="auto">${esc(n.description)}</div>` : `<div class="wn-modal-empty">No details were added to this note.</div>`}
    </div>`;
    const close = () => { bg.remove(); document.removeEventListener("keydown", onKey); if (prev && prev.focus) prev.focus(); };
    const onKey = (e) => { if (e.key === "Escape") close(); };
    bg.addEventListener("click", (e) => { if (e.target === bg || e.target.closest(".wn-modal-x")) close(); });
    document.addEventListener("keydown", onKey);
    document.body.appendChild(bg);
    bg.querySelector(".wn-modal-x").focus();
  }

  function token() { return localStorage.getItem("token") || localStorage.getItem("reframe_token") || ""; }

  function mount(el, opts = {}) {
    if (!el || el._wn) return el && el._wn;
    injectCss();
    const st = { data: null, filter: "all", showAll: false, open: new Set(), seq: 0, error: null };
    el.innerHTML = `
      <div class="wn-head">
        <h3><i class="fa fa-note-sticky"></i>Notes this week <span class="wn-count" data-wn="count" hidden></span></h3>
        <div class="wn-nav" role="group" aria-label="Choose week">
          <button type="button" data-wn="prev" aria-label="Previous week" title="Previous week"><i class="fa fa-chevron-left"></i></button>
          <span class="wn-week" data-wn="week" aria-live="polite">&mdash;</span>
          <button type="button" data-wn="next" aria-label="Next week" title="Next week" disabled><i class="fa fa-chevron-right"></i></button>
        </div>
      </div>
      <div class="wn-chips" data-wn="chips" hidden></div>
      <div data-wn="body"><div class="empty-state">Loading...</div></div>
      <div class="wn-bottom">
        <span><i class="fa fa-rotate"></i> A new week starts every Friday</span>
        ${opts.allNotes ? `<button type="button" class="wn-link" data-wn="all">${esc(opts.allNotes.label)} <i class="fa fa-arrow-right"></i></button>` : ""}
      </div>`;
    const $ = (k) => el.querySelector(`[data-wn="${k}"]`);

    async function load(week) {
      const seq = ++st.seq;
      try {
        const res = await fetch(`${window.API_BASE || ""}/api/profile/weekly-notes${week ? "?week=" + encodeURIComponent(week) : ""}`, { headers: { Authorization: "Bearer " + token() }, cache: "no-store" });
        if (!res.ok) throw new Error("Couldn't load your notes.");
        const data = await res.json();
        if (seq !== st.seq) return;
        Object.assign(st, { data, filter: "all", showAll: false, open: new Set(), error: null });
      } catch (err) {
        if (seq !== st.seq) return;
        st.error = err.message;
      }
      render();
    }

    function render() {
      const body = $("body");
      if (st.error && !st.data) {
        body.innerHTML = `<div class="wn-empty"><i class="fa fa-triangle-exclamation"></i><strong>${esc(st.error)}</strong></div>`;
        return;
      }
      const data = st.data;
      if (!data) return;
      const notes = data.notes || [];
      const counts = { calendar: 0, assignment: 0, trainer: 0, revision: 0, feedback: 0 };
      notes.forEach((n) => { if (counts[n.kind] != null) counts[n.kind]++; });
      const kinds = Object.keys(counts).filter((k) => counts[k]);
      if (st.filter !== "all" && !counts[st.filter]) st.filter = "all";

      $("week").innerHTML = `<small>${data.isCurrentWeek ? "This week" : "Past week"}</small>${esc(data.label || "")}`;
      $("next").disabled = !data.nextWeek;
      $("count").hidden = !notes.length;
      $("count").textContent = notes.length || "";
      const chips = $("chips");
      chips.hidden = kinds.length < 2;
      chips.innerHTML = kinds.length < 2 ? "" : [["all", "All", notes.length], ...kinds.map((k) => [k, KINDS[k].label, counts[k]])]
        .map(([k, label, c]) => `<button type="button" class="wn-chip" data-wn-filter="${k}" aria-pressed="${st.filter === k}">${esc(label)} <b>${c}</b></button>`)
        .join("");

      if (!notes.length) {
        body.innerHTML = data.isCurrentWeek
          ? `<div class="wn-empty"><i class="fa fa-inbox"></i><strong>No notes this week</strong><span>${esc(opts.emptyText || "Notes written to you will appear here.")}</span></div>`
          : `<div class="wn-empty"><i class="fa fa-inbox"></i><strong>No notes that week</strong><span>Use the arrows to see another week.</span></div>`;
        return;
      }
      const shown = notes.filter((n) => st.filter === "all" || n.kind === st.filter);
      const visible = st.showAll ? shown : shown.slice(0, PAGE);
      body.innerHTML = `<ul class="wn-list">${visible.map((n) => {
        const kind = KINDS[n.kind] || KINDS.trainer;
        const key = n.kind + ":" + n.id;
        const open = st.open.has(key);
        const src = n.kind === "trainer" ? n.by || "Your trainer" : n.kind === "calendar" ? n.title || "Note" : n.assignmentTitle || "Assignment";
        const score = n.score != null ? `<span class="wn-score">${esc(n.score)}${n.maxScore ? " / " + esc(n.maxScore) : ""}</span>` : "";
        const by = n.kind !== "trainer" && n.by ? `<span>by ${esc(n.by)}</span>` : "";
        const forWho = n.kind === "calendar" && n.forName ? `<span><i class="fa fa-user"></i> for ${esc(n.forName)}</span>` : "";
        const on = n.kind === "calendar" && n.noteDate ? `<span class="wn-on"><i class="fa fa-calendar"></i> For ${esc(dayText(n.noteDate, n.noteTime))}</span>` : "";
        const attach = n.attachmentName ? `<span><i class="fa fa-paperclip"></i> ${esc(n.attachmentName)}</span>` : "";
        const openAsg = n.assignmentId && opts.onOpenAssignment ? `<button type="button" class="wn-link" data-wn-asg="${Number(n.assignmentId)}">Open assignment <i class="fa fa-arrow-right"></i></button>` : "";
        return `<li class="wn-item wn-k-${esc(n.kind)}${open ? " is-open" : ""}" data-wn-key="${esc(key)}">
          <span class="wn-ico"><i class="fa ${kind.icon}"></i></span>
          <div class="wn-main">
            <div class="wn-meta"><span class="wn-kind">${kind.label}</span><span class="wn-src" dir="auto" title="${esc(src)}">${esc(src)}</span>${score}<span class="wn-time">${esc(when(n.at))}</span></div>
            ${n.text ? `<div class="wn-text" dir="auto">${esc(n.text)}</div>` : `<div class="wn-text" hidden></div>`}
            <div class="wn-foot"><button type="button" class="wn-link" data-wn-toggle hidden>${open ? "Show less" : "Read more"}</button>${on}${openAsg}${by}${forWho}${attach}</div>
          </div>
        </li>`;
      }).join("")}</ul>${shown.length > PAGE ? `<button type="button" class="wn-more" data-wn="more">${st.showAll ? "Show fewer" : "Show all " + shown.length + " notes"}</button>` : ""}`;
      // "Read more" only where the two-line clamp actually cut text off.
      body.querySelectorAll(".wn-item").forEach((li) => {
        const text = li.querySelector(".wn-text");
        li.querySelector("[data-wn-toggle]").hidden = !(li.classList.contains("is-open") || text.scrollHeight > text.clientHeight + 2);
      });
    }

    el.addEventListener("click", (e) => {
      const t = e.target.closest("button");
      if (!t || !el.contains(t)) return;
      const k = t.dataset.wn;
      if (k === "prev" && st.data) return load(st.data.previousWeek);
      if (k === "next" && st.data && st.data.nextWeek) return load(st.data.nextWeek);
      if (k === "more") { st.showAll = !st.showAll; return render(); }
      if (k === "all" && opts.allNotes) return opts.allNotes.onClick();
      if (t.dataset.wnFilter) { st.filter = t.dataset.wnFilter; st.showAll = false; return render(); }
      if (t.dataset.wnAsg) return opts.onOpenAssignment(Number(t.dataset.wnAsg));
      if (t.hasAttribute("data-wn-toggle")) {
        const key = t.closest(".wn-item").dataset.wnKey;
        st.open.has(key) ? st.open.delete(key) : st.open.add(key);
        render();
      }
    });

    el._wn = { reload: () => load(st.data && !st.data.isCurrentWeek ? st.data.weekStart : null) };
    load();
    return el._wn;
  }

  window.WeeklyNotes = { mount, showNote };
})();
