// Library borrowings (migration 058) -- the dashboard side.
//
// Every person sees their own loans under "My Borrowings" in the Library:
// the book, when they borrowed it, for how long, the return date and its
// status (on loan / due soon / overdue / returned), with a clear overdue
// alert at the top of the Library while a book is late. A ToT (for their own
// trainees) and an Admin with the Library's manage permission also get the
// "Borrowings" panel: record a borrowing, mark it returned, extend it, or
// remove one recorded by mistake, with every overdue loan flagged.
//
// The backend is the authority (routes/library.js, utils/libraryLoans.js):
// it decides who may see and change what, and sends the reminders. This
// file only shows what the API returns and calls the API. Until migration
// 058 is run the API answers "not enabled" and nothing here shows.
//
// Shared by AdminDashboard.html, masterDashborad.html, Totdashboard.html
// and PersonalProfile.html; it uses the same look as the download-requests
// panel (scripts/library-access.js, whose lda-* styles are already on the
// page by the time this runs) and the host page's own globals: apiRequest,
// escapeHtml, showToast, UPLOADS, TOKEN_Q, and (when present) showSection,
// loadLibrary, libraryBooksRaw, openBookDetails.
//
//   LibraryLoans.onLibraryLoaded()          after GET /library/books
//   LibraryLoans.handleNotification(type, id) -> true if it handled the click
(function () {
  const STATUS = {
    on_loan: { en: "On loan", ar: "مُعار" },
    due_soon: { en: "Due soon", ar: "موعد الإرجاع قريب" },
    overdue: { en: "Overdue", ar: "متأخر" },
    returned: { en: "Returned", ar: "تم الإرجاع" },
  };
  const PERIODS = [7, 14, 21, 30];
  const DEFAULT_PERIOD = 14;

  let mine = { loans: [], today: null, canManage: false, enabled: false };
  const staff = { status: "active", q: "", view: "book", page: 1, openKeys: new Set(), timer: null, rows: [], counts: null, truncated: false, overdueCount: 0 };

  // ------------------------------------------------------------------ helpers

  function esc(s) {
    return typeof escapeHtml === "function"
      ? escapeHtml(s == null ? "" : String(s))
      : String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }
  function toast(msg, type) {
    if (typeof showToast === "function") showToast(msg, type);
  }
  function biHtml(en, ar) {
    return `<span class="lln-en">${en}</span><span class="lln-ar" lang="ar" dir="rtl">${ar}</span>`;
  }
  const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
  function utc(s) {
    const m = DATE_RE.exec(String(s || "").slice(0, 10));
    return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) : NaN;
  }
  function addDays(s, n) {
    return new Date(utc(s) + n * 86400000).toISOString().slice(0, 10);
  }
  function daysBetween(a, b) {
    return Math.round((utc(b) - utc(a)) / 86400000);
  }
  // "2026-12-14" -> "14 Dec 2026" (read as a calendar date: no timezone shift).
  function fmtDay(s, withWeekday) {
    const t = utc(s);
    if (isNaN(t)) return s ? String(s) : "";
    return new Date(t).toLocaleDateString("en-GB", {
      timeZone: "UTC",
      day: "numeric",
      month: "short",
      year: "numeric",
      ...(withWeekday ? { weekday: "short" } : {}),
    });
  }
  function daysEn(n) {
    return `${n} day${n === 1 ? "" : "s"}`;
  }
  // Arabic counted nouns: 1 يوم، 2 يومان، 3-10 أيام، 11+ يومًا.
  function daysAr(n) {
    if (n === 1) return "يوم واحد";
    if (n === 2) return "يومان";
    if (n >= 3 && n <= 10) return `${n} أيام`;
    return `${n} يومًا`;
  }
  function booksEn(n) {
    return n === 1 ? "1 book" : `${n} books`;
  }
  function booksAr(n) {
    if (n === 1) return "كتاب واحد";
    if (n === 2) return "كتابان";
    if (n >= 3 && n <= 10) return `${n} كتب`;
    return `${n} كتابًا`;
  }

  function statusDetail(l) {
    if (l.status === "overdue") return { en: `${daysEn(l.daysOverdue)} overdue`, ar: `متأخر ${daysAr(l.daysOverdue)}` };
    if (l.status === "due_soon") {
      if (l.daysLeft === 0) return { en: "Due today", ar: "يُعاد اليوم" };
      if (l.daysLeft === 1) return { en: "Due tomorrow", ar: "يُعاد غدًا" };
      return { en: `${daysEn(l.daysLeft)} left`, ar: `متبقٍّ ${daysAr(l.daysLeft)}` };
    }
    if (l.status === "on_loan") return { en: `${daysEn(l.daysLeft)} left`, ar: `متبقٍّ ${daysAr(l.daysLeft)}` };
    if (l.returnedLateDays > 0) return { en: `Returned ${daysEn(l.returnedLateDays)} late`, ar: `أُعيد متأخرًا ${daysAr(l.returnedLateDays)}` };
    return { en: "Returned on time", ar: "أُعيد في الموعد" };
  }
  function pillHtml(l) {
    const s = STATUS[l.status] || { en: l.status, ar: "" };
    return `<span class="lln-pill ${esc(l.status)}" title="${esc(s.ar)}">${esc(s.en)}</span>`;
  }
  function coverHtml(l) {
    if (l.coverImage && typeof UPLOADS !== "undefined") {
      return `<img src="${UPLOADS}/materials/${encodeURIComponent(l.coverImage)}${typeof TOKEN_Q !== "undefined" ? TOKEN_Q : ""}" alt="" loading="lazy">`;
    }
    return `<i class="fa fa-book" aria-hidden="true"></i>`;
  }

  function injectCss() {
    if (document.getElementById("library-loans-css")) return;
    const style = document.createElement("style");
    style.id = "library-loans-css";
    style.textContent = `
      .lln-ar { display: block; margin-top: 2px; font-size: .94em; color: var(--muted); text-align: right; }
      .lln-pill { display: inline-flex; align-items: center; gap: 5px; padding: 2px 9px; border-radius: 999px; font-size: 11.5px; font-weight: 600; white-space: nowrap; line-height: 1.6; }
      .lln-pill::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
      .lln-pill.on_loan { background: var(--info-bg); color: var(--info); }
      .lln-pill.due_soon { background: var(--warning-bg); color: var(--warning); }
      .lln-pill.overdue { background: var(--danger-bg); color: var(--danger); }
      .lln-pill.returned { background: var(--success-bg); color: var(--success); }

      .lln-alert { display: flex; gap: 12px; align-items: flex-start; margin-top: 14px; padding: 12px 14px; border-radius: var(--radius-sm, 10px); border: 1px solid var(--border); border-inline-start-width: 4px; font-size: 13px; line-height: 1.5; color: var(--text); }
      .lln-alert > i { font-size: 18px; margin-top: 1px; }
      .lln-alert.overdue { background: #FFF6F5; border-color: #F0CFCB; border-inline-start-color: var(--danger); }
      .lln-alert.overdue > i { color: var(--danger); }
      .lln-alert.due_soon { background: #FFFBF3; border-color: #F1DDB8; border-inline-start-color: var(--warning); }
      .lln-alert.due_soon > i { color: var(--warning); }
      .lln-alert-body { flex: 1; min-width: 0; }
      .lln-alert-title { font-weight: 700; }
      .lln-alert ul { margin: 6px 0 0; padding: 0; list-style: none; }
      .lln-alert li { padding: 3px 0; overflow-wrap: anywhere; }
      .lln-alert li strong { font-weight: 600; }
      .lln-alert .lda-btn { margin-top: 8px; }

      .lln-mine-list { display: grid; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); gap: 12px; padding: 14px; }
      .lln-card { display: flex; gap: 12px; padding: 12px; border: 1px solid var(--border); border-radius: var(--radius-sm, 10px); background: var(--surface); min-width: 0; }
      .lln-card.overdue { border-color: #F0CFCB; background: #FFFAF9; }
      .lln-card.due_soon { border-color: #F1DDB8; }
      .lln-card.lln-flash { box-shadow: 0 0 0 3px rgba(46,125,120,.25); }
      .lln-cover { flex: none; width: 54px; height: 76px; border-radius: 6px; overflow: hidden; background: var(--surface-2, #f2f4f3); display: flex; align-items: center; justify-content: center; color: var(--faint, #8b9997); font-size: 20px; cursor: default; }
      .lln-cover.link { cursor: pointer; }
      .lln-cover img { width: 100%; height: 100%; object-fit: cover; display: block; }
      .lln-card-body { flex: 1; min-width: 0; }
      .lln-card-top { display: flex; justify-content: space-between; gap: 8px; align-items: flex-start; }
      .lln-title { font-weight: 700; font-size: 13.5px; color: var(--text); overflow-wrap: anywhere; line-height: 1.35; }
      .lln-meta { color: var(--muted); font-size: 12px; margin-top: 2px; overflow-wrap: anywhere; }
      .lln-cat { display: inline-block; margin-top: 4px; padding: 1px 8px; border-radius: 999px; background: var(--surface-2, #f2f4f3); color: var(--muted); font-size: 11px; font-weight: 600; }
      .lln-facts { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px 10px; margin: 10px 0 0; font-size: 12px; }
      .lln-facts dt { color: var(--faint, #8b9997); font-size: 10.5px; text-transform: uppercase; letter-spacing: .04em; }
      .lln-facts dd { margin: 1px 0 0; font-weight: 600; color: var(--text); }
      .lln-facts dd.late { color: var(--danger); }
      .lln-when { margin-top: 8px; font-size: 12px; font-weight: 600; }
      .lln-when.overdue { color: var(--danger); }
      .lln-when.due_soon { color: var(--warning); }
      .lln-when.on_loan { color: var(--info); }
      .lln-when.returned { color: var(--muted); font-weight: 500; }
      .lln-when .lln-ar { display: inline; margin: 0 0 0 6px; font-weight: 500; }
      .lln-note { margin-top: 6px; font-size: 11.5px; color: var(--muted); overflow-wrap: anywhere; }
      .lln-history { padding: 0 14px 14px; }
      .lln-history summary { cursor: pointer; color: var(--primary); font-weight: 600; font-size: 12.5px; width: fit-content; }
      .lln-history .lln-mine-list { padding: 10px 0 0; }
      .lln-empty-mine { padding: 18px 14px; color: var(--muted); font-size: 12.5px; text-align: center; }

      .lln-head-actions { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
      .lln-table tr.overdue td:first-child { box-shadow: inset 3px 0 0 var(--danger); }
      [dir="rtl"] .lln-table tr.overdue td:first-child { box-shadow: inset -3px 0 0 var(--danger); }
      .lln-late { color: var(--danger); font-weight: 600; }
      #llnStaffBody { overflow-x: auto; }
      .lln-btn-icon { padding: 6px 9px; }

      .lln-stats { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 8px; padding: 12px 14px 0; }
      .lln-stat { display: flex; flex-direction: column; align-items: flex-start; gap: 2px; padding: 10px 12px; border: 1px solid var(--border); border-radius: 10px; background: var(--surface); color: var(--text); font: inherit; cursor: pointer; text-align: start; }
      .lln-stat:hover { border-color: var(--primary); }
      .lln-stat:focus-visible { outline: 2px solid var(--primary); outline-offset: 2px; }
      .lln-stat[aria-pressed="true"] { border-color: var(--primary); box-shadow: inset 0 0 0 1px var(--primary); background: var(--surface-2, #f2f4f3); }
      .lln-stat-n { font-size: 20px; font-weight: 700; line-height: 1.1; }
      .lln-stat-l { font-size: 12px; color: var(--muted); display: flex; flex-direction: column; }
      .lln-stat-l .lln-ar { font-size: 11px; margin: 0; }
      .lln-stat.danger .lln-stat-n { color: var(--danger); }
      .lln-stat.danger { border-color: var(--danger); }
      .lln-stat.warn .lln-stat-n { color: var(--warning); }
      .lln-toolbar { display: flex; gap: 8px; align-items: center; justify-content: space-between; flex-wrap: wrap; padding: 12px 14px; border-bottom: 1px solid var(--border-soft, #eef2f1); }
      .lln-toolbar .lda-search { flex: 1 1 240px; max-width: 360px; }
      .lln-groups { display: flex; flex-direction: column; }
      .lln-group { border-bottom: 1px solid var(--border-soft, #eef2f1); }
      .lln-group:last-child { border-bottom: 0; }
      .lln-group > summary { list-style: none; display: flex; align-items: center; gap: 10px; padding: 11px 14px; cursor: pointer; }
      .lln-group > summary::-webkit-details-marker { display: none; }
      .lln-group > summary:hover { background: var(--surface-2, #f2f4f3); }
      .lln-group > summary:focus-visible { outline: 2px solid var(--primary); outline-offset: -2px; }
      .lln-group.has-overdue > summary { box-shadow: inset 3px 0 0 var(--danger); }
      [dir="rtl"] .lln-group.has-overdue > summary { box-shadow: inset -3px 0 0 var(--danger); }
      .lln-chev { font-size: 11px; color: var(--muted); transition: transform .15s; flex: none; }
      [dir="rtl"] .lln-chev { transform: rotate(180deg); }
      .lln-group[open] > summary .lln-chev { transform: rotate(90deg); }
      .lln-group-name { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; font-size: 13px; }
      .lln-inline-sub { display: block; color: var(--muted); font-size: 11.5px; margin-top: 1px; overflow-wrap: anywhere; }
      .lln-chips { display: flex; gap: 6px; flex-wrap: wrap; justify-content: flex-end; flex: none; max-width: 60%; }
      .lln-chip { padding: 2px 9px; border-radius: 999px; font-size: 11.5px; font-weight: 600; background: var(--surface-2, #f2f4f3); color: var(--text); white-space: nowrap; }
      .lln-chip.danger { background: var(--danger-bg); color: var(--danger); }
      .lln-chip.warn { background: var(--warning-bg); color: var(--warning); }
      .lln-chip.muted { font-weight: 500; color: var(--muted); }
      .lln-group-body { padding: 0 0 6px; background: var(--surface); }
      .lln-group-body .lln-table th, .lln-group-body .lln-table td { padding-top: 7px; padding-bottom: 7px; }
      .lln-group-body .lln-table td:first-child, .lln-group-body .lln-table th:first-child { padding-inline-start: 38px; }
      .lln-table td { vertical-align: middle; }
      .lln-nowrap { white-space: nowrap; }
      .lln-pager { display: flex; align-items: center; justify-content: flex-end; gap: 8px; padding: 10px 14px; border-top: 1px solid var(--border-soft, #eef2f1); font-size: 12.5px; color: var(--muted); }
      .lln-pager .lda-btn[disabled] { opacity: .45; cursor: default; }
      .lln-pager-n { color: var(--text); font-weight: 600; }
      .lln-trunc { padding: 8px 14px 12px; }

      .lln-dialog { max-width: 520px; }
      .lln-field { margin-top: 12px; }
      .lln-field:first-of-type { margin-top: 0; }
      .lln-dialog input[type="search"], .lln-dialog input[type="date"], .lln-dialog select { width: 100%; box-sizing: border-box; padding: 8px 10px; border: 1px solid var(--border); border-radius: 8px; font: inherit; font-size: 13px; background: var(--surface); color: var(--text); }
      .lln-dialog select[size] { padding: 4px; margin-top: 6px; }
      .lln-dialog select[size] option { padding: 6px 8px; border-radius: 6px; }
      .lln-row2 { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
      .lln-due-preview { margin-top: 12px; padding: 10px 12px; border-radius: 8px; background: var(--surface-2, #f2f4f3); font-size: 13px; }
      .lln-due-preview strong { color: var(--text); }
      .lln-quick { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 8px; }
      .lln-err { color: var(--danger); font-size: 12px; margin-top: 8px; min-height: 1em; }
      .lln-dialog input[type="text"] { width: 100%; box-sizing: border-box; padding: 8px 10px; border: 1px solid var(--border); border-radius: 8px; font: inherit; font-size: 13px; background: var(--surface); color: var(--text); }
      .lln-label-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 6px; flex-wrap: wrap; }
      .lln-label-row label { margin: 0; }
      .lln-book-pane { margin-top: 8px; }
      .lln-book-pane .lln-row2 { margin-top: 8px; }
      .lln-people-tools { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
      .lln-people-actions { display: flex; align-items: center; gap: 6px; margin-top: 8px; flex-wrap: wrap; }
      .lln-pick-count { margin-inline-start: auto; font-size: 12px; font-weight: 600; color: var(--muted); }
      .lln-pick-count.has { color: var(--primary); }
      .lln-people { margin-top: 6px; border: 1px solid var(--border); border-radius: 8px; max-height: 240px; overflow: auto; padding: 4px; }
      .lln-person { display: flex !important; align-items: center; gap: 10px; padding: 7px 8px; border-radius: 6px; cursor: pointer; font-size: 13px !important; font-weight: 400 !important; margin: 0 !important; }
      .lln-person:hover { background: var(--surface-2, #f2f4f3); }
      .lln-person input { margin: 0; flex: none; width: 16px; height: 16px; accent-color: var(--primary); }
      .lln-person .lln-person-name { font-weight: 600; }
      .lln-person .lda-sub { margin: 0; }
      .lln-people-empty { padding: 12px; font-size: 12.5px; color: var(--muted); text-align: center; }

      @media (max-width: 720px) {
        .lln-mine-list { grid-template-columns: 1fr; padding: 12px; }
        .lln-facts { grid-template-columns: repeat(2, minmax(0, 1fr)); }
        .lln-row2 { grid-template-columns: 1fr; }
        .lln-people-tools { grid-template-columns: 1fr; }
        .lln-stats { grid-template-columns: repeat(3, minmax(0, 1fr)); padding: 10px 12px 0; }
        .lln-stat { padding: 8px 10px; }
        .lln-stat-n { font-size: 17px; }
        .lln-toolbar .lda-search { max-width: none; }
        .lln-group > summary { flex-wrap: wrap; }
        .lln-chips { max-width: none; justify-content: flex-start; padding-inline-start: 21px; }
        .lln-group-body .lln-table td:first-child { padding-inline-start: 0; }
        .lln-pager { justify-content: center; flex-wrap: wrap; }
        .lln-table tr.overdue { box-shadow: inset 3px 0 0 var(--danger); }
        .lln-table tr.overdue td:first-child { box-shadow: none; }
      }`;
    document.head.appendChild(style);
  }

  function host() {
    return document.getElementById("libraryLoansPanel");
  }

  // ------------------------------------------------------------ My Borrowings

  function alertHtml() {
    const open = mine.loans.filter((l) => l.status !== "returned");
    const overdue = open.filter((l) => l.status === "overdue");
    const soon = open.filter((l) => l.status === "due_soon");
    if (overdue.length) {
      const n = overdue.length;
      return `
        <div class="lln-alert overdue" role="alert">
          <i class="fa fa-triangle-exclamation" aria-hidden="true"></i>
          <div class="lln-alert-body">
            <div class="lln-alert-title">${biHtml(
              `You have ${esc(booksEn(n))} past the return date. Please return ${n === 1 ? "it" : "them"} to the Library as soon as possible.`,
              `لديك ${esc(booksAr(n))} تجاوز${n === 1 ? "" : "ت"} موعد الإرجاع. يرجى إعادت${n === 1 ? "ه" : "ها"} إلى المكتبة في أقرب وقت.`
            )}</div>
            <ul>${overdue
              .map((l) => `<li><strong>${esc(l.title)}</strong> · due ${esc(fmtDay(l.dueOn))} · <span class="lln-late">${esc(daysEn(l.daysOverdue))} overdue</span></li>`)
              .join("")}</ul>
          </div>
        </div>`;
    }
    if (soon.length) {
      return `
        <div class="lln-alert due_soon" role="status">
          <i class="fa fa-clock" aria-hidden="true"></i>
          <div class="lln-alert-body">
            <div class="lln-alert-title">${biHtml("A borrowed book is due back soon.", "اقترب موعد إرجاع كتاب مستعار.")}</div>
            <ul>${soon
              .map((l) => {
                const d = statusDetail(l);
                return `<li><strong>${esc(l.title)}</strong> · return by ${esc(fmtDay(l.dueOn, true))} · ${esc(d.en)}</li>`;
              })
              .join("")}</ul>
          </div>
        </div>`;
    }
    return "";
  }

  function cardHtml(l) {
    const d = statusDetail(l);
    const canOpen = l.bookAvailable && l.bookId && typeof openBookDetails === "function" && typeof libraryBooksRaw !== "undefined" && libraryBooksRaw.some((b) => Number(b.id) === Number(l.bookId));
    return `
      <article class="lln-card ${esc(l.status)}" data-lln-card="${Number(l.id)}">
        <div class="lln-cover${canOpen ? " link" : ""}"${canOpen ? ` role="button" tabindex="0" data-lln-open="${Number(l.bookId)}" title="View book details"` : ""}>${coverHtml(l)}</div>
        <div class="lln-card-body">
          <div class="lln-card-top">
            <div style="min-width:0;">
              <div class="lln-title">${esc(l.title)}</div>
              ${l.author ? `<div class="lln-meta">${esc(l.author)}</div>` : ""}
              ${l.category ? `<span class="lln-cat">${esc(l.category)}</span>` : ""}
              ${l.bookAvailable ? "" : `<div class="lln-meta">Not in the Library catalogue</div>`}
            </div>
            ${pillHtml(l)}
          </div>
          <dl class="lln-facts">
            <div><dt>Borrowed</dt><dd>${esc(fmtDay(l.issuedOn))}</dd></div>
            <div><dt>Loan period</dt><dd>${esc(daysEn(l.loanDays))}</dd></div>
            <div><dt>${l.status === "returned" ? "Returned" : "Return by"}</dt><dd class="${l.status === "overdue" ? "late" : ""}">${esc(fmtDay(l.status === "returned" ? l.returnedOn : l.dueOn))}</dd></div>
          </dl>
          <div class="lln-when ${esc(l.status)}">${esc(d.en)}<span class="lln-ar" lang="ar" dir="rtl">${esc(d.ar)}</span></div>
          ${l.renewals ? `<div class="lln-note"><i class="fa fa-calendar-plus" aria-hidden="true"></i> Extended ${l.renewals === 1 ? "once" : `${l.renewals} times`}</div>` : ""}
          ${l.note ? `<div class="lln-note"><i class="fa fa-note-sticky" aria-hidden="true"></i> ${esc(l.note)}</div>` : ""}
        </div>
      </article>`;
  }

  function mineHtml() {
    const open = mine.loans.filter((l) => l.status !== "returned");
    const done = mine.loans.filter((l) => l.status === "returned");
    const historyOpen = !!document.querySelector("#llnHistory[open]");
    return `
      <section class="lda-panel" aria-labelledby="llnMineTitle" id="llnMine">
        <div class="lda-panel-head">
          <div class="lda-panel-title" id="llnMineTitle"><i class="fa fa-book-bookmark" aria-hidden="true" style="color:var(--primary);"></i>My Borrowings <span class="lln-ar" lang="ar" dir="rtl" style="display:inline;margin:0;">استعاراتي</span>
            <span class="lda-count${open.length ? "" : " zero"}" title="Books you have now">${open.length}</span></div>
        </div>
        ${open.length
          ? `<div class="lln-mine-list">${open.map(cardHtml).join("")}</div>`
          : `<div class="lln-empty-mine">${biHtml(
              "You have no borrowed books right now. When you borrow a book from the Library, it appears here with its return date.",
              "لا توجد لديك كتب مستعارة حاليًا. عند استعارة كتاب من المكتبة يظهر هنا مع موعد إرجاعه."
            )}</div>`}
        ${done.length
          ? `<details class="lln-history" id="llnHistory"${historyOpen ? " open" : ""}><summary>Borrowing history (${done.length})</summary><div class="lln-mine-list">${done.map(cardHtml).join("")}</div></details>`
          : ""}
      </section>`;
  }

  // --------------------------------------------------------- staff: Borrowings

  function staffAlertHtml() {
    const n = staff.overdueCount;
    if (!n) return "";
    return `
      <div class="lln-alert overdue" role="alert" id="llnStaffAlert">
        <i class="fa fa-triangle-exclamation" aria-hidden="true"></i>
        <div class="lln-alert-body">
          <div class="lln-alert-title">${biHtml(
            `${esc(booksEn(n))} ${n === 1 ? "is" : "are"} past the return date.`,
            `${esc(booksAr(n))} تجاوز${n === 1 ? "" : "ت"} موعد الإرجاع.`
          )}</div>
          <button type="button" class="lda-btn" data-lln-show-overdue>Show overdue borrowings</button>
        </div>
      </div>`;
  }

  // ------------------------------------------------------------ staff panel
  //
  // Built for many loans (a whole group reading one book, or 20 people with
  // 20 books): the numbers on top double as filters, loans are grouped by
  // book or by person (one compact line per group, opened on demand) or
  // shown as one compact list, and long lists go page by page.

  const PAGE_SIZE = 15;
  const VIEWS = { book: "By book", person: "By person", list: "List" };
  const FILTERS = [
    { key: "active", en: "On loan", ar: "مُعارة" },
    { key: "due_soon", en: "Due soon", ar: "موعدها قريب" },
    { key: "overdue", en: "Overdue", ar: "متأخرة" },
    { key: "returned", en: "Returned", ar: "رجعت" },
    { key: "all", en: "All", ar: "الكل" },
  ];

  function filterCount(counts, key) {
    if (!counts) return 0;
    if (key === "all") return (counts.active || 0) + (counts.returned || 0);
    if (key === "due_soon") return counts.dueSoon || 0;
    return counts[key] || 0;
  }

  // One group per book (a book from the Library by its id, a typed-in book
  // by its title and author) or per person. Groups with late books first,
  // then the nearest return date, then by name.
  function groupLoans(loans, view) {
    const map = new Map();
    for (const l of loans) {
      let key, title, sub;
      if (view === "person") {
        key = l.borrowerId != null ? `p${l.borrowerId}` : `pn:${String(l.borrowerName || "").toLowerCase()}`;
        title = l.borrowerName;
        sub = [l.borrowerRoleLabel, l.groupName].filter(Boolean).join(" · ");
      } else {
        key = l.bookId ? `b${l.bookId}` : `bt:${String(l.title || "").toLowerCase()}|${String(l.author || "").toLowerCase()}`;
        title = l.title;
        sub = [l.author, l.category].filter(Boolean).join(" · ") + (l.bookAvailable ? "" : `${l.author || l.category ? " · " : ""}not in the Library`);
      }
      if (!map.has(key)) map.set(key, { key, title, sub, loans: [], open: 0, overdue: 0, dueSoon: 0, nextDue: null });
      const g = map.get(key);
      g.loans.push(l);
      if (l.status !== "returned") {
        g.open++;
        if (!g.nextDue || l.dueOn < g.nextDue) g.nextDue = l.dueOn;
      }
      if (l.status === "overdue") g.overdue++;
      if (l.status === "due_soon") g.dueSoon++;
    }
    return [...map.values()].sort(
      (a, b) =>
        (b.overdue > 0) - (a.overdue > 0) ||
        String(a.nextDue || "9999").localeCompare(String(b.nextDue || "9999")) ||
        String(a.title || "").localeCompare(String(b.title || ""))
    );
  }

  function paginate(items, page, size) {
    const total = items.length;
    const pages = Math.max(1, Math.ceil(total / size));
    const p = Math.min(Math.max(1, page || 1), pages);
    const start = (p - 1) * size;
    return { items: items.slice(start, start + size), page: p, pages, total, from: total ? start + 1 : 0, to: Math.min(start + size, total) };
  }

  function statsHtml(counts, status) {
    return `
      <div class="lln-stats" role="group" aria-label="Show borrowings">
        ${FILTERS.map((f) => {
          const n = filterCount(counts, f.key);
          const tone = f.key === "overdue" && n ? " danger" : f.key === "due_soon" && n ? " warn" : "";
          return `<button type="button" class="lln-stat${tone}" data-lln-filter="${f.key}" aria-pressed="${status === f.key}">
            <span class="lln-stat-n">${n}</span>
            <span class="lln-stat-l">${esc(f.en)}<span class="lln-ar" lang="ar" dir="rtl">${esc(f.ar)}</span></span>
          </button>`;
        }).join("")}
      </div>`;
  }

  function actionsHtml(l) {
    if (l.status === "returned") return "";
    const id = Number(l.id);
    return `<div class="lda-row-actions">
      <button type="button" class="lda-btn accept" data-lln-act="return" data-id="${id}"><i class="fa fa-rotate-left" aria-hidden="true"></i> Returned</button>
      <button type="button" class="lda-btn lln-btn-icon" data-lln-act="extend" data-id="${id}" title="Extend" aria-label="Extend this borrowing"><i class="fa fa-calendar-plus" aria-hidden="true"></i></button>
      <button type="button" class="lda-btn reject lln-btn-icon" data-lln-act="remove" data-id="${id}" title="Remove (recorded by mistake)" aria-label="Remove this borrowing"><i class="fa fa-trash" aria-hidden="true"></i></button>
    </div>`;
  }

  // One compact line per loan. view decides the first column: the person
  // (inside a book's group), the book (inside a person's group), or both.
  function staffRowHtml(l, view) {
    const d = statusDetail(l);
    const open = l.status !== "returned";
    const person = `<span class="lda-strong">${esc(l.borrowerName)}</span><span class="lln-inline-sub">${esc(l.borrowerRoleLabel)}${l.groupName ? ` · ${esc(l.groupName)}` : ""}</span>`;
    const bookSub = [l.author, l.category].filter(Boolean).join(" · ") + (l.bookAvailable ? "" : `${l.author || l.category ? " · " : ""}not in the Library`);
    const book = `<span class="lda-strong">${esc(l.title)}</span>${bookSub ? `<span class="lln-inline-sub">${esc(bookSub)}</span>` : ""}`;
    const note = l.note ? `<div class="lda-sub"><i class="fa fa-note-sticky" aria-hidden="true"></i> ${esc(l.note)}</div>` : "";
    const first =
      view === "book" ? `<td data-label="Borrower">${person}${note}</td>`
      : view === "person" ? `<td data-label="Book">${book}${note}</td>`
      : `<td data-label="Borrower">${person}</td><td data-label="Book">${book}${note}</td>`;
    const extra = [
      l.renewals ? `extended ${l.renewals === 1 ? "once" : `${l.renewals}×`}` : "",
      !open && l.returnedByName ? `by ${esc(l.returnedByName)}` : "",
    ].filter(Boolean).join(" · ");
    return `
      <tr data-lln-row="${Number(l.id)}" class="${esc(l.status)}">
        ${first}
        <td data-label="Borrowed" class="lln-nowrap" title="${esc(daysEn(l.loanDays))} · recorded by ${esc(l.issuedByName)}">${esc(fmtDay(l.issuedOn))}</td>
        <td data-label="${open ? "Return by" : "Returned"}"><span class="lln-nowrap ${l.status === "overdue" ? "lln-late" : ""}">${esc(fmtDay(open ? l.dueOn : l.returnedOn))}</span><span class="lln-inline-sub">${esc(d.en)}${extra ? ` · ${extra}` : ""}</span></td>
        <td data-label="Status">${pillHtml(l)}</td>
        <td>${actionsHtml(l)}</td>
      </tr>`;
  }

  function tableHtml(loans, view) {
    const sr = `<span style="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);">Actions</span>`;
    const firstTh = view === "book" ? "<th>Borrower</th>" : view === "person" ? "<th>Book</th>" : "<th>Borrower</th><th>Book</th>";
    const ret = loans.length && loans.every((l) => l.status === "returned") ? "Returned" : "Return by";
    return `
      <table class="lda-table lln-table">
        <thead><tr>${firstTh}<th>Borrowed</th><th>${ret}</th><th>Status</th><th>${sr}</th></tr></thead>
        <tbody>${loans.map((l) => staffRowHtml(l, view)).join("")}</tbody>
      </table>`;
  }

  function groupHtml(g, view, isOpen) {
    const chips = [];
    chips.push(view === "person"
      ? `<span class="lln-chip">${esc(booksEn(g.loans.length))}</span>`
      : `<span class="lln-chip">${esc(peopleEn(g.loans.length))}</span>`);
    if (g.overdue) chips.push(`<span class="lln-chip danger">${g.overdue} overdue</span>`);
    if (g.dueSoon) chips.push(`<span class="lln-chip warn">${g.dueSoon} due soon</span>`);
    if (g.nextDue) chips.push(`<span class="lln-chip muted">Next return ${esc(fmtDay(g.nextDue))}</span>`);
    return `
      <details class="lln-group${g.overdue ? " has-overdue" : ""}" data-lln-group="${esc(g.key)}"${isOpen ? " open" : ""}>
        <summary>
          <i class="fa fa-chevron-right lln-chev" aria-hidden="true"></i>
          <span class="lln-group-name"><span class="lda-strong">${esc(g.title)}</span>${g.sub ? `<span class="lln-inline-sub">${esc(g.sub)}</span>` : ""}</span>
          <span class="lln-chips">${chips.join("")}</span>
        </summary>
        <div class="lln-group-body">${tableHtml(g.loans, view)}</div>
      </details>`;
  }

  function pagerHtml(p, noun) {
    if (p.pages <= 1) return "";
    return `
      <div class="lln-pager">
        <span>${p.from}–${p.to} of ${p.total} ${esc(noun)}</span>
        <button type="button" class="lda-btn" data-lln-page="${p.page - 1}"${p.page <= 1 ? " disabled" : ""} aria-label="Previous page"><i class="fa fa-chevron-left" aria-hidden="true"></i></button>
        <span class="lln-pager-n">Page ${p.page} of ${p.pages}</span>
        <button type="button" class="lda-btn" data-lln-page="${p.page + 1}"${p.page >= p.pages ? " disabled" : ""} aria-label="Next page"><i class="fa fa-chevron-right" aria-hidden="true"></i></button>
      </div>`;
  }

  const EMPTY = {
    active: "No books are on loan right now.",
    due_soon: "No books are due back in the next 2 days.",
    overdue: "No overdue borrowings.",
    returned: "No returned borrowings yet.",
    all: "No borrowings recorded yet.",
  };

  // The whole list body for the current filter, view and page.
  function staffBodyHtml(loans, opts) {
    const { view, page, status, q, openKeys, truncated } = opts;
    if (!loans.length) return { html: `<div class="lda-empty">${esc(q ? "No borrowings match your search." : EMPTY[status] || EMPTY.all)}</div>`, page: 1 };
    let html;
    let p;
    if (view === "list") {
      p = paginate(loans, page, PAGE_SIZE);
      html = tableHtml(p.items, "list") + pagerHtml(p, "borrowings");
    } else {
      const groups = groupLoans(loans, view);
      p = paginate(groups, page, PAGE_SIZE);
      // A search, the Overdue filter or a single group: open them all.
      const openAll = !!q || status === "overdue" || groups.length === 1;
      html = `<div class="lln-groups">${p.items.map((g) => groupHtml(g, view, openAll || (openKeys && openKeys.has(g.key)))).join("")}</div>`
        + pagerHtml(p, view === "person" ? (p.total === 1 ? "person" : "people") : p.total === 1 ? "book" : "books");
    }
    if (truncated) html += `<div class="lda-hint lln-trunc">Showing the newest ${loans.length}. Search or pick a filter to see the rest.</div>`;
    return { html, page: p.page };
  }

  function setCounts(counts) {
    staff.counts = counts || { active: 0, dueSoon: 0, overdue: 0, returned: 0 };
    staff.overdueCount = staff.counts.overdue || 0;
    const slot = document.getElementById("llnStatsSlot");
    if (slot) slot.innerHTML = statsHtml(staff.counts, staff.status);
    const alertSlot = document.getElementById("llnStaffAlertSlot");
    if (alertSlot) alertSlot.innerHTML = staffAlertHtml();
  }

  function drawStaffBody() {
    const body = document.getElementById("llnStaffBody");
    if (!body) return;
    const out = staffBodyHtml(staff.rows, staff);
    staff.page = out.page;
    body.innerHTML = out.html;
  }

  // Where a loan sits (its page and group) so a notification click or a new
  // recording can show it.
  function revealLoan(id) {
    const l = staff.rows.find((x) => Number(x.id) === Number(id));
    if (!l) return;
    if (staff.view === "list") {
      staff.page = Math.floor(staff.rows.indexOf(l) / PAGE_SIZE) + 1;
      return;
    }
    const groups = groupLoans(staff.rows, staff.view);
    const gi = groups.findIndex((g) => g.loans.includes(l));
    if (gi < 0) return;
    staff.page = Math.floor(gi / PAGE_SIZE) + 1;
    staff.openKeys.add(groups[gi].key);
  }

  async function refreshStaff(flashId) {
    const body = document.getElementById("llnStaffBody");
    if (!body) return;
    const qs = new URLSearchParams({ status: staff.status });
    if (staff.q) qs.set("q", staff.q);
    const data = await apiRequest(`/library/loans?${qs}`);
    if (!data) {
      body.innerHTML = `<div class="lda-empty">Couldn't load borrowings.</div>`;
      return;
    }
    staff.rows = Array.isArray(data.loans) ? data.loans : [];
    staff.truncated = data.truncated === true;
    setCounts(data.counts || { active: 0, dueSoon: 0, overdue: data.overdueCount || 0, returned: 0 });
    if (flashId) revealLoan(flashId);
    drawStaffBody();
    if (flashId) {
      const row = body.querySelector(`[data-lln-row="${Number(flashId)}"]`);
      if (row) {
        row.classList.add("lda-flash");
        row.scrollIntoView({ block: "center", behavior: "smooth" });
      }
    }
  }

  function setStaffFilter(status) {
    staff.status = status;
    staff.page = 1;
    const h = host();
    if (h) h.querySelectorAll("[data-lln-filter]").forEach((x) => x.setAttribute("aria-pressed", String(x.dataset.llnFilter === status)));
  }

  function staffPanelHtml() {
    return `
      <div id="llnStaffAlertSlot">${staffAlertHtml()}</div>
      <section class="lda-panel" aria-labelledby="llnStaffTitle" id="llnStaff">
        <div class="lda-panel-head">
          <div class="lda-panel-title" id="llnStaffTitle"><i class="fa fa-book-open-reader" aria-hidden="true" style="color:var(--primary);"></i>Borrowings <span class="lln-ar" lang="ar" dir="rtl" style="display:inline;margin:0;">الاستعارات</span></div>
          <div class="lln-head-actions">
            <button type="button" class="lda-btn accept" data-lln-record><i class="fa fa-plus" aria-hidden="true"></i> Record borrowing</button>
          </div>
        </div>
        <div id="llnStatsSlot">${statsHtml(staff.counts, staff.status)}</div>
        <div class="lln-toolbar">
          <input type="search" class="lda-search" id="llnSearch" placeholder="Search person, book or group" aria-label="Search borrowings" value="${esc(staff.q)}">
          <div class="lda-seg" role="group" aria-label="Arrange borrowings">
            ${Object.entries(VIEWS).map(([k, label]) => `<button type="button" data-lln-view="${k}" aria-pressed="${staff.view === k}">${esc(label)}</button>`).join("")}
          </div>
        </div>
        <div id="llnStaffBody"><div class="lda-empty">Loading...</div></div>
      </section>`;
  }

  // ------------------------------------------------------------------ dialogs

  // One small modal helper: resolves with whatever onOk returns (a truthy
  // value closes it), or null on Cancel / Escape / backdrop click.
  function openDialog({ title, bodyHtml, okLabel, okClass, onOpen, onOk }) {
    return new Promise((resolve) => {
      const overlay = document.createElement("div");
      overlay.className = "lda-dialog-overlay";
      overlay.innerHTML = `
        <div class="lda-dialog lln-dialog" role="dialog" aria-modal="true" aria-labelledby="llnDialogTitle">
          <h4 id="llnDialogTitle">${title}</h4>
          ${bodyHtml}
          <div class="lln-err" role="alert" data-lln-err></div>
          <div class="lda-dialog-actions">
            <button type="button" class="lda-btn" data-act="cancel">Cancel</button>
            <button type="button" class="lda-btn ${okClass || "accept"}" data-act="ok">${okLabel}</button>
          </div>
        </div>`;
      const prevFocus = document.activeElement;
      let busy = false;
      const close = (value) => {
        overlay.remove();
        document.removeEventListener("keydown", onKey, true);
        if (prevFocus && prevFocus.focus) prevFocus.focus();
        resolve(value);
      };
      const onKey = (e) => {
        if (e.key === "Escape" && !busy) { e.stopPropagation(); close(null); }
      };
      const errEl = overlay.querySelector("[data-lln-err]");
      const okBtn = overlay.querySelector('[data-act="ok"]');
      overlay.addEventListener("click", async (e) => {
        if (busy) return;
        if (e.target === overlay) return close(null);
        const act = e.target.closest && e.target.closest("[data-act]");
        if (!act) return;
        if (act.dataset.act === "cancel") return close(null);
        busy = true;
        okBtn.disabled = true;
        errEl.textContent = "";
        try {
          const out = await onOk(overlay, (msg) => { errEl.textContent = msg; });
          if (out) close(out);
        } finally {
          busy = false;
          if (overlay.isConnected) okBtn.disabled = false;
        }
      });
      document.addEventListener("keydown", onKey, true);
      document.body.appendChild(overlay);
      if (onOpen) onOpen(overlay);
    });
  }

  async function postJson(url, body, method) {
    return apiRequest(url, {
      method: method || "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}),
    });
  }

  // ---- record dialog helpers (pure; covered by tests/library-loans-ui.test.js)

  const NO_GROUP = "__none__";

  // The groups present in the borrower list, for the "Group" filter.
  function groupChoices(people) {
    const names = new Map();
    let noGroup = false;
    for (const p of people) {
      if (p.groupName) { if (!names.has(p.groupName.toLowerCase())) names.set(p.groupName.toLowerCase(), p.groupName); }
      else noGroup = true;
    }
    const out = [...names.values()].sort((a, b) => a.localeCompare(b)).map((n) => ({ value: n, label: n }));
    if (noGroup) out.push({ value: NO_GROUP, label: "No group" });
    return out;
  }

  // Search by name or group, then keep one group ("" = every group).
  function filterPeople(people, q, group) {
    const needle = String(q || "").trim().toLowerCase();
    return people.filter((p) => {
      if (group === NO_GROUP && p.groupName) return false;
      if (group && group !== NO_GROUP && String(p.groupName || "").toLowerCase() !== group.toLowerCase()) return false;
      return !needle || `${p.name} ${p.groupName || ""} ${p.roleLabel || ""}`.toLowerCase().includes(needle);
    });
  }

  function personRowHtml(p, checked) {
    return `
      <label class="lln-person">
        <input type="checkbox" value="${Number(p.id)}" data-lln-person${checked ? " checked" : ""}>
        <span><span class="lln-person-name">${esc(p.name)}</span>
        <span class="lda-sub">${esc(p.roleLabel)}${p.groupName ? ` · ${esc(p.groupName)}` : ""}</span></span>
      </label>`;
  }

  function peopleEn(n) {
    return `${n} ${n === 1 ? "person" : "people"}`;
  }

  // The toast after recording: who got it, and who was skipped because they
  // already had this book out.
  function recordedMessage(loans, skipped, title) {
    const due = loans.length ? fmtDay(loans[0].dueOn) : "";
    const who = loans.length === 1 ? loans[0].borrowerName : peopleEn(loans.length);
    let msg = `Recorded: ${who} borrowed “${title}” until ${due}.`;
    if (skipped && skipped.length) {
      const names = skipped.slice(0, 5).map((x) => x.name).join(", ");
      msg += ` Skipped ${skipped.length === 1 ? "" : `${skipped.length} `}(already on loan): ${names}${skipped.length > 5 ? ", …" : ""}.`;
    }
    return msg;
  }

  async function openRecordDialog() {
    const books = (typeof libraryBooksRaw !== "undefined" && Array.isArray(libraryBooksRaw) ? libraryBooksRaw : [])
      .filter((b) => b && b.id)
      .slice()
      .sort((a, b) => String(a.title || "").localeCompare(String(b.title || "")));
    const people = await apiRequest("/library/loans/borrowers");
    if (!people) return;
    if (!people.borrowers.length) {
      toast("There is nobody you can record a borrowing for yet.", "info");
      return;
    }
    const everyone = people.borrowers;
    const groups = groupChoices(everyone);
    const categories = [...new Set(books.map((b) => String(b.category || "").trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
    const today = mine.today;
    const picked = new Set();
    let source = books.length ? "library" : "manual";
    const bookOpt = (b) => `<option value="${Number(b.id)}">${esc(b.title)}${b.author ? ` — ${esc(b.author)}` : ""}</option>`;
    const saved = await openDialog({
      title: "Record a borrowing",
      okLabel: "Record borrowing",
      bodyHtml: `
        <div class="lln-field">
          <div class="lln-label-row">
            <label>Book</label>
            <div class="lda-seg" role="group" aria-label="Where the book is">
              <button type="button" data-lln-src="library" aria-pressed="${source === "library"}"${books.length ? "" : " disabled title=\"The Library has no books yet\""}>From the Library</button>
              <button type="button" data-lln-src="manual" aria-pressed="${source === "manual"}">Not in the Library</button>
            </div>
          </div>
          <div class="lln-book-pane" id="llnLibraryPane"${source === "library" ? "" : " hidden"}>
            <input type="search" id="llnBookFilter" placeholder="Search title or author" autocomplete="off" aria-label="Search the Library">
            <select id="llnBook" size="5" aria-label="Book">${books.map(bookOpt).join("")}</select>
          </div>
          <div class="lln-book-pane" id="llnManualPane"${source === "manual" ? "" : " hidden"}>
            <label for="llnBookTitle">Title</label>
            <input type="text" id="llnBookTitle" maxlength="255" autocomplete="off" placeholder="The book's title">
            <div class="lln-row2">
              <div>
                <label for="llnBookAuthor">Author (optional)</label>
                <input type="text" id="llnBookAuthor" maxlength="255" autocomplete="off">
              </div>
              <div>
                <label for="llnBookCategory">Category (optional)</label>
                <input type="text" id="llnBookCategory" maxlength="100" autocomplete="off" list="llnCategoryList">
                <datalist id="llnCategoryList">${categories.map((c) => `<option value="${esc(c)}"></option>`).join("")}</datalist>
              </div>
            </div>
            <div class="lda-hint">For a book that isn't in the Library. It isn't added to the Library.</div>
          </div>
        </div>
        <div class="lln-field">
          <label>Borrowed by</label>
          <div class="lln-people-tools">
            <input type="search" id="llnPersonFilter" placeholder="Search name" autocomplete="off" aria-label="Search people">
            <select id="llnGroupFilter" aria-label="Group">
              <option value="">All groups</option>
              ${groups.map((g) => `<option value="${esc(g.value)}">${esc(g.label)}</option>`).join("")}
            </select>
          </div>
          <div class="lln-people-actions">
            <button type="button" class="lda-btn" data-lln-pick="shown"><i class="fa fa-check-double" aria-hidden="true"></i> Select all shown</button>
            <button type="button" class="lda-btn" data-lln-pick="clear">Clear</button>
            <span class="lln-pick-count" id="llnPickCount" aria-live="polite">0 selected</span>
          </div>
          <div class="lln-people" id="llnPeople" role="group" aria-label="People borrowing the book"></div>
        </div>
        <div class="lln-field lln-row2">
          <div>
            <label for="llnBorrowedOn">Borrowed on</label>
            <input type="date" id="llnBorrowedOn" value="${esc(today)}" max="${esc(today)}" min="${esc(addDays(today, -365))}">
          </div>
          <div>
            <label for="llnPeriod">Loan period</label>
            <select id="llnPeriod">
              ${PERIODS.map((d) => `<option value="${d}"${d === DEFAULT_PERIOD ? " selected" : ""}>${d} days${d === 7 ? " (1 week)" : d === 14 ? " (2 weeks)" : d === 21 ? " (3 weeks)" : " (1 month)"}</option>`).join("")}
              <option value="custom">Choose a return date…</option>
            </select>
          </div>
        </div>
        <div class="lln-field" id="llnCustomWrap" hidden>
          <label for="llnDueOn">Return date</label>
          <input type="date" id="llnDueOn">
        </div>
        <div class="lln-due-preview" id="llnDuePreview" aria-live="polite"></div>
        <div class="lln-field">
          <label for="llnNote">Note (optional)</label>
          <textarea id="llnNote" maxlength="500" placeholder="e.g. hard copy, condition, copy number"></textarea>
          <div class="lda-hint">Each borrower sees this note in My Borrowings.</div>
        </div>`,
      onOpen(o) {
        const $ = (id) => o.querySelector("#" + id);

        // Book: from the Library, or typed in.
        const setSource = (src) => {
          source = src;
          o.querySelectorAll("[data-lln-src]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.llnSrc === src)));
          $("llnLibraryPane").hidden = src !== "library";
          $("llnManualPane").hidden = src !== "manual";
          (src === "library" ? $("llnBookFilter") : $("llnBookTitle")).focus();
        };
        o.querySelectorAll("[data-lln-src]").forEach((b) => b.addEventListener("click", () => { if (!b.disabled) setSource(b.dataset.llnSrc); }));
        $("llnBookFilter").addEventListener("input", () => {
          const q = $("llnBookFilter").value.trim().toLowerCase();
          const keep = $("llnBook").value;
          const matches = books.filter((b) => !q || `${b.title || ""} ${b.author || ""}`.toLowerCase().includes(q));
          $("llnBook").innerHTML = matches.map(bookOpt).join("");
          if (matches.some((b) => String(b.id) === keep)) $("llnBook").value = keep;
          else if (matches.length === 1) $("llnBook").value = String(matches[0].id);
        });

        // People: several at once. What's ticked stays ticked while the
        // search or the group changes.
        const shown = () => filterPeople(everyone, $("llnPersonFilter").value, $("llnGroupFilter").value);
        const renderCount = () => {
          const c = $("llnPickCount");
          c.textContent = `${picked.size} selected`;
          c.classList.toggle("has", picked.size > 0);
          preview();
        };
        const renderPeople = () => {
          const list = shown();
          $("llnPeople").innerHTML = list.length
            ? list.map((p) => personRowHtml(p, picked.has(p.id))).join("")
            : `<div class="lln-people-empty">Nobody matches.</div>`;
        };
        $("llnPeople").addEventListener("change", (e) => {
          const box = e.target.closest && e.target.closest("[data-lln-person]");
          if (!box) return;
          const id = Number(box.value);
          if (box.checked) picked.add(id);
          else picked.delete(id);
          renderCount();
        });
        o.querySelectorAll("[data-lln-pick]").forEach((b) => b.addEventListener("click", () => {
          if (b.dataset.llnPick === "clear") picked.clear();
          else shown().forEach((p) => picked.add(p.id));
          renderPeople();
          renderCount();
        }));
        $("llnPersonFilter").addEventListener("input", renderPeople);
        $("llnGroupFilter").addEventListener("change", renderPeople);

        function preview() {
          const from = $("llnBorrowedOn").value || today;
          const custom = $("llnPeriod").value === "custom";
          $("llnCustomWrap").hidden = !custom;
          $("llnDueOn").min = addDays(from, 1);
          $("llnDueOn").max = addDays(from, 365);
          let due = null;
          if (custom) due = $("llnDueOn").value || null;
          else due = addDays(from, Number($("llnPeriod").value));
          const p = $("llnDuePreview");
          if (!due) { p.innerHTML = "Choose the return date."; return; }
          const n = daysBetween(from, due);
          const left = daysBetween(today, due);
          p.innerHTML = `Return by <strong>${esc(fmtDay(due, true))}</strong> · ${esc(daysEn(n))}${picked.size > 1 ? ` · for ${esc(peopleEn(picked.size))}` : ""}${left < 0 ? ` · <span class="lln-late">already ${esc(daysEn(-left))} overdue</span>` : ""}`;
        }
        ["llnBorrowedOn", "llnPeriod", "llnDueOn"].forEach((id) => {
          $(id).addEventListener("change", preview);
          $(id).addEventListener("input", preview);
        });
        renderPeople();
        renderCount();
        (source === "library" ? $("llnBookFilter") : $("llnBookTitle")).focus();
      },
      async onOk(o, showErr) {
        const $ = (id) => o.querySelector("#" + id);
        let url;
        const body = {};
        let title;
        if (source === "library") {
          const bookId = Number($("llnBook").value);
          if (!bookId) return showErr("Choose the book.");
          url = `/library/books/${bookId}/loans`;
          const b = books.find((x) => Number(x.id) === bookId);
          title = b ? b.title : "";
        } else {
          title = $("llnBookTitle").value.trim();
          if (!title) return showErr("Type the book's title.");
          url = "/library/loans";
          body.bookTitle = title;
          body.bookAuthor = $("llnBookAuthor").value.trim() || undefined;
          body.bookCategory = $("llnBookCategory").value.trim() || undefined;
        }
        if (!picked.size) return showErr("Choose who is borrowing it.");
        body.borrowerIds = [...picked];
        body.borrowedOn = $("llnBorrowedOn").value || today;
        body.note = $("llnNote").value.trim() || undefined;
        if ($("llnPeriod").value === "custom") {
          if (!$("llnDueOn").value) return showErr("Choose the return date.");
          body.dueOn = $("llnDueOn").value;
        } else {
          body.loanDays = Number($("llnPeriod").value);
        }
        const r = await postJson(url, body);
        if (!r) return null;
        return { loans: r.loans || (r.loan ? [r.loan] : []), skipped: r.skipped || [], title: (r.loan && r.loan.title) || title };
      },
    });
    if (!saved || !saved.loans.length) return;
    toast(recordedMessage(saved.loans, saved.skipped, saved.title), saved.skipped.length ? "info" : "success");
    await refreshAll(saved.loans[0].id);
  }

  function loanSummaryHtml(l) {
    return `
      <dl>
        <dt>Book</dt><dd>${esc(l.title)}</dd>
        <dt>Borrower</dt><dd>${esc(l.borrowerName)} · ${esc(l.borrowerRoleLabel)}</dd>
        <dt>Borrowed</dt><dd>${esc(fmtDay(l.issuedOn))}</dd>
        <dt>Return by</dt><dd class="${l.status === "overdue" ? "lln-late" : ""}">${esc(fmtDay(l.dueOn))} · ${esc(statusDetail(l).en)}</dd>
      </dl>`;
  }

  async function markReturned(l) {
    const today = mine.today;
    const done = await openDialog({
      title: "Mark as returned?",
      okLabel: "Mark returned",
      bodyHtml: `${loanSummaryHtml(l)}
        <label for="llnReturnedOn">Returned on</label>
        <input type="date" id="llnReturnedOn" value="${esc(today)}" max="${esc(today)}" min="${esc(l.issuedOn)}">
        <div class="lda-hint">The book moves to ${esc(l.borrowerName)}'s borrowing history.</div>`,
      onOpen: (o) => o.querySelector('[data-act="ok"]').focus(),
      async onOk(o) {
        const r = await postJson(`/library/loans/${Number(l.id)}/return`, { returnedOn: o.querySelector("#llnReturnedOn").value || today });
        return r ? r.loan : null;
      },
    });
    if (!done) return refreshAll();
    toast(`“${done.title}” marked returned.`, "success");
    await refreshAll();
  }

  async function extendLoan(l) {
    const today = mine.today;
    const base = l.dueOn > today ? l.dueOn : today;
    const min = addDays(base, 1);
    const done = await openDialog({
      title: "Extend the loan",
      okLabel: "Extend",
      bodyHtml: `${loanSummaryHtml(l)}
        <label for="llnNewDue">New return date</label>
        <input type="date" id="llnNewDue" value="${esc(addDays(base, 7))}" min="${esc(min)}" max="${esc(addDays(l.issuedOn, 365))}">
        <div class="lln-quick">${[7, 14, 30].map((d) => `<button type="button" class="lda-btn" data-lln-plus="${d}">+${d} days</button>`).join("")}</div>
        <div class="lda-hint">${esc(l.borrowerName)} is notified of the new date.</div>`,
      onOpen(o) {
        o.querySelectorAll("[data-lln-plus]").forEach((b) =>
          b.addEventListener("click", (e) => {
            e.stopPropagation();
            o.querySelector("#llnNewDue").value = addDays(base, Number(b.dataset.llnPlus));
          })
        );
        o.querySelector("#llnNewDue").focus();
      },
      async onOk(o, showErr) {
        const dueOn = o.querySelector("#llnNewDue").value;
        if (!dueOn) return showErr("Choose the new return date.");
        const r = await postJson(`/library/loans/${Number(l.id)}/extend`, { dueOn });
        return r ? r.loan : null;
      },
    });
    if (!done) return refreshAll();
    toast(`Extended: “${done.title}” is now due ${fmtDay(done.dueOn)}.`, "success");
    await refreshAll(done.id);
  }

  async function removeLoan(l) {
    const done = await openDialog({
      title: "Remove this borrowing?",
      okLabel: "Remove",
      okClass: "danger-solid",
      bodyHtml: `${loanSummaryHtml(l)}
        <div class="lda-hint">Only for a borrowing recorded by mistake (wrong person or wrong book). If the book came back, use “Returned” instead so it stays in the history.</div>`,
      onOpen: (o) => o.querySelector('[data-act="cancel"]').focus(),
      async onOk() {
        return postJson(`/library/loans/${Number(l.id)}`, {}, "DELETE");
      },
    });
    if (!done) return;
    toast("Borrowing removed.", "info");
    await refreshAll();
  }

  // ------------------------------------------------------------------ render

  function render() {
    const h = host();
    if (!h) return;
    injectCss();
    if (!mine.enabled) {
      h.innerHTML = "";
      return;
    }
    const showMine = mine.isBorrower;
    const staffMounted = !!h.querySelector("#llnStaff");
    if (mine.canManage && staffMounted) {
      // Keep the staff panel (its filter, search and scroll) and only
      // redraw My Borrowings and the alert above it.
      const top = h.querySelector("#llnMineSlot");
      if (top) top.innerHTML = (showMine ? alertHtml() + mineHtml() : "");
      return;
    }
    h.innerHTML = `<div id="llnMineSlot">${showMine ? alertHtml() + mineHtml() : ""}</div>${mine.canManage ? staffPanelHtml() : ""}`;
    if (mine.canManage) wireStaff(h);
  }

  function wireStaff(h) {
    const search = h.querySelector("#llnSearch");
    search.addEventListener("input", () => {
      clearTimeout(staff.timer);
      staff.timer = setTimeout(() => {
        staff.q = search.value.trim();
        staff.page = 1;
        refreshStaff();
      }, 250);
    });
  }

  function wireOnce(h) {
    if (h.dataset.llnWired) return;
    h.dataset.llnWired = "1";
    h.addEventListener("click", (e) => {
      const t = e.target.closest ? e.target : null;
      if (!t) return;
      if (t.closest("[data-lln-record]")) return openRecordDialog();
      const filter = t.closest("[data-lln-filter]");
      if (filter) {
        setStaffFilter(filter.dataset.llnFilter);
        return refreshStaff();
      }
      const view = t.closest("[data-lln-view]");
      if (view) {
        staff.view = VIEWS[view.dataset.llnView] ? view.dataset.llnView : "book";
        staff.page = 1;
        h.querySelectorAll("[data-lln-view]").forEach((x) => x.setAttribute("aria-pressed", String(x.dataset.llnView === staff.view)));
        return drawStaffBody();
      }
      const pageBtn = t.closest("[data-lln-page]");
      if (pageBtn && !pageBtn.disabled) {
        staff.page = Number(pageBtn.dataset.llnPage) || 1;
        drawStaffBody();
        const p = h.querySelector("#llnStaff");
        if (p) p.scrollIntoView({ block: "start", behavior: "smooth" });
        return;
      }
      if (t.closest("[data-lln-show-overdue]")) {
        setStaffFilter("overdue");
        staff.q = "";
        const s = h.querySelector("#llnSearch");
        if (s) s.value = "";
        refreshStaff().then(() => {
          const p = h.querySelector("#llnStaff");
          if (p) p.scrollIntoView({ block: "start", behavior: "smooth" });
        });
        return;
      }
      const act = t.closest("[data-lln-act]");
      if (act) {
        const l = staff.rows.find((x) => Number(x.id) === Number(act.dataset.id));
        if (!l) return;
        if (act.dataset.llnAct === "return") return markReturned(l);
        if (act.dataset.llnAct === "extend") return extendLoan(l);
        if (act.dataset.llnAct === "remove") return removeLoan(l);
      }
      const openBook = t.closest("[data-lln-open]");
      if (openBook && typeof openBookDetails === "function") openBookDetails(Number(openBook.dataset.llnOpen));
    });
    // Remember which groups are open, so a refresh keeps them open.
    h.addEventListener("toggle", (e) => {
      const g = e.target && e.target.dataset && e.target.dataset.llnGroup;
      if (!g) return;
      if (e.target.open) staff.openKeys.add(g);
      else staff.openKeys.delete(g);
    }, true);
    h.addEventListener("keydown", (e) => {
      const openBook = e.target.closest && e.target.closest("[data-lln-open]");
      if (openBook && (e.key === "Enter" || e.key === " ") && typeof openBookDetails === "function") {
        e.preventDefault();
        openBookDetails(Number(openBook.dataset.llnOpen));
      }
    });
  }

  async function loadMine() {
    const data = await apiRequest("/library/loans/mine");
    if (!data) return false;
    mine = {
      enabled: data.enabled === true,
      loans: Array.isArray(data.loans) ? data.loans : [],
      today: data.today || null,
      canManage: data.canManage === true,
      // An Admin never borrows here; everyone else has My Borrowings.
      isBorrower: data.isBorrower === true,
    };
    return true;
  }

  async function refreshAll(flashId) {
    await loadMine();
    render();
    if (mine.enabled && mine.canManage) await refreshStaff(flashId);
  }

  // The page's loadLibrary() doesn't wait for this; a notification click
  // does (handleNotification), through lastLoad.
  let lastLoad = Promise.resolve();
  function onLibraryLoaded() {
    const h = host();
    if (!h) return lastLoad;
    wireOnce(h);
    lastLoad = refreshAll().catch(() => {});
    return lastLoad;
  }

  // ------------------------------------------------------------ notifications

  function flashCard(id) {
    const card = document.querySelector(`[data-lln-card="${Number(id)}"]`);
    if (!card) return false;
    const details = card.closest("details");
    if (details) details.open = true;
    card.classList.add("lln-flash");
    card.scrollIntoView({ block: "center", behavior: "smooth" });
    setTimeout(() => card.classList.remove("lln-flash"), 4000);
    return true;
  }

  // Returns true when the click was a borrowing notification.
  function handleNotification(type, id) {
    if (type !== "library_loan") return false;
    (async () => {
      if (typeof showSection === "function") showSection("library");
      if (typeof loadLibrary === "function") await loadLibrary();
      else onLibraryLoaded();
      await lastLoad;
      if (flashCard(id)) return;
      if (mine.canManage) {
        setStaffFilter("all");
        staff.q = "";
        const s = document.getElementById("llnSearch");
        if (s) s.value = "";
        await refreshStaff(id);
      }
    })();
    return true;
  }

  window.LibraryLoans = {
    onLibraryLoaded,
    handleNotification,
    refresh: refreshAll,
    // Pure helpers, exposed for tests/library-loans-ui.test.js only.
    _test: {
      statusDetail, fmtDay, addDays, daysBetween, daysEn, daysAr, booksEn, booksAr, cardHtml, staffRowHtml,
      groupChoices, filterPeople, personRowHtml, recordedMessage, NO_GROUP,
      groupLoans, paginate, statsHtml, groupHtml, staffBodyHtml, filterCount, PAGE_SIZE,
      alertHtml(loans) { mine.loans = loans; return alertHtml(); },
      staffAlertHtml(n) { staff.overdueCount = n; return staffAlertHtml(); },
      mineHtml(loans) { mine.loans = loans; return mineHtml(); },
    },
  };
})();
