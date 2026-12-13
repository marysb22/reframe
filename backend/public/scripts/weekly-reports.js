// Trainer (ToT) Monthly Reports -- migration 046, routes/weeklyReports.js.
// One report per calendar month (the code keeps its "week" names; a period
// starting on the 1st is a month, anything else is a legacy weekly report).
//
//   WeeklyReports.mountTot(el, opts)     ToT: write, attach, submit, follow up
//   WeeklyReports.mountReview(el, opts)  Master Trainer: overview, archive, review
//   WeeklyReports.renderDocument(doc)    the report as a document (screen,
//                                        archive and the print page share it)
//   WeeklyReports.fromSnapshot(s, r)     a submitted version -> document input
//
// opts: { api: "<base>/api", base: "<base>", token }
// Every number shown comes from the server: the ToT's live figures while a
// report is editable, the frozen figures of the submitted version after.
// Nothing is computed here except display formatting.
(function () {
  const esc = (v) => String(v == null ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const num = (n) => (Number(n) || 0).toLocaleString("en-US");
  const day = (v) => {
    if (!v) return "";
    const s = String(v).slice(0, 10);
    const d = new Date(`${s}T00:00:00Z`);
    return isNaN(d) ? s : d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
  };
  // DATETIME strings from the server are the database's local time: shown as is.
  const stamp = (v) => {
    if (!v) return "";
    const m = String(v).match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/);
    if (!m) return String(v);
    const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
    return `${d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" })}, ${m[4]}:${m[5]}`;
  };
  const size = (b) => (b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);
  const plural = (n, w) => `${num(n)} ${w}${Number(n) === 1 ? "" : "s"}`;
  // "month" for a monthly report (starts on the 1st), "week" for a legacy weekly one.
  const unitOf = (start) => (String(start || "").slice(8, 10) === "01" || !start ? "month" : "week");

  const FIELDS = [
    { key: "summary", label: "Summary of the month", hint: "What happened this month, in a few sentences. Required to submit (at least 10 characters).", rows: 4, wide: true },
    { key: "activitiesText", label: "Activities and how they went", hint: "Sessions, workshops, follow-ups: what worked and what didn't.", rows: 3 },
    { key: "outcomes", label: "Outcomes and achievements", hint: "Progress you saw in the trainees, milestones reached.", rows: 3 },
    { key: "challenges", label: "Challenges", hint: "Obstacles, absences, logistics, anything that got in the way.", rows: 3 },
    { key: "nextWeekPlan", label: "Plan for next month", hint: "What you will focus on next.", rows: 3 },
    { key: "followUp", label: "Follow-up or support needed", hint: "Anything you need from your Master Trainer.", rows: 3, wide: true },
  ];
  const MAX_TEXT = 10000;
  const STATUS = {
    draft: { label: "Draft", tone: "neutral", icon: "fa-pen" },
    submitted: { label: "Submitted", tone: "info", icon: "fa-paper-plane" },
    under_review: { label: "Under review", tone: "info", icon: "fa-magnifying-glass" },
    changes_requested: { label: "Changes requested", tone: "warn", icon: "fa-rotate-left" },
    reviewed: { label: "Reviewed", tone: "ok", icon: "fa-circle-check" },
    missing: { label: "Not submitted", tone: "danger", icon: "fa-circle-exclamation" },
    none: { label: "Not started", tone: "neutral", icon: "fa-circle" },
  };
  const chip = (s) => {
    const m = STATUS[s] || STATUS.none;
    return `<span class="wr-chip ${m.tone}"><i class="fa ${m.icon}" aria-hidden="true"></i>${esc(m.label)}</span>`;
  };
  const ACTION = {
    created: "Draft started",
    submitted: "Submitted",
    resubmitted: "Resubmitted",
    review_started: "Review started",
    changes_requested: "Changes requested",
    reviewed: "Reviewed",
    no_reviewer: "Submitted -- no active Master Trainer in the Group to notify",
  };
  const ACT_STATUS = { completed: "Completed", upcoming: "Upcoming", not_marked: "Not marked", cancelled: "Cancelled" };

  function injectCss() {
    if (document.getElementById("wr-css")) return;
    const st = document.createElement("style");
    st.id = "wr-css";
    st.textContent = `
      .wr { display: flex; flex-direction: column; gap: 18px; color: var(--text); }
      .wr-card { background: var(--surface); border: 1px solid var(--border-soft, var(--border)); border-radius: var(--radius-lg, 22px); box-shadow: var(--shadow-card); padding: 20px 22px; min-width: 0; }
      .wr-card h3 { margin: 0 0 12px; font-size: 15.5px; display: flex; align-items: center; gap: 9px; }
      .wr-card h3 i { color: var(--primary); }
      .wr-muted { color: var(--muted); font-size: 13px; line-height: 1.5; }
      .wr-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
      .wr-grow { flex: 1 1 auto; min-width: 0; }
      .wr-chip { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; font-weight: 700; padding: 4px 10px; border-radius: 999px; white-space: nowrap; border: 1px solid transparent; }
      .wr-chip.neutral { background: var(--surface-2); color: var(--muted); border-color: var(--border); }
      .wr-chip.info { background: var(--info-bg, #e8f1fb); color: var(--info, #2563a8); }
      .wr-chip.warn { background: var(--warning-bg, #fff4e0); color: var(--warning, #b25e09); }
      .wr-chip.ok { background: var(--success-bg, #e7f6ec); color: var(--success, #1d7a43); }
      .wr-chip.danger { background: var(--danger-bg, #fde8e8); color: var(--danger, #b42318); }
      .wr-btn { all: unset; box-sizing: border-box; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; gap: 7px; font-size: 13px; font-weight: 700; padding: 9px 15px; border-radius: 11px; border: 1px solid var(--border); background: var(--surface); color: var(--text); white-space: nowrap; transition: border-color .15s, background .15s; }
      .wr-btn:hover { border-color: var(--primary); }
      .wr-btn:focus-visible { outline: 2px solid var(--primary); outline-offset: 2px; }
      .wr-btn.primary { background: var(--primary); border-color: var(--primary); color: #fff; }
      .wr-btn.primary:hover { filter: brightness(1.07); }
      .wr-btn.danger { color: var(--danger, #b42318); }
      .wr-btn.sm { padding: 6px 10px; font-size: 12px; border-radius: 9px; }
      .wr-btn[disabled] { opacity: .5; cursor: not-allowed; pointer-events: none; }
      /* Week switcher: one control instead of a column of week cards (scales to any number of weeks). */
      .wr-switch { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: 16px; padding-top: 16px; border-top: 1px solid var(--border-soft, var(--border)); }
      .wr-nav { all: unset; box-sizing: border-box; cursor: pointer; width: 38px; height: 38px; border-radius: 11px; border: 1px solid var(--border); display: inline-flex; align-items: center; justify-content: center; color: var(--text); background: var(--surface); }
      .wr-nav:hover { border-color: var(--primary); }
      .wr-nav:focus-visible { outline: 2px solid var(--primary); outline-offset: 2px; }
      .wr-nav[disabled] { opacity: .4; pointer-events: none; }
      .wr-weekpick { position: relative; }
      .wr-weekpick-btn { all: unset; box-sizing: border-box; cursor: pointer; display: inline-flex; align-items: center; gap: 10px; height: 38px; padding: 0 14px; border: 1px solid var(--border); border-radius: 11px; background: var(--surface); font-weight: 700; font-size: 14px; min-width: 270px; }
      .wr-weekpick-btn:hover, .wr-weekpick-btn[aria-expanded="true"] { border-color: var(--primary); }
      .wr-weekpick-btn:focus-visible { outline: 2px solid var(--primary); outline-offset: 2px; }
      .wr-weekpick-btn > i:first-child { color: var(--primary); }
      .wr-weekpick-btn .wr-caret { margin-inline-start: auto; color: var(--muted); font-size: 11px; }
      .wr-now { font-size: 11px; font-weight: 700; color: var(--primary); background: color-mix(in srgb, var(--primary) 10%, transparent); padding: 2px 8px; border-radius: 99px; }
      .wr-pop { position: absolute; top: calc(100% + 6px); inset-inline-start: 0; z-index: 60; width: min(430px, 90vw); background: var(--surface); border: 1px solid var(--border); border-radius: 14px; box-shadow: 0 18px 44px rgba(15, 23, 42, .18); padding: 6px; }
      .wr-pop-head { display: flex; gap: 4px; padding: 4px 4px 8px; border-bottom: 1px solid var(--border-soft, var(--border)); margin-bottom: 4px; }
      .wr-pop-tab { all: unset; cursor: pointer; font-size: 12.5px; font-weight: 700; color: var(--muted); padding: 5px 10px; border-radius: 99px; }
      .wr-pop-tab[aria-pressed="true"] { background: color-mix(in srgb, var(--primary) 12%, transparent); color: var(--primary); }
      .wr-pop-list { list-style: none; margin: 0; padding: 0; max-height: 340px; overflow-y: auto; overscroll-behavior: contain; }
      .wr-pop-item { all: unset; box-sizing: border-box; cursor: pointer; display: flex; align-items: center; gap: 10px; width: 100%; padding: 9px 10px; border-radius: 9px; font-size: 13.5px; }
      .wr-pop-item:hover, .wr-pop-item:focus-visible { background: var(--surface-2); }
      .wr-pop-item[aria-selected="true"] { background: color-mix(in srgb, var(--primary) 9%, transparent); font-weight: 700; }
      .wr-pop-item .wr-chip { margin-inline-start: auto; }
      .wr-pop-more { all: unset; box-sizing: border-box; cursor: pointer; display: block; width: 100%; text-align: center; padding: 9px; margin-top: 4px; border-top: 1px solid var(--border-soft, var(--border)); font-size: 12.5px; font-weight: 700; color: var(--primary); }
      .wr-pop-empty { padding: 18px; text-align: center; color: var(--muted); font-size: 13px; }

      /* Content + side column (like a pull request: content left, status/review/history right). */
      .wr-split { display: grid; grid-template-columns: minmax(0, 1fr) 340px; gap: 18px; align-items: start; }
      .wr-split > * { min-width: 0; display: flex; flex-direction: column; gap: 18px; }
      .wr-split > aside { position: sticky; top: 16px; }
      .wr-side .wr-card { padding: 18px; }
      .wr-form-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0 18px; }
      .wr-form-grid .wr-wide { grid-column: 1 / -1; }
      /* Side-by-side fields line up: hints take the same height. */
      .wr-form-grid .wr-field:not(.wr-wide) > .wr-muted { min-height: 3em; }
      .wr-attach-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 22px; }
      .wr-attach-grid h4 { margin: 0 0 4px; font-size: 13.5px; display: flex; align-items: center; gap: 8px; }
      .wr-mini-metrics { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
      .wr-mini-metrics .wr-kpi { box-shadow: none; padding: 12px; }
      .wr-mini-metrics .wr-kpi-n { font-size: 20px; }
      .wr-mini-list { list-style: none; margin: 12px 0 0; padding: 0; display: flex; flex-direction: column; gap: 8px; font-size: 13px; }
      .wr-mini-list li { display: flex; gap: 8px; align-items: baseline; }
      .wr-mini-list .wr-muted { white-space: nowrap; font-size: 12px; }
      .wr-kpis { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: 12px; }
      .wr-kpi { all: unset; box-sizing: border-box; background: var(--surface); border: 1px solid var(--border-soft, var(--border)); border-radius: var(--radius-md, 14px); box-shadow: var(--shadow-card); padding: 14px 16px; display: flex; flex-direction: column; gap: 4px; min-width: 0; }
      button.wr-kpi { cursor: pointer; }
      button.wr-kpi:hover { border-color: var(--primary); }
      button.wr-kpi:focus-visible { outline: 2px solid var(--primary); outline-offset: 2px; }
      .wr-kpi-n { font-size: 24px; font-weight: 800; line-height: 1.1; }
      .wr-kpi-l { font-size: 11.5px; font-weight: 700; color: var(--muted); text-transform: uppercase; letter-spacing: .05em; }
      .wr-kpi.warn .wr-kpi-n { color: var(--warning, #b25e09); }
      .wr-kpi.danger .wr-kpi-n { color: var(--danger, #b42318); }
      .wr-kpi.ok .wr-kpi-n { color: var(--success, #1d7a43); }
      .wr-field { display: flex; flex-direction: column; gap: 6px; margin-bottom: 14px; }
      .wr-field label { font-weight: 700; font-size: 13.5px; }
      .wr-field textarea, .wr-input, .wr-select { box-sizing: border-box; width: 100%; font: inherit; font-size: 14px; color: var(--text); background: var(--surface); border: 1px solid var(--border); border-radius: 11px; padding: 10px 12px; line-height: 1.55; }
      .wr-field textarea { resize: vertical; min-height: 70px; unicode-bidi: plaintext; }
      .wr-field textarea:focus, .wr-input:focus, .wr-select:focus { outline: 2px solid color-mix(in srgb, var(--primary) 40%, transparent); border-color: var(--primary); }
      .wr-count { font-size: 11.5px; color: var(--muted); text-align: end; }
      .wr-count.over { color: var(--danger, #b42318); font-weight: 700; }
      .wr-banner { display: flex; gap: 12px; align-items: flex-start; padding: 14px 16px; border-radius: 14px; font-size: 13.5px; line-height: 1.55; }
      .wr-banner i { margin-top: 3px; }
      .wr-banner.warn { background: var(--warning-bg, #fff4e0); color: var(--warning, #8a4a06); }
      .wr-banner.info { background: var(--info-bg, #e8f1fb); color: var(--info, #1f4f86); }
      .wr-banner.ok { background: var(--success-bg, #e7f6ec); color: var(--success, #1d6b3c); }
      .wr-banner.danger { background: var(--danger-bg, #fde8e8); color: var(--danger, #9b1c14); }
      .wr-banner .wr-quote { white-space: pre-wrap; unicode-bidi: plaintext; color: var(--text); background: rgba(255,255,255,.6); border-radius: 10px; padding: 8px 10px; margin-top: 6px; }
      .wr-sticky { position: sticky; bottom: 0; z-index: 2; background: var(--surface); border-top: 1px solid var(--border); margin: 6px -22px -20px; padding: 12px 22px; border-radius: 0 0 var(--radius-lg, 22px) var(--radius-lg, 22px); }
      .wr-dirty { font-size: 12.5px; color: var(--warning, #b25e09); font-weight: 700; }
      .wr-saved { font-size: 12.5px; color: var(--muted); }
      .wr-gallery { display: grid; grid-template-columns: repeat(auto-fill, minmax(170px, 1fr)); gap: 12px; }
      .wr-photo { border: 1px solid var(--border-soft, var(--border)); border-radius: 14px; overflow: hidden; background: var(--surface-2); display: flex; flex-direction: column; min-width: 0; }
      .wr-photo img { width: 100%; aspect-ratio: 4 / 3; object-fit: cover; display: block; background: var(--surface-2); cursor: zoom-in; }
      .wr-photo-body { padding: 8px; display: flex; flex-direction: column; gap: 6px; }
      .wr-photo-body .wr-input { font-size: 12.5px; padding: 7px 9px; }
      .wr-photo-cap { font-size: 12.5px; line-height: 1.45; unicode-bidi: plaintext; white-space: pre-wrap; overflow-wrap: anywhere; }
      .wr-files { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
      .wr-file { display: flex; align-items: center; gap: 10px; padding: 10px 12px; border: 1px solid var(--border-soft, var(--border)); border-radius: 12px; min-width: 0; }
      .wr-file i.fa-file-lines, .wr-file i.fa-file-pdf, .wr-file i.fa-file-word, .wr-file i.fa-file-excel, .wr-file i.fa-file-powerpoint { color: var(--primary); font-size: 18px; }
      .wr-file a { font-weight: 700; color: var(--text); text-decoration: none; overflow-wrap: anywhere; }
      .wr-file a:hover { text-decoration: underline; }
      .wr-drop { border: 2px dashed var(--border); border-radius: 14px; padding: 16px; text-align: center; color: var(--muted); font-size: 13px; }
      .wr-drop.over { border-color: var(--primary); background: color-mix(in srgb, var(--primary) 6%, transparent); }
      .wr-progress { height: 6px; background: var(--surface-2); border-radius: 99px; overflow: hidden; margin-top: 8px; }
      .wr-progress > span { display: block; height: 100%; background: var(--primary); width: 0; transition: width .15s; }
      .wr-table-wrap { overflow-x: auto; }
      .wr-table { width: 100%; border-collapse: collapse; font-size: 13.5px; }
      .wr-table th { text-align: start; font-size: 11.5px; text-transform: uppercase; letter-spacing: .05em; color: var(--muted); font-weight: 700; padding: 8px 10px; border-bottom: 1px solid var(--border); white-space: nowrap; }
      .wr-table td { padding: 10px; border-bottom: 1px solid var(--border-soft, var(--border)); vertical-align: middle; }
      .wr-table tr.wr-click { cursor: pointer; }
      .wr-table tr.wr-click:hover td { background: var(--surface-2); }
      .wr-pager { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-top: 12px; flex-wrap: wrap; }
      .wr-filters { display: grid; grid-template-columns: minmax(180px, 2fr) repeat(4, minmax(120px, 1fr)); gap: 10px; margin-bottom: 14px; }
      .wr-tabs { display: flex; gap: 6px; border-bottom: 1px solid var(--border); margin-bottom: 4px; flex-wrap: wrap; }
      .wr-tab { all: unset; cursor: pointer; padding: 10px 14px; font-weight: 700; font-size: 13.5px; color: var(--muted); border-bottom: 3px solid transparent; margin-bottom: -1px; }
      .wr-tab[aria-selected="true"] { color: var(--primary); border-bottom-color: var(--primary); }
      .wr-tab:focus-visible { outline: 2px solid var(--primary); }
      .wr-timeline { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 10px; }
      .wr-timeline li { display: grid; grid-template-columns: 14px minmax(0, 1fr); gap: 10px; font-size: 13px; }
      .wr-timeline li::before { content: ""; width: 10px; height: 10px; border-radius: 50%; background: var(--primary); margin-top: 5px; }
      .wr-timeline .wr-quote { white-space: pre-wrap; unicode-bidi: plaintext; background: var(--surface-2); border-radius: 10px; padding: 8px 10px; margin-top: 4px; }
      .wr-modal { position: fixed; inset: 0; background: rgba(15, 23, 42, .55); display: grid; place-items: center; z-index: 10000; padding: 16px; }
      .wr-modal-box { background: var(--surface); color: var(--text); border-radius: 18px; max-width: 520px; width: 100%; padding: 22px; box-shadow: 0 20px 60px rgba(0,0,0,.25); }
      .wr-modal-box h3 { margin: 0 0 10px; }
      .wr-lightbox { position: fixed; inset: 0; background: rgba(0,0,0,.88); display: grid; place-items: center; z-index: 10001; padding: 20px; cursor: zoom-out; }
      .wr-lightbox figure { margin: 0; max-width: 96vw; max-height: 92vh; display: flex; flex-direction: column; align-items: center; gap: 10px; }
      .wr-lightbox img { max-width: 96vw; max-height: 82vh; object-fit: contain; border-radius: 8px; }
      .wr-lightbox figcaption { color: #fff; font-size: 14px; text-align: center; unicode-bidi: plaintext; white-space: pre-wrap; }
      .wr-empty { padding: 26px; text-align: center; color: var(--muted); font-size: 13.5px; }
      .wr-skel { height: 14px; border-radius: 7px; background: linear-gradient(90deg, var(--surface-2), var(--border), var(--surface-2)); background-size: 200% 100%; animation: wr-sh 1.2s infinite; margin: 8px 0; }
      @keyframes wr-sh { to { background-position: -200% 0; } }

      /* the document */
      .wr-doc { display: flex; flex-direction: column; gap: 18px; }
      .wr-doc-cover { border-radius: var(--radius-lg, 22px); padding: 22px 24px; background: linear-gradient(135deg, color-mix(in srgb, var(--primary) 92%, #000) 0%, var(--primary) 100%); color: #fff; }
      .wr-doc-cover .wr-eyebrow { font-size: 11.5px; letter-spacing: .12em; text-transform: uppercase; opacity: .85; font-weight: 700; }
      .wr-doc-cover h2 { margin: 6px 0 4px; font-size: 22px; color: #fff; }
      .wr-doc-cover .wr-meta { display: flex; flex-wrap: wrap; gap: 6px 18px; font-size: 13px; opacity: .95; margin-top: 8px; }
      .wr-doc-cover .wr-chip { background: rgba(255,255,255,.18); color: #fff; border-color: rgba(255,255,255,.35); }
      .wr-doc-metrics { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; }
      .wr-doc-section { break-inside: avoid; }
      .wr-doc-text { white-space: pre-wrap; unicode-bidi: plaintext; line-height: 1.65; font-size: 14px; overflow-wrap: anywhere; }
      .wr-doc-text.empty { color: var(--muted); font-style: italic; }
      .wr-doc-prov { font-size: 11.5px; color: var(--muted); line-height: 1.5; }
      .wr-live-tag { font-size: 11px; font-weight: 700; padding: 3px 8px; border-radius: 99px; background: var(--info-bg, #e8f1fb); color: var(--info, #2563a8); }
      /* The written report: one card, sections separated by lines (not one card per section). */
      .wr-doc-body { padding: 0; overflow: hidden; }
      .wr-doc-block { padding: 18px 22px; border-top: 1px solid var(--border-soft, var(--border)); min-width: 0; }
      .wr-doc-block:first-child { border-top: 0; }
      .wr-doc-block h4 { margin: 0 0 8px; font-size: 12px; font-weight: 800; text-transform: uppercase; letter-spacing: .06em; color: var(--muted); display: flex; align-items: center; gap: 8px; }
      .wr-doc-block h4 i { color: var(--primary); font-size: 13px; }
      .wr-doc-cols { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); border-top: 1px solid var(--border-soft, var(--border)); }
      .wr-doc-cols > .wr-doc-block { border-top: 0; }
      .wr-doc-cols > .wr-doc-block:nth-child(n+3) { border-top: 1px solid var(--border-soft, var(--border)); }
      .wr-doc-cols > .wr-doc-block:nth-child(odd) { border-inline-end: 1px solid var(--border-soft, var(--border)); }
      .wr-files-inline { display: flex; flex-wrap: wrap; gap: 8px; }
      .wr-files-inline .wr-file { flex: 1 1 240px; }

      @media (max-width: 1180px) { .wr-split { grid-template-columns: 1fr; } .wr-split > aside { position: static; } }
      @media (max-width: 1100px) { .wr-kpis { grid-template-columns: repeat(3, minmax(0, 1fr)); } .wr-filters { grid-template-columns: 1fr 1fr; } }
      @media (max-width: 900px) { .wr-doc-metrics { grid-template-columns: repeat(2, minmax(0, 1fr)); } .wr-form-grid, .wr-attach-grid, .wr-doc-cols { grid-template-columns: 1fr; } .wr-doc-cols > .wr-doc-block { border-inline-end: 0 !important; } .wr-doc-cols > .wr-doc-block:nth-child(n+2) { border-top: 1px solid var(--border-soft, var(--border)); } }
      @media (max-width: 560px) { .wr-kpis { grid-template-columns: repeat(2, minmax(0, 1fr)); } .wr-filters { grid-template-columns: 1fr; } .wr-card { padding: 16px; } .wr-doc-block { padding: 14px 16px; } .wr-sticky { margin: 6px -16px -16px; padding: 12px 16px; } .wr-gallery { grid-template-columns: repeat(2, minmax(0, 1fr)); } .wr-table .wr-hide-sm { display: none; } .wr-weekpick { flex: 1 1 0; min-width: 0; } .wr-weekpick-btn { width: 100%; min-width: 0; padding: 0 10px; } .wr-weekpick-btn > span:not(.wr-now) { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; } .wr-weekpick-btn .wr-now { display: none; } [data-r="weekstate"] { flex-basis: 100%; } }
    `;
    document.head.appendChild(st);
  }

  // ---- shared -------------------------------------------------------------

  function client(opts) {
    const base = opts.base || window.API_BASE || "";
    const api = opts.api || `${base}/api`;
    const token = opts.token;
    async function call(path, { method = "GET", body } = {}) {
      const res = await fetch(api + path, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (res.status === 401) { window.location.href = "login.html"; throw new Error("Signed out"); }
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        const err = new Error((data && data.error) || "Something went wrong. Try again.");
        err.status = res.status;
        err.data = data;
        throw err;
      }
      return data;
    }
    const fileUrl = (f) => `${base}/uploads/weekly-reports/${encodeURIComponent(f.filename)}?token=${encodeURIComponent(token)}`;
    function upload(path, files, onProgress) {
      return new Promise((resolve, reject) => {
        const fd = new FormData();
        for (const f of files) fd.append("files", f);
        const xhr = new XMLHttpRequest();
        xhr.open("POST", api + path);
        xhr.setRequestHeader("Authorization", `Bearer ${token}`);
        xhr.upload.onprogress = (e) => { if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total); };
        xhr.onload = () => {
          let data = null;
          try { data = JSON.parse(xhr.responseText); } catch {}
          if (xhr.status >= 200 && xhr.status < 300) resolve(data);
          else { const e = new Error((data && data.error) || "Upload failed"); e.status = xhr.status; reject(e); }
        };
        xhr.onerror = () => reject(new Error("Connection lost during the upload"));
        xhr.send(fd);
      });
    }
    return { call, upload, fileUrl, base, token };
  }

  function toast(msg, tone = "info") {
    if (tone === "error" && typeof window.showToast === "function") return window.showToast(msg, "error");
    const el = document.createElement("div");
    el.setAttribute("role", "status");
    el.style.cssText = "position:fixed;bottom:22px;left:50%;transform:translateX(-50%);z-index:10002;padding:11px 18px;border-radius:12px;font-weight:700;font-size:13.5px;box-shadow:0 10px 30px rgba(0,0,0,.18);max-width:90vw;";
    el.style.background = tone === "error" ? "#b42318" : tone === "ok" ? "#1d7a43" : "#1f2937";
    el.style.color = "#fff";
    el.textContent = msg;
    document.body.appendChild(el);
    setTimeout(() => el.remove(), tone === "error" ? 6000 : 3200);
  }

  function confirmBox({ title, html, ok = "Confirm", cancel = "Cancel", tone = "primary" }) {
    return new Promise((resolve) => {
      const m = document.createElement("div");
      m.className = "wr-modal";
      m.innerHTML = `<div class="wr-modal-box" role="dialog" aria-modal="true" aria-labelledby="wr-mt">
        <h3 id="wr-mt">${esc(title)}</h3><div class="wr-muted" style="font-size:14px;">${html}</div>
        <div class="wr-row" style="justify-content:flex-end;margin-top:18px;">
          <button type="button" class="wr-btn" data-r="0">${esc(cancel)}</button>
          <button type="button" class="wr-btn ${tone}" data-r="1">${esc(ok)}</button></div></div>`;
      const done = (v) => { m.remove(); document.removeEventListener("keydown", key); resolve(v); };
      const key = (e) => { if (e.key === "Escape") done(false); };
      m.addEventListener("click", (e) => { const b = e.target.closest("[data-r]"); if (b) done(b.dataset.r === "1"); else if (e.target === m) done(false); });
      document.addEventListener("keydown", key);
      document.body.appendChild(m);
      m.querySelector('[data-r="1"]').focus();
    });
  }

  function lightbox(src, caption) {
    const lb = document.createElement("div");
    lb.className = "wr-lightbox";
    lb.setAttribute("role", "dialog");
    lb.setAttribute("aria-label", "Photo");
    lb.innerHTML = `<figure><img src="${esc(src)}" alt="${esc(caption || "Photo")}">${caption ? `<figcaption dir="auto">${esc(caption)}</figcaption>` : ""}</figure>`;
    const close = () => { lb.remove(); document.removeEventListener("keydown", key); };
    const key = (e) => { if (e.key === "Escape") close(); };
    lb.addEventListener("click", close);
    document.addEventListener("keydown", key);
    document.body.appendChild(lb);
  }

  const docIcon = (name) => {
    const ext = String(name || "").toLowerCase().split(".").pop();
    return ext === "pdf" ? "fa-file-pdf" : ["doc", "docx"].includes(ext) ? "fa-file-word" : ["xls", "xlsx"].includes(ext) ? "fa-file-excel" : ["ppt", "pptx"].includes(ext) ? "fa-file-powerpoint" : "fa-file-lines";
  };

  // ---- the document ---------------------------------------------------------

  // A submitted version (snapshot) + the report's review state -> document input.
  function fromSnapshot(s, report) {
    return {
      authorName: s.author && s.author.name,
      memberCode: s.author && s.author.memberCode,
      groupName: s.group && s.group.name,
      weekLabel: s.week && s.week.label,
      weekStart: s.week && s.week.start,
      weekEnd: s.week && s.week.end,
      version: s.version,
      submittedAt: s.submittedAt,
      computedAt: s.automaticComputedAt,
      status: report ? report.status : "submitted",
      latestVersion: report ? report.version : s.version,
      reviewedByName: report && report.reviewedByName,
      reviewedAt: report && report.reviewedAt,
      reviewComment: report && report.reviewComment,
      content: s.content || {},
      automatic: s.automatic,
      photos: (s.files || []).filter((f) => f.kind === "photo"),
      documents: (s.files || []).filter((f) => f.kind === "document"),
      provenance: s.provenance,
      live: false,
    };
  }

  function metric(n, label, sub, tone = "") {
    return `<div class="wr-kpi ${tone}"><span class="wr-kpi-n">${n}</span><span class="wr-kpi-l">${esc(label)}</span>${sub ? `<span class="wr-muted" style="font-size:12px;">${sub}</span>` : ""}</div>`;
  }

  function automaticHtml(a, { live, compact } = {}) {
    if (!a) return "";
    const act = a.activities || {};
    const att = a.attendance || {};
    const asg = a.assignments || {};
    const unit = unitOf(a.period && a.period.from);
    if (compact) {
      // Side column: four figures + a short list of the period's activities.
      const items = act.items || [];
      return `<section class="wr-card wr-doc-section">
        <h3><i class="fa fa-chart-simple" aria-hidden="true"></i>From the records</h3>
        ${live ? `<p class="wr-muted" style="margin:-6px 0 10px;font-size:12px;">Live now &middot; frozen when you submit.</p>` : ""}
        <div class="wr-mini-metrics">
          ${metric(num(act.total), "Activities", act.total ? `${num(act.completed)} completed` : "")}
          ${metric(att.ratePct == null ? "&ndash;" : `${att.ratePct}%`, "Attendance", att.recorded ? `${num(att.attended)} of ${num(att.recorded)}` : "")}
          ${metric(num(att.absent), "Absences", att.excused ? `${num(att.excused)} excused` : "")}
          ${metric(num(asg.assignments), "Assignments", asg.assignments ? `${num(asg.completed)} of ${num(asg.recipients)} done` : "")}
        </div>
        ${items.length ? `<ul class="wr-mini-list">${items.slice(0, 8).map((i) => `<li><span class="wr-muted">${esc(day(i.date))}</span><span class="wr-grow" dir="auto">${esc(i.title || i.type || "Session")}</span><span class="wr-muted">${esc(ACT_STATUS[i.status] || i.status)}</span></li>`).join("")}${items.length > 8 ? `<li class="wr-muted">+ ${num(items.length - 8)} more</li>` : ""}</ul>`
                       : `<p class="wr-muted" style="margin:12px 0 0;">No training activities this ${unit}.</p>`}
      </section>`;
    }
    const rows = (act.items || []).map((i) => `<tr>
        <td style="white-space:nowrap;">${esc(day(i.date))}${i.time ? ` <span class="wr-muted">${esc(i.time)}</span>` : ""}</td>
        <td dir="auto">${esc(i.title || i.type || "Session")}${i.kind === "o" ? ` <span class="wr-muted">&middot; Group session</span>` : ""}</td>
        <td class="wr-hide-sm" dir="auto">${esc(i.kind === "o" ? plural(i.trainees || 0, "trainee") : i.traineeName || "")}</td>
        <td class="wr-hide-sm">${i.durationMinutes ? `${num(i.durationMinutes)} min` : ""}</td>
        <td>${esc(ACT_STATUS[i.status] || i.status)}</td></tr>`).join("");
    const next = (a.nextWeek && a.nextWeek.items) || [];
    return `
      <section class="wr-card wr-doc-section">
        <h3><i class="fa fa-chart-simple" aria-hidden="true"></i>From the records ${live ? `<span class="wr-live-tag">Live &middot; frozen when you submit</span>` : ""}</h3>
        <div class="wr-doc-metrics">
          ${metric(num(act.total), "Activities", `${num(act.completed)} completed${act.notMarked ? ` &middot; ${num(act.notMarked)} not marked` : ""}${act.cancelled ? ` &middot; ${num(act.cancelled)} cancelled` : ""}`)}
          ${metric(att.ratePct == null ? "&ndash;" : `${att.ratePct}%`, "Attendance", att.recorded ? `${num(att.attended)} of ${num(att.recorded)} recorded` : "No attendance recorded")}
          ${metric(num(att.absent), "Absences", att.excused ? `${num(att.excused)} excused` : "")}
          ${metric(num(asg.assignments), "Assignments due", asg.assignments ? `${num(asg.completed)} of ${num(asg.recipients)} completed` : "")}
        </div>
        ${rows ? `<div class="wr-table-wrap" style="margin-top:14px;"><table class="wr-table"><thead><tr><th>Date</th><th>Activity</th><th class="wr-hide-sm">Trainees</th><th class="wr-hide-sm">Length</th><th>Status</th></tr></thead><tbody>${rows}</tbody></table></div>`
               : `<p class="wr-muted" style="margin:12px 0 0;">No training activities credited to this trainer in the Group this ${unit}.</p>`}
        ${next.length ? `<p class="wr-muted" style="margin:14px 0 6px;font-weight:700;">Already scheduled for next ${unit}</p><ul style="margin:0;padding-inline-start:18px;font-size:13.5px;line-height:1.7;">${next.map((i) => `<li>${esc(day(i.date))}${i.time ? ` ${esc(i.time)}` : ""} &middot; <span dir="auto">${esc(i.title || i.type || "Session")}</span></li>`).join("")}</ul>` : ""}
      </section>`;
  }

  function renderDocument(d, c, { forPrint = false, withAutomatic = true } = {}) {
    const text = (k) => {
      const v = (d.content && d.content[k]) || "";
      return v.trim() ? `<div class="wr-doc-text" dir="auto">${esc(v)}</div>` : `<div class="wr-doc-text empty">Not filled in</div>`;
    };
    const block = (k, icon, label) => `<div class="wr-doc-block"><h4><i class="fa ${icon}" aria-hidden="true"></i>${esc(label)}</h4>${text(k)}</div>`;
    const photos = d.photos || [];
    const docs = d.documents || [];
    const latest = d.live || !d.latestVersion || d.version === d.latestVersion;
    const statusLine = latest && d.status === "reviewed" ? `Reviewed${d.reviewedByName ? ` by ${esc(d.reviewedByName)}` : ""}${d.reviewedAt ? `, ${esc(stamp(d.reviewedAt))}` : ""}` : "";
    return `<div class="wr-doc">
      <header class="wr-doc-cover">
        <div class="wr-eyebrow">${unitOf(d.weekStart) === "month" ? "Monthly" : "Weekly"} Training Report</div>
        <h2 dir="auto">${esc(d.authorName || "")}</h2>
        <div class="wr-row">${chip(d.live ? d.status || "draft" : d.version < d.latestVersion ? "submitted" : d.status)}${d.version ? `<span class="wr-chip neutral" style="background:rgba(255,255,255,.18);color:#fff;border-color:rgba(255,255,255,.35);">Version ${num(d.version)}${d.latestVersion > d.version ? ` of ${num(d.latestVersion)}` : ""}</span>` : ""}</div>
        <div class="wr-meta">
          <span><i class="fa fa-calendar-week" aria-hidden="true"></i> ${esc(d.weekLabel || "")}</span>
          ${d.groupName ? `<span><i class="fa fa-people-group" aria-hidden="true"></i> <span dir="auto">${esc(d.groupName)}</span></span>` : ""}
          ${d.memberCode ? `<span><i class="fa fa-id-badge" aria-hidden="true"></i> ${esc(d.memberCode)}</span>` : ""}
          ${d.submittedAt ? `<span><i class="fa fa-paper-plane" aria-hidden="true"></i> Submitted ${esc(stamp(d.submittedAt))}</span>` : ""}
          ${statusLine ? `<span><i class="fa fa-circle-check" aria-hidden="true"></i> ${statusLine}</span>` : ""}
        </div>
      </header>
      ${d.reviewComment && latest && ["reviewed", "changes_requested"].includes(d.status) ? `<div class="wr-banner ${d.status === "changes_requested" ? "warn" : "ok"}"><i class="fa fa-comment-dots" aria-hidden="true"></i><div><strong>Master Trainer's comment</strong><div class="wr-quote" dir="auto">${esc(d.reviewComment)}</div></div></div>` : ""}
      <section class="wr-card wr-doc-body wr-doc-section">
        ${block("summary", "fa-align-left", `Summary of the ${unitOf(d.weekStart)}`)}
        <div class="wr-doc-cols">
          ${block("activitiesText", "fa-person-chalkboard", "Activities and how they went")}
          ${block("outcomes", "fa-trophy", "Outcomes and achievements")}
          ${block("challenges", "fa-triangle-exclamation", "Challenges")}
          ${block("nextWeekPlan", "fa-route", `Plan for next ${unitOf(d.weekStart)}`)}
        </div>
        ${block("followUp", "fa-hand-holding-heart", "Follow-up or support needed")}
      </section>
      ${withAutomatic ? automaticHtml(d.automatic, { live: d.live }) : ""}
      <section class="wr-card"><h3><i class="fa fa-paperclip" aria-hidden="true"></i>Photos and files <span class="wr-muted" style="font-weight:600;">(${num(photos.length + docs.length)})</span></h3>
        ${photos.length ? `<div class="wr-gallery">${photos.map((p, i) => `<figure class="wr-photo" style="margin:0;break-inside:avoid;"><img loading="${forPrint ? "eager" : "lazy"}" src="${esc(c.fileUrl(p))}" alt="${esc(p.caption || `Photo ${i + 1}`)}" data-cap="${esc(p.caption || "")}">${p.caption ? `<figcaption class="wr-photo-body"><span class="wr-photo-cap" dir="auto">${esc(p.caption)}</span></figcaption>` : ""}</figure>`).join("")}</div>` : ""}
        ${docs.length ? `<ul class="wr-files wr-files-inline"${photos.length ? ' style="margin-top:12px;"' : ""}>${docs.map((f) => `<li class="wr-file"><i class="fa ${docIcon(f.filename)}" aria-hidden="true"></i><span class="wr-grow"><a href="${esc(c.fileUrl(f))}" target="_blank" rel="noopener" dir="auto">${esc(f.originalName)}</a><br><span class="wr-muted">${esc(size(f.sizeBytes))}</span></span></li>`).join("")}</ul>` : ""}
        ${!photos.length && !docs.length ? `<p class="wr-muted" style="margin:0;">No photos or files attached.</p>` : ""}
      </section>
      ${!d.live && d.computedAt ? `<p class="wr-doc-prov">Figures under "From the records" were calculated from the training records at submission (${esc(stamp(d.computedAt))}) and are kept as they were then, even if records change later. Everything else was written by the trainer.</p>` : ""}
    </div>`;
  }

  function historyHtml(h) {
    const ev = (h && h.events) || [];
    if (!ev.length) return `<p class="wr-muted" style="margin:0;">Nothing yet.</p>`;
    return `<ol class="wr-timeline">${ev.map((e) => `<li><div><strong>${esc(ACTION[e.action] || e.action)}</strong>${e.version && ["submitted", "resubmitted"].includes(e.action) ? ` &middot; version ${num(e.version)}` : ""}
      <div class="wr-muted"><bdi>${esc(e.by || "")}</bdi> &middot; ${esc(stamp(e.at))}</div>${e.comment ? `<div class="wr-quote" dir="auto">${esc(e.comment)}</div>` : ""}</div></li>`).join("")}</ol>`;
  }

  function bindPhotos(root) {
    root.querySelectorAll(".wr-photo img").forEach((img) => img.addEventListener("click", () => lightbox(img.src, img.dataset.cap)));
  }

  // ---- ToT ----------------------------------------------------------------

  function mountTot(el, opts = {}) {
    injectCss();
    const c = client(opts);
    // items: every loaded week, newest first. Weeks load a year at a time.
    const PAGE = 52;
    const st = { items: [], pages: 1, loaded: 0, ctx: null, counts: null, week: null, data: null, dirty: false, saving: false, popFilter: "all" };
    el.innerHTML = `<div class="wr">
      <div class="wr-card">
        <div class="wr-row"><div class="wr-grow"><h3 style="margin:0 0 4px;"><i class="fa fa-file-signature" aria-hidden="true"></i>My monthly reports</h3>
          <div class="wr-muted" data-r="intro">One report per month (from the 1st to the last day), sent to your Master Trainer.</div></div><div class="wr-row" data-r="counts"></div></div>
        <div class="wr-switch" data-r="switch"><div class="wr-skel" style="width:320px;"></div></div>
      </div>
      <div data-r="main"><div class="wr-card"><div class="wr-skel"></div><div class="wr-skel"></div></div></div>
    </div>`;
    const $ = (r) => el.querySelector(`[data-r="${r}"]`);

    window.addEventListener("beforeunload", (e) => { if (st.dirty) { e.preventDefault(); e.returnValue = ""; } });

    const statusOf = (w) => (w.report ? w.report.status : w.weekStart < st.ctx.currentWeek ? "missing" : "none");
    const indexOf = (week) => st.items.findIndex((w) => w.weekStart === week);
    const hasMore = () => st.loaded < st.pages;

    async function fetchPage(page) {
      const L = await c.call(`/weekly-reports/mine?page=${page}&pageSize=${PAGE}`);
      st.ctx = L.context;
      st.counts = L.counts;
      st.pages = L.pages;
      return L.items;
    }
    async function loadMore() {
      const items = await fetchPage(st.loaded + 1);
      st.loaded += 1;
      const seen = new Set(st.items.map((w) => w.weekStart));
      st.items.push(...items.filter((w) => !seen.has(w.weekStart)));
    }

    async function loadList(selectWeek) {
      try {
        st.items = [];
        st.loaded = 0;
        await loadMore();
        // An older week (e.g. opened from a notification) may be on a later page.
        while (selectWeek && indexOf(selectWeek) < 0 && hasMore()) await loadMore();
      } catch (e) {
        $("switch").innerHTML = `<div class="wr-banner danger wr-grow"><i class="fa fa-circle-exclamation"></i><div>${esc(e.message)}</div></div>`;
        return;
      }
      if (!st.ctx.hasGroup) $("intro").textContent = "You aren't in a Group yet, so there is no Master Trainer to send a report to. Ask your administrator.";
      renderCounts();
      const pick = selectWeek || st.week || (st.items[0] && st.items[0].weekStart);
      renderSwitcher(pick);
      if (pick) openWeek(pick, { quiet: !!st.week && pick === st.week && !selectWeek });
      else $("main").innerHTML = `<div class="wr-card wr-empty">No reporting months yet.</div>`;
    }

    function renderCounts() {
      const k = st.counts;
      $("counts").innerHTML = `${chip("submitted").replace("Submitted", `${num(k.submitted)} submitted`)} ${chip("reviewed").replace("Reviewed", `${num(k.reviewed)} reviewed`)}${k.changesRequested ? ` ${chip("changes_requested").replace("Changes requested", `${num(k.changesRequested)} to correct`)}` : ""}`;
    }

    // One control for any number of weeks: older / week picker / newer.
    function renderSwitcher(week) {
      const i = Math.max(0, indexOf(week));
      const w = st.items[i];
      if (!w) { $("switch").innerHTML = `<span class="wr-muted">No months yet.</span>`; return; }
      $("switch").innerHTML = `
        <button type="button" class="wr-nav" data-nav="1" aria-label="Previous month" title="Previous month" ${i >= st.items.length - 1 && !hasMore() ? "disabled" : ""}><i class="fa fa-chevron-left" aria-hidden="true"></i></button>
        <div class="wr-weekpick">
          <button type="button" class="wr-weekpick-btn" data-r="pick" aria-haspopup="listbox" aria-expanded="false"><i class="fa fa-calendar-week" aria-hidden="true"></i><span>${esc(w.label)}</span>${w.isCurrent ? `<span class="wr-now">This month</span>` : ""}<i class="fa fa-chevron-down wr-caret" aria-hidden="true"></i></button>
          <div class="wr-pop" data-r="pop" hidden></div>
        </div>
        <button type="button" class="wr-nav" data-nav="-1" aria-label="Next month" title="Next month" ${i <= 0 ? "disabled" : ""}><i class="fa fa-chevron-right" aria-hidden="true"></i></button>
        <span class="wr-row" data-r="weekstate">${chip(statusOf(w))}</span>
        <span class="wr-grow"></span>
        <span class="wr-row" data-r="weektools"></span>`;
      $("switch").querySelectorAll("[data-nav]").forEach((b) => b.addEventListener("click", async () => {
        let j = indexOf(st.week) + Number(b.dataset.nav);
        if (j >= st.items.length && hasMore()) { b.disabled = true; await loadMore(); }
        j = Math.min(Math.max(j, 0), st.items.length - 1);
        if (st.items[j]) openWeek(st.items[j].weekStart);
      }));
      $("pick").addEventListener("click", () => togglePop());
    }

    function popItems() {
      const todo = (w) => ["missing", "changes_requested", "draft", "none"].includes(statusOf(w));
      const list = st.popFilter === "todo" ? st.items.filter(todo) : st.items;
      return list.length
        ? `<ul class="wr-pop-list" role="listbox" aria-label="Weeks">${list.map((w) => `<li><button type="button" class="wr-pop-item" role="option" data-week="${esc(w.weekStart)}" aria-selected="${w.weekStart === st.week}">
            <span>${esc(w.label)}</span>${w.isCurrent ? `<span class="wr-now">This month</span>` : ""}${chip(statusOf(w))}</button></li>`).join("")}</ul>`
        : `<div class="wr-pop-empty">${st.popFilter === "todo" ? "Nothing to do. Every month is submitted." : "No months."}</div>`;
    }
    function togglePop(force) {
      const pop = $("pop");
      const btn = $("pick");
      if (!pop) return;
      const open = force != null ? force : pop.hidden;
      pop.hidden = !open;
      btn.setAttribute("aria-expanded", String(open));
      if (!open) return;
      const draw = () => {
        pop.innerHTML = `<div class="wr-pop-head"><button type="button" class="wr-pop-tab" data-f="all" aria-pressed="${st.popFilter === "all"}">All months</button><button type="button" class="wr-pop-tab" data-f="todo" aria-pressed="${st.popFilter === "todo"}">Needs action</button></div>
          ${popItems()}${hasMore() ? `<button type="button" class="wr-pop-more" data-more>Show older months</button>` : ""}`;
        pop.querySelectorAll("[data-f]").forEach((b) => b.addEventListener("click", (e) => { e.stopPropagation(); st.popFilter = b.dataset.f; draw(); }));
        pop.querySelectorAll("[data-week]").forEach((b) => b.addEventListener("click", () => { togglePop(false); openWeek(b.dataset.week); }));
        const more = pop.querySelector("[data-more]");
        if (more) more.addEventListener("click", async (e) => { e.stopPropagation(); more.disabled = true; await loadMore(); draw(); });
        const sel = pop.querySelector('[aria-selected="true"]');
        if (sel) sel.scrollIntoView({ block: "nearest" });
      };
      draw();
    }
    document.addEventListener("click", (e) => { const p = $("pop"); if (p && !p.hidden && !e.target.closest(".wr-weekpick")) togglePop(false); });
    document.addEventListener("keydown", (e) => { const p = $("pop"); if (e.key === "Escape" && p && !p.hidden) { togglePop(false); $("pick").focus(); } });

    async function openWeek(week, { quiet = false, version = null } = {}) {
      if (st.dirty && week !== st.week && !(await confirmBox({ title: "Leave without saving?", html: "You have changes that aren't saved yet. They will be lost.", ok: "Leave", tone: "danger" }))) return;
      st.week = week;
      st.dirty = false;
      if (version == null) st.viewVersion = false;
      renderSwitcher(week);
      if (!quiet) $("main").innerHTML = `<div class="wr-card"><div class="wr-skel"></div><div class="wr-skel"></div><div class="wr-skel"></div></div>`;
      try {
        st.data = version != null && st.data && st.data.report ? await c.call(`/weekly-reports/mine/${st.data.report.id}?version=${version}`) : await c.call(`/weekly-reports/mine/week/${week}`);
      } catch (e) {
        $("main").innerHTML = `<div class="wr-card"><div class="wr-banner danger"><i class="fa fa-circle-exclamation"></i><div>${esc(e.message)}</div></div></div>`;
        return;
      }
      renderMain();
    }

    const historyCard = (h) => (h && h.events && h.events.length ? `<section class="wr-card"><h3><i class="fa fa-clock-rotate-left" aria-hidden="true"></i>History</h3>${historyHtml(h)}</section>` : "");

    // Week status + tools live in the switcher bar (no separate header card).
    function weekBar() {
      const d = st.data;
      const r = d.report;
      const versions = (d.history && d.history.versions) || [];
      const versionPicker = versions.length > 1 || (versions.length && d.editable)
        ? `<label class="wr-muted">Version <select class="wr-select" data-r="ver" style="width:auto;display:inline-block;padding:6px 10px;">${d.editable ? `<option value="">Current draft</option>` : ""}${versions.slice().reverse().map((v) => `<option value="${v.version}" ${d.snapshot && d.snapshot.version === v.version ? "selected" : ""}>Version ${v.version} &middot; ${esc(stamp(v.submittedAt))}</option>`).join("")}</select></label>` : "";
      if (!$("weekstate")) return;
      $("weekstate").innerHTML = `${chip(r ? r.status : statusOf(st.items[indexOf(st.week)] || {}))}<span class="wr-muted">${r ? `Last saved ${esc(stamp(r.updatedAt))}` : "Not started yet"}</span>`;
      $("weektools").innerHTML = `${versionPicker}${r && r.version > 0 ? `<button type="button" class="wr-btn sm" data-r="print"><i class="fa fa-print" aria-hidden="true"></i>Print / PDF</button>` : ""}`;
      wireHead();
    }

    function renderMain() {
      const d = st.data;
      const r = d.report;
      if (d.noGroup) { $("main").innerHTML = `<div class="wr-card wr-empty">You aren't in a Group, so there is no Master Trainer to send a report to.</div>`; return; }
      weekBar();

      // Viewing a submitted version (read-only).
      if (d.snapshot && (!d.editable || st.viewVersion)) {
        $("main").innerHTML = `<div class="wr-split"><div>
          ${r.status === "submitted" ? `<div class="wr-banner info"><i class="fa fa-paper-plane"></i><div>Sent to your Master Trainer. You'll be notified when it's reviewed.</div></div>` : ""}
          ${r.status === "under_review" ? `<div class="wr-banner info"><i class="fa fa-magnifying-glass"></i><div>Your Master Trainer is reviewing this report.</div></div>` : ""}
          ${renderDocument(fromSnapshot(d.snapshot, r), c, { withAutomatic: false })}
          </div><aside class="wr-side">${automaticHtml(d.snapshot.automatic, { compact: true })}${historyCard(d.history)}</aside></div>`;
        bindPhotos($("main"));
        return;
      }
      if (!d.editable) { $("main").innerHTML = `<div class="wr-card wr-empty">This report can't be edited.</div>`; return; }

      // Editable: draft or changes requested.
      const content = (r && r.content) || {};
      const photos = (r && r.photos) || [];
      const docs = (r && r.documents) || [];
      $("main").innerHTML = `<div class="wr-split"><div>
        ${r && r.status === "changes_requested" ? `<div class="wr-banner warn"><i class="fa fa-rotate-left"></i><div><strong>Your Master Trainer asked for changes${r.reviewedByName ? ` (${esc(r.reviewedByName)})` : ""}</strong><div class="wr-quote" dir="auto">${esc(r.reviewComment || "")}</div><div style="margin-top:6px;">Correct the report and submit it again. Version ${num(r.version)} stays in the history.</div></div></div>` : ""}
        <form class="wr-card" data-r="form" novalidate>
          <h3><i class="fa fa-pen-to-square" aria-hidden="true"></i>Your report</h3>
          <div class="wr-form-grid">
          ${FIELDS.map((f) => `<div class="wr-field${f.wide ? " wr-wide" : ""}"><label for="wr-${f.key}">${esc(f.label)}${f.key === "summary" ? ` <span style="color:var(--danger,#b42318);">*</span>` : ""}</label>
            <span class="wr-muted" id="wr-${f.key}-h">${esc(f.hint)}</span>
            <textarea id="wr-${f.key}" name="${f.key}" rows="${f.rows}" dir="auto" maxlength="${MAX_TEXT}" aria-describedby="wr-${f.key}-h">${esc(content[f.key] || "")}</textarea>
            <span class="wr-count" data-count="${f.key}"></span></div>`).join("")}
          </div>
          <div class="wr-sticky wr-row">
            <span class="wr-grow" data-r="state"><span class="wr-saved">${r ? `Saved ${esc(stamp(r.updatedAt))}` : "Not saved yet"}</span></span>
            <button type="button" class="wr-btn" data-r="save"><i class="fa fa-floppy-disk" aria-hidden="true"></i>Save draft</button>
            <button type="button" class="wr-btn primary" data-r="submit"><i class="fa fa-paper-plane" aria-hidden="true"></i>${r && r.version > 0 ? "Submit again" : "Submit to Master Trainer"}</button>
          </div>
        </form>
        <section class="wr-card"><h3><i class="fa fa-paperclip" aria-hidden="true"></i>Photos and files</h3>
          <div class="wr-attach-grid">
          <div><h4><i class="fa fa-images" aria-hidden="true"></i>Photos <span class="wr-muted" style="font-weight:600;">(${num(photos.length)} of 20)</span></h4>
          <p class="wr-muted" style="margin:0 0 10px;font-size:12.5px;">JPG, PNG, GIF or WebP, up to 10 MB each. Add a caption to say what the photo shows.</p>
          <div class="wr-gallery" data-r="photos">${photos.map((p, i) => `<div class="wr-photo" data-id="${p.id}">
            <img src="${esc(c.fileUrl(p))}" alt="${esc(p.caption || p.originalName)}" data-cap="${esc(p.caption || "")}" loading="lazy">
            <div class="wr-photo-body"><input class="wr-input" dir="auto" maxlength="500" placeholder="Caption" aria-label="Caption for ${esc(p.originalName)}" value="${esc(p.caption || "")}" data-cap-id="${p.id}">
              <div class="wr-row" style="gap:6px;"><button type="button" class="wr-btn sm" data-move="-1" data-id="${p.id}" ${i === 0 ? "disabled" : ""} aria-label="Move earlier"><i class="fa fa-arrow-left"></i></button>
              <button type="button" class="wr-btn sm" data-move="1" data-id="${p.id}" ${i === photos.length - 1 ? "disabled" : ""} aria-label="Move later"><i class="fa fa-arrow-right"></i></button>
              <span class="wr-grow"></span><button type="button" class="wr-btn sm danger" data-del="${p.id}" aria-label="Remove ${esc(p.originalName)}"><i class="fa fa-trash"></i></button></div></div></div>`).join("")}</div>
          ${photos.length < 20 ? `<div class="wr-drop" data-drop="photo"${photos.length ? ' style="margin-top:12px;"' : ""}><i class="fa fa-cloud-arrow-up" aria-hidden="true"></i> Drag photos here or <button type="button" class="wr-btn sm" data-pick="photo">Choose photos</button><input type="file" accept="image/jpeg,image/png,image/gif,image/webp" multiple hidden data-input="photo"><div class="wr-progress" hidden><span></span></div></div>` : ""}
          </div>
          <div><h4><i class="fa fa-file-lines" aria-hidden="true"></i>Documents <span class="wr-muted" style="font-weight:600;">(${num(docs.length)} of 10)</span></h4>
          <p class="wr-muted" style="margin:0 0 10px;font-size:12.5px;">Attendance sheets, plans, handouts: PDF, Word, Excel or PowerPoint, up to 20 MB each.</p>
          <ul class="wr-files">${docs.map((f) => `<li class="wr-file"><i class="fa ${docIcon(f.filename)}" aria-hidden="true"></i><span class="wr-grow"><a href="${esc(c.fileUrl(f))}" target="_blank" rel="noopener" dir="auto">${esc(f.originalName)}</a><br><span class="wr-muted">${esc(size(f.sizeBytes))}</span></span><button type="button" class="wr-btn sm danger" data-del="${f.id}" aria-label="Remove ${esc(f.originalName)}"><i class="fa fa-trash"></i></button></li>`).join("")}</ul>
          ${docs.length < 10 ? `<div class="wr-drop" data-drop="document"${docs.length ? ' style="margin-top:12px;"' : ""}><i class="fa fa-cloud-arrow-up" aria-hidden="true"></i> Drag documents here or <button type="button" class="wr-btn sm" data-pick="document">Choose files</button><input type="file" accept=".pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx" multiple hidden data-input="document"><div class="wr-progress" hidden><span></span></div></div>` : ""}
          </div>
          </div>
        </section>
        </div><aside class="wr-side">${automaticHtml(d.automatic, { live: true, compact: true })}${historyCard(d.history)}</aside></div>`;
      wireEditor();
      bindPhotos($("main"));
    }

    function wireHead() {
      const v = $("ver");
      if (v) v.addEventListener("change", () => {
        if (v.value === "") { st.viewVersion = false; openWeek(st.week, { quiet: true }); }
        else { st.viewVersion = true; openWeek(st.week, { quiet: true, version: Number(v.value) }); }
      });
      const p = $("print");
      if (p) p.addEventListener("click", () => {
        const r = st.data.report;
        const ver = st.data.snapshot ? st.data.snapshot.version : r.version;
        window.open(`weekly-report.html?mode=tot&id=${r.id}&version=${ver}`, "_blank", "noopener");
      });
    }

    const values = () => Object.fromEntries(FIELDS.map((f) => [f.key, el.querySelector(`#wr-${f.key}`).value]));
    function markDirty(on) {
      st.dirty = on;
      const s = $("state");
      if (s && on) s.innerHTML = `<span class="wr-dirty"><i class="fa fa-circle" style="font-size:8px;"></i> Unsaved changes</span>`;
    }
    function counters() {
      for (const f of FIELDS) {
        const t = el.querySelector(`#wr-${f.key}`);
        const n = el.querySelector(`[data-count="${f.key}"]`);
        if (t && n) { n.textContent = t.value.length > MAX_TEXT * 0.8 ? `${num(t.value.length)} / ${num(MAX_TEXT)}` : ""; n.classList.toggle("over", t.value.length >= MAX_TEXT); }
      }
    }

    async function save({ silent = false } = {}) {
      if (st.saving) return false;
      st.saving = true;
      const btn = $("save");
      if (btn) btn.disabled = true;
      try {
        const r = st.data.report;
        st.data = await c.call(`/weekly-reports/mine/week/${st.week}`, { method: "PUT", body: { ...values(), ...(r ? { revision: r.revision } : {}) } });
        st.dirty = false;
        if (!silent) toast("Draft saved", "ok");
        return true;
      } catch (e) {
        if (e.status === 409 && e.data && e.data.currentRevision != null) {
          const reload = await confirmBox({ title: "Changed somewhere else", html: esc(e.message) + "<br><br>Reload to see the latest version. Copy anything you want to keep first.", ok: "Reload", cancel: "Stay here" });
          if (reload) { st.dirty = false; await openWeek(st.week); }
        } else toast(e.message, "error");
        return false;
      } finally {
        st.saving = false;
        if (btn) btn.disabled = false;
      }
    }

    function wireEditor() {
      const form = $("form");
      form.addEventListener("input", () => { markDirty(true); counters(); });
      counters();
      $("save").addEventListener("click", async () => { if (await save()) { renderMain(); refreshWeekChip(); } });
      $("submit").addEventListener("click", submit);
      // captions: saved on change
      el.querySelectorAll("[data-cap-id]").forEach((inp) => inp.addEventListener("change", async () => {
        try { await c.call(`/weekly-reports/mine/${st.data.report.id}/files/${inp.dataset.capId}`, { method: "PATCH", body: { caption: inp.value } }); toast("Caption saved", "ok"); await refreshFiles(); }
        catch (e) { toast(e.message, "error"); }
      }));
      el.querySelectorAll("[data-move]").forEach((b) => b.addEventListener("click", async () => {
        const ids = st.data.report.photos.map((p) => p.id);
        const i = ids.indexOf(Number(b.dataset.id));
        const j = i + Number(b.dataset.move);
        if (i < 0 || j < 0 || j >= ids.length) return;
        [ids[i], ids[j]] = [ids[j], ids[i]];
        try { await c.call(`/weekly-reports/mine/${st.data.report.id}/files/reorder`, { method: "POST", body: { kind: "photo", ids } }); await refreshFiles(); }
        catch (e) { toast(e.message, "error"); }
      }));
      el.querySelectorAll("[data-del]").forEach((b) => b.addEventListener("click", async () => {
        if (!(await confirmBox({ title: "Remove this file?", html: "It won't be part of the report you submit. If it was in an earlier submitted version, that version still shows it.", ok: "Remove", tone: "danger" }))) return;
        try { await c.call(`/weekly-reports/mine/${st.data.report.id}/files/${b.dataset.del}`, { method: "DELETE" }); await refreshFiles(); }
        catch (e) { toast(e.message, "error"); }
      }));
      el.querySelectorAll("[data-pick]").forEach((b) => b.addEventListener("click", () => el.querySelector(`[data-input="${b.dataset.pick}"]`).click()));
      el.querySelectorAll("[data-input]").forEach((inp) => inp.addEventListener("change", () => { if (inp.files.length) uploadFiles(inp.dataset.input, [...inp.files], inp.closest(".wr-drop")); }));
      el.querySelectorAll("[data-drop]").forEach((z) => {
        z.addEventListener("dragover", (e) => { e.preventDefault(); z.classList.add("over"); });
        z.addEventListener("dragleave", () => z.classList.remove("over"));
        z.addEventListener("drop", (e) => { e.preventDefault(); z.classList.remove("over"); if (e.dataTransfer.files.length) uploadFiles(z.dataset.drop, [...e.dataTransfer.files], z); });
      });
    }

    // Refresh the report (files changed) without losing unsaved text.
    async function refreshFiles() {
      const keep = st.dirty ? values() : null;
      st.data = await c.call(`/weekly-reports/mine/${st.data.report.id}`);
      renderMain();
      if (keep) { for (const [k, v] of Object.entries(keep)) el.querySelector(`#wr-${k}`).value = v; markDirty(true); counters(); }
    }

    async function uploadFiles(kind, files, zone) {
      // Files belong to a report: the first upload saves the draft.
      if (!st.data.report && !(await save({ silent: true }))) return;
      const bar = zone && zone.querySelector(".wr-progress");
      if (bar) { bar.hidden = false; bar.firstElementChild.style.width = "0"; }
      try {
        await c.upload(`/weekly-reports/mine/${st.data.report.id}/files?kind=${kind}`, files, (p) => { if (bar) bar.firstElementChild.style.width = `${Math.round(p * 100)}%`; });
        toast(`${plural(files.length, kind === "photo" ? "photo" : "document")} added`, "ok");
        await refreshFiles();
        refreshWeekChip();
      } catch (e) {
        if (bar) bar.hidden = true;
        toast(e.message, "error");
      }
    }

    async function submit() {
      const v = values();
      if (v.summary.trim().length < 10) {
        toast("Write a summary of the month (at least 10 characters) before submitting.", "error");
        el.querySelector("#wr-summary").focus();
        return;
      }
      const r = st.data.report;
      const photos = r ? r.photos.length : 0;
      const docs = r ? r.documents.length : 0;
      const ok = await confirmBox({
        title: r && r.version > 0 ? "Submit the corrected report?" : "Submit this report?",
        html: `Your report for <strong>${esc(st.data.label)}</strong> with ${plural(photos, "photo")} and ${plural(docs, "document")} goes to your Master Trainer. After that you can't edit it unless they ask for changes.<br><br>The figures from the records are saved as they are now.`,
        ok: "Submit",
      });
      if (!ok) return;
      if ((st.dirty || !r) && !(await save({ silent: true }))) return;
      const btn = $("submit");
      if (btn) btn.disabled = true;
      try {
        const out = await c.call(`/weekly-reports/mine/${st.data.report.id}/submit`, { method: "POST", body: { revision: st.data.report.revision } });
        toast(out.notified ? `Submitted. Your Master Trainer has been notified.` : "Submitted.", "ok");
        st.dirty = false;
        st.viewVersion = false;
        await loadList(st.week);
      } catch (e) {
        if (btn) btn.disabled = false;
        toast(e.message, "error");
      }
    }

    // After a save or upload: refresh week statuses and counts without moving away.
    function refreshWeekChip() {
      fetchPage(1).then((items) => {
        const byWeek = new Map(items.map((w) => [w.weekStart, w]));
        st.items = st.items.map((w) => byWeek.get(w.weekStart) || w);
        renderCounts();
        renderSwitcher(st.week);
        if (st.data) weekBar();
      }).catch(() => {});
    }

    async function openReport(id) {
      try { const d = await c.call(`/weekly-reports/mine/${Number(id)}`); await loadList(d.report.weekStart); }
      catch (e) { toast(e.message, "error"); loadList(); }
    }
    if (opts.openReportId) openReport(opts.openReportId);
    else loadList();
    return {
      openReport,
      reload: () => loadList(),
    };
  }

  // ---- Master Trainer -----------------------------------------------------

  function mountReview(el, opts = {}) {
    injectCss();
    const c = client(opts);
    const st = { week: null, ctx: null, overview: null, q: { search: "", status: "", authorId: "", from: "", to: "", sort: "week_desc", page: 1 }, detail: null, scroll: 0 };
    el.innerHTML = `<div class="wr"><div data-r="list"></div><div data-r="detail" hidden></div></div>`;
    const $ = (r) => el.querySelector(`[data-r="${r}"]`);

    $("list").innerHTML = `
      <div class="wr-card"><div class="wr-row"><div class="wr-grow"><h3 style="margin:0 0 4px;"><i class="fa fa-file-signature" aria-hidden="true"></i>Trainer monthly reports</h3>
        <div class="wr-muted">Reports your ToTs submit each month (from the 1st to the last day). Drafts stay private until they're submitted.</div></div>
        <div class="wr-row"><button type="button" class="wr-btn sm" data-wk="-1" aria-label="Previous month"><i class="fa fa-chevron-left"></i></button>
        <strong data-r="wklabel" style="min-width:150px;text-align:center;">&nbsp;</strong>
        <button type="button" class="wr-btn sm" data-wk="1" aria-label="Next month"><i class="fa fa-chevron-right"></i></button></div></div></div>
      <div class="wr-kpis" data-r="kpis"></div>
      <section class="wr-card"><h3><i class="fa fa-users" aria-hidden="true"></i>This month, trainer by trainer</h3><div data-r="trainers"><div class="wr-skel"></div></div></section>
      <section class="wr-card"><h3><i class="fa fa-box-archive" aria-hidden="true"></i>All submitted reports</h3>
        <div class="wr-filters">
          <input class="wr-input" type="search" data-f="search" placeholder="Search trainer, member code or text" aria-label="Search">
          <select class="wr-select" data-f="status" aria-label="Status"><option value="">All statuses</option><option value="submitted">Submitted</option><option value="under_review">Under review</option><option value="changes_requested">Changes requested</option><option value="reviewed">Reviewed</option></select>
          <input class="wr-input" type="date" data-f="from" aria-label="Reports from">
          <input class="wr-input" type="date" data-f="to" aria-label="Reports to">
          <select class="wr-select" data-f="sort" aria-label="Sort"><option value="week_desc">Newest month first</option><option value="week_asc">Oldest month first</option><option value="submitted_desc">Last submitted</option><option value="author">Trainer A-Z</option></select>
        </div>
        <div data-r="archive"><div class="wr-skel"></div></div></section>`;

    el.querySelectorAll("[data-wk]").forEach((b) => b.addEventListener("click", () => { const o = st.overview; const to = o && (Number(b.dataset.wk) < 0 ? o.prevWeek : o.nextWeek); if (to) loadOverview(to); }));
    let deb;
    el.querySelectorAll("[data-f]").forEach((i) => i.addEventListener(i.tagName === "INPUT" && i.type === "search" ? "input" : "change", () => {
      // the value is taken at once; only the request waits (typing)
      st.q[i.dataset.f] = i.value;
      st.q.page = 1;
      clearTimeout(deb);
      deb = setTimeout(loadArchive, i.type === "search" ? 300 : 0);
    }));

    async function loadOverview(week) {
      $("kpis").innerHTML = Array.from({ length: 6 }, () => `<div class="wr-kpi"><div class="wr-skel"></div><div class="wr-skel"></div></div>`).join("");
      let o;
      try { o = await c.call(`/weekly-reports/review/overview${week ? `?week=${week}` : ""}`); }
      catch (e) { $("trainers").innerHTML = `<div class="wr-banner danger"><i class="fa fa-circle-exclamation"></i><div>${esc(e.message)}</div></div>`; $("kpis").innerHTML = ""; return; }
      if (o.noGroup) { $("list").innerHTML = `<div class="wr-card wr-empty">You aren't assigned to a Group yet.</div>`; return; }
      st.overview = o;
      st.week = o.week;
      st.ctx = o.context;
      $("wklabel").textContent = o.label;
      el.querySelector('[data-wk="1"]').disabled = !o.nextWeek;
      el.querySelector('[data-wk="-1"]').disabled = !o.prevWeek;
      const k = o.counts;
      $("kpis").innerHTML = [
        ["expected", "Expected", k.expected, ""], ["submitted", "Submitted", k.submitted, ""], ["awaiting", "Awaiting review", k.awaitingReview, k.awaitingReview ? "warn" : ""],
        ["changes", "Changes requested", k.changesRequested, ""], ["reviewed", "Reviewed", k.reviewed, k.reviewed ? "ok" : ""],
        // the current month isn't over: not submitted *yet*, not missing
        o.week === o.context.currentWeek ? ["missing", "Not submitted yet", k.missing, ""] : ["missing", "Missing", k.missing, k.missing ? "danger" : ""],
      ].map(([id, l, n, tone]) => `<div class="wr-kpi ${tone}" data-k="${id}"><span class="wr-kpi-n">${num(n)}</span><span class="wr-kpi-l">${esc(l)}</span></div>`).join("");
      const isCur = o.week === o.context.currentWeek;
      $("trainers").innerHTML = o.trainers.length ? `<div class="wr-table-wrap"><table class="wr-table"><thead><tr><th>Trainer</th><th>Status</th><th class="wr-hide-sm">Submitted</th><th></th></tr></thead><tbody>
        ${o.trainers.map((t) => {
          const s = t.report ? t.report.status : t.expected ? (isCur ? "none" : "missing") : "none";
          return `<tr ${t.report ? `class="wr-click" data-open="${t.report.id}" tabindex="0"` : ""}><td><strong dir="auto">${esc(t.name)}</strong><br><span class="wr-muted">${esc(t.memberCode || "")}${t.accountActive === false ? " &middot; account inactive" : ""}${t.accountActive === null ? " &middot; no longer in the Group" : ""}</span></td>
            <td>${chip(s)}${t.report && t.report.version > 1 ? ` <span class="wr-muted">v${num(t.report.version)}</span>` : ""}</td>
            <td class="wr-hide-sm">${t.report ? esc(stamp(t.report.submittedAt)) : `<span class="wr-muted">${isCur && t.expected ? "Month in progress" : "&ndash;"}</span>`}</td>
            <td style="text-align:end;">${t.report ? `<button type="button" class="wr-btn sm" data-open="${t.report.id}">Open</button>` : ""}</td></tr>`;
        }).join("")}</tbody></table></div>` : `<div class="wr-empty">No ToTs in your Group.</div>`;
      wireOpen($("trainers"));
    }

    async function loadArchive() {
      const q = new URLSearchParams();
      for (const [key, v] of Object.entries(st.q)) if (v !== "" && v != null) q.set(key, v);
      q.set("pageSize", "15");
      let d;
      try { d = await c.call(`/weekly-reports/review/reports?${q}`); }
      catch (e) { $("archive").innerHTML = `<div class="wr-banner danger"><i class="fa fa-circle-exclamation"></i><div>${esc(e.message)}</div></div>`; return; }
      if (d.noGroup) { $("archive").innerHTML = ""; return; }
      $("archive").innerHTML = d.items.length ? `<div class="wr-table-wrap"><table class="wr-table"><thead><tr><th>Period</th><th>Trainer</th><th>Status</th><th class="wr-hide-sm">Submitted</th><th class="wr-hide-sm">Files</th></tr></thead><tbody>
        ${d.items.map((i) => `<tr class="wr-click" data-open="${i.id}" tabindex="0"><td style="white-space:nowrap;">${esc(i.label)}</td><td><strong dir="auto">${esc(i.authorName)}</strong><br><span class="wr-muted">${esc(i.memberCode || "")}</span></td>
          <td>${chip(i.status)}${i.version > 1 ? ` <span class="wr-muted">v${num(i.version)}</span>` : ""}</td><td class="wr-hide-sm">${esc(stamp(i.submittedAt))}</td>
          <td class="wr-hide-sm"><span class="wr-muted"><i class="fa fa-image"></i> ${num(i.photos)} &nbsp; <i class="fa fa-paperclip"></i> ${num(i.documents)}</span></td></tr>`).join("")}</tbody></table></div>
        <div class="wr-pager"><span class="wr-muted">${plural(d.total, "report")}</span><span class="wr-row"><button type="button" class="wr-btn sm" data-pg="-1" ${d.page <= 1 ? "disabled" : ""}>Previous</button><span class="wr-muted">Page ${num(d.page)} of ${num(d.pages)}</span><button type="button" class="wr-btn sm" data-pg="1" ${d.page >= d.pages ? "disabled" : ""}>Next</button></span></div>`
        : `<div class="wr-empty">${Object.entries(st.q).some(([key, v]) => !["sort", "page"].includes(key) && v) ? "No reports match these filters." : "No reports have been submitted yet."}</div>`;
      $("archive").querySelectorAll("[data-pg]").forEach((b) => b.addEventListener("click", () => { st.q.page += Number(b.dataset.pg); loadArchive(); }));
      wireOpen($("archive"));
    }

    function wireOpen(root) {
      root.querySelectorAll("[data-open]").forEach((n) => {
        const go = (e) => { e.stopPropagation(); openReport(Number(n.dataset.open)); };
        n.addEventListener("click", go);
        if (n.tagName === "TR") n.addEventListener("keydown", (e) => { if (e.key === "Enter") go(e); });
      });
    }

    async function openReport(id, version) {
      st.scroll = window.scrollY;
      $("list").hidden = true;
      const box = $("detail");
      box.hidden = false;
      box.innerHTML = `<div class="wr-card"><div class="wr-skel"></div><div class="wr-skel"></div><div class="wr-skel"></div></div>`;
      try { st.detail = await c.call(`/weekly-reports/review/reports/${id}${version != null ? `?version=${version}` : ""}`); }
      catch (e) { box.innerHTML = `<div class="wr-card"><button type="button" class="wr-btn sm" data-back><i class="fa fa-arrow-left"></i>Back</button><div class="wr-banner danger" style="margin-top:12px;"><i class="fa fa-circle-exclamation"></i><div>${esc(e.message)}</div></div></div>`; box.querySelector("[data-back]").addEventListener("click", back); return; }
      renderDetail();
      window.scrollTo({ top: Math.max(0, el.getBoundingClientRect().top + window.scrollY - 90) });
    }

    function renderDetail() {
      const { report: r, snapshot: s, history: h, canReview } = st.detail;
      const box = $("detail");
      const versions = h.versions || [];
      box.innerHTML = `<div class="wr">
        <div class="wr-card"><div class="wr-row"><button type="button" class="wr-btn sm" data-back><i class="fa fa-arrow-left" aria-hidden="true"></i>All reports</button><span class="wr-grow"></span>
          ${versions.length > 1 ? `<label class="wr-muted">Version <select class="wr-select" data-ver style="width:auto;display:inline-block;padding:6px 10px;">${versions.slice().reverse().map((v) => `<option value="${v.version}" ${v.version === s.version ? "selected" : ""}>Version ${v.version} &middot; ${esc(stamp(v.submittedAt))}</option>`).join("")}</select></label>` : ""}
          <button type="button" class="wr-btn sm" data-print><i class="fa fa-print" aria-hidden="true"></i>Print / PDF</button></div></div>
        <div class="wr-split"><div>
        ${s.version < r.version ? `<div class="wr-banner info"><i class="fa fa-clock-rotate-left"></i><div>You're looking at version ${num(s.version)}. The latest is version ${num(r.version)}.</div></div>` : ""}
        ${renderDocument(fromSnapshot(s, r), c, { withAutomatic: false })}
        </div><aside class="wr-side">
        ${canReview ? `<section class="wr-card" data-r="decide"><h3><i class="fa fa-clipboard-check" aria-hidden="true"></i>Your review</h3>
          ${r.status === "submitted" ? `<p class="wr-muted" style="margin:-4px 0 12px;">Starting the review tells the trainer you're on it.</p><button type="button" class="wr-btn primary" data-start style="width:100%;"><i class="fa fa-magnifying-glass" aria-hidden="true"></i>Start review</button>` : ""}
          <div ${r.status === "submitted" ? "hidden" : ""} data-form>
            <div class="wr-field"><label for="wr-comment">Comment for the trainer</label><span class="wr-muted" id="wr-comment-h">Required if you ask for changes: say exactly what to correct.</span>
            <textarea id="wr-comment" rows="3" dir="auto" maxlength="${MAX_TEXT}" aria-describedby="wr-comment-h"></textarea></div>
            <div class="wr-row"><button type="button" class="wr-btn wr-grow" data-decide="changes_requested"><i class="fa fa-rotate-left" aria-hidden="true"></i>Ask for changes</button>
            <button type="button" class="wr-btn primary wr-grow" data-decide="reviewed"><i class="fa fa-circle-check" aria-hidden="true"></i>Mark as reviewed</button></div></div></section>` : ""}
        ${automaticHtml(s.automatic, { compact: true })}
        <section class="wr-card"><h3><i class="fa fa-clock-rotate-left" aria-hidden="true"></i>History</h3>${historyHtml(h)}</section>
        </aside></div>
      </div>`;
      box.querySelector("[data-back]").addEventListener("click", back);
      const ver = box.querySelector("[data-ver]");
      if (ver) ver.addEventListener("change", () => openReport(r.id, Number(ver.value)));
      box.querySelector("[data-print]").addEventListener("click", () => window.open(`weekly-report.html?mode=mt&id=${r.id}&version=${s.version}`, "_blank", "noopener"));
      const start = box.querySelector("[data-start]");
      if (start) start.addEventListener("click", async () => {
        start.disabled = true;
        try { await c.call(`/weekly-reports/review/reports/${r.id}/start-review`, { method: "POST" }); await openReport(r.id); }
        catch (e) { start.disabled = false; toast(e.message, "error"); }
      });
      box.querySelectorAll("[data-decide]").forEach((b) => b.addEventListener("click", async () => {
        const comment = box.querySelector("#wr-comment").value.trim();
        const decision = b.dataset.decide;
        if (decision === "changes_requested" && comment.length < 5) { toast("Write what needs to change before asking for changes.", "error"); box.querySelector("#wr-comment").focus(); return; }
        const ok = await confirmBox(decision === "reviewed"
          ? { title: "Mark as reviewed?", html: "The trainer will be notified that you've reviewed their report.", ok: "Mark as reviewed" }
          : { title: "Ask for changes?", html: "The report goes back to the trainer with your comment. They correct it and submit again; this version stays in the history.", ok: "Ask for changes" });
        if (!ok) return;
        box.querySelectorAll("[data-decide]").forEach((x) => { x.disabled = true; });
        try {
          await c.call(`/weekly-reports/review/reports/${r.id}/decision`, { method: "POST", body: { decision, comment, revision: r.revision } });
          toast(decision === "reviewed" ? "Marked as reviewed. The trainer has been notified." : "Sent back for changes. The trainer has been notified.", "ok");
          await openReport(r.id);
          loadOverview(st.week);
          loadArchive();
        } catch (e) {
          box.querySelectorAll("[data-decide]").forEach((x) => { x.disabled = false; });
          toast(e.message, "error");
          if (e.status === 409) openReport(r.id);
        }
      }));
      bindPhotos(box);
    }

    function back() {
      $("detail").hidden = true;
      $("detail").innerHTML = "";
      $("list").hidden = false;
      window.scrollTo({ top: st.scroll });
    }

    loadOverview();
    loadArchive();
    return { openReport: (id) => openReport(Number(id)), reload: () => { loadOverview(st.week); loadArchive(); } };
  }

  window.WeeklyReports = { mountTot, mountReview, renderDocument, fromSnapshot, historyHtml, injectCss, client, bindPhotos, chip };
})();
