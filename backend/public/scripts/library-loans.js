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
  const staff = { status: "active", q: "", timer: null, rows: [], overdueCount: 0 };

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

      .lln-count-danger { background: var(--danger-bg); color: var(--danger); }
      .lln-head-actions { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
      .lln-table tr.overdue td:first-child { box-shadow: inset 3px 0 0 var(--danger); }
      [dir="rtl"] .lln-table tr.overdue td:first-child { box-shadow: inset -3px 0 0 var(--danger); }
      .lln-late { color: var(--danger); font-weight: 600; }
      #llnStaffBody { overflow-x: auto; }
      .lln-btn-icon { padding: 6px 9px; }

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

      @media (max-width: 720px) {
        .lln-mine-list { grid-template-columns: 1fr; padding: 12px; }
        .lln-facts { grid-template-columns: repeat(2, minmax(0, 1fr)); }
        .lln-row2 { grid-template-columns: 1fr; }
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
              ${l.bookAvailable ? "" : `<div class="lln-meta">No longer in the Library catalogue</div>`}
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

  function staffRowHtml(l) {
    const d = statusDetail(l);
    const open = l.status !== "returned";
    return `
      <tr data-lln-row="${Number(l.id)}" class="${esc(l.status)}">
        <td data-label="Borrower"><div class="lda-strong">${esc(l.borrowerName)}</div><div class="lda-sub">${esc(l.borrowerRoleLabel)}${l.groupName ? ` · ${esc(l.groupName)}` : ""}</div></td>
        <td data-label="Book"><div class="lda-strong">${esc(l.title)}</div><div class="lda-sub">${esc([l.author, l.category].filter(Boolean).join(" · "))}${l.bookAvailable ? "" : `${l.author || l.category ? " · " : ""}removed from the Library`}</div>${l.note ? `<div class="lda-sub"><i class="fa fa-note-sticky" aria-hidden="true"></i> ${esc(l.note)}</div>` : ""}</td>
        <td data-label="Borrowed"><div>${esc(fmtDay(l.issuedOn))}</div><div class="lda-sub">${esc(daysEn(l.loanDays))} · by ${esc(l.issuedByName)}</div></td>
        <td data-label="${open ? "Return by" : "Returned"}"><div class="${l.status === "overdue" ? "lln-late" : ""}">${esc(fmtDay(open ? l.dueOn : l.returnedOn))}</div><div class="lda-sub">${esc(d.en)}${l.renewals ? ` · extended ${l.renewals === 1 ? "once" : `${l.renewals}×`}` : ""}${!open && l.returnedByName ? ` · by ${esc(l.returnedByName)}` : ""}</div></td>
        <td data-label="Status">${pillHtml(l)}</td>
        <td>${open ? `<div class="lda-row-actions">
          <button type="button" class="lda-btn accept" data-lln-act="return" data-id="${Number(l.id)}"><i class="fa fa-rotate-left" aria-hidden="true"></i> Returned</button>
          <button type="button" class="lda-btn" data-lln-act="extend" data-id="${Number(l.id)}"><i class="fa fa-calendar-plus" aria-hidden="true"></i> Extend</button>
          <button type="button" class="lda-btn reject lln-btn-icon" data-lln-act="remove" data-id="${Number(l.id)}" title="Remove (recorded by mistake)" aria-label="Remove this borrowing"><i class="fa fa-trash" aria-hidden="true"></i></button>
        </div>` : ""}</td>
      </tr>`;
  }

  function setOverdueCount(n) {
    staff.overdueCount = n;
    const count = document.getElementById("llnOverdueCount");
    if (count) {
      count.textContent = String(n);
      count.classList.toggle("zero", n === 0);
      count.classList.toggle("lln-count-danger", n > 0);
      count.title = `${booksEn(n)} overdue`;
    }
    const slot = document.getElementById("llnStaffAlertSlot");
    if (slot) slot.innerHTML = staffAlertHtml();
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
    staff.rows = data.loans;
    setOverdueCount(data.overdueCount || 0);
    if (!staff.rows.length) {
      const empty = {
        active: "No books are on loan right now.",
        overdue: "No overdue borrowings.",
        returned: "No returned borrowings yet.",
        all: "No borrowings recorded yet.",
      };
      body.innerHTML = `<div class="lda-empty">${esc(staff.q ? "No borrowings match your search." : empty[staff.status] || empty.all)}</div>`;
    } else {
      body.innerHTML = `
        <table class="lda-table lln-table">
          <thead><tr><th>Borrower</th><th>Book</th><th>Borrowed</th><th>${staff.status === "returned" ? "Returned" : "Return by"}</th><th>Status</th><th><span style="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);">Actions</span></th></tr></thead>
          <tbody>${staff.rows.map(staffRowHtml).join("")}</tbody>
        </table>`;
    }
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
    const h = host();
    if (h) h.querySelectorAll("[data-lln-filter]").forEach((x) => x.setAttribute("aria-pressed", String(x.dataset.llnFilter === status)));
  }

  function staffPanelHtml() {
    return `
      <div id="llnStaffAlertSlot">${staffAlertHtml()}</div>
      <section class="lda-panel" aria-labelledby="llnStaffTitle" id="llnStaff">
        <div class="lda-panel-head">
          <div class="lda-panel-title" id="llnStaffTitle"><i class="fa fa-book-open-reader" aria-hidden="true" style="color:var(--primary);"></i>Borrowings <span class="lln-ar" lang="ar" dir="rtl" style="display:inline;margin:0;">الاستعارات</span>
            <span class="lda-count zero" id="llnOverdueCount" title="overdue">0</span></div>
          <div class="lln-head-actions">
            <div class="lda-seg" role="group" aria-label="Filter borrowings">
              <button type="button" data-lln-filter="active" aria-pressed="${staff.status === "active"}">On loan</button>
              <button type="button" data-lln-filter="overdue" aria-pressed="${staff.status === "overdue"}">Overdue</button>
              <button type="button" data-lln-filter="returned" aria-pressed="${staff.status === "returned"}">Returned</button>
              <button type="button" data-lln-filter="all" aria-pressed="${staff.status === "all"}">All</button>
            </div>
            <input type="search" class="lda-search" id="llnSearch" placeholder="Search person, book or group" aria-label="Search borrowings" value="${esc(staff.q)}">
            <button type="button" class="lda-btn accept" data-lln-record><i class="fa fa-plus" aria-hidden="true"></i> Record borrowing</button>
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

  async function openRecordDialog() {
    const books = (typeof libraryBooksRaw !== "undefined" && Array.isArray(libraryBooksRaw) ? libraryBooksRaw : [])
      .slice()
      .sort((a, b) => String(a.title || "").localeCompare(String(b.title || "")));
    if (!books.length) {
      toast("Add a book to the Library first.", "info");
      return;
    }
    const people = await apiRequest("/library/loans/borrowers");
    if (!people) return;
    if (!people.borrowers.length) {
      toast("There is nobody you can record a borrowing for yet.", "info");
      return;
    }
    const today = mine.today;
    const bookOpt = (b) => `<option value="${Number(b.id)}">${esc(b.title)}${b.author ? ` — ${esc(b.author)}` : ""}</option>`;
    const personOpt = (p) => `<option value="${Number(p.id)}">${esc(p.name)} · ${esc(p.roleLabel)}${p.groupName ? ` · ${esc(p.groupName)}` : ""}</option>`;
    const saved = await openDialog({
      title: "Record a borrowing",
      okLabel: "Record borrowing",
      bodyHtml: `
        <div class="lln-field">
          <label for="llnBookFilter">Book</label>
          <input type="search" id="llnBookFilter" placeholder="Search title or author" autocomplete="off">
          <select id="llnBook" size="5" aria-label="Book">${books.map(bookOpt).join("")}</select>
        </div>
        <div class="lln-field">
          <label for="llnPersonFilter">Borrowed by</label>
          <input type="search" id="llnPersonFilter" placeholder="Search name" autocomplete="off">
          <select id="llnPerson" size="5" aria-label="Borrowed by">${people.borrowers.map(personOpt).join("")}</select>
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
          <div class="lda-hint">The borrower sees this note in My Borrowings.</div>
        </div>`,
      onOpen(o) {
        const $ = (id) => o.querySelector("#" + id);
        const wireFilter = (input, select, list, render) => {
          input.addEventListener("input", () => {
            const q = input.value.trim().toLowerCase();
            const keep = select.value;
            const matches = list.filter((x) => !q || render.text(x).toLowerCase().includes(q));
            select.innerHTML = matches.map(render.opt).join("");
            if (matches.some((x) => String(x.id) === keep)) select.value = keep;
            else if (matches.length === 1) select.value = String(matches[0].id);
          });
        };
        wireFilter($("llnBookFilter"), $("llnBook"), books, { opt: bookOpt, text: (b) => `${b.title || ""} ${b.author || ""}` });
        wireFilter($("llnPersonFilter"), $("llnPerson"), people.borrowers, { opt: personOpt, text: (p) => `${p.name} ${p.groupName || ""}` });
        const preview = () => {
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
          p.innerHTML = `Return by <strong>${esc(fmtDay(due, true))}</strong> · ${esc(daysEn(n))}${left < 0 ? ` · <span class="lln-late">already ${esc(daysEn(-left))} overdue</span>` : ""}`;
        };
        ["llnBorrowedOn", "llnPeriod", "llnDueOn"].forEach((id) => {
          $(id).addEventListener("change", preview);
          $(id).addEventListener("input", preview);
        });
        preview();
        $("llnBookFilter").focus();
      },
      async onOk(o, showErr) {
        const $ = (id) => o.querySelector("#" + id);
        const bookId = Number($("llnBook").value);
        const borrowerId = Number($("llnPerson").value);
        if (!bookId) return showErr("Choose the book.");
        if (!borrowerId) return showErr("Choose who is borrowing it.");
        const body = { borrowerId, borrowedOn: $("llnBorrowedOn").value || today, note: $("llnNote").value.trim() || undefined };
        if ($("llnPeriod").value === "custom") {
          if (!$("llnDueOn").value) return showErr("Choose the return date.");
          body.dueOn = $("llnDueOn").value;
        } else {
          body.loanDays = Number($("llnPeriod").value);
        }
        const r = await postJson(`/library/books/${bookId}/loans`, body);
        return r ? r.loan : null;
      },
    });
    if (!saved) return;
    toast(`Recorded: ${saved.borrowerName} borrowed “${saved.title}” until ${fmtDay(saved.dueOn)}.`, "success");
    await refreshAll(saved.id);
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
    h.querySelectorAll("[data-lln-filter]").forEach((b) =>
      b.addEventListener("click", () => {
        setStaffFilter(b.dataset.llnFilter);
        refreshStaff();
      })
    );
    const search = h.querySelector("#llnSearch");
    search.addEventListener("input", () => {
      clearTimeout(staff.timer);
      staff.timer = setTimeout(() => {
        staff.q = search.value.trim();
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
      alertHtml(loans) { mine.loans = loans; return alertHtml(); },
      staffAlertHtml(n) { staff.overdueCount = n; return staffAlertHtml(); },
      mineHtml(loans) { mine.loans = loans; return mineHtml(); },
    },
  };
})();
