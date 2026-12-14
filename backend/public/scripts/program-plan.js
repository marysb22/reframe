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
  const NOUN = { trainee: ["trainee", "trainees"], tot: ["ToT", "ToTs"] }; // in a sentence
  const STATUS = {
    completed: ["Completed", "s-done"],
    on_track: ["On track", "s-ok"],
    behind: ["Behind", "s-late"],
    not_started: ["Not started", "s-wait"],
    no_plan: ["No plan yet", "s-wait"],
  };
  const MAX_TITLE = 200;
  const MAX_HOURS = 5000;

  function injectCss() {
    if (document.getElementById("pp-css")) return;
    const st = document.createElement("style");
    st.id = "pp-css";
    st.textContent = `
      .pp { --pp-ink: var(--text, #16211F); --pp-mute: var(--muted, #5D6C6A); --pp-line: var(--border, #E4E9E7); --pp-soft: var(--border-soft, #EEF2F1); --pp-pri: var(--primary, #2E7D78); --pp-pri-wash: rgba(46,125,120,.08); --pp-done: #1F8A5B; --pp-ok: #2E7D78; --pp-late: #C27A12; --pp-late-wash: #FDF4E4; --pp-bad: var(--danger, #B3372E);
        display: flex; flex-direction: column; gap: 18px; color: var(--pp-ink); font-variant-numeric: tabular-nums; }
      .pp *, .pp *::before, .pp *::after { box-sizing: border-box; }
      .pp button, .pp input, .pp select { font: inherit; margin: 0; }
      .pp :focus-visible { outline: 2px solid var(--pp-pri); outline-offset: 2px; }
      .pp-card { background: var(--surface, #fff); border: 1px solid var(--pp-soft); border-radius: 20px; box-shadow: 0 1px 2px rgba(16,33,31,.04), 0 8px 24px -12px rgba(16,33,31,.08); min-width: 0; }
      .pp-display { font-family: "Lexend", "Inter", sans-serif; letter-spacing: -.01em; }

      /* toolbar */
      .pp-bar { display: flex; flex-wrap: wrap; gap: 12px 16px; align-items: center; justify-content: space-between; }
      .pp-ctx { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
      .pp-ctx b { font-size: 15px; font-weight: 700; display: flex; align-items: center; gap: 8px; }
      .pp-ctx b i { color: var(--pp-pri); font-size: 13px; }
      .pp-ctx span { font-size: 12.5px; color: var(--pp-mute); }
      .pp-ctrls { display: flex; gap: 10px; flex-wrap: wrap; }
      .pp-seg { display: inline-flex; background: var(--pp-soft); border-radius: 12px; padding: 3px; gap: 2px; }
      .pp-seg button { width: auto; border: 0; background: transparent; color: var(--pp-mute); font-size: 13px; font-weight: 600; padding: 7px 14px; border-radius: 9px; cursor: pointer; display: inline-flex; gap: 7px; align-items: center; transition: background .15s, color .15s; }
      .pp-seg button:hover { color: var(--pp-ink); }
      .pp-seg button[aria-pressed="true"] { background: var(--surface, #fff); color: var(--pp-ink); box-shadow: 0 1px 3px rgba(16,33,31,.1); }
      .pp-seg button i { font-size: 12px; }

      /* the 4-year track: one bar, four quarters */
      .pp-track4 { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 6px; position: relative; padding: 18px 18px 16px; }
      .pp-q { all: unset; box-sizing: border-box; display: flex; flex-direction: column; gap: 10px; min-width: 0; padding: 4px 4px 6px; border-radius: 12px; }
      button.pp-q { cursor: pointer; }
      button.pp-q:hover .pp-q-bar { filter: brightness(.97); }
      button.pp-q:focus-visible { outline: 2px solid var(--pp-pri); outline-offset: 3px; }
      .pp-q-bar { height: 10px; border-radius: 999px; background: var(--pp-soft); overflow: hidden; position: relative; }
      .pp-q-bar > span { position: absolute; inset: 0 auto 0 0; width: var(--w, 0%); background: var(--pp-pri); border-radius: inherit; transition: width .7s cubic-bezier(.2,.7,.2,1); }
      .pp-q.is-unset .pp-q-bar { background: repeating-linear-gradient(135deg, var(--pp-soft) 0 6px, transparent 6px 12px); box-shadow: inset 0 0 0 1px var(--pp-line); }
      .pp-q.is-set .pp-q-bar > span { opacity: .28; }
      .pp-q.is-sel .pp-q-bar > span { opacity: 1; }
      .pp-q-head { display: flex; align-items: baseline; justify-content: space-between; gap: 6px; }
      .pp-q-head b { font-size: 14px; font-weight: 700; }
      .pp-q-head em { font-style: normal; font-size: 11px; font-weight: 600; color: var(--pp-mute); }
      .pp-q-sub { font-size: 12px; color: var(--pp-mute); display: flex; align-items: center; gap: 6px; min-height: 18px; }
      .pp-q.is-sel .pp-q-head b { color: var(--pp-pri); }
      .pp-q.is-sel { background: var(--pp-pri-wash); }
      .pp-q-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--pp-late); flex: none; }
      .pp-unset { color: var(--pp-late); font-weight: 600; }

      /* plan editor */
      .pp-ed-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-end; gap: 12px; padding: 22px 24px 14px; }
      .pp-ed-head h3 { margin: 0; font-size: 20px; font-weight: 600; }
      .pp-ed-head p { margin: 4px 0 0; font-size: 13px; color: var(--pp-mute); }
      .pp-from { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; font-size: 12.5px; color: var(--pp-mute); }
      .pp-cols, .pp-row { display: grid; grid-template-columns: 28px minmax(0, 1fr) minmax(0, 230px) 128px 112px; gap: 10px; align-items: start; }
      .pp-cols { padding: 0 24px 8px; font-size: 11px; font-weight: 600; color: var(--pp-mute); text-transform: uppercase; letter-spacing: .06em; border-bottom: 1px solid var(--pp-soft); }
      .pp-rows { padding: 6px 12px; }
      .pp-row { padding: 8px 12px; border-radius: 14px; transition: background .15s; }
      .pp-row:hover, .pp-row:focus-within { background: var(--surface-2, #FAFBFA); }
      .pp-idx { height: 40px; display: grid; place-items: center; font-family: "Lexend", sans-serif; font-size: 13px; color: var(--pp-mute); }
      .pp-in { width: 100%; height: 40px; padding: 0 12px; border: 1px solid var(--pp-line); border-radius: 11px; background: var(--surface, #fff); color: var(--pp-ink); font-size: 14px; transition: border-color .15s, box-shadow .15s; }
      .pp-in:hover { border-color: #cdd6d3; }
      .pp-in:focus { outline: none; border-color: var(--pp-pri); box-shadow: 0 0 0 3px rgba(46,125,120,.14); }
      .pp-in.pp-title { font-weight: 600; }
      select.pp-in { cursor: pointer; }
      .pp-hrs { position: relative; }
      .pp-hrs .pp-in { padding-right: 30px; text-align: right; font-family: "Lexend", sans-serif; }
      .pp-hrs::after { content: "h"; position: absolute; right: 12px; top: 11px; font-size: 13px; color: var(--pp-mute); pointer-events: none; }
      .pp-in.pp-bad { border-color: var(--pp-bad); background: #FDF5F4; }
      .pp-err { color: var(--pp-bad); font-size: 12px; margin-top: 5px; line-height: 1.35; }
      .pp-acts { display: flex; gap: 2px; justify-content: flex-end; height: 40px; align-items: center; }
      .pp-icon { width: 34px; height: 34px; border: 0; background: transparent; border-radius: 9px; cursor: pointer; color: var(--pp-mute); display: inline-grid; place-items: center; font-size: 13px; }
      .pp-icon:hover:not(:disabled) { background: var(--pp-soft); color: var(--pp-ink); }
      .pp-icon:disabled { opacity: .25; cursor: default; }
      .pp-icon.pp-del:hover:not(:disabled) { background: #FBEAE8; color: var(--pp-bad); }
      .pp-addrow { display: flex; align-items: center; justify-content: center; gap: 8px; width: calc(100% - 24px); margin: 4px 12px 0; height: 44px; border: 1.5px dashed var(--pp-line); border-radius: 14px; background: transparent; color: var(--pp-mute); font-size: 13.5px; font-weight: 600; cursor: pointer; transition: border-color .15s, color .15s, background .15s; }
      .pp-addrow:hover { border-color: var(--pp-pri); color: var(--pp-pri); background: var(--pp-pri-wash); }
      .pp-note { display: flex; gap: 10px; align-items: flex-start; margin: 14px 24px 0; padding: 11px 14px; border-radius: 12px; background: var(--surface-2, #FAFBFA); border: 1px solid var(--pp-soft); font-size: 12.5px; color: var(--pp-mute); line-height: 1.5; }
      .pp-note i { color: var(--pp-pri); margin-top: 2px; }
      .pp-note.is-preview { background: var(--pp-pri-wash); border-color: transparent; color: var(--pp-ink); }
      .pp-foot { position: sticky; bottom: 0; z-index: 2; display: flex; flex-wrap: wrap; gap: 10px; align-items: center; justify-content: space-between; margin-top: 18px; padding: 14px 24px; border-top: 1px solid var(--pp-soft); background: rgba(255,255,255,.94); backdrop-filter: blur(8px); border-radius: 0 0 20px 20px; }
      .pp-sum { display: flex; align-items: baseline; gap: 14px; font-size: 13px; color: var(--pp-mute); }
      .pp-sum b { font-family: "Lexend", sans-serif; font-size: 22px; font-weight: 600; color: var(--pp-ink); }
      .pp-sum .pp-dirty { display: inline-flex; align-items: center; gap: 6px; color: var(--pp-late); font-weight: 600; font-size: 12.5px; }
      .pp-btns { display: flex; gap: 8px; flex-wrap: wrap; }
      .pp-btn { width: auto; height: 40px; border: 1px solid var(--pp-line); background: var(--surface, #fff); color: var(--pp-ink); font-size: 13.5px; font-weight: 600; padding: 0 16px; border-radius: 11px; cursor: pointer; display: inline-flex; gap: 8px; align-items: center; transition: border-color .15s, background .15s, transform .1s; }
      .pp-btn:hover:not(:disabled) { border-color: #c4cfcc; background: var(--surface-2, #FAFBFA); }
      .pp-btn:active:not(:disabled) { transform: translateY(1px); }
      .pp-btn.ghost { border-color: transparent; background: transparent; color: var(--pp-mute); }
      .pp-btn.ghost:hover:not(:disabled) { background: var(--pp-soft); color: var(--pp-ink); }
      .pp-btn.primary { background: var(--pp-pri); border-color: var(--pp-pri); color: #fff; padding: 0 20px; }
      .pp-btn.primary:hover:not(:disabled) { background: #276b67; border-color: #276b67; }
      .pp-btn:disabled { opacity: .45; cursor: default; }
      .pp-btn.sm { height: 34px; padding: 0 12px; font-size: 12.5px; border-radius: 10px; }
      select.pp-btn { padding-right: 10px; }

      /* empty states */
      .pp-empty { padding: 30px 24px 34px; text-align: center; }
      .pp-empty h4 { margin: 0; font-size: 17px; font-weight: 600; }
      .pp-empty p { margin: 6px auto 0; max-width: 460px; font-size: 13.5px; color: var(--pp-mute); line-height: 1.55; }
      .pp-empty .pp-btns { justify-content: center; margin-top: 18px; }
      .pp-glyph { width: 52px; height: 52px; margin: 0 auto 14px; border-radius: 16px; display: grid; place-items: center; background: var(--pp-pri-wash); color: var(--pp-pri); font-size: 20px; }
      .pp-starts { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 10px; max-width: 640px; margin: 20px auto 0; }
      .pp-start { all: unset; box-sizing: border-box; cursor: pointer; text-align: left; padding: 14px 16px; border: 1px solid var(--pp-line); border-radius: 14px; display: flex; flex-direction: column; gap: 4px; transition: border-color .15s, background .15s; }
      .pp-start:hover { border-color: var(--pp-pri); background: var(--pp-pri-wash); }
      .pp-start:focus-visible { outline: 2px solid var(--pp-pri); outline-offset: 2px; }
      .pp-start b { font-size: 13.5px; display: flex; gap: 8px; align-items: center; }
      .pp-start b i { color: var(--pp-pri); }
      .pp-start span { font-size: 12px; color: var(--pp-mute); line-height: 1.4; }
      .pp-loading { padding: 40px; text-align: center; color: var(--pp-mute); font-size: 13.5px; }

      /* progress */
      .pp-over { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.25fr); gap: 0; }
      .pp-over > div { padding: 22px 24px; }
      .pp-over > div + div { border-left: 1px solid var(--pp-soft); }
      .pp-big { display: flex; align-items: baseline; gap: 10px; }
      .pp-big b { font-family: "Lexend", sans-serif; font-size: 44px; font-weight: 600; line-height: 1; letter-spacing: -.02em; }
      .pp-big span { font-size: 13px; color: var(--pp-mute); }
      .pp-lbl { font-size: 11px; font-weight: 600; color: var(--pp-mute); text-transform: uppercase; letter-spacing: .07em; margin-bottom: 10px; }
      .pp-dist { display: flex; height: 10px; border-radius: 999px; overflow: hidden; background: var(--pp-soft); gap: 2px; }
      .pp-dist span { display: block; height: 100%; }
      .pp-legend { display: flex; flex-wrap: wrap; gap: 6px 18px; margin-top: 12px; font-size: 12.5px; color: var(--pp-mute); }
      .pp-legend b { color: var(--pp-ink); font-family: "Lexend", sans-serif; font-weight: 600; margin-right: 4px; }
      .pp-sw { display: inline-block; width: 8px; height: 8px; border-radius: 50%; margin-right: 6px; vertical-align: 1px; }
      .c-done { background: var(--pp-done); } .c-ok { background: #7FB8B3; } .c-late { background: var(--pp-late); } .c-wait { background: #C9D2CF; }
      .pp-warn { display: flex; gap: 10px; align-items: flex-start; padding: 12px 16px; border-radius: 14px; background: var(--pp-late-wash); color: #7A4F0C; font-size: 13px; line-height: 1.5; }
      .pp-warn i { margin-top: 3px; }
      .pp-list-head { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; justify-content: space-between; padding: 18px 24px 12px; }
      .pp-list-head h3 { margin: 0; font-size: 16px; font-weight: 600; }
      .pp-filters { display: flex; gap: 8px; flex-wrap: wrap; }
      .pp-search { position: relative; }
      .pp-search i { position: absolute; left: 12px; top: 12px; font-size: 13px; color: var(--pp-mute); }
      .pp-search .pp-in { padding-left: 34px; width: 240px; max-width: 100%; }
      .pp-people { padding: 0 12px 8px; }
      .pp-prow, .pp-pcols { display: grid; grid-template-columns: minmax(0, 1.4fr) 92px minmax(0, 1.6fr) 64px 118px; gap: 14px; align-items: center; }
      .pp-pcols { padding: 0 12px 8px; font-size: 11px; font-weight: 600; color: var(--pp-mute); text-transform: uppercase; letter-spacing: .06em; border-bottom: 1px solid var(--pp-soft); margin: 0 12px; }
      .pp-prow { all: unset; box-sizing: border-box; display: grid; grid-template-columns: minmax(0, 1.4fr) 92px minmax(0, 1.6fr) 64px 118px; gap: 14px; align-items: center; width: 100%; padding: 11px 12px; border-radius: 14px; cursor: pointer; transition: background .15s; }
      .pp-prow:hover { background: var(--surface-2, #FAFBFA); }
      .pp-prow:focus-visible { outline: 2px solid var(--pp-pri); outline-offset: -2px; }
      .pp-prow.is-off { opacity: .62; }
      .pp-who { display: flex; align-items: center; gap: 11px; min-width: 0; }
      .pp-av { width: 34px; height: 34px; border-radius: 50%; flex: none; display: grid; place-items: center; background: var(--pp-pri-wash); color: var(--pp-pri); font-size: 12px; font-weight: 700; }
      .pp-who-t { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
      .pp-who-t b { font-size: 14px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .pp-who-t small { font-size: 11.5px; color: var(--pp-mute); }
      .pp-now { font-size: 13px; color: var(--pp-mute); }
      .pp-mini { display: grid; grid-template-columns: repeat(4, 1fr); gap: 3px; position: relative; }
      .pp-mini > span { height: 8px; border-radius: 999px; background: var(--pp-soft); overflow: hidden; position: relative; }
      .pp-mini > span.is-unset { background: repeating-linear-gradient(135deg, var(--pp-soft) 0 4px, transparent 4px 8px); }
      .pp-mini > span > i { position: absolute; inset: 0 auto 0 0; width: var(--w, 0%); background: var(--pp-pri); border-radius: inherit; transition: width .7s cubic-bezier(.2,.7,.2,1); }
      .pp-exp { position: absolute; top: -4px; bottom: -4px; width: 2px; margin-left: -1px; border-radius: 2px; background: var(--pp-ink); opacity: .55; }
      .pp-pct { font-family: "Lexend", sans-serif; font-size: 14px; font-weight: 600; text-align: right; }
      .pp-st { display: inline-flex; align-items: center; gap: 7px; font-size: 12.5px; font-weight: 600; white-space: nowrap; }
      .pp-st::before { content: ""; width: 8px; height: 8px; border-radius: 50%; background: currentColor; }
      .s-done { color: var(--pp-done); } .s-ok { color: var(--pp-ok); } .s-late { color: var(--pp-late); } .s-wait { color: #8A9895; }
      .pp-pager { display: flex; justify-content: space-between; align-items: center; padding: 12px 24px 18px; font-size: 12.5px; color: var(--pp-mute); gap: 8px; flex-wrap: wrap; border-top: 1px solid var(--pp-soft); }
      .pp-pager > span:last-child { display: flex; gap: 8px; align-items: center; }
      .pp-hint { font-size: 12px; color: var(--pp-mute); display: inline-flex; align-items: center; gap: 7px; }
      .pp-hint i { display: inline-block; width: 2px; height: 12px; background: var(--pp-ink); opacity: .55; border-radius: 2px; }

      /* person drawer */
      .pp-scrim { position: fixed; inset: 0; background: rgba(16,33,31,.28); z-index: 1200; animation: pp-fade .2s ease; }
      .pp-drawer { position: fixed; top: 0; right: 0; bottom: 0; width: min(460px, 100vw); background: var(--surface, #fff); z-index: 1201; box-shadow: -20px 0 60px -20px rgba(16,33,31,.3); display: flex; flex-direction: column; animation: pp-in .28s cubic-bezier(.2,.7,.2,1); }
      .pp-dr-head { padding: 22px 24px 18px; border-bottom: 1px solid var(--pp-soft); display: flex; gap: 12px; align-items: flex-start; }
      .pp-dr-head .pp-av { width: 44px; height: 44px; font-size: 14px; }
      .pp-dr-head h3 { margin: 0; font-size: 18px; font-weight: 600; }
      .pp-dr-head p { margin: 3px 0 0; font-size: 12.5px; color: var(--pp-mute); }
      .pp-dr-head .pp-icon { margin-left: auto; }
      .pp-dr-body { overflow-y: auto; padding: 18px 24px 28px; display: flex; flex-direction: column; gap: 14px; }
      .pp-dr-total { display: flex; align-items: baseline; gap: 10px; }
      .pp-dr-total b { font-family: "Lexend", sans-serif; font-size: 36px; font-weight: 600; letter-spacing: -.02em; line-height: 1; }
      .pp-dr-total span { font-size: 13px; color: var(--pp-mute); }
      .pp-dy { border: 1px solid var(--pp-soft); border-radius: 16px; padding: 14px 16px; }
      .pp-dy.is-now { border-color: rgba(46,125,120,.35); background: linear-gradient(180deg, var(--pp-pri-wash), transparent 70%); }
      .pp-dy-h { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 4px; }
      .pp-dy-h b { font-size: 14px; display: flex; gap: 8px; align-items: center; }
      .pp-dy-h .pp-pct { font-size: 15px; }
      .pp-chip { font-size: 10.5px; font-weight: 700; text-transform: uppercase; letter-spacing: .06em; color: var(--pp-pri); background: var(--pp-pri-wash); border-radius: 6px; padding: 2px 6px; }
      .pp-req { padding: 9px 0 2px; }
      .pp-req + .pp-req { border-top: 1px dashed var(--pp-soft); }
      .pp-req-t { display: flex; justify-content: space-between; gap: 10px; font-size: 13px; margin-bottom: 7px; }
      .pp-req-t small { display: block; color: var(--pp-mute); font-size: 11.5px; margin-top: 1px; }
      .pp-req-t span:last-child { white-space: nowrap; font-family: "Lexend", sans-serif; font-size: 12.5px; }
      .pp-line { height: 6px; border-radius: 999px; background: var(--pp-soft); overflow: hidden; }
      .pp-line > i { display: block; height: 100%; width: var(--w, 0%); background: var(--pp-pri); border-radius: inherit; }
      .pp-line.is-full > i { background: var(--pp-done); }
      @keyframes pp-fade { from { opacity: 0; } }
      @keyframes pp-in { from { transform: translateX(40px); opacity: 0; } }
      @media (prefers-reduced-motion: reduce) { .pp *, .pp-scrim, .pp-drawer { animation: none !important; transition: none !important; } }
      @media (max-width: 960px) {
        .pp-over { grid-template-columns: 1fr; } .pp-over > div + div { border-left: 0; border-top: 1px solid var(--pp-soft); }
        .pp-pcols { display: none; } .pp-prow { grid-template-columns: minmax(0, 1fr) 56px; row-gap: 8px; } .pp-prow .pp-now, .pp-prow .pp-st { display: none; } .pp-prow .pp-mini { grid-column: 1 / -1; grid-row: 2; }
      }
      @media (max-width: 760px) {
        .pp-track4 { grid-template-columns: repeat(2, minmax(0, 1fr)); row-gap: 12px; }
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
      root.innerHTML = `<div class="pp"><div class="pp-card pp-loading">Loading the plan...</div></div>`;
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
    const initials = (name) => String(name || "?").trim().split(/\s+/).slice(0, 2).map((w) => w[0] || "").join("").toUpperCase() || "?";
    const hoursText = (h) => `${num(h)} h`;

    function renderError(msg) {
      root.innerHTML = `<div class="pp">${headHtml()}<div class="pp-card pp-empty"><div class="pp-glyph"><i class="fa fa-circle-info"></i></div><p>${esc(msg)}</p></div></div>`;
      bindHead();
    }

    function headHtml() {
      const g = st.plan && st.plan.groupName ? esc(st.plan.groupName) : "Your Group";
      return `<div class="pp-bar">
        <div class="pp-ctx"><b><i class="fa fa-users" aria-hidden="true"></i>${g}</b><span>Four program years, each worth 25%. Progress fills in from the hours already logged.</span></div>
        <div class="pp-ctrls">
          <div class="pp-seg" role="group" aria-label="Whose plan">
            ${Object.entries(AUD).map(([k, l]) => `<button type="button" data-pp-aud="${k}" aria-pressed="${st.audience === k}">${l}</button>`).join("")}
          </div>
          <div class="pp-seg" role="group" aria-label="View">
            <button type="button" data-pp-view="plan" aria-pressed="${st.view === "plan"}"><i class="fa fa-pen-to-square" aria-hidden="true"></i>Plan</button>
            <button type="button" data-pp-view="progress" aria-pressed="${st.view === "progress"}"><i class="fa fa-chart-line" aria-hidden="true"></i>Progress</button>
          </div>
        </div>
      </div>`;
    }

    // The signature: the 4 years as one bar of four 25% quarters.
    function trackHtml(quarters, { clickable }) {
      return `<div class="pp-card pp-track4"${clickable ? ' role="tablist" aria-label="Program years"' : ""}>${quarters
        .map((q) => {
          const tag = clickable ? "button" : "div";
          const attrs = clickable ? ` type="button" role="tab" aria-selected="${!!q.sel}" data-pp-year="${q.year}"` : "";
          return `<${tag} class="pp-q ${q.set ? "is-set" : "is-unset"}${q.sel ? " is-sel" : ""}"${attrs}>
            <div class="pp-q-bar"><span style="--w:${q.set ? clamp(q.fill) : 0}%"></span></div>
            <div><div class="pp-q-head"><b class="pp-display">Year ${q.year}</b><em>25%</em></div>
            <div class="pp-q-sub">${q.sub}</div></div>
          </${tag}>`;
        })
        .join("")}</div>`;
    }

    function render() {
      if (st.view === "progress") return renderProgress();
      const quarters = st.plan.years.map((y) => {
        const isSel = y.year === st.year;
        const n = isSel ? st.rows.length : y.items.length;
        const hrs = isSel ? total() : y.totalHours;
        return {
          year: y.year,
          sel: isSel,
          set: n > 0,
          fill: 100,
          sub: `${isSel && st.dirty ? '<span class="pp-q-dot" title="Unsaved changes"></span>' : ""}${n ? `${n} requirement${n === 1 ? "" : "s"} · ${hoursText(hrs)}` : '<span class="pp-unset">Not set yet</span>'}${isSel && st.dirty ? ' <span class="pp-dirty" style="color:var(--pp-late);font-weight:600;">• unsaved</span>' : ""}`,
        };
      });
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

      const body = st.rows.length
        ? `<div class="pp-cols"><span></span><span>Requirement</span><span>Hours that count</span><span style="text-align:right;padding-right:12px;">Required</span><span></span></div>
           <div class="pp-rows">${rowsHtml}</div>
           <button type="button" class="pp-addrow" data-pp-add><i class="fa fa-plus"></i> Add requirement</button>`
        : `<div class="pp-empty">
            <div class="pp-glyph"><i class="fa fa-flag-checkered"></i></div>
            <h4>What should ${who} complete in Year ${st.year}?</h4>
            <p>Add the requirements for this year. Each one says which hours count and how many are needed.</p>
            <div class="pp-starts">
              <button type="button" class="pp-start" data-pp-starter><b><i class="fa fa-wand-magic-sparkles"></i>Start with the basics</b><span>${starterLabel}. You only fill in the hours.</span></button>
              ${canCopyPrev ? `<button type="button" class="pp-start" data-pp-copy-year><b><i class="fa fa-copy"></i>Copy Year ${st.year - 1}</b><span>Same ${prev.items.length} requirement${prev.items.length === 1 ? "" : "s"}, then adjust.</span></button>` : ""}
              <button type="button" class="pp-start" data-pp-add><b><i class="fa fa-plus"></i>Start from scratch</b><span>Add requirements one by one.</span></button>
            </div>
            ${copyGroupSel ? `<div class="pp-btns">${copyGroupSel}</div>` : ""}
          </div>`;

      root.innerHTML = `<div class="pp">${headHtml()}
        ${trackHtml(quarters, { clickable: true })}
        <div class="pp-card">
          <div class="pp-ed-head">
            <div><h3 class="pp-display">Year ${st.year} requirements</h3><p>For ${who} · counted in each person's own Year ${st.year}, from their training start date.</p></div>
            ${st.rows.length && (canCopyPrev || copyGroupSel) ? `<div class="pp-from">Replace with: ${canCopyPrev ? `<button type="button" class="pp-btn sm" data-pp-copy-year><i class="fa fa-copy"></i>Year ${st.year - 1}</button>` : ""}${copyGroupSel}</div>` : ""}
          </div>
          ${body}
          ${sharedKinds.length ? `<div class="pp-note"><i class="fa fa-layer-group"></i><span>${sharedKinds.map((k) => `<b>${esc(kindLabel(k))}</b>`).join(", ")} ${sharedKinds.length === 1 ? "is" : "are"} used by more than one requirement. Hours fill them from the top down, so an hour is never counted twice. Use the arrows to set the order.</span></div>` : ""}
          ${generalErr ? `<div class="pp-note" style="color:var(--pp-bad);"><i class="fa fa-circle-exclamation" style="color:var(--pp-bad);"></i><span>${esc(generalErr.message)}</span></div>` : ""}
          ${st.preview ? `<div class="pp-note is-preview" data-pp-preview-out>${st.preview}</div>` : ""}
          <div class="pp-foot">
            <div class="pp-sum"><span><b class="pp-total-h">${hoursText(total())}</b> in Year ${st.year}</span>${st.dirty ? `<span class="pp-dirty"><span class="pp-q-dot"></span>Changes not saved yet</span>` : ""}</div>
            <div class="pp-btns">
              ${st.dirty ? `<button type="button" class="pp-btn ghost" data-pp-undo><i class="fa fa-rotate-left"></i>Undo changes</button>` : ""}
              <button type="button" class="pp-btn" data-pp-preview${st.rows.length ? "" : " disabled"}><i class="fa fa-eye"></i>See the effect</button>
              <button type="button" class="pp-btn primary" data-pp-save${st.dirty && !st.saving ? "" : " disabled"}><i class="fa fa-check"></i>${st.saving ? "Saving..." : `Save Year ${st.year}`}</button>
            </div>
          </div>
        </div>
      </div>`;
      bindHead();
      bindPlan();
    }

    function renderProgress() {
      const d = st.progress;
      if (!d) {
        root.innerHTML = `<div class="pp">${headHtml()}<div class="pp-card pp-loading">Loading progress...</div></div>`;
        bindHead();
        return;
      }
      document.removeEventListener("keydown", onDrawerKey);
      const s = d.summary || {};
      const who = NOUN[st.audience][1];

      // No plan yet: one clear next step instead of a page of zeros.
      if (!d.planned) {
        root.innerHTML = `<div class="pp">${headHtml()}
          <div class="pp-card pp-empty">
            <div class="pp-glyph"><i class="fa fa-chart-line"></i></div>
            <h4>No plan for ${who} yet</h4>
            <p>Set what each year requires. Progress for your ${num(s.people || 0)} ${NOUN[st.audience][s.people === 1 ? 0 : 1]} then appears here on its own, from the hours they've already logged.</p>
            <div class="pp-btns"><button type="button" class="pp-btn primary" data-pp-goplan><i class="fa fa-pen-to-square"></i>Set up the plan</button></div>
          </div></div>`;
        bindHead();
        root.querySelector("[data-pp-goplan]").addEventListener("click", () => { st.view = "plan"; loadPlan(); });
        return;
      }

      const warn = [];
      if (s.yearsNotSet && s.yearsNotSet.length) warn.push(`Year ${s.yearsNotSet.join(", Year ")} ${s.yearsNotSet.length === 1 ? "has" : "have"} no requirements yet, so ${s.yearsNotSet.length === 1 ? "it adds" : "they add"} nothing to anyone's progress.`);
      if (s.noStartDate) warn.push(`${s.noStartDate} ${s.noStartDate === 1 ? "person has" : "people have"} no training start date, so all their hours count in Year 1. Add it on their profile.`);

      const quarters = (s.byYear || []).map((y) => ({
        year: y.year,
        set: y.set,
        fill: y.averagePct,
        sub: y.set ? `Average <b style="color:var(--pp-ink);margin:0 2px;">${pctText(y.averagePct)}</b> · ${y.completed} completed` : '<span class="pp-unset">Not set yet</span>',
      }));
      const ppl = s.people || 0;
      const notStarted = Math.max(0, ppl - (s.completed || 0) - (s.onTrack || 0) - (s.behind || 0));
      const dist = [["c-done", s.completed || 0, "Completed"], ["c-ok", s.onTrack || 0, "On track"], ["c-late", s.behind || 0, "Behind"], ["c-wait", notStarted, "Not started"]];

      const nowIn = (y) => (y == null ? "—" : y === 0 ? "Not started" : y > 4 ? "Finished" : `Year ${y}`);
      const mini = (p) => `<div class="pp-mini">${p.years.map((y) => `<span class="${y.set ? "" : "is-unset"}" title="Year ${y.year}: ${y.set ? pctText(y.pct) : "not set yet"}"><i style="--w:${y.set ? clamp(y.pct) : 0}%"></i></span>`).join("")}${p.expectedPct != null ? `<b class="pp-exp" style="left:${clamp(p.expectedPct)}%" title="Expected by now: ${pctText(p.expectedPct)}"></b>` : ""}</div>`;
      const rows = (d.items || [])
        .map((p) => {
          // Withdrawn / inactive / suspended people are listed but left out of the averages.
          const [lbl, cls] = p.counted === false ? ["Not counted", "s-wait"] : STATUS[p.status] || ["", ""];
          const meta = [p.tag, !p.startDate ? "no start date" : null].filter(Boolean).join(" · ");
          return `<button type="button" class="pp-prow${p.counted === false ? " is-off" : ""}" data-pp-person="${Number(p.id)}"${p.counted === false ? ' title="Not included in the averages"' : ""}>
            <span class="pp-who"><span class="pp-av" aria-hidden="true">${esc(initials(p.name))}</span><span class="pp-who-t"><b dir="auto">${esc(p.name)}</b>${meta ? `<small>${esc(meta)}</small>` : ""}</span></span>
            <span class="pp-now">${nowIn(p.currentYear)}</span>
            ${mini(p)}
            <span class="pp-pct">${pctText(p.overallPct)}</span>
            <span class="pp-st ${cls}">${lbl}</span>
          </button>`;
        })
        .join("");

      root.innerHTML = `<div class="pp">${headHtml()}
        ${warn.map((w) => `<div class="pp-warn"><i class="fa fa-triangle-exclamation"></i><span>${w}</span></div>`).join("")}
        <div class="pp-card pp-over">
          <div><div class="pp-lbl">Average progress</div><div class="pp-big"><b>${pctText(s.averagePct)}</b><span>of the whole plan, across ${num(ppl)} ${NOUN[st.audience][ppl === 1 ? 0 : 1]}</span></div></div>
          <div><div class="pp-lbl">Where they stand</div>
            <div class="pp-dist" role="img" aria-label="${dist.map(([, n, l]) => `${l}: ${n}`).join(", ")}">${ppl ? dist.filter(([, n]) => n).map(([c, n]) => `<span class="${c}" style="flex:${n}"></span>`).join("") : ""}</div>
            <div class="pp-legend">${dist.map(([c, n, l]) => `<span><span class="pp-sw ${c}"></span><b>${num(n)}</b>${l}</span>`).join("")}</div>
          </div>
        </div>
        ${trackHtml(quarters, { clickable: false })}
        <div class="pp-card">
          <div class="pp-list-head">
            <h3 class="pp-display">${AUD[st.audience]}</h3>
            <div class="pp-filters">
              <div class="pp-search"><i class="fa fa-magnifying-glass" aria-hidden="true"></i><input type="search" class="pp-in" data-pp-search placeholder="Search a name" value="${esc(st.q.search)}" aria-label="Search a name"></div>
              <select class="pp-in" style="width:auto;" data-pp-status aria-label="Filter by status"><option value="">Everyone</option>${Object.entries(STATUS).filter(([k]) => k !== "no_plan").map(([k, [l]]) => `<option value="${k}"${st.q.status === k ? " selected" : ""}>${l}</option>`).join("")}</select>
            </div>
          </div>
          ${(d.items || []).length ? `<div class="pp-pcols"><span>Name</span><span>Now in</span><span>Year 1 → Year 4 <span class="pp-hint" style="text-transform:none;letter-spacing:0;margin-left:8px;font-weight:500;"><i></i>expected by now</span></span><span style="text-align:right;">Total</span><span>Status</span></div>
            <div class="pp-people">${rows}</div>
            <div class="pp-pager"><span>${num(d.total)} ${d.total === 1 ? "person" : "people"}</span>${d.pages > 1 ? `<span>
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

    function closePerson() {
      const box = root.querySelector("[data-pp-detail]");
      if (box) box.innerHTML = "";
      document.removeEventListener("keydown", onDrawerKey);
      if (st.lastFocus && st.lastFocus.isConnected) st.lastFocus.focus();
    }
    function onDrawerKey(e) { if (e.key === "Escape") closePerson(); }

    async function openPerson(id) {
      const box = root.querySelector("[data-pp-detail]");
      st.lastFocus = document.activeElement;
      const shell = (inner) => `<div class="pp-scrim" data-pp-close></div><aside class="pp-drawer" role="dialog" aria-modal="true" aria-label="Progress details">${inner}</aside>`;
      box.innerHTML = shell(`<div class="pp-loading">Loading...</div>`);
      box.querySelector("[data-pp-close]").addEventListener("click", closePerson);
      document.addEventListener("keydown", onDrawerKey);
      const r = await call(`/program-plan/progress/${st.audience}/${Number(id)}`);
      if (!box.isConnected || !box.innerHTML) return;
      if (r.status !== 200) { box.innerHTML = shell(`<div class="pp-empty"><p>${esc(r.body.error || "Couldn't load.")}</p><div class="pp-btns"><button type="button" class="pp-btn" data-pp-x>Close</button></div></div>`); }
      else {
        const p = r.body.person;
        const label = (code) => { const k = (r.body.hourKinds || []).find((x) => x.code === code); return k ? k.label : code; };
        const [lbl, cls] = p.counted === false ? ["Not counted", "s-wait"] : STATUS[p.status] || ["", ""];
        box.innerHTML = shell(`
          <div class="pp-dr-head"><span class="pp-av" aria-hidden="true">${esc(initials(p.name))}</span>
            <div><h3 class="pp-display" dir="auto">${esc(p.name)}</h3><p><span class="pp-st ${cls}">${lbl}</span>${p.currentYear ? ` · now in ${p.currentYear > 4 ? "the last year+" : `Year ${p.currentYear}`}` : ""}</p></div>
            <button type="button" class="pp-icon" data-pp-x aria-label="Close"><i class="fa fa-xmark"></i></button></div>
          <div class="pp-dr-body">
            <div class="pp-dr-total"><b>${pctText(p.overallPct)}</b><span>of the whole plan${p.expectedPct != null ? `<br>expected by now: ${pctText(p.expectedPct)}` : ""}</span></div>
            ${p.years.map((y) => `<div class="pp-dy${p.currentYear === y.year ? " is-now" : ""}">
              <div class="pp-dy-h"><b>Year ${y.year}${p.currentYear === y.year ? ' <span class="pp-chip">Now</span>' : ""}</b>${y.set ? `<span class="pp-pct">${pctText(y.pct)}</span>` : '<span class="pp-unset" style="font-size:12.5px;">Not set yet</span>'}</div>
              ${y.items.map((it) => { const w = clamp((it.done / it.required) * 100); return `<div class="pp-req"><div class="pp-req-t"><span><span dir="auto">${esc(it.title)}</span><small>${esc(label(it.hourKind))}</small></span><span>${num(it.done)} / ${num(it.required)} h</span></div><div class="pp-line${w >= 100 ? " is-full" : ""}"><i style="--w:${w}%"></i></div></div>`; }).join("")}
            </div>`).join("")}
          </div>`);
      }
      box.querySelector("[data-pp-close]").addEventListener("click", closePerson);
      box.querySelectorAll("[data-pp-x]").forEach((b) => b.addEventListener("click", closePerson));
      const x = box.querySelector("[data-pp-x]");
      if (x) x.focus();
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
      root.querySelectorAll(".pp-row[data-pp-row]").forEach((tr) => {
        tr.querySelectorAll("[data-pp-f]").forEach((el) => {
          el.addEventListener("input", () => {
            readRow(tr);
            st.dirty = true;
            st.preview = null;
            const bar = root.querySelector(".pp-total-h");
            if (bar) bar.textContent = hoursText(total());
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
      root.querySelectorAll("[data-pp-add]").forEach((add) => add.addEventListener("click", () => {
        const def = (st.plan.hourKinds || [])[0];
        st.rows.push({ id: null, title: "", hourKind: def ? def.code : "", requiredHours: "" });
        st.dirty = true; st.preview = null;
        render();
        const inputs = root.querySelectorAll('[data-pp-f="title"]');
        if (inputs.length) inputs[inputs.length - 1].focus();
      }));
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
      root.querySelectorAll("[data-pp-copy-year]").forEach((copyYear) => copyYear.addEventListener("click", () => {
        const from = st.plan.years[st.year - 2].items;
        if (st.rows.length && !window.confirm(`Replace the ${st.rows.length} requirement(s) of Year ${st.year} with the ${from.length} of Year ${st.year - 1}? Nothing is saved until you press Save.`)) return;
        st.rows = from.map((i) => ({ id: null, title: i.title, hourKind: i.hourKind, requiredHours: String(i.requiredHours) }));
        keepIds();
        st.dirty = true; st.preview = null; st.errors = [];
        render();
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
          ? `<i class="fa fa-eye"></i><span>With these requirements, your ${NOUN[st.audience][1]} would be on average <b>${pctText(b.averagePct)}</b> through Year ${st.year}, and <b>${b.completed} of ${b.people}</b> would have completed it. Nothing is saved yet.</span>`
          : `<i class="fa fa-eye"></i><span>No ${NOUN[st.audience][1]} in your Group yet.</span>`;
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
