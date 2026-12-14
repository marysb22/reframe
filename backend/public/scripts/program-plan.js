// Master Trainer -> Insights -> Program Plan (migration 053).
//
// Two plans (Trainees / ToTs), four years each (25% each). The Master
// Trainer writes each year's requirements -- a title, which hours count, how
// many hours -- and sees everyone's progress, computed by the server from the
// hours already logged (src/utils/programPlan.js). Nothing is computed here
// except the live checks while typing (the server checks everything again).
//
//   Plan      the whole 4-year curriculum on one board; a year opens in a
//             side editor.
//   Progress  a pace map (where each person should be by now vs where they
//             are), who needs attention and the hours they still miss, then
//             everyone in a list.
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
  const NOUN = { trainee: ["trainee", "trainees"], tot: ["ToT", "ToTs"] }; // in a sentence
  const STATUS = {
    completed: ["Completed", "s-done"],
    on_track: ["On pace", "s-ok"],
    behind: ["Behind", "s-late"],
    not_started: ["Not started", "s-wait"],
    no_plan: ["No plan yet", "s-wait"],
  };
  // Hour kinds: fixed categorical order (validated for colour-blind separation
  // on adjacent pairs); a kind keeps its colour by its place in the kind list.
  const KIND_COLORS = ["#257de0", "#f47230", "#00b894", "#f2a600", "#ee7fac", "#008a17", "#6a4ce2", "#ec4647"];
  const MAX_TITLE = 200;
  const MAX_HOURS = 5000;
  const initials = (name) => String(name || "?").trim().split(/\s+/).slice(0, 2).map((w) => w[0] || "").join("").toUpperCase() || "?";
  const hoursText = (h) => `${num(h)} h`;
  const plural = (n, one, many) => `${num(n)} ${Number(n) === 1 ? one : many}`;

  function injectCss() {
    if (document.getElementById("pp-css")) return;
    const st = document.createElement("style");
    st.id = "pp-css";
    st.textContent = `
      .pp { --pp-ink: var(--text, #16211F); --pp-mute: var(--muted, #5D6C6A); --pp-line: var(--border, #E4E9E7); --pp-soft: var(--border-soft, #EEF2F1); --pp-pri: var(--primary, #2E7D78); --pp-wash: rgba(46,125,120,.08);
        --pp-ok: #008F80; --pp-late: #D27A1E; --pp-late-ink: #8A4E0F; --pp-late-wash: #FDF4E7; --pp-wait: #A3AEAB; --pp-bad: var(--danger, #B3372E);
        display: flex; flex-direction: column; gap: 18px; color: var(--pp-ink); font-variant-numeric: tabular-nums; }
      .pp *, .pp *::before, .pp *::after { box-sizing: border-box; }
      .pp [hidden] { display: none !important; }
      .pp button, .pp input, .pp select { font: inherit; margin: 0; }
      .pp :focus-visible { outline: 2px solid var(--pp-pri); outline-offset: 2px; }
      .pp-card { background: var(--surface, #fff); border: 1px solid var(--pp-soft); border-radius: 20px; box-shadow: 0 1px 2px rgba(16,33,31,.04), 0 10px 30px -16px rgba(16,33,31,.12); min-width: 0; }
      .pp-display { font-family: "Lexend", "Inter", sans-serif; letter-spacing: -.01em; }
      .pp-lbl { font-size: 11px; font-weight: 600; color: var(--pp-mute); text-transform: uppercase; letter-spacing: .08em; }

      /* toolbar */
      .pp-bar { display: flex; flex-wrap: wrap; gap: 12px 16px; align-items: center; justify-content: space-between; }
      .pp-ctx { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
      .pp-ctx b { font-size: 15px; font-weight: 700; display: flex; align-items: center; gap: 8px; }
      .pp-ctx b i { color: var(--pp-pri); font-size: 13px; }
      .pp-ctx span { font-size: 12.5px; color: var(--pp-mute); }
      .pp-ctrls { display: flex; gap: 10px; flex-wrap: wrap; }
      .pp-seg { display: inline-flex; background: var(--pp-soft); border-radius: 12px; padding: 3px; gap: 2px; }
      .pp-seg button { border: 0; background: transparent; color: var(--pp-mute); font-size: 13px; font-weight: 600; padding: 7px 14px; border-radius: 9px; cursor: pointer; display: inline-flex; gap: 7px; align-items: center; transition: background .15s, color .15s; }
      .pp-seg button:hover { color: var(--pp-ink); }
      .pp-seg button[aria-pressed="true"] { background: var(--surface, #fff); color: var(--pp-ink); box-shadow: 0 1px 3px rgba(16,33,31,.1); }
      .pp-seg button i { font-size: 12px; }

      /* buttons & inputs */
      .pp-btn { height: 40px; border: 1px solid var(--pp-line); background: var(--surface, #fff); color: var(--pp-ink); font-size: 13.5px; font-weight: 600; padding: 0 16px; border-radius: 11px; cursor: pointer; display: inline-flex; gap: 8px; align-items: center; justify-content: center; white-space: nowrap; transition: border-color .15s, background .15s, transform .1s; }
      .pp-btn:hover:not(:disabled) { border-color: #c4cfcc; background: var(--surface-2, #FAFBFA); }
      .pp-btn:active:not(:disabled) { transform: translateY(1px); }
      .pp-btn.ghost { border-color: transparent; background: transparent; color: var(--pp-mute); }
      .pp-btn.ghost:hover:not(:disabled) { background: var(--pp-soft); color: var(--pp-ink); }
      .pp-btn.primary { background: var(--pp-pri); border-color: var(--pp-pri); color: #fff; padding: 0 20px; }
      .pp-btn.primary:hover:not(:disabled) { background: #276b67; border-color: #276b67; }
      .pp-btn:disabled { opacity: .45; cursor: default; }
      .pp-btn.sm { height: 34px; padding: 0 12px; font-size: 12.5px; border-radius: 10px; }
      .pp-icon { width: 34px; height: 34px; border: 0; background: transparent; border-radius: 9px; cursor: pointer; color: var(--pp-mute); display: inline-grid; place-items: center; font-size: 13px; flex: none; }
      .pp-icon:hover:not(:disabled) { background: var(--pp-soft); color: var(--pp-ink); }
      .pp-icon:disabled { opacity: .25; cursor: default; }
      .pp-icon.pp-del:hover:not(:disabled) { background: #FBEAE8; color: var(--pp-bad); }
      .pp-in { width: 100%; height: 40px; padding: 0 12px; border: 1px solid var(--pp-line); border-radius: 11px; background: var(--surface, #fff); color: var(--pp-ink); font-size: 14px; transition: border-color .15s, box-shadow .15s; }
      .pp-in:hover { border-color: #cdd6d3; }
      .pp-in:focus { outline: none; border-color: var(--pp-pri); box-shadow: 0 0 0 3px rgba(46,125,120,.14); }
      select.pp-in { cursor: pointer; }
      .pp-in.pp-bad { border-color: var(--pp-bad); background: #FDF5F4; }
      .pp-err { color: var(--pp-bad); font-size: 12px; margin-top: 5px; line-height: 1.35; }
      .pp-kdot { display: inline-block; width: 8px; height: 8px; border-radius: 3px; flex: none; }
      .pp-unset { color: var(--pp-late-ink); font-weight: 600; }
      .pp-warn { display: flex; gap: 10px; align-items: flex-start; padding: 12px 16px; border-radius: 14px; background: var(--pp-late-wash); color: var(--pp-late-ink); font-size: 13px; line-height: 1.5; }
      .pp-warn i { margin-top: 3px; }
      .pp-loading { padding: 40px; text-align: center; color: var(--pp-mute); font-size: 13.5px; }
      .pp-empty { padding: 30px 24px 34px; text-align: center; }
      .pp-empty h4 { margin: 0; font-size: 17px; font-weight: 600; }
      .pp-empty p { margin: 6px auto 0; max-width: 470px; font-size: 13.5px; color: var(--pp-mute); line-height: 1.55; }
      .pp-empty .pp-btns { justify-content: center; margin-top: 18px; }
      .pp-glyph { width: 52px; height: 52px; margin: 0 auto 14px; border-radius: 16px; display: grid; place-items: center; background: var(--pp-wash); color: var(--pp-pri); font-size: 20px; }
      .pp-btns { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }

      /* ---- PLAN: the curriculum board ---- */
      .pp-sum { display: flex; flex-wrap: wrap; align-items: center; gap: 14px 28px; padding: 18px 22px; }
      .pp-sum-total { display: flex; align-items: baseline; gap: 10px; }
      .pp-sum-total b { font-family: "Lexend", sans-serif; font-size: 30px; font-weight: 600; letter-spacing: -.02em; line-height: 1; }
      .pp-sum-total span { font-size: 13px; color: var(--pp-mute); }
      .pp-kinds { display: flex; flex-wrap: wrap; gap: 8px 18px; font-size: 12.5px; color: var(--pp-mute); }
      .pp-kinds span { display: inline-flex; align-items: center; gap: 7px; }
      .pp-kinds b { color: var(--pp-ink); font-weight: 600; }
      .pp-board { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 14px; align-items: stretch; }
      .pp-col { all: unset; box-sizing: border-box; cursor: pointer; display: flex; flex-direction: column; min-width: 0; background: var(--surface, #fff); border: 1px solid var(--pp-soft); border-radius: 20px; box-shadow: 0 1px 2px rgba(16,33,31,.04), 0 10px 30px -16px rgba(16,33,31,.12); transition: border-color .15s, box-shadow .2s, transform .2s; overflow: hidden; }
      .pp-col:hover { border-color: rgba(46,125,120,.45); box-shadow: 0 1px 2px rgba(16,33,31,.04), 0 18px 40px -18px rgba(16,33,31,.25); transform: translateY(-2px); }
      .pp-col:focus-visible { outline: 2px solid var(--pp-pri); outline-offset: 3px; }
      .pp-col-head { padding: 18px 18px 14px; display: flex; flex-direction: column; gap: 10px; }
      .pp-col-top { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; }
      .pp-col-top b { font-size: 17px; font-weight: 600; }
      .pp-col-top em { font-style: normal; font-size: 11px; font-weight: 600; color: var(--pp-pri); background: var(--pp-wash); border-radius: 6px; padding: 2px 7px; }
      .pp-col-meta { font-size: 12.5px; color: var(--pp-mute); }
      .pp-col-meta b { color: var(--pp-ink); font-family: "Lexend", sans-serif; font-weight: 600; font-size: 15px; margin-right: 2px; }
      .pp-stack { display: flex; gap: 2px; height: 8px; border-radius: 999px; overflow: hidden; background: var(--pp-soft); }
      .pp-stack span { display: block; height: 100%; }
      .pp-col-list { list-style: none; margin: 0; padding: 0 10px 10px; display: flex; flex-direction: column; gap: 6px; flex: 1; }
      .pp-col-list li { display: flex; gap: 10px; align-items: flex-start; padding: 10px 10px; border-radius: 12px; background: var(--surface-2, #FAFBFA); border: 1px solid var(--pp-soft); }
      .pp-col-list li .pp-kdot { margin-top: 5px; }
      .pp-col-list li div { flex: 1; min-width: 0; }
      .pp-col-list li strong { display: block; font-size: 13.5px; font-weight: 600; overflow-wrap: anywhere; }
      .pp-col-list li small { display: block; font-size: 11.5px; color: var(--pp-mute); margin-top: 1px; }
      .pp-col-list li var { font-style: normal; font-family: "Lexend", sans-serif; font-size: 13px; font-weight: 600; white-space: nowrap; }
      .pp-col-empty { flex: 1; margin: 0 10px 10px; border: 1.5px dashed var(--pp-line); border-radius: 14px; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 6px; padding: 26px 12px; text-align: center; font-size: 12.5px; color: var(--pp-mute); }
      .pp-col-empty i { font-size: 18px; color: var(--pp-pri); opacity: .7; }
      .pp-col-foot { padding: 12px 18px; border-top: 1px solid var(--pp-soft); font-size: 12.5px; font-weight: 600; color: var(--pp-pri); display: flex; align-items: center; justify-content: space-between; gap: 8px; }
      .pp-col:hover .pp-col-foot i { transform: translateX(3px); }
      .pp-col-foot i { transition: transform .2s; }

      /* the year editor (side panel) */
      .pp-scrim { position: fixed; inset: 0; background: rgba(16,33,31,.3); z-index: 1200; animation: pp-fade .2s ease; }
      .pp-drawer { position: fixed; top: 0; right: 0; bottom: 0; width: min(460px, 100vw); background: var(--surface, #fff); z-index: 1201; box-shadow: -24px 0 60px -24px rgba(16,33,31,.35); display: flex; flex-direction: column; animation: pp-in .28s cubic-bezier(.2,.7,.2,1); color: var(--pp-ink); }
      .pp-drawer.wide { width: min(820px, 100vw); }
      .pp-dr-head { padding: 20px 24px 16px; border-bottom: 1px solid var(--pp-soft); display: flex; gap: 12px; align-items: flex-start; }
      .pp-dr-head h3 { margin: 0; font-size: 19px; font-weight: 600; }
      .pp-dr-head p { margin: 4px 0 0; font-size: 12.5px; color: var(--pp-mute); }
      .pp-dr-head > .pp-icon { margin-left: auto; }
      .pp-dr-years { display: flex; gap: 4px; margin-top: 12px; }
      .pp-dr-years button { border: 1px solid var(--pp-line); background: var(--surface, #fff); border-radius: 9px; height: 30px; padding: 0 11px; font-size: 12.5px; font-weight: 600; color: var(--pp-mute); cursor: pointer; display: inline-flex; align-items: center; gap: 6px; }
      .pp-dr-years button[aria-selected="true"] { background: var(--pp-ink); border-color: var(--pp-ink); color: #fff; }
      .pp-dr-years button:not([aria-selected="true"]):hover { border-color: var(--pp-pri); color: var(--pp-ink); }
      .pp-dr-years .pp-q-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--pp-late); }
      .pp-dr-body { overflow-y: auto; flex: 1; padding: 6px 0 20px; }
      .pp-cols, .pp-row { display: grid; grid-template-columns: 24px minmax(0, 1fr) minmax(0, 200px) 116px 108px; gap: 10px; align-items: start; }
      .pp-cols { padding: 12px 24px 8px; font-size: 11px; font-weight: 600; color: var(--pp-mute); text-transform: uppercase; letter-spacing: .06em; }
      .pp-rows { padding: 0 12px; }
      .pp-row { padding: 8px 12px; border-radius: 14px; transition: background .15s; }
      .pp-row:hover, .pp-row:focus-within { background: var(--surface-2, #FAFBFA); }
      .pp-idx { height: 40px; display: grid; place-items: center; font-family: "Lexend", sans-serif; font-size: 13px; color: var(--pp-mute); }
      .pp-in.pp-title { font-weight: 600; }
      .pp-hrs { position: relative; }
      .pp-hrs .pp-in { padding-right: 30px; text-align: right; font-family: "Lexend", sans-serif; }
      .pp-hrs::after { content: "h"; position: absolute; right: 12px; top: 11px; font-size: 13px; color: var(--pp-mute); pointer-events: none; }
      .pp-acts { display: flex; gap: 2px; justify-content: flex-end; height: 40px; align-items: center; }
      .pp .pp-addrow { display: flex; align-items: center; justify-content: center; gap: 8px; width: calc(100% - 48px); margin: 6px 24px 0; height: 44px; border: 1.5px dashed var(--pp-line); border-radius: 14px; background: transparent; color: var(--pp-mute); font-size: 13.5px; font-weight: 600; cursor: pointer; transition: border-color .15s, color .15s, background .15s; }
      .pp-addrow:hover { border-color: var(--pp-pri); color: var(--pp-pri); background: var(--pp-wash); }
      .pp-from { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; justify-content: flex-end; padding: 14px 24px 0; font-size: 12.5px; color: var(--pp-mute); }
      .pp-note { display: flex; gap: 10px; align-items: flex-start; margin: 14px 24px 0; padding: 11px 14px; border-radius: 12px; background: var(--surface-2, #FAFBFA); border: 1px solid var(--pp-soft); font-size: 12.5px; color: var(--pp-mute); line-height: 1.5; }
      .pp-note i { color: var(--pp-pri); margin-top: 2px; }
      .pp-note.is-preview { background: var(--pp-wash); border-color: transparent; color: var(--pp-ink); }
      .pp-note.is-error { color: var(--pp-bad); }
      .pp-note.is-error i { color: var(--pp-bad); }
      .pp-starts { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 10px; max-width: 640px; margin: 20px auto 0; }
      .pp-start { all: unset; box-sizing: border-box; cursor: pointer; text-align: left; padding: 14px 16px; border: 1px solid var(--pp-line); border-radius: 14px; display: flex; flex-direction: column; gap: 4px; transition: border-color .15s, background .15s; }
      .pp-start:hover { border-color: var(--pp-pri); background: var(--pp-wash); }
      .pp-start:focus-visible { outline: 2px solid var(--pp-pri); outline-offset: 2px; }
      .pp-start b { font-size: 13.5px; display: flex; gap: 8px; align-items: center; }
      .pp-start b i { color: var(--pp-pri); }
      .pp-start span { font-size: 12px; color: var(--pp-mute); line-height: 1.4; }
      .pp-dr-foot { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; justify-content: space-between; padding: 14px 24px; border-top: 1px solid var(--pp-soft); background: var(--surface, #fff); }
      .pp-foot-sum { display: flex; align-items: baseline; gap: 12px; font-size: 13px; color: var(--pp-mute); flex-wrap: wrap; }
      .pp-foot-sum b { font-family: "Lexend", sans-serif; font-size: 22px; font-weight: 600; color: var(--pp-ink); }
      .pp-dirty { display: inline-flex; align-items: center; gap: 6px; color: var(--pp-late-ink); font-weight: 600; font-size: 12.5px; }
      .pp-saved { display: inline-flex; align-items: center; gap: 6px; color: var(--pp-ok); font-weight: 600; font-size: 12.5px; }
      .pp-q-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--pp-late); flex: none; display: inline-block; }

      /* the whole-plan table */
      .pp-grid-wrap { padding: 8px 24px 4px; overflow-x: auto; }
      .pp-grid { width: 100%; border-collapse: separate; border-spacing: 0; min-width: 560px; }
      .pp-grid th { font-size: 11px; font-weight: 600; color: var(--pp-mute); text-transform: uppercase; letter-spacing: .06em; text-align: right; padding: 10px 8px; border-bottom: 1px solid var(--pp-soft); white-space: nowrap; }
      .pp-grid th:first-child { text-align: left; }
      .pp-grid th small { display: block; text-transform: none; letter-spacing: 0; font-weight: 600; color: var(--pp-pri); font-size: 11px; margin-top: 2px; }
      .pp-grid td { padding: 8px; border-bottom: 1px solid var(--pp-soft); vertical-align: middle; text-align: right; }
      .pp-grid td:first-child { text-align: left; font-size: 14px; font-weight: 600; white-space: nowrap; }
      .pp-grid td:first-child span.k { display: inline-flex; align-items: center; gap: 9px; }
      .pp-grid td .pp-hrs { width: 108px; margin-left: auto; }
      .pp-grid .pp-tot { font-family: "Lexend", sans-serif; font-weight: 600; font-size: 14px; color: var(--pp-ink); white-space: nowrap; }
      .pp-grid tfoot td { border-bottom: 0; padding-top: 12px; }
      .pp-grid tfoot td:first-child { font-size: 12px; text-transform: uppercase; letter-spacing: .06em; color: var(--pp-mute); }
      .pp-grid tfoot .pp-tot { font-size: 16px; }
      .pp-grid .pp-grand { color: var(--pp-pri); font-size: 18px; }
      .pp-locked { display: inline-flex; flex-direction: column; align-items: flex-end; width: 108px; font-family: "Lexend", sans-serif; font-weight: 600; font-size: 14px; }
      .pp-locked button { all: unset; cursor: pointer; font-family: Inter, sans-serif; font-size: 11px; font-weight: 600; color: var(--pp-pri); margin-top: 2px; }
      .pp-locked button:hover, .pp-locked button:focus-visible { text-decoration: underline; }
      .pp-grid .pp-err { text-align: right; }
      .pp-sum-act { margin-left: auto; display: flex; gap: 8px; flex-wrap: wrap; }

      /* ---- PROGRESS ---- */
      .pp-top { display: grid; grid-template-columns: minmax(0, 1.55fr) minmax(300px, 1fr); gap: 18px; align-items: start; }
      .pp-pace { padding: 20px 22px 16px; }
      .pp-pace-h { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; flex-wrap: wrap; }
      .pp-pace-h h3 { margin: 0; font-size: 17px; font-weight: 600; }
      .pp-pace-h p { margin: 3px 0 0; font-size: 12.5px; color: var(--pp-mute); max-width: 460px; line-height: 1.5; }
      .pp-leg { display: flex; flex-wrap: wrap; gap: 6px 14px; font-size: 12px; color: var(--pp-mute); }
      .pp-leg span { display: inline-flex; align-items: center; gap: 6px; }
      .pp-leg i { width: 9px; height: 9px; border-radius: 50%; display: inline-block; }
      .pp-chart { position: relative; margin-top: 10px; }
      .pp-chart svg { display: block; width: 100%; height: auto; overflow: visible; }
      .pp-chart .ax { font-size: 10.5px; fill: var(--pp-mute); font-family: Inter, sans-serif; }
      .pp-chart .axt { font-size: 11px; fill: var(--pp-mute); font-weight: 600; font-family: Inter, sans-serif; }
      .pp-chart .zone { font-size: 11px; font-weight: 700; letter-spacing: .08em; font-family: Inter, sans-serif; }
      .pp-chart .dot { cursor: pointer; outline: none; }
      .pp-chart .dot circle { transition: r .15s; }
      .pp-chart .dot:hover circle.m, .pp-chart .dot:focus circle.m { r: 8.5; }
      .pp-chart .dot:focus-visible circle.ring { stroke: var(--pp-ink); stroke-width: 2; }
      .pp-tip { position: absolute; z-index: 5; pointer-events: none; background: var(--pp-ink); color: #fff; border-radius: 10px; padding: 8px 10px; font-size: 12px; line-height: 1.45; box-shadow: 0 8px 24px -8px rgba(0,0,0,.35); transform: translate(-50%, calc(-100% - 12px)); white-space: nowrap; max-width: 280px; }
      .pp-tip b { font-weight: 700; }
      .pp-tip.pinned { pointer-events: auto; white-space: normal; padding: 6px; }
      .pp-tip.pinned button { all: unset; display: block; cursor: pointer; padding: 5px 8px; border-radius: 7px; color: #fff; font-size: 12.5px; }
      .pp-tip.pinned button:hover, .pp-tip.pinned button:focus-visible { background: rgba(255,255,255,.14); }
      .pp-tip.pinned small { display: block; padding: 4px 8px 2px; color: rgba(255,255,255,.65); font-size: 11px; }
      .pp-off-map { margin-top: 6px; font-size: 12px; color: var(--pp-mute); }
      .pp-side { display: flex; flex-direction: column; gap: 18px; min-width: 0; }
      .pp-avg { padding: 20px 22px; }
      .pp-big { display: flex; align-items: baseline; gap: 10px; margin-top: 8px; }
      .pp-big b { font-family: "Lexend", sans-serif; font-size: 46px; font-weight: 600; line-height: 1; letter-spacing: -.03em; }
      .pp-big span { font-size: 13px; color: var(--pp-mute); line-height: 1.4; }
      .pp-dist { display: flex; height: 10px; border-radius: 999px; overflow: hidden; background: var(--pp-soft); gap: 2px; margin-top: 18px; }
      .pp-dist span { display: block; height: 100%; }
      .pp-dist-leg { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px 14px; margin-top: 12px; font-size: 12.5px; color: var(--pp-mute); }
      .pp-dist-leg span { display: flex; align-items: center; gap: 7px; }
      .pp-dist-leg b { color: var(--pp-ink); font-family: "Lexend", sans-serif; font-weight: 600; }
      .pp-sw { display: inline-block; width: 9px; height: 9px; border-radius: 50%; flex: none; }
      .c-done { background: var(--pp-ink); } .c-ok { background: var(--pp-ok); } .c-late { background: var(--pp-late); } .c-wait { background: var(--pp-wait); }
      .pp-att { padding: 18px 12px 10px; }
      .pp-att-h { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; padding: 0 10px 8px; }
      .pp-att-h h3 { margin: 0; font-size: 15px; font-weight: 600; display: flex; align-items: center; gap: 8px; }
      .pp-att-h h3 i { color: var(--pp-late); font-size: 13px; }
      .pp-att-h span { font-size: 12px; color: var(--pp-mute); }
      .pp-att-item { all: unset; box-sizing: border-box; cursor: pointer; display: grid; grid-template-columns: 34px minmax(0, 1fr) auto; gap: 4px 11px; align-items: center; width: 100%; padding: 10px; border-radius: 14px; transition: background .15s; }
      .pp-att-item:hover { background: var(--surface-2, #FAFBFA); }
      .pp-att-item:focus-visible { outline: 2px solid var(--pp-pri); outline-offset: -2px; }
      .pp-att-item b { font-size: 13.5px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .pp-att-item .pp-gap { font-size: 12px; font-weight: 700; color: var(--pp-late-ink); white-space: nowrap; }
      .pp-att-item .pp-need { grid-column: 2 / -1; font-size: 12px; color: var(--pp-mute); line-height: 1.45; }
      .pp-att-item .pp-need strong { color: var(--pp-ink); font-weight: 600; }
      .pp-att-none { padding: 14px 10px 16px; font-size: 13px; color: var(--pp-mute); display: flex; gap: 9px; align-items: center; }
      .pp-att-none i { color: var(--pp-ok); }
      .pp-av { width: 34px; height: 34px; border-radius: 50%; flex: none; display: grid; place-items: center; background: var(--pp-wash); color: var(--pp-pri); font-size: 12px; font-weight: 700; }
      .pp-list-head { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; justify-content: space-between; padding: 18px 24px 12px; }
      .pp-list-head h3 { margin: 0; font-size: 16px; font-weight: 600; }
      .pp-filters { display: flex; gap: 8px; flex-wrap: wrap; }
      .pp-search { position: relative; }
      .pp-search i { position: absolute; left: 12px; top: 13px; font-size: 13px; color: var(--pp-mute); }
      .pp-search .pp-in { padding-left: 34px; width: 240px; max-width: 100%; }
      .pp-people { padding: 0 12px 8px; }
      .pp-prow, .pp-pcols { display: grid; grid-template-columns: minmax(0, 1.3fr) minmax(0, 1.5fr) 60px minmax(0, 1.25fr) 108px; gap: 16px; align-items: center; }
      .pp-pcols { padding: 0 12px 8px; margin: 0 12px; font-size: 11px; font-weight: 600; color: var(--pp-mute); text-transform: uppercase; letter-spacing: .06em; border-bottom: 1px solid var(--pp-soft); }
      .pp-prow { all: unset; box-sizing: border-box; display: grid; grid-template-columns: minmax(0, 1.3fr) minmax(0, 1.5fr) 60px minmax(0, 1.25fr) 108px; gap: 16px; align-items: center; width: 100%; padding: 11px 12px; border-radius: 14px; cursor: pointer; transition: background .15s; }
      .pp-prow:hover { background: var(--surface-2, #FAFBFA); }
      .pp-prow:focus-visible { outline: 2px solid var(--pp-pri); outline-offset: -2px; }
      .pp-prow.is-off { opacity: .6; }
      .pp-who { display: flex; align-items: center; gap: 11px; min-width: 0; }
      .pp-who-t { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
      .pp-who-t b { font-size: 14px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .pp-who-t small { font-size: 11.5px; color: var(--pp-mute); }
      .pp-mini { display: grid; grid-template-columns: repeat(4, 1fr); gap: 3px; position: relative; }
      .pp-mini > span { height: 8px; border-radius: 999px; background: var(--pp-soft); overflow: hidden; position: relative; }
      .pp-mini > span.is-unset { background: repeating-linear-gradient(135deg, var(--pp-soft) 0 4px, transparent 4px 8px); }
      .pp-mini > span > i { position: absolute; inset: 0 auto 0 0; width: var(--w, 0%); background: var(--pp-pri); border-radius: inherit; }
      .pp-exp { position: absolute; top: -4px; bottom: -4px; width: 2px; margin-left: -1px; border-radius: 2px; background: var(--pp-ink); opacity: .6; }
      .pp-pct { font-family: "Lexend", sans-serif; font-size: 14px; font-weight: 600; text-align: right; }
      .pp-still { font-size: 12.5px; color: var(--pp-mute); line-height: 1.4; min-width: 0; }
      .pp-still b { color: var(--pp-ink); font-weight: 600; font-family: "Lexend", sans-serif; }
      .pp-still small { display: block; font-size: 11.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .pp-st { display: inline-flex; align-items: center; gap: 7px; font-size: 12.5px; font-weight: 600; white-space: nowrap; }
      .pp-st::before { content: ""; width: 8px; height: 8px; border-radius: 50%; background: currentColor; }
      .s-done { color: var(--pp-ink); } .s-ok { color: var(--pp-ok); } .s-late { color: var(--pp-late-ink); } .s-late::before { background: var(--pp-late); } .s-wait { color: #7D8B88; } .s-wait::before { background: var(--pp-wait); }
      .pp-hint { font-size: 11px; color: var(--pp-mute); display: inline-flex; align-items: center; gap: 6px; text-transform: none; letter-spacing: 0; font-weight: 500; margin-left: 8px; }
      .pp-hint i { display: inline-block; width: 2px; height: 11px; background: var(--pp-ink); opacity: .6; border-radius: 2px; }
      .pp-pager { display: flex; justify-content: space-between; align-items: center; padding: 12px 24px 18px; font-size: 12.5px; color: var(--pp-mute); gap: 8px; flex-wrap: wrap; border-top: 1px solid var(--pp-soft); }
      .pp-pager > span:last-child { display: flex; gap: 8px; align-items: center; }

      /* person panel */
      .pp-dr-head .pp-av { width: 44px; height: 44px; font-size: 14px; }
      .pp-dr-pad { padding: 18px 24px 28px; display: flex; flex-direction: column; gap: 14px; }
      .pp-dr-total { display: flex; align-items: baseline; gap: 12px; }
      .pp-dr-total b { font-family: "Lexend", sans-serif; font-size: 38px; font-weight: 600; letter-spacing: -.02em; line-height: 1; }
      .pp-dr-total span { font-size: 13px; color: var(--pp-mute); line-height: 1.45; }
      .pp-todo { border-radius: 16px; padding: 14px 16px; background: var(--pp-late-wash); color: var(--pp-late-ink); }
      .pp-todo.is-ok { background: var(--pp-wash); color: var(--pp-ink); }
      .pp-todo h4 { margin: 0 0 8px; font-size: 13px; font-weight: 700; }
      .pp-todo ul { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 5px; font-size: 13px; color: var(--pp-ink); }
      .pp-todo li { display: flex; align-items: center; gap: 8px; }
      .pp-todo li b { margin-left: auto; font-family: "Lexend", sans-serif; font-weight: 600; }
      .pp-dy { border: 1px solid var(--pp-soft); border-radius: 16px; padding: 14px 16px; }
      .pp-dy.is-now { border-color: rgba(46,125,120,.35); background: linear-gradient(180deg, var(--pp-wash), transparent 70%); }
      .pp-dy-h { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 4px; }
      .pp-dy-h b { font-size: 14px; display: flex; gap: 8px; align-items: center; }
      .pp-dy-h .pp-pct { font-size: 15px; }
      .pp-chip { font-size: 10.5px; font-weight: 700; text-transform: uppercase; letter-spacing: .06em; color: var(--pp-pri); background: var(--pp-wash); border-radius: 6px; padding: 2px 6px; }
      .pp-req { padding: 9px 0 2px; }
      .pp-req + .pp-req { border-top: 1px dashed var(--pp-soft); }
      .pp-req-t { display: flex; justify-content: space-between; gap: 10px; font-size: 13px; margin-bottom: 7px; }
      .pp-req-t small { display: flex; align-items: center; gap: 6px; color: var(--pp-mute); font-size: 11.5px; margin-top: 2px; }
      .pp-req-t > span:last-child { white-space: nowrap; font-family: "Lexend", sans-serif; font-size: 12.5px; }
      .pp-line { height: 6px; border-radius: 999px; background: var(--pp-soft); overflow: hidden; }
      .pp-line > i { display: block; height: 100%; width: var(--w, 0%); background: var(--pp-pri); border-radius: inherit; }
      .pp-line.is-full > i { background: var(--pp-ok); }

      @keyframes pp-fade { from { opacity: 0; } }
      @keyframes pp-in { from { transform: translateX(40px); opacity: 0; } }
      @keyframes pp-pop { from { opacity: 0; transform: scale(.4); } }
      .pp-chart .dot { animation: pp-pop .45s cubic-bezier(.2,.7,.2,1) both; transform-box: fill-box; transform-origin: center; }
      @media (prefers-reduced-motion: reduce) { .pp *, .pp-scrim, .pp-drawer, .pp-chart .dot { animation: none !important; transition: none !important; } }
      @media (max-width: 1180px) { .pp-board { grid-template-columns: repeat(2, minmax(0, 1fr)); } .pp-top { grid-template-columns: 1fr; } .pp-side { display: grid; grid-template-columns: 1fr 1fr; } }
      @media (max-width: 960px) {
        .pp-pcols { display: none; }
        .pp-prow { grid-template-columns: minmax(0, 1fr) 56px; row-gap: 8px; }
        .pp-prow .pp-st, .pp-prow .pp-still { display: none; }
        .pp-prow .pp-mini { grid-column: 1 / -1; grid-row: 2; }
        .pp-side { grid-template-columns: 1fr; }
      }
      @media (max-width: 760px) {
        .pp-board { grid-template-columns: 1fr; }
        .pp-cols { display: none; } .pp-row { grid-template-columns: minmax(0, 1fr) 110px; } .pp-idx { display: none; }
        .pp-row > :nth-child(2) { grid-column: 1 / -1; } .pp-acts { justify-content: flex-start; }
      }
    `;
    document.head.appendChild(st);
  }

  function mount(root, { api, token }) {
    injectCss();
    const st = {
      audience: "trainee",
      view: "plan",
      year: 1,
      editing: false, // the year editor (side panel) is open
      grid: null, // the whole-plan table while open: { cells: { kind: { year: text } }, errors: { 'kind|year': msg }, dirty }
      justSaved: false,
      plan: null, // server plan for the audience
      rows: null, // the year being edited: [{ id, title, hourKind, requiredHours }]
      base: null, // version the edit started from
      errors: [], // [{ index, field, message }]
      dirty: false,
      preview: null,
      saving: false,
      progress: null,
      q: { search: "", status: "", page: 1 },
      seq: 0,
      lastFocus: null,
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

    const kindsList = () => (st.view === "progress" ? (st.progress && st.progress.hourKinds) : (st.plan && st.plan.hourKinds)) || [];
    const kindLabel = (code, list) => {
      const k = (list || kindsList()).find((x) => x.code === code);
      return k ? k.label + (k.active === false ? " (no longer used)" : "") : code;
    };
    const kindColor = (code, list) => {
      const i = (list || kindsList()).findIndex((x) => x.code === code);
      return i >= 0 && i < KIND_COLORS.length ? KIND_COLORS[i] : "#A3AEAB";
    };
    const sameName = (title, code, list) => String(title || "").trim().toLocaleLowerCase() === String(kindLabel(code, list)).trim().toLocaleLowerCase();
    const kdot = (code, list) => `<span class="pp-kdot" style="background:${kindColor(code, list)}" aria-hidden="true"></span>`;

    // ---- leaving with unsaved changes ---------------------------------------
    function okToLeave() {
      if (st.grid && st.grid.dirty) return window.confirm("The plan table has changes that aren't saved. Leave without saving?");
      return !st.dirty || window.confirm(`Year ${st.year} has changes that aren't saved. Leave without saving?`);
    }
    window.addEventListener("beforeunload", (e) => {
      if ((st.dirty || (st.grid && st.grid.dirty)) && root.isConnected) { e.preventDefault(); e.returnValue = ""; }
    });
    function onKey(e) {
      if (e.key !== "Escape") return;
      if (root.querySelector("[data-pp-detail] .pp-drawer")) return closePerson();
      if (st.grid) return closeGrid();
      if (st.editing) closeEditor();
    }
    document.addEventListener("keydown", onKey);

    // ---- loading ------------------------------------------------------------
    async function loadPlan() {
      const seq = ++st.seq;
      if (!st.plan) root.innerHTML = `<div class="pp"><div class="pp-card pp-loading">Loading the plan...</div></div>`;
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

    // ---- shared pieces ----------------------------------------------------------
    function renderError(msg) {
      root.innerHTML = `<div class="pp">${headHtml()}<div class="pp-card pp-empty"><div class="pp-glyph"><i class="fa fa-circle-info"></i></div><p>${esc(msg)}</p></div></div>`;
      bindHead();
    }

    function headHtml() {
      const g = st.plan && st.plan.groupName ? esc(st.plan.groupName) : "Your Group";
      const line = st.view === "plan"
        ? "The four years of the program, 25% each. Open a year to set what it requires."
        : "Counted on its own from the hours already logged. Nobody has to enter anything extra.";
      return `<div class="pp-bar">
        <div class="pp-ctx"><b><i class="fa fa-users" aria-hidden="true"></i>${g}</b><span>${line}</span></div>
        <div class="pp-ctrls">
          <div class="pp-seg" role="group" aria-label="Whose plan">
            ${Object.entries(AUD).map(([k, l]) => `<button type="button" data-pp-aud="${k}" aria-pressed="${st.audience === k}">${l}</button>`).join("")}
          </div>
          <div class="pp-seg" role="group" aria-label="View">
            <button type="button" data-pp-view="plan" aria-pressed="${st.view === "plan"}"><i class="fa fa-table-columns" aria-hidden="true"></i>Plan</button>
            <button type="button" data-pp-view="progress" aria-pressed="${st.view === "progress"}"><i class="fa fa-chart-line" aria-hidden="true"></i>Progress</button>
          </div>
        </div>
      </div>`;
    }

    function render() {
      if (st.view === "progress") return renderProgress();
      renderPlan();
    }

    // ---- PLAN: the board ----------------------------------------------------------
    function renderPlan() {
      const kinds = st.plan.hourKinds || [];
      const years = st.plan.years.map((y) => (st.editing && y.year === st.year ? { ...y, items: st.rows.map((r) => ({ ...r, requiredHours: Number(String(r.requiredHours).replace(",", ".")) || 0 })), totalHours: total(), draft: st.dirty } : y));
      const kindTotals = new Map();
      years.forEach((y) => y.items.forEach((i) => kindTotals.set(i.hourKind, (kindTotals.get(i.hourKind) || 0) + (Number(i.requiredHours) || 0))));
      const grand = [...kindTotals.values()].reduce((s, h) => s + h, 0);
      const setCount = years.filter((y) => y.items.length).length;
      const who = NOUN[st.audience][1];

      const cols = years.map((y) => {
        const n = y.items.length;
        const byKind = new Map();
        y.items.forEach((i) => byKind.set(i.hourKind, (byKind.get(i.hourKind) || 0) + (Number(i.requiredHours) || 0)));
        const stack = [...byKind].filter(([, h]) => h > 0).map(([k, h]) => `<span style="flex:${h};background:${kindColor(k, kinds)}" title="${esc(kindLabel(k, kinds))}: ${hoursText(h)}"></span>`).join("");
        return `<button type="button" class="pp-col" data-pp-year="${y.year}" aria-label="Year ${y.year}: ${n ? `${n} requirements, ${hoursText(y.totalHours)}` : "not set yet"}. Open to edit.">
          <div class="pp-col-head">
            <div class="pp-col-top"><b class="pp-display">Year ${y.year}</b><em>25%</em></div>
            <div class="pp-col-meta">${n ? `<b>${num(y.totalHours)}</b> h · ${n} requirement${n === 1 ? "" : "s"}` : '<span class="pp-unset">Not set yet</span>'}${y.draft ? ' · <span class="pp-dirty"><span class="pp-q-dot"></span>unsaved</span>' : ""}</div>
            <div class="pp-stack" aria-hidden="true">${stack}</div>
          </div>
          ${n
            ? `<ul class="pp-col-list">${y.items.map((i) => `<li>${kdot(i.hourKind, kinds)}<div><strong dir="auto">${esc(i.title)}</strong>${sameName(i.title, i.hourKind, kinds) ? "" : `<small>${esc(kindLabel(i.hourKind, kinds))}</small>`}</div><var>${hoursText(i.requiredHours)}</var></li>`).join("")}</ul>`
            : `<div class="pp-col-empty"><i class="fa fa-plus"></i>Nothing required yet<br>for Year ${y.year}</div>`}
          <div class="pp-col-foot"><span>${n ? `Edit Year ${y.year}` : `Set Year ${y.year}`}</span><i class="fa fa-arrow-right"></i></div>
        </button>`;
      }).join("");

      const summary = setCount
        ? `<div class="pp-card pp-sum">
            <div class="pp-sum-total"><b>${hoursText(grand)}</b><span>over the 4 years for ${who}${setCount < 4 ? ` · <span class="pp-unset">${4 - setCount} year${4 - setCount === 1 ? "" : "s"} not set yet</span>` : ""}</span></div>
            <div class="pp-kinds">${[...kindTotals].filter(([, h]) => h > 0).sort((a, b) => b[1] - a[1]).map(([k, h]) => `<span>${kdot(k, kinds)}${esc(kindLabel(k, kinds))} <b>${hoursText(h)}</b></span>`).join("")}</div>
            <div class="pp-sum-act"><button type="button" class="pp-btn" data-pp-grid><i class="fa fa-table-cells"></i>Edit as one table</button></div>
          </div>`
        : `<div class="pp-card pp-sum"><div class="pp-sum-total"><b>No plan yet</b><span>Type the hours ${who} need, by kind and year, in one table. Each year is a quarter of the plan.</span></div>
            <div class="pp-sum-act"><button type="button" class="pp-btn primary" data-pp-grid><i class="fa fa-table-cells"></i>Fill the whole plan</button></div></div>`;

      // Keep the editor's own scroll position when it redraws.
      const prevBody = root.querySelector(".pp-dr-body");
      const keepScroll = prevBody ? prevBody.scrollTop : 0;
      root.innerHTML = `<div class="pp">${headHtml()}${summary}<div class="pp-board">${cols}</div>${st.grid ? gridHtml() : st.editing ? editorHtml() : ""}</div>`;
      const body = root.querySelector(".pp-dr-body");
      if (body && keepScroll) body.scrollTop = keepScroll;
      bindHead();
      bindPlan();
    }

    // ---- PLAN: the year editor ------------------------------------------------------
    function editorHtml() {
      const errAt = (i, f) => st.errors.find((e) => e.index === i && e.field === f);
      const kinds = st.plan.hourKinds || [];
      const countByKind = {};
      st.rows.forEach((r) => { if (r.hourKind) countByKind[r.hourKind] = (countByKind[r.hourKind] || 0) + 1; });
      const sharedKinds = Object.keys(countByKind).filter((k) => countByKind[k] > 1);
      const rowsHtml = st.rows
        .map((r, i) => {
          const et = errAt(i, "title"), ek = errAt(i, "hourKind"), eh = errAt(i, "requiredHours");
          const opts = [`<option value="">Choose...</option>`]
            .concat(kinds.map((k) => `<option value="${esc(k.code)}"${k.code === r.hourKind ? " selected" : ""}>${esc(k.label)}${k.active ? "" : " (no longer used)"}</option>`))
            .join("");
          return `<div class="pp-row" data-pp-row="${i}">
            <div class="pp-idx" aria-hidden="true">${i + 1}</div>
            <div><input type="text" class="pp-in pp-title${et ? " pp-bad" : ""}" data-pp-f="title" maxlength="${MAX_TITLE}" dir="auto" value="${esc(r.title)}" placeholder="e.g. Foundation training" aria-label="Title of requirement ${i + 1}">${et ? `<div class="pp-err">${esc(et.message)}</div>` : ""}</div>
            <div><select class="pp-in${ek ? " pp-bad" : ""}" data-pp-f="hourKind" aria-label="Which hours count for requirement ${i + 1}">${opts}</select>${ek ? `<div class="pp-err">${esc(ek.message)}</div>` : ""}</div>
            <div><div class="pp-hrs"><input type="number" class="pp-in${eh ? " pp-bad" : ""}" inputmode="decimal" min="0.25" max="${MAX_HOURS}" step="0.25" data-pp-f="requiredHours" value="${esc(r.requiredHours)}" placeholder="0" aria-label="Hours for requirement ${i + 1}"></div>${eh ? `<div class="pp-err">${esc(eh.message)}</div>` : ""}</div>
            <div class="pp-acts">
              <button type="button" class="pp-icon" data-pp-move="-1" title="Move up" aria-label="Move requirement ${i + 1} up"${i === 0 ? " disabled" : ""}><i class="fa fa-arrow-up"></i></button>
              <button type="button" class="pp-icon" data-pp-move="1" title="Move down" aria-label="Move requirement ${i + 1} down"${i === st.rows.length - 1 ? " disabled" : ""}><i class="fa fa-arrow-down"></i></button>
              <button type="button" class="pp-icon pp-del" data-pp-del title="Remove" aria-label="Remove requirement ${i + 1}"><i class="fa fa-trash-can"></i></button>
            </div>
          </div>`;
        })
        .join("");
      const prev = st.year > 1 ? st.plan.years[st.year - 2] : null;
      const others = st.plan.otherGroups || [];
      const generalErr = st.errors.find((e) => e.index == null);
      const canCopyPrev = prev && prev.items.length;
      const copyGroupSel = others.length ? `<select class="pp-btn sm" data-pp-copy-group aria-label="Copy Year ${st.year} from another Group"><option value="">Copy from another Group...</option>${others.map((g) => `<option value="${Number(g.groupId)}">${esc(g.groupName || "Group " + g.groupId)}</option>`).join("")}</select>` : "";
      const who = NOUN[st.audience][1];
      const starterLabel = st.audience === "tot" ? "ToT training + Supervision delivered" : "Training + Supervision";
      const next = st.year < 4 ? st.plan.years[st.year] : null;

      const body = st.rows.length
        ? `${canCopyPrev || copyGroupSel ? `<div class="pp-from">Replace with: ${canCopyPrev ? `<button type="button" class="pp-btn sm" data-pp-copy-year><i class="fa fa-copy"></i>Year ${st.year - 1}</button>` : ""}${copyGroupSel}</div>` : ""}
           <div class="pp-cols"><span></span><span>Requirement</span><span>Hours that count</span><span style="text-align:right;padding-right:12px;">Required</span><span></span></div>
           <div class="pp-rows">${rowsHtml}</div>
           <button type="button" class="pp-addrow" data-pp-add><i class="fa fa-plus"></i> Add requirement</button>`
        : `<div class="pp-empty">
            <div class="pp-glyph"><i class="fa fa-flag-checkered"></i></div>
            <h4>What should ${who} complete in Year ${st.year}?</h4>
            <p>Each requirement says which hours count and how many are needed.</p>
            <div class="pp-starts">
              <button type="button" class="pp-start" data-pp-starter><b><i class="fa fa-wand-magic-sparkles"></i>Start with the basics</b><span>${starterLabel}. You only fill in the hours.</span></button>
              ${canCopyPrev ? `<button type="button" class="pp-start" data-pp-copy-year><b><i class="fa fa-copy"></i>Copy Year ${st.year - 1}</b><span>Same ${prev.items.length} requirement${prev.items.length === 1 ? "" : "s"}, then adjust.</span></button>` : ""}
              <button type="button" class="pp-start" data-pp-add><b><i class="fa fa-plus"></i>Start from scratch</b><span>Add requirements one by one.</span></button>
            </div>
            ${copyGroupSel ? `<div class="pp-btns">${copyGroupSel}</div>` : ""}
          </div>`;

      return `<div class="pp-scrim" data-pp-close-editor></div>
        <aside class="pp-drawer wide" role="dialog" aria-modal="true" aria-labelledby="pp-ed-title">
          <div class="pp-dr-head">
            <div style="min-width:0;">
              <h3 class="pp-display" id="pp-ed-title">Year ${st.year} requirements</h3>
              <p>For ${who} · counted in each person's own Year ${st.year}, from their training start date · 25% of the plan</p>
              <div class="pp-dr-years" role="tablist" aria-label="Program years">${st.plan.years.map((y) => `<button type="button" role="tab" data-pp-year="${y.year}" aria-selected="${y.year === st.year}">Year ${y.year}${y.year === st.year && st.dirty ? '<span class="pp-q-dot" title="Unsaved changes"></span>' : ""}</button>`).join("")}</div>
            </div>
            <button type="button" class="pp-icon" data-pp-close-editor aria-label="Close"><i class="fa fa-xmark"></i></button>
          </div>
          <div class="pp-dr-body">
            ${body}
            ${sharedKinds.length ? `<div class="pp-note"><i class="fa fa-layer-group"></i><span>${sharedKinds.map((k) => `<b>${esc(kindLabel(k))}</b>`).join(", ")} ${sharedKinds.length === 1 ? "is" : "are"} used by more than one requirement. Hours fill them from the top down, so an hour is never counted twice. Use the arrows to set the order.</span></div>` : ""}
            ${generalErr ? `<div class="pp-note is-error"><i class="fa fa-circle-exclamation"></i><span>${esc(generalErr.message)}</span></div>` : ""}
            ${st.preview ? `<div class="pp-note is-preview" data-pp-preview-out>${st.preview}</div>` : ""}
          </div>
          <div class="pp-dr-foot">
            <div class="pp-foot-sum"><span><b class="pp-total-h">${hoursText(total())}</b> in Year ${st.year}</span>${st.dirty ? `<span class="pp-dirty"><span class="pp-q-dot"></span>Changes not saved yet</span>` : st.justSaved ? `<span class="pp-saved"><i class="fa fa-circle-check"></i>Saved</span>` : ""}</div>
            <div class="pp-btns">
              ${st.dirty ? `<button type="button" class="pp-btn ghost" data-pp-undo><i class="fa fa-rotate-left"></i>Undo changes</button>` : ""}
              ${st.dirty || !st.justSaved || !next ? `<button type="button" class="pp-btn" data-pp-preview${st.rows.length ? "" : " disabled"}><i class="fa fa-eye"></i>See the effect</button>
              <button type="button" class="pp-btn primary" data-pp-save${st.dirty && !st.saving ? "" : " disabled"}><i class="fa fa-check"></i>${st.saving ? "Saving..." : `Save Year ${st.year}`}</button>`
              : `<button type="button" class="pp-btn primary" data-pp-year="${next.year}">${next.items.length ? "Go to" : "Set"} Year ${next.year}<i class="fa fa-arrow-right"></i></button>`}
            </div>
          </div>
        </aside>`;
    }

    // ---- PLAN: the whole plan as one table (kind x year) -----------------------------
    // One cell = the one requirement of that kind in that year (its title is the
    // kind's name when new). A year with several requirements of one kind shows
    // their sum, locked here -- that year's own editor handles it.
    function gridModel() {
      const kinds = st.plan.hourKinds || [];
      const cells = {}, locked = {};
      kinds.forEach((k) => { cells[k.code] = {}; locked[k.code] = {}; });
      st.plan.years.forEach((y) => kinds.forEach((k) => {
        const its = y.items.filter((i) => i.hourKind === k.code);
        if (its.length > 1) locked[k.code][y.year] = { n: its.length, hours: its.reduce((a, i) => a + Number(i.requiredHours), 0) };
        else cells[k.code][y.year] = its.length ? String(its[0].requiredHours) : "";
      }));
      return { kinds, cells, locked };
    }
    const cellNum = (v) => { const t = String(v == null ? "" : v).trim().replace(",", "."); return t === "" ? null : Number(t); };
    function cellError(v) {
      const t = String(v == null ? "" : v).trim().replace(",", ".");
      if (!t) return null;
      const h = Number(t);
      if (!Number.isFinite(h)) return "Write a number";
      if (h < 0) return "No negative hours";
      if (h > MAX_HOURS) return `At most ${MAX_HOURS}`;
      if (Math.abs(Math.round(h * 100) / 100 - h) > 1e-9) return "At most 2 decimals";
      return null;
    }
    function gridTotals() {
      const { kinds, locked } = gridModel();
      const byYear = [0, 0, 0, 0], byKind = {};
      kinds.forEach((k) => {
        byKind[k.code] = 0;
        [1, 2, 3, 4].forEach((y) => {
          const h = locked[k.code][y] ? locked[k.code][y].hours : Number(cellNum(st.grid.cells[k.code][y])) || 0;
          byYear[y - 1] += h; byKind[k.code] += h;
        });
      });
      return { byYear, byKind, grand: byYear.reduce((a, b) => a + b, 0) };
    }
    function gridHtml() {
      const { kinds, locked } = gridModel();
      const tt = gridTotals();
      const who = NOUN[st.audience][1];
      const rowsHtml = kinds.map((k) => `<tr>
          <td><span class="k">${kdot(k.code, kinds)}${esc(k.label)}${k.active ? "" : " (no longer used)"}</span></td>
          ${[1, 2, 3, 4].map((y) => {
            const L = locked[k.code][y];
            if (L) return `<td><span class="pp-locked">${hoursText(L.hours)}<button type="button" data-pp-year="${y}">${L.n} requirements · edit Year ${y}</button></span></td>`;
            const err = st.grid.errors[`${k.code}|${y}`];
            return `<td><div class="pp-hrs"><input type="text" inputmode="decimal" class="pp-in${err ? " pp-bad" : ""}" data-pp-g="${esc(k.code)}|${y}" value="${esc(st.grid.cells[k.code][y])}" placeholder="—" aria-label="${esc(k.label)} hours in Year ${y}"></div>${err ? `<div class="pp-err">${esc(err)}</div>` : ""}</td>`;
          }).join("")}
          <td class="pp-tot" data-pp-gk="${esc(k.code)}">${hoursText(tt.byKind[k.code])}</td>
        </tr>`).join("");
      return `<div class="pp-scrim" data-pp-close-grid></div>
        <aside class="pp-drawer wide" role="dialog" aria-modal="true" aria-labelledby="pp-grid-title">
          <div class="pp-dr-head">
            <div style="min-width:0;">
              <h3 class="pp-display" id="pp-grid-title">The whole plan for ${who}</h3>
              <p>Type the hours each of your ${who} needs, by kind and by year. Leave a cell empty when that year needs none. Each year is 25% of the plan.</p>
            </div>
            <button type="button" class="pp-icon" data-pp-close-grid aria-label="Close"><i class="fa fa-xmark"></i></button>
          </div>
          <div class="pp-dr-body">
            <div class="pp-grid-wrap"><table class="pp-grid">
              <thead><tr><th>Hours</th>${[1, 2, 3, 4].map((y) => `<th>Year ${y}<small>25%</small></th>`).join("")}<th>4 years</th></tr></thead>
              <tbody>${rowsHtml}</tbody>
              <tfoot><tr><td>Total</td>${tt.byYear.map((h, i) => `<td class="pp-tot" data-pp-gy="${i + 1}">${hoursText(h)}</td>`).join("")}<td class="pp-tot pp-grand" data-pp-gt>${hoursText(tt.grand)}</td></tr></tfoot>
            </table></div>
            <div class="pp-note"><i class="fa fa-circle-info"></i><span>Each number becomes a requirement named after its hours (e.g. "${esc(kinds[0] ? kinds[0].label : "Training")}"). To give requirements your own titles, or split one kind into several, open that year.</span></div>
          </div>
          <div class="pp-dr-foot">
            <div class="pp-foot-sum"><span><b data-pp-gt2>${hoursText(tt.grand)}</b> over 4 years</span><span class="pp-dirty" data-pp-gdirty${st.grid.dirty ? "" : " hidden"}><span class="pp-q-dot"></span>Changes not saved yet</span></div>
            <div class="pp-btns">
              <button type="button" class="pp-btn ghost" data-pp-grid-undo${st.grid.dirty ? "" : " hidden"}><i class="fa fa-rotate-left"></i>Undo changes</button>
              <button type="button" class="pp-btn primary" data-pp-grid-save${st.grid.dirty && !st.saving ? "" : " disabled"}><i class="fa fa-check"></i>${st.saving ? "Saving..." : "Save the plan"}</button>
            </div>
          </div>
        </aside>`;
    }
    function openGrid() {
      if (st.saving || (st.editing && !okToLeave())) return;
      st.editing = false;
      startEdit(st.year);
      st.lastFocus = document.activeElement;
      st.grid = { cells: gridModel().cells, errors: {}, dirty: false };
      renderPlan();
      const first = root.querySelector("[data-pp-g]");
      if (first) first.focus({ preventScroll: true });
    }
    function closeGrid() {
      if (st.saving || !okToLeave()) return;
      st.grid = null;
      renderPlan();
      const back = root.querySelector("[data-pp-grid]");
      if (back) back.focus({ preventScroll: true });
    }
    function bindGrid() {
      root.querySelectorAll("[data-pp-close-grid]").forEach((b) => b.addEventListener("click", closeGrid));
      const inputs = [...root.querySelectorAll("[data-pp-g]")];
      inputs.forEach((el) => {
        el.addEventListener("input", () => {
          const [k, y] = el.dataset.ppG.split("|");
          st.grid.cells[k][y] = el.value;
          st.grid.dirty = true;
          if (st.grid.errors[el.dataset.ppG] && !cellError(el.value)) { delete st.grid.errors[el.dataset.ppG]; el.classList.remove("pp-bad"); const e = el.closest("td").querySelector(".pp-err"); if (e) e.remove(); }
          const tt = gridTotals();
          root.querySelectorAll("[data-pp-gk]").forEach((c) => { c.textContent = hoursText(tt.byKind[c.dataset.ppGk]); });
          root.querySelectorAll("[data-pp-gy]").forEach((c) => { c.textContent = hoursText(tt.byYear[Number(c.dataset.ppGy) - 1]); });
          root.querySelectorAll("[data-pp-gt],[data-pp-gt2]").forEach((c) => { c.textContent = hoursText(tt.grand); });
          root.querySelectorAll("[data-pp-gdirty],[data-pp-grid-undo]").forEach((c) => { c.hidden = false; });
          const sv = root.querySelector("[data-pp-grid-save]"); if (sv) sv.disabled = false;
        });
        // Enter goes down the column, like a spreadsheet.
        el.addEventListener("keydown", (e) => {
          if (e.key !== "Enter") return;
          e.preventDefault();
          const y = el.dataset.ppG.split("|")[1];
          const col = inputs.filter((x) => x.dataset.ppG.split("|")[1] === y);
          const next = col[col.indexOf(el) + 1] || inputs[inputs.indexOf(el) + 1];
          if (next) { next.focus(); next.select(); } else { const sv = root.querySelector("[data-pp-grid-save]"); if (sv && !sv.disabled) sv.focus(); }
        });
      });
      const undo = root.querySelector("[data-pp-grid-undo]");
      if (undo) undo.addEventListener("click", () => { st.grid = { cells: gridModel().cells, errors: {}, dirty: false }; renderPlan(); });
      const save = root.querySelector("[data-pp-grid-save]");
      if (save) save.addEventListener("click", saveGrid);
    }
    async function saveGrid() {
      if (st.saving) return;
      const { kinds, locked } = gridModel();
      const errors = {};
      kinds.forEach((k) => [1, 2, 3, 4].forEach((y) => { if (!locked[k.code][y]) { const e = cellError(st.grid.cells[k.code][y]); if (e) errors[`${k.code}|${y}`] = e; } }));
      st.grid.errors = errors;
      if (Object.keys(errors).length) { renderPlan(); toast("Please fix the marked cells", "error"); return; }
      // What each year becomes: the cells change their one requirement, add one, or remove it.
      const changes = [], removed = [];
      st.plan.years.forEach((y) => {
        let items = y.items.map((i) => ({ id: i.id, title: i.title, hourKind: i.hourKind, requiredHours: Number(i.requiredHours) }));
        let changed = false;
        kinds.forEach((k) => {
          if (locked[k.code][y.year]) return;
          const v = cellNum(st.grid.cells[k.code][y.year]);
          const cur = items.find((i) => i.hourKind === k.code);
          if (!v) { if (cur) { items = items.filter((i) => i !== cur); removed.push(`Year ${y.year}: "${cur.title}"`); changed = true; } return; }
          if (cur) { if (Math.abs(cur.requiredHours - v) > 1e-9) { cur.requiredHours = v; changed = true; } return; }
          let title = k.label;
          const taken = new Set(items.map((i) => i.title.toLocaleLowerCase()));
          for (let n = 2; taken.has(title.toLocaleLowerCase()); n++) title = `${k.label} ${n}`;
          items.push({ id: null, title, hourKind: k.code, requiredHours: v });
          changed = true;
        });
        if (changed) changes.push({ year: y.year, base: y.version, items });
      });
      if (!changes.length) { st.grid.dirty = false; renderPlan(); toast("Nothing changed", "success"); return; }
      if (removed.length && !window.confirm(`Remove ${removed.join(", ")} from the plan? Logged hours are never touched.`)) return;
      st.saving = true;
      renderPlan();
      const audience = st.audience;
      const done = [];
      for (const c of changes) {
        const r = await call(`/program-plan/${audience}/${c.year}`, { method: "PUT", body: { items: c.items.map((i) => ({ ...i, requiredHours: String(i.requiredHours) })), baseVersion: c.base } });
        if (r.status === 200) { st.plan.years[c.year - 1] = r.body.year; done.push(c.year); continue; }
        st.saving = false;
        renderPlan();
        if (r.status === 409) {
          if (window.confirm(`${r.body.error}\n\n${done.length ? `Year ${done.join(", ")} ${done.length === 1 ? "was" : "were"} saved. ` : ""}Reload the plan now? (The rest of your changes will be lost.)`)) { st.grid = null; loadPlan(); }
          return;
        }
        toast(`Year ${c.year}: ${(r.body.errors && r.body.errors[0] && r.body.errors[0].message) || r.body.error || "couldn't save"}${done.length ? ` (Year ${done.join(", ")} saved)` : ""}`, "error");
        return;
      }
      st.saving = false;
      st.grid = null;
      startEdit(st.year);
      renderPlan();
      toast(`Plan saved (Year ${done.join(", ")})`, "success");
    }

    function openEditor(year) {
      if (st.grid) { if (!okToLeave()) return; st.grid = null; }
      if (st.saving) return;
      if (st.editing && year === st.year) return;
      if (st.editing && !okToLeave()) return;
      if (!st.editing) st.lastFocus = document.activeElement;
      st.editing = true;
      st.justSaved = false;
      startEdit(year);
      renderPlan();
      const first = root.querySelector('.pp-drawer [data-pp-f="title"]') || root.querySelector(".pp-drawer [data-pp-starter]") || root.querySelector(".pp-drawer [data-pp-close-editor]");
      if (first) first.focus({ preventScroll: true });
    }
    function closeEditor() {
      if (st.saving || !okToLeave()) return;
      st.editing = false;
      st.justSaved = false;
      startEdit(st.year);
      renderPlan();
      const back = root.querySelector(`.pp-col[data-pp-year="${st.year}"]`);
      if (back) back.focus({ preventScroll: true });
    }

    // ---- PROGRESS -----------------------------------------------------------------
    function needHtml(need, list, { short } = {}) {
      if (!need || !need.set) return need && need.year ? `<span class="pp-unset">Year ${need.year} not set yet</span>` : "—";
      const where = need.year ? `Year ${need.year}` : "the plan";
      if (!need.hours) return `<span class="s-ok" style="font-weight:600;">Year done</span>`;
      const parts = need.byKind.map((k) => `${hoursText(k.hours)} ${esc(kindLabel(k.hourKind, list))}`);
      return short
        ? `<b>${hoursText(need.hours)}</b> to finish ${where}<small title="${parts.join(" · ")}">${parts.join(" · ")}</small>`
        : `Needs ${need.byKind.map((k) => `<strong>${hoursText(k.hours)} ${esc(kindLabel(k.hourKind, list))}</strong>`).join(" + ")} to finish ${where}`;
    }

    // The pace map: x = where they should be by now, y = where they are.
    // On the diagonal = on pace; above = ahead; below = behind.
    function paceSvg(pace) {
      const W = 600, H = 330, L = 46, R = 18, T = 14, B = 40;
      const pw = W - L - R, ph = H - T - B;
      const X = (v) => L + (clamp(v) / 100) * pw;
      const Y = (v) => T + (1 - clamp(v) / 100) * ph;
      const color = (s) => (s === "behind" ? "var(--pp-late)" : s === "completed" ? "var(--pp-ink)" : s === "not_started" ? "var(--pp-wait)" : "var(--pp-ok)");
      // Group people that would sit on top of each other.
      const cells = new Map();
      pace.forEach((p) => {
        const key = `${Math.round(X(p.expectedPct) / 9)}:${Math.round(Y(p.overallPct) / 9)}`;
        if (!cells.has(key)) cells.set(key, []);
        cells.get(key).push(p);
      });
      const grid = [0, 25, 50, 75, 100];
      const tol = 5; // the server counts someone within 5 points as on pace
      const band = `M${X(0)},${Y(0)} L${X(100)},${Y(100)} L${X(100)},${Y(100 - tol)} L${X(tol)},${Y(0)} Z`;
      const dots = [...cells.values()].map((grp, gi) => {
        const n = grp.length;
        const cx = grp.reduce((s, p) => s + X(p.expectedPct), 0) / n;
        const cy = grp.reduce((s, p) => s + Y(p.overallPct), 0) / n;
        const statuses = new Set(grp.map((p) => p.status));
        const fill = statuses.size === 1 ? color(grp[0].status) : grp.some((p) => p.status === "behind") ? "var(--pp-late)" : "var(--pp-ok)";
        const r = n === 1 ? 6.5 : Math.min(15, 8 + Math.sqrt(n) * 2);
        const label = n === 1
          ? `${grp[0].name}: ${pctText(grp[0].overallPct)} done, ${pctText(grp[0].expectedPct)} expected by now`
          : `${n} people around ${pctText(grp[0].overallPct)} done`;
        return `<g class="dot" tabindex="0" role="button" data-pp-cell="${gi}" aria-label="${esc(label)}" style="animation-delay:${Math.min(gi * 18, 500)}ms">
          <circle class="ring" cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${(r + 2).toFixed(1)}" fill="#fff"></circle>
          <circle class="m" cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${r.toFixed(1)}" fill="${fill}"></circle>
          ${n > 1 ? `<text x="${cx.toFixed(1)}" y="${(cy + 3.6).toFixed(1)}" text-anchor="middle" style="font:700 10.5px Inter,sans-serif;fill:#fff;pointer-events:none;">${n}</text>` : ""}
        </g>`;
      });
      const svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Pace map: each person by the progress expected by now (across) and the progress done (up)">
        <path d="M${X(0)},${Y(100)} L${X(100)},${Y(100)} L${X(0)},${Y(0)} Z" fill="rgba(0,143,128,.045)"></path>
        <path d="M${X(0)},${Y(0)} L${X(100)},${Y(100)} L${X(100)},${Y(0)} Z" fill="rgba(210,122,30,.05)"></path>
        ${grid.map((g) => `<line x1="${X(g)}" x2="${X(g)}" y1="${Y(0)}" y2="${Y(100)}" stroke="#EEF2F1" stroke-width="1"></line><line x1="${X(0)}" x2="${X(100)}" y1="${Y(g)}" y2="${Y(g)}" stroke="#EEF2F1" stroke-width="1"></line>`).join("")}
        <path d="${band}" fill="rgba(0,143,128,.10)"></path>
        <line x1="${X(0)}" y1="${Y(0)}" x2="${X(100)}" y2="${Y(100)}" stroke="var(--pp-ok)" stroke-width="2" stroke-dasharray="5 5" opacity=".75"></line>
        <text class="zone" x="${X(3)}" y="${Y(91)}" fill="#0B6F64" opacity=".75">AHEAD</text>
        <text class="zone" x="${X(97)}" y="${Y(5)}" text-anchor="end" fill="#8A4E0F" opacity=".8">BEHIND</text>
        <text class="ax" x="${X(100) - 4}" y="${Y(100) + 14}" text-anchor="end" fill="#0B6F64" style="fill:#0B6F64;font-weight:600;">on pace</text>
        ${grid.map((g) => `<text class="ax" x="${X(g)}" y="${Y(0) + 16}" text-anchor="${g === 0 ? "start" : g === 100 ? "end" : "middle"}">${g}%</text><text class="ax" x="${L - 8}" y="${Y(g) + 3.5}" text-anchor="end">${g}%</text>`).join("")}
        <text class="axt" x="${X(50)}" y="${H - 4}" text-anchor="middle">Expected by now →</text>
        <text class="axt" transform="translate(11 ${Y(50)}) rotate(-90)" text-anchor="middle">Done ↑</text>
        ${dots.join("")}
      </svg>`;
      return { svg, cells: [...cells.values()] };
    }

    function renderProgress() {
      const d = st.progress;
      if (!d) {
        root.innerHTML = `<div class="pp">${headHtml()}<div class="pp-card pp-loading">Loading progress...</div></div>`;
        bindHead();
        return;
      }
      const s = d.summary || {};
      const kinds = d.hourKinds || [];
      const who = NOUN[st.audience][1];

      // No plan yet: one clear next step instead of a page of zeros.
      if (!d.planned) {
        root.innerHTML = `<div class="pp">${headHtml()}
          <div class="pp-card pp-empty">
            <div class="pp-glyph"><i class="fa fa-chart-line"></i></div>
            <h4>No plan for ${AUD[st.audience]} yet</h4>
            <p>Set what each year requires. Progress for your ${plural(s.people || 0, NOUN[st.audience][0], who)} then appears here on its own, from the hours they've already logged.</p>
            <div class="pp-btns"><button type="button" class="pp-btn primary" data-pp-goplan><i class="fa fa-table-columns"></i>Set up the plan</button></div>
          </div></div>`;
        bindHead();
        root.querySelector("[data-pp-goplan]").addEventListener("click", () => { st.view = "plan"; loadPlan(); });
        return;
      }

      const warn = [];
      if (s.yearsNotSet && s.yearsNotSet.length) warn.push(`Year ${s.yearsNotSet.join(", Year ")} ${s.yearsNotSet.length === 1 ? "has" : "have"} no requirements yet, so ${s.yearsNotSet.length === 1 ? "it adds" : "they add"} nothing to anyone's progress.`);
      if (s.noStartDate) warn.push(`${plural(s.noStartDate, "person has", "people have")} no training start date, so all their hours count in Year 1 and they aren't on the pace map. Add it on their profile.`);

      const ppl = s.people || 0;
      const notStarted = Math.max(0, ppl - (s.completed || 0) - (s.onTrack || 0) - (s.behind || 0));
      const dist = [["c-ok", s.onTrack || 0, "On pace"], ["c-late", s.behind || 0, "Behind"], ["c-done", s.completed || 0, "Completed"], ["c-wait", notStarted, "Not started"]];
      const pace = d.pace || [];
      const map = paceSvg(pace);
      st.cells = map.cells;

      const att = d.attention || [];
      const attHtml = att.length
        ? att.map((p) => `<button type="button" class="pp-att-item" data-pp-person="${Number(p.id)}">
            <span class="pp-av" aria-hidden="true">${esc(initials(p.name))}</span>
            <b dir="auto">${esc(p.name)}</b>
            <span class="pp-gap">${num(p.gap)} pts behind</span>
            <span class="pp-need">${needHtml(p.need, kinds)}</span>
          </button>`).join("")
        : `<div class="pp-att-none"><i class="fa fa-circle-check"></i>Nobody is behind the pace right now.</div>`;

      const nowIn = (y) => (y == null ? "No start date" : y === 0 ? "Not started yet" : y > 4 ? "Past Year 4" : `In Year ${y}`);
      const mini = (p) => `<div class="pp-mini">${p.years.map((y) => `<span class="${y.set ? "" : "is-unset"}" title="Year ${y.year}: ${y.set ? pctText(y.pct) : "not set yet"}"><i style="--w:${y.set ? clamp(y.pct) : 0}%"></i></span>`).join("")}${p.expectedPct != null ? `<b class="pp-exp" style="left:${clamp(p.expectedPct)}%" title="Expected by now: ${pctText(p.expectedPct)}"></b>` : ""}</div>`;
      const rows = (d.items || [])
        .map((p) => {
          // Withdrawn / inactive / suspended people are listed but left out of the averages.
          const [lbl, cls] = p.counted === false ? ["Not counted", "s-wait"] : STATUS[p.status] || ["", ""];
          const meta = [nowIn(p.currentYear), p.tag].filter(Boolean).join(" · ");
          return `<button type="button" class="pp-prow${p.counted === false ? " is-off" : ""}" data-pp-person="${Number(p.id)}"${p.counted === false ? ' title="Not included in the averages"' : ""}>
            <span class="pp-who"><span class="pp-av" aria-hidden="true">${esc(initials(p.name))}</span><span class="pp-who-t"><b dir="auto">${esc(p.name)}</b><small>${esc(meta)}</small></span></span>
            ${mini(p)}
            <span class="pp-pct">${pctText(p.overallPct)}</span>
            <span class="pp-still">${needHtml(p.need, kinds, { short: true })}</span>
            <span class="pp-st ${cls}">${lbl}</span>
          </button>`;
        })
        .join("");

      root.innerHTML = `<div class="pp">${headHtml()}
        ${warn.map((w) => `<div class="pp-warn"><i class="fa fa-triangle-exclamation"></i><span>${w}</span></div>`).join("")}
        <div class="pp-top">
          <div class="pp-card pp-pace">
            <div class="pp-pace-h">
              <div><h3 class="pp-display">Pace</h3><p>Each dot is one of your ${who}: across, how far along they should be by now; up, how much they've done. The dashed line is the plan's pace.</p></div>
              <div class="pp-leg"><span><i style="background:var(--pp-ok)"></i>On pace</span><span><i style="background:var(--pp-late)"></i>Behind</span><span><i style="background:var(--pp-ink)"></i>Completed</span><span><i style="background:var(--pp-wait)"></i>Not started</span></div>
            </div>
            <div class="pp-chart">${pace.length ? map.svg : `<div class="pp-empty"><p>Nobody to place yet: the map needs a training start date.</p></div>`}<div class="pp-tip" data-pp-tip hidden></div></div>
          </div>
          <div class="pp-side">
            <div class="pp-card pp-avg">
              <div class="pp-lbl">Average progress</div>
              <div class="pp-big"><b>${pctText(s.averagePct)}</b><span>of the whole plan<br>${plural(ppl, NOUN[st.audience][0], who)}</span></div>
              <div class="pp-dist" role="img" aria-label="${dist.map(([, n, l]) => `${l}: ${n}`).join(", ")}">${ppl ? dist.filter(([, n]) => n).map(([c, n]) => `<span class="${c}" style="flex:${n}"></span>`).join("") : ""}</div>
              <div class="pp-dist-leg">${dist.map(([c, n, l]) => `<span><span class="pp-sw ${c}"></span><b>${num(n)}</b>${l}</span>`).join("")}</div>
            </div>
            <div class="pp-card pp-att">
              <div class="pp-att-h"><h3><i class="fa fa-flag"></i>Needs attention</h3>${d.behindTotal > att.length ? `<span>${att.length} of ${d.behindTotal} behind</span>` : ""}</div>
              ${attHtml}
            </div>
          </div>
        </div>
        <div class="pp-card">
          <div class="pp-list-head">
            <h3 class="pp-display">Everyone</h3>
            <div class="pp-filters">
              <div class="pp-search"><i class="fa fa-magnifying-glass" aria-hidden="true"></i><input type="search" class="pp-in" data-pp-search placeholder="Search a name" value="${esc(st.q.search)}" aria-label="Search a name"></div>
              <select class="pp-in" style="width:auto;" data-pp-status aria-label="Filter by status"><option value="">Everyone</option>${Object.entries(STATUS).filter(([k]) => k !== "no_plan").map(([k, [l]]) => `<option value="${k}"${st.q.status === k ? " selected" : ""}>${l}</option>`).join("")}</select>
            </div>
          </div>
          ${(d.items || []).length ? `<div class="pp-pcols"><span>Name</span><span>Year 1 → Year 4<span class="pp-hint"><i></i>expected by now</span></span><span style="text-align:right;">Total</span><span>Still needed</span><span>Status</span></div>
            <div class="pp-people">${rows}</div>
            <div class="pp-pager"><span>${plural(d.total, "person", "people")}</span>${d.pages > 1 ? `<span>
              <button type="button" class="pp-btn sm" data-pp-page="-1"${d.page <= 1 ? " disabled" : ""}>Previous</button>
              Page ${d.page} of ${d.pages}
              <button type="button" class="pp-btn sm" data-pp-page="1"${d.page >= d.pages ? " disabled" : ""}>Next</button></span>` : "<span></span>"}</div>`
            : `<div class="pp-empty"><p>${st.q.search || st.q.status ? "Nobody matches this search." : `No ${who} in your Group yet.`}</p></div>`}
        </div>
        <div data-pp-detail></div>
      </div>`;
      bindHead();
      bindProgress();
    }

    // ---- person panel ---------------------------------------------------------------
    function closePerson() {
      const box = root.querySelector("[data-pp-detail]");
      if (box) box.innerHTML = "";
      if (st.lastFocus && st.lastFocus.isConnected) st.lastFocus.focus({ preventScroll: true });
    }

    async function openPerson(id) {
      const box = root.querySelector("[data-pp-detail]");
      if (!box) return;
      st.lastFocus = document.activeElement;
      const shell = (inner) => `<div class="pp-scrim" data-pp-close></div><aside class="pp-drawer" role="dialog" aria-modal="true" aria-label="Progress details">${inner}</aside>`;
      box.innerHTML = shell(`<div class="pp-loading">Loading...</div>`);
      box.querySelector("[data-pp-close]").addEventListener("click", closePerson);
      const r = await call(`/program-plan/progress/${st.audience}/${Number(id)}`);
      if (!box.isConnected || !box.innerHTML) return;
      if (r.status !== 200) {
        box.innerHTML = shell(`<div class="pp-empty"><p>${esc(r.body.error || "Couldn't load.")}</p><div class="pp-btns"><button type="button" class="pp-btn" data-pp-x>Close</button></div></div>`);
      } else {
        const p = r.body.person;
        const kinds = r.body.hourKinds || [];
        const [lbl, cls] = p.counted === false ? ["Not counted", "s-wait"] : STATUS[p.status] || ["", ""];
        const need = p.need;
        const todo = need && need.set
          ? need.hours
            ? `<div class="pp-todo"><h4>To finish ${need.year ? `Year ${need.year}` : "the plan"}: ${hoursText(need.hours)}</h4><ul>${need.byKind.map((k) => `<li>${kdot(k.hourKind, kinds)}${esc(kindLabel(k.hourKind, kinds))}<b>${hoursText(k.hours)}</b></li>`).join("")}</ul></div>`
            : `<div class="pp-todo is-ok"><h4><i class="fa fa-circle-check" style="color:var(--pp-ok);"></i> ${need.year ? `Year ${need.year}` : "The plan"} is complete</h4></div>`
          : "";
        box.innerHTML = shell(`
          <div class="pp-dr-head"><span class="pp-av" aria-hidden="true">${esc(initials(p.name))}</span>
            <div><h3 class="pp-display" dir="auto">${esc(p.name)}</h3><p><span class="pp-st ${cls}">${lbl}</span>${p.currentYear ? ` · ${p.currentYear > 4 ? "past Year 4" : `in Year ${p.currentYear}`}` : p.startDate ? " · not started yet" : " · no start date"}</p></div>
            <button type="button" class="pp-icon" data-pp-x aria-label="Close"><i class="fa fa-xmark"></i></button></div>
          <div class="pp-dr-body"><div class="pp-dr-pad">
            <div class="pp-dr-total"><b>${pctText(p.overallPct)}</b><span>of the whole plan${p.expectedPct != null ? `<br>expected by now: ${pctText(p.expectedPct)}` : ""}</span></div>
            ${todo}
            ${p.years.map((y) => `<div class="pp-dy${p.currentYear === y.year ? " is-now" : ""}">
              <div class="pp-dy-h"><b>Year ${y.year}${p.currentYear === y.year ? ' <span class="pp-chip">Now</span>' : ""}</b>${y.set ? `<span class="pp-pct">${pctText(y.pct)}</span>` : '<span class="pp-unset" style="font-size:12.5px;">Not set yet</span>'}</div>
              ${y.items.map((it) => { const w = clamp((it.done / it.required) * 100); return `<div class="pp-req"><div class="pp-req-t"><span><span dir="auto">${esc(it.title)}</span>${sameName(it.title, it.hourKind, kinds) ? "" : `<small>${kdot(it.hourKind, kinds)}${esc(kindLabel(it.hourKind, kinds))}</small>`}</span><span>${num(it.done)} / ${num(it.required)} h</span></div><div class="pp-line${w >= 100 ? " is-full" : ""}"><i style="--w:${w}%"></i></div></div>`; }).join("")}
            </div>`).join("")}
          </div></div>`);
      }
      box.querySelector("[data-pp-close]").addEventListener("click", closePerson);
      box.querySelectorAll("[data-pp-x]").forEach((b) => b.addEventListener("click", closePerson));
      const x = box.querySelector("[data-pp-x]");
      if (x) x.focus({ preventScroll: true });
    }

    // ---- events ---------------------------------------------------------------
    function bindHead() {
      root.querySelectorAll("[data-pp-aud]").forEach((b) => b.addEventListener("click", () => {
        if (st.saving || b.dataset.ppAud === st.audience || !okToLeave()) return;
        st.audience = b.dataset.ppAud;
        st.year = 1;
        st.dirty = false;
        st.editing = false;
        st.grid = null;
        st.q = { search: "", status: "", page: 1 };
        if (st.view === "plan") { st.plan = null; return loadPlan(); }
        st.progress = null;
        renderProgress();
        loadProgress();
      }));
      root.querySelectorAll("[data-pp-view]").forEach((b) => b.addEventListener("click", () => {
        if (st.saving || b.dataset.ppView === st.view) return;
        if (b.dataset.ppView === "progress" && !okToLeave()) return;
        st.view = b.dataset.ppView;
        st.editing = false;
        st.grid = null;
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
    function changed() { st.dirty = true; st.justSaved = false; st.preview = null; }

    function bindPlan() {
      root.querySelectorAll("[data-pp-grid]").forEach((b) => b.addEventListener("click", openGrid));
      if (st.grid) bindGrid();
      root.querySelectorAll("[data-pp-year]").forEach((b) => b.addEventListener("click", () => openEditor(Number(b.dataset.ppYear))));
      root.querySelectorAll("[data-pp-close-editor]").forEach((b) => b.addEventListener("click", closeEditor));
      root.querySelectorAll(".pp-row[data-pp-row]").forEach((tr) => {
        tr.querySelectorAll("[data-pp-f]").forEach((el) => {
          el.addEventListener("input", () => {
            readRow(tr);
            const wasDirty = st.dirty;
            changed();
            const bar = root.querySelector(".pp-total-h");
            if (bar) bar.textContent = hoursText(total());
            const save = root.querySelector("[data-pp-save]");
            if (save) save.disabled = false;
            // First change: redraw once so "unsaved" shows everywhere, keeping the cursor.
            if (!wasDirty && el.tagName !== "SELECT") {
              const f = el.dataset.ppF, pos = el.selectionStart;
              renderPlan();
              const again = root.querySelectorAll(`.pp-row[data-pp-row="${tr.dataset.ppRow}"] [data-pp-f="${f}"]`)[0];
              if (again) { again.focus({ preventScroll: true }); try { again.setSelectionRange(pos, pos); } catch (_) { /* number inputs */ } }
            }
          });
          // Only a choice in a list redraws (the "same hours" note may change);
          // redrawing on a text field's change would drop the cursor on Tab.
          if (el.tagName === "SELECT") el.addEventListener("change", () => { readRow(tr); changed(); if (st.errors.length) st.errors = check(st.rows); renderPlan(); });
        });
        tr.querySelectorAll("[data-pp-move]").forEach((b) => b.addEventListener("click", () => {
          const i = readRow(tr);
          const j = i + Number(b.dataset.ppMove);
          if (j < 0 || j >= st.rows.length) return;
          [st.rows[i], st.rows[j]] = [st.rows[j], st.rows[i]];
          changed(); st.errors = st.errors.length ? check(st.rows) : [];
          renderPlan();
        }));
        tr.querySelector("[data-pp-del]").addEventListener("click", () => {
          const i = readRow(tr);
          st.rows.splice(i, 1);
          changed(); st.errors = st.errors.length ? check(st.rows) : [];
          renderPlan();
        });
      });
      root.querySelectorAll("[data-pp-add]").forEach((add) => add.addEventListener("click", () => {
        const def = (st.plan.hourKinds || [])[0];
        st.rows.push({ id: null, title: "", hourKind: def ? def.code : "", requiredHours: "" });
        changed();
        renderPlan();
        const inputs = root.querySelectorAll('[data-pp-f="title"]');
        if (inputs.length) inputs[inputs.length - 1].focus();
      }));
      const starter = root.querySelector("[data-pp-starter]");
      if (starter) starter.addEventListener("click", () => {
        const kinds = (st.plan.hourKinds || []).map((k) => k.code);
        const pick = st.audience === "tot" ? [["ToT training", "tot_training"], ["Supervision delivered", "delivered:supervision"]] : [["Training", "training"], ["Supervision", "supervision"]];
        st.rows = pick.filter(([, k]) => kinds.includes(k)).map(([t, k]) => ({ id: null, title: t, hourKind: k, requiredHours: "" }));
        changed();
        renderPlan();
        const h = root.querySelector('[data-pp-f="requiredHours"]');
        if (h) h.focus();
      });
      root.querySelectorAll("[data-pp-copy-year]").forEach((copyYear) => copyYear.addEventListener("click", () => {
        const from = st.plan.years[st.year - 2].items;
        if (st.rows.length && !window.confirm(`Replace the ${st.rows.length} requirement(s) of Year ${st.year} with the ${from.length} of Year ${st.year - 1}? Nothing is saved until you press Save.`)) return;
        st.rows = from.map((i) => ({ id: null, title: i.title, hourKind: i.hourKind, requiredHours: String(i.requiredHours) }));
        keepIds();
        changed(); st.errors = [];
        renderPlan();
      }));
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
        changed(); st.errors = [];
        renderPlan();
      });
      const undo = root.querySelector("[data-pp-undo]");
      if (undo) undo.addEventListener("click", () => { startEdit(st.year); renderPlan(); });
      const preview = root.querySelector("[data-pp-preview]");
      if (preview) preview.addEventListener("click", async () => {
        st.errors = check(st.rows);
        if (st.errors.length) return renderPlan();
        preview.disabled = true;
        const r = await call(`/program-plan/${st.audience}/${st.year}/preview`, { method: "POST", body: { items: payload() } });
        if (r.status === 400 && r.body.errors) { st.errors = r.body.errors; return renderPlan(); }
        if (r.status !== 200) { preview.disabled = false; return toast(r.body.error || "Couldn't calculate", "error"); }
        const b = r.body;
        st.preview = b.people
          ? `<i class="fa fa-eye"></i><span>With these requirements, your ${NOUN[st.audience][1]} would be on average <b>${pctText(b.averagePct)}</b> through Year ${st.year}, and <b>${b.completed} of ${b.people}</b> would have completed it. Nothing is saved yet.</span>`
          : `<i class="fa fa-eye"></i><span>No ${NOUN[st.audience][1]} in your Group yet.</span>`;
        renderPlan();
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
      if (st.errors.length) { renderPlan(); toast("Please fix the marked rows", "error"); return; }
      const removed = st.plan.years[st.year - 1].items.filter((i) => !st.rows.some((r) => r.id === i.id));
      if (removed.length && !window.confirm(`Remove ${removed.map((i) => `"${i.title}"`).join(", ")} from Year ${st.year}? Logged hours are never touched.`)) return;
      st.saving = true;
      renderPlan();
      const audience = st.audience;
      const r = await call(`/program-plan/${audience}/${year}`, { method: "PUT", body: { items: payload(), baseVersion: st.base } });
      st.saving = false;
      if (audience !== st.audience) return; // switched plan meanwhile: that view reloaded itself
      if (r.status === 200) {
        st.plan.years[year - 1] = r.body.year;
        startEdit(year);
        st.justSaved = true;
        renderPlan();
        toast(`Year ${year} saved`, "success");
        return;
      }
      if (r.status === 400 && r.body.errors) { st.errors = r.body.errors; renderPlan(); toast(r.body.error || "Please fix the marked rows", "error"); return; }
      if (r.status === 409) {
        renderPlan();
        if (window.confirm(`${r.body.error}\n\nReload Year ${st.year} now? (Your unsaved changes will be lost.)`)) { st.dirty = false; loadPlan(); }
        return;
      }
      renderPlan();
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
      bindMap();
    }

    // Pace map: hover/focus shows who; a single dot opens the person, a group
    // of dots pins a small list of names to choose from.
    function bindMap() {
      const chart = root.querySelector(".pp-chart");
      const tip = root.querySelector("[data-pp-tip]");
      if (!chart || !tip) return;
      const place = (g) => {
        const c = g.querySelector("circle.m").getBoundingClientRect();
        const box = chart.getBoundingClientRect();
        tip.style.left = `${c.left - box.left + c.width / 2}px`;
        tip.style.top = `${c.top - box.top}px`;
      };
      const show = (g) => {
        if (tip.classList.contains("pinned")) return;
        const grp = st.cells[Number(g.dataset.ppCell)] || [];
        tip.innerHTML = grp.length === 1
          ? `<b>${esc(grp[0].name)}</b><br>${pctText(grp[0].overallPct)} done · ${pctText(grp[0].expectedPct)} expected<br>${esc((STATUS[grp[0].status] || [""])[0])}${grp[0].currentYear ? ` · ${grp[0].currentYear > 4 ? "past Year 4" : `Year ${grp[0].currentYear}`}` : ""}`
          : `<b>${grp.length} people</b> here<br>${esc(grp.slice(0, 4).map((p) => p.name).join(", "))}${grp.length > 4 ? ` and ${grp.length - 4} more` : ""}<br><span style="opacity:.7">Click to choose</span>`;
        tip.hidden = false;
        place(g);
      };
      const hide = () => { if (!tip.classList.contains("pinned")) tip.hidden = true; };
      const unpin = () => { tip.classList.remove("pinned"); tip.hidden = true; };
      chart.querySelectorAll(".dot").forEach((g) => {
        g.addEventListener("mouseenter", () => show(g));
        g.addEventListener("mouseleave", hide);
        g.addEventListener("focus", () => show(g));
        g.addEventListener("blur", hide);
        const act = () => {
          const grp = st.cells[Number(g.dataset.ppCell)] || [];
          if (grp.length === 1) { unpin(); return openPerson(grp[0].id); }
          tip.classList.add("pinned");
          tip.innerHTML = `<small>${grp.length} people</small>${grp.slice(0, 12).map((p) => `<button type="button" data-pp-person="${Number(p.id)}">${esc(p.name)} · ${pctText(p.overallPct)}</button>`).join("")}${grp.length > 12 ? `<small>and ${grp.length - 12} more in the list below</small>` : ""}`;
          tip.hidden = false;
          place(g);
          tip.querySelectorAll("[data-pp-person]").forEach((b) => b.addEventListener("click", () => { unpin(); openPerson(b.dataset.ppPerson); }));
          const firstBtn = tip.querySelector("button");
          if (firstBtn) firstBtn.focus({ preventScroll: true });
        };
        g.addEventListener("click", (e) => { e.stopPropagation(); act(); });
        g.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); act(); } });
      });
      root.querySelector(".pp-pace").addEventListener("click", (e) => { if (!tip.contains(e.target)) unpin(); });
    }

    loadPlan();
    return {
      reload: () => (st.view === "plan" ? (st.dirty ? null : loadPlan()) : loadProgress()),
      hasUnsavedChanges: () => st.dirty || !!(st.grid && st.grid.dirty),
    };
  }

  window.ProgramPlan = { mount };
})();
