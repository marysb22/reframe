// Library "View Details" dialog -- ONE shared implementation for every role.
//
// Used by AdminDashboard.html, masterDashborad.html, Totdashboard.html and
// PersonalProfile.html. Each page keeps only a three-line openBookDetails()
// that passes the book it already loaded (GET /library/books) plus its own
// resource-type label; the layout, styles, cover handling, metadata and
// keyboard behaviour all live here, so a design change reaches all four roles
// at once.
//
// What stays role-specific is NOT decided here: the actions area is filled
// by LibraryAccess.renderDetailsActions (scripts/library-access.js), which
// shows Open & Read / Download / Request download from the access state the
// API returned -- and the file route enforces the same rule on the server.
//
// Host page requirements: escapeHtml (optional), an element
// #bookDetailsModal.modal-overlay containing #bookDetailsBody, and either
// openModal/closeModal (".open") or Admin's plain ".show" class convention.
//
//   BookDetails.open(book, { typeLabel, coverUrl, renderActions(el) })
//   BookDetails.close()
(function () {
  const MODAL_ID = "bookDetailsModal";
  let lastTrigger = null;
  let lastBookId = null;

  function esc(s) {
    if (typeof escapeHtml === "function") return escapeHtml(s == null ? "" : String(s));
    return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }
  // A value worth showing: not empty, not the words "null"/"undefined".
  function has(v) {
    if (v == null) return false;
    const s = String(v).trim();
    return s !== "" && s !== "null" && s !== "undefined";
  }

  const FILE_KINDS = {
    pdf: ["PDF document", "fa-file-pdf"],
    doc: ["Word document", "fa-file-word"], docx: ["Word document", "fa-file-word"],
    ppt: ["PowerPoint presentation", "fa-file-powerpoint"], pptx: ["PowerPoint presentation", "fa-file-powerpoint"],
    xls: ["Excel spreadsheet", "fa-file-excel"], xlsx: ["Excel spreadsheet", "fa-file-excel"],
    epub: ["EPUB e-book", "fa-book"], txt: ["Text file", "fa-file-lines"],
    png: ["Image", "fa-file-image"], jpg: ["Image", "fa-file-image"], jpeg: ["Image", "fa-file-image"], webp: ["Image", "fa-file-image"], gif: ["Image", "fa-file-image"],
    mp4: ["Video", "fa-file-video"], mov: ["Video", "fa-file-video"], webm: ["Video", "fa-file-video"],
    mp3: ["Audio", "fa-file-audio"], wav: ["Audio", "fa-file-audio"], m4a: ["Audio", "fa-file-audio"],
  };
  function fileKind(name) {
    const m = /\.([a-z0-9]{1,6})$/i.exec(String(name || ""));
    const ext = m ? m[1].toLowerCase() : "";
    const k = FILE_KINDS[ext];
    return { ext, label: k ? k[0] : ext ? `${ext.toUpperCase()} file` : "File", icon: k ? k[1] : "fa-file" };
  }
  function fmtDate(d) {
    if (!has(d)) return "";
    const dt = new Date(String(d).replace(" ", "T"));
    return isNaN(dt) ? "" : dt.toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" });
  }

  function injectCss() {
    if (document.getElementById("book-details-css")) return;
    const style = document.createElement("style");
    style.id = "book-details-css";
    style.textContent = `
      .modal-overlay .modal-box.bd-modal { max-width: 940px; width: 100%; padding: 0; overflow: hidden; position: relative; display: flex; flex-direction: column; max-height: min(88vh, 760px); border-radius: var(--radius-lg, 20px); }
      .bd-modal #bookDetailsBody { display: flex; min-height: 0; flex: 1; }
      .bd-close { position: absolute; top: 14px; inset-inline-end: 14px; z-index: 3; width: 36px; height: 36px; border-radius: 50%; border: 1px solid var(--border, #e4e9e7); background: rgba(255,255,255,.92); color: var(--muted, #5d6c6a); font-size: 20px; line-height: 1; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; transition: background .15s, color .15s; }
      .bd-close:hover { background: var(--surface-2, #fafbfa); color: var(--text, #16211f); }
      .bd-close:focus-visible, .bd-more:focus-visible, .bd-actions .btn:focus-visible { outline: 2px solid var(--primary, #2e7d78); outline-offset: 2px; }

      .bd { display: grid; grid-template-columns: auto minmax(0, 1fr); width: 100%; min-height: 0; }
      .bd-stage { position: relative; isolation: isolate; overflow: hidden; display: flex; align-items: center; justify-content: center; min-width: 260px; max-width: 400px; padding: 36px 30px; background: linear-gradient(165deg, #f1f5f4 0%, #e6eeec 100%); border-inline-end: 1px solid var(--border-soft, #eef2f1); }
      /* Ambient backdrop: the cover's own colours, blurred, so the space around a
         cover of any shape reads as part of it instead of an empty box. */
      .bd-backdrop { position: absolute; inset: -40px; z-index: -1; background: center / cover no-repeat; filter: blur(34px) saturate(1.25); opacity: 0; transform: scale(1.1); transition: opacity .35s; pointer-events: none; }
      .bd-backdrop.is-on { opacity: .42; }
      .bd-frame { display: flex; align-items: center; justify-content: center; }
      .bd-frame.is-loading { width: 220px; height: 330px; }
      .bd-frame img { display: block; max-width: 100%; height: auto; border-radius: 3px; filter: drop-shadow(0 14px 22px rgba(15,27,30,.22)) drop-shadow(0 2px 4px rgba(15,27,30,.12)); opacity: 0; transition: opacity .2s; }
      .bd-frame img.is-loaded { opacity: 1; }
      .bd-frame.is-loading { background: linear-gradient(90deg, rgba(255,255,255,0) 0%, rgba(255,255,255,.55) 50%, rgba(255,255,255,0) 100%) 0 0 / 200% 100% no-repeat; animation: bd-shimmer 1.2s linear infinite; border-radius: 6px; }
      @keyframes bd-shimmer { from { background-position: 150% 0; } to { background-position: -50% 0; } }
      @media (prefers-reduced-motion: reduce) { .bd-frame.is-loading { animation: none; } .bd-frame img { transition: none; } }
      .bd-fallback { width: 200px; max-width: 100%; aspect-ratio: 2 / 3; border-radius: 4px 10px 10px 4px; background: linear-gradient(150deg, var(--primary, #2e7d78) 0%, var(--primary-dark, #215e5a) 100%); color: #fff; padding: 22px 18px 18px 26px; display: flex; flex-direction: column; gap: 10px; box-shadow: 0 14px 28px rgba(15,27,30,.22), inset 6px 0 0 rgba(0,0,0,.14); overflow: hidden; }
      .bd-fallback i { font-size: 22px; opacity: .85; }
      .bd-fallback-title { font-family: "Lexend", "Inter", sans-serif; font-weight: 700; font-size: 16px; line-height: 1.3; overflow-wrap: anywhere; display: -webkit-box; -webkit-line-clamp: 6; -webkit-box-orient: vertical; overflow: hidden; }
      .bd-fallback-author { margin-top: auto; font-size: 12px; opacity: .85; overflow-wrap: anywhere; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }

      .bd-main { display: flex; flex-direction: column; min-width: 0; min-height: 0; }
      .bd-scroll { flex: 1; min-height: 0; overflow-y: auto; padding: 34px 40px 24px; }
      .bd-pills { display: flex; flex-wrap: wrap; gap: 6px; margin: 0 44px 12px 0; }
      [dir="rtl"] .bd-pills { margin: 0 0 12px 44px; }
      .bd-pill { display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; border-radius: 999px; font-size: 11.5px; font-weight: 600; letter-spacing: .02em; background: var(--surface-2, #fafbfa); border: 1px solid var(--border, #e4e9e7); color: var(--muted, #5d6c6a); max-width: 100%; overflow-wrap: anywhere; }
      .bd-pill.type { background: rgba(46,125,120,.09); border-color: rgba(46,125,120,.22); color: var(--primary-dark, #215e5a); }
      .bd .bd-title { margin: 0; font-family: "Lexend", "Inter", sans-serif; font-size: 23px; line-height: 1.3; font-weight: 700; color: var(--text, #16211f); overflow-wrap: anywhere; text-align: start; }
      .bd-author { margin: 8px 0 0; font-size: 14.5px; color: var(--muted, #5d6c6a); line-height: 1.5; overflow-wrap: anywhere; text-align: start; }
      .bd-section { margin-top: 26px; }
      .bd .bd-label { margin: 0 0 10px; font-family: inherit; font-size: 11.5px; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; color: var(--faint, #8b9997); }
      .bd-desc { margin: 0; font-size: 14px; line-height: 1.7; color: var(--text, #16211f); white-space: pre-line; overflow-wrap: anywhere; text-align: start; }
      .bd-desc.is-clamped { display: -webkit-box; -webkit-line-clamp: 6; -webkit-box-orient: vertical; overflow: hidden; }
      .bd-more { margin-top: 6px; padding: 0; border: 0; background: none; font: inherit; font-size: 13px; font-weight: 600; color: var(--primary, #2e7d78); cursor: pointer; }
      .bd-more:hover { text-decoration: underline; text-underline-offset: 2px; }
      .bd-facts { display: grid; grid-template-columns: repeat(auto-fill, minmax(190px, 1fr)); gap: 1px; margin: 0; background: var(--border-soft, #eef2f1); border: 1px solid var(--border-soft, #eef2f1); border-radius: 12px; overflow: hidden; }
      .bd-fact { background: var(--surface, #fff); padding: 11px 14px; min-width: 0; }
      .bd-fact:last-child:nth-child(odd) { grid-column: 1 / -1; }
      .bd-fact dt { font-size: 11.5px; font-weight: 600; color: var(--faint, #8b9997); margin: 0 0 3px; }
      .bd-fact dd { margin: 0; font-size: 13.5px; color: var(--text, #16211f); line-height: 1.45; overflow-wrap: anywhere; text-align: start; }
      .bd-file { display: flex; align-items: center; gap: 12px; padding: 12px 14px; border: 1px solid var(--border, #e4e9e7); border-radius: 12px; background: var(--surface-2, #fafbfa); }
      .bd-file-icon { width: 40px; height: 40px; flex: none; border-radius: 10px; display: inline-flex; align-items: center; justify-content: center; background: #fff; border: 1px solid var(--border, #e4e9e7); color: var(--primary, #2e7d78); font-size: 18px; }
      .bd-file-name { font-size: 13.5px; font-weight: 600; color: var(--text, #16211f); overflow-wrap: anywhere; }
      .bd-file-meta { font-size: 12.5px; color: var(--muted, #5d6c6a); margin-top: 2px; }
      .bd-record { margin: 16px 0 0; font-size: 12.5px; color: var(--faint, #8b9997); }

      .bd-actions { flex: none; padding: 16px 40px 20px; border-top: 1px solid var(--border-soft, #eef2f1); background: var(--surface, #fff); }
      .bd-actions:empty { display: none; }
      .bd-actions .modal-actions, .bd-actions .lda-actions { display: flex; flex-wrap: wrap; gap: 10px; margin: 0; justify-content: flex-start; }
      .bd-actions .lda-access .lda-actions { margin-top: 12px; }
      .bd-actions .lda-state { margin: 0; }
      .bd-actions .btn { flex: none; width: auto; min-height: 42px; margin: 0; padding: 0 18px; border-radius: 10px; display: inline-flex; align-items: center; justify-content: center; gap: 8px; font-size: 14px; font-weight: 600; text-decoration: none; white-space: nowrap; }
      .bd-actions .btn[disabled] { opacity: .6; cursor: default; }

      @media (max-width: 720px) {
        .modal-overlay .modal-box.bd-modal { max-height: 92vh; overflow-y: auto; }
        .bd-modal #bookDetailsBody { display: block; }
        .bd { grid-template-columns: 1fr; }
        .bd-stage { padding: 52px 24px 24px; border-inline-end: 0; border-bottom: 1px solid var(--border-soft, #eef2f1); }
        .bd-stage { min-width: 0; max-width: none; }
        .bd-frame.is-loading { width: 170px; height: 250px; }
        .bd-fallback { width: 150px; }
        .bd-scroll { overflow: visible; padding: 22px 20px 8px; }
        .bd-pills { margin-right: 0; }
        [dir="rtl"] .bd-pills { margin-left: 0; }
        .bd .bd-title { font-size: 20px; }
        .bd-facts { grid-template-columns: 1fr 1fr; }
        .bd-actions { padding: 14px 20px 20px; position: sticky; bottom: 0; }
        /* With an approval note the bar is too tall to pin on a phone. */
        .bd-actions:has(.lda-state) { position: static; }
        .bd-actions .modal-actions .btn, .bd-actions .lda-actions .btn { flex: 1 1 140px; }
      }
      @media (max-width: 380px) { .bd-facts { grid-template-columns: 1fr; } }
    `;
    document.head.appendChild(style);
  }

  function coverHtml(b, coverUrl) {
    if (has(b.coverImage) && coverUrl) {
      return `<div class="bd-frame is-loading"><img src="${esc(coverUrl)}" alt="${esc(`Cover of ${b.title || "this book"}`)}" decoding="async"></div>`;
    }
    return fallbackHtml(b);
  }
  function fallbackHtml(b) {
    return `<div class="bd-fallback" role="img" aria-label="${esc(`No cover image for ${b.title || "this book"}`)}">
        <i class="fa fa-book" aria-hidden="true"></i>
        <div class="bd-fallback-title" dir="auto">${esc(b.title)}</div>
        ${has(b.author) ? `<div class="bd-fallback-author" dir="auto">${esc(b.author)}</div>` : ""}
      </div>`;
  }

  function fact(label, value) {
    return has(value) ? `<div class="bd-fact"><dt>${esc(label)}</dt><dd dir="auto">${esc(value)}</dd></div>` : "";
  }

  function bodyHtml(b, opts) {
    const facts = [
      fact("Publisher", b.publisher),
      fact("Publication location", b.publicationLocation),
      fact("Country", b.country),
      fact("Publication year", b.publicationYear),
      fact("DOI", b.doi),
    ].join("");
    const file = fileKind(b.originalName || b.filename);
    const added = fmtDate(b.createdAt);
    // "· Admin" only for an Admin uploader -- same rule the shelf used before.
    const byRole = has(b.createdByRole) && !/^(Master Trainer|ToT)$/.test(b.createdByRole) ? ` · ${b.createdByRole}` : "";
    const record = has(b.createdByName)
      ? `Added by <strong dir="auto">${esc(b.createdByName)}</strong>${esc(byRole)}${added ? ` on ${esc(added)}` : ""}`
      : added ? `Added on ${esc(added)}` : "";
    return `
      <div class="bd">
        <aside class="bd-stage"><div class="bd-backdrop" aria-hidden="true"></div>${coverHtml(b, opts.coverUrl)}</aside>
        <section class="bd-main">
          <div class="bd-scroll">
            ${has(opts.typeLabel) || has(b.category) ? `<div class="bd-pills">
              ${has(opts.typeLabel) ? `<span class="bd-pill type">${esc(opts.typeLabel)}</span>` : ""}
              ${has(b.category) ? `<span class="bd-pill" dir="auto">${esc(b.category)}</span>` : ""}
            </div>` : ""}
            <h2 class="bd-title" id="bookDetailsTitle" dir="auto">${esc(b.title)}</h2>
            ${has(b.author) ? `<p class="bd-author" dir="auto">${esc(b.author)}</p>` : ""}
            ${has(b.description) ? `<div class="bd-section">
              <h3 class="bd-label">About this book</h3>
              <p class="bd-desc is-clamped" dir="auto">${esc(String(b.description).trim())}</p>
              <button type="button" class="bd-more" hidden aria-expanded="false">Show more</button>
            </div>` : ""}
            ${facts ? `<div class="bd-section"><h3 class="bd-label">Publication details</h3><dl class="bd-facts">${facts}</dl></div>` : ""}
            ${has(b.originalName) || has(b.filename) ? `<div class="bd-section">
              <h3 class="bd-label">Available file</h3>
              <div class="bd-file">
                <span class="bd-file-icon"><i class="fa ${file.icon}" aria-hidden="true"></i></span>
                <div style="min-width:0;">
                  <div class="bd-file-name" dir="auto">${esc(b.originalName || file.label)}</div>
                  <div class="bd-file-meta">${esc(file.label)}</div>
                </div>
              </div>
            </div>` : ""}
            ${record ? `<p class="bd-record">${record}</p>` : ""}
          </div>
          <div class="bd-actions" id="bookAccessActions"></div>
        </section>
      </div>`;
  }

  // The cover is shown as large as its own image allows: the biggest size that
  // fits the limits below, keeping its proportions, and never enlarged past
  // MAX_UPSCALE x its real pixels (a small image would only turn blurry).
  const MAX_UPSCALE = 2;
  function coverLimits() {
    const mobile = window.matchMedia("(max-width: 720px)").matches;
    return mobile
      ? { w: Math.min(260, window.innerWidth - 64), h: Math.min(320, window.innerHeight * 0.42) }
      : { w: 340, h: Math.min(520, window.innerHeight * 0.62) };
  }
  function sizeCover(img) {
    const nw = img.naturalWidth, nh = img.naturalHeight;
    if (!nw || !nh) return;
    const lim = coverLimits();
    const scale = Math.min(lim.w / nw, lim.h / nh, MAX_UPSCALE);
    img.style.width = Math.round(nw * scale) + "px";
    img.style.height = Math.round(nh * scale) + "px";
  }
  let resizeBound = false;
  function bindResize() {
    if (resizeBound) return;
    resizeBound = true;
    window.addEventListener("resize", () => {
      document.querySelectorAll(".bd-frame img.is-loaded").forEach(sizeCover);
    });
  }

  function wire(root, b) {
    const frame = root.querySelector(".bd-frame");
    const img = frame && frame.querySelector("img");
    if (img) {
      const done = () => {
        sizeCover(img);
        bindResize();
        frame.classList.remove("is-loading");
        img.classList.add("is-loaded");
        const bg = root.querySelector(".bd-backdrop");
        if (bg) { bg.style.backgroundImage = `url(${JSON.stringify(img.currentSrc || img.src)})`; bg.classList.add("is-on"); }
      };
      const fail = () => { frame.outerHTML = fallbackHtml(b); };
      if (img.complete && img.naturalWidth) done();
      else if (img.complete) fail();
      else { img.addEventListener("load", done, { once: true }); img.addEventListener("error", fail, { once: true }); }
    }
    const desc = root.querySelector(".bd-desc");
    const more = root.querySelector(".bd-more");
    if (desc && more) {
      // Only offer "Show more" when the clamp actually hides something.
      requestAnimationFrame(() => {
        if (desc.scrollHeight > desc.clientHeight + 2) {
          more.hidden = false;
          more.addEventListener("click", () => {
            const open = desc.classList.toggle("is-clamped") === false;
            more.textContent = open ? "Show less" : "Show more";
            more.setAttribute("aria-expanded", String(open));
          });
        } else {
          desc.classList.remove("is-clamped");
        }
      });
    }
  }

  function modal() {
    return document.getElementById(MODAL_ID);
  }
  function isOpen() {
    const m = modal();
    // Admin's overlays use ".show", the other dashboards' openModal() ".open".
    return !!(m && (m.classList.contains("show") || m.classList.contains("open")));
  }

  function open(book, opts = {}) {
    const m = modal();
    const body = document.getElementById("bookDetailsBody");
    if (!book || !m || !body) return;
    injectCss();
    if (!isOpen()) lastTrigger = document.activeElement;
    lastBookId = Number(book.id);
    const box = m.querySelector(".modal-box");
    if (box) {
      box.classList.add("bd-modal");
      box.setAttribute("role", "dialog");
      box.setAttribute("aria-modal", "true");
      box.setAttribute("aria-labelledby", "bookDetailsTitle");
    }
    body.innerHTML = bodyHtml(book, opts);
    wire(body, book);
    if (typeof openModal === "function") openModal(MODAL_ID);
    else m.classList.add("show");
    const scroller = body.querySelector(".bd-scroll");
    if (scroller) scroller.scrollTop = 0;
    if (box) box.scrollTop = 0;
    const closeBtn = m.querySelector(".bd-close");
    if (closeBtn) closeBtn.focus({ preventScroll: true });
    if (typeof opts.renderActions === "function") opts.renderActions(document.getElementById("bookAccessActions"));
  }

  function close() {
    const m = modal();
    if (!m) return;
    if (typeof closeModal === "function") closeModal(MODAL_ID);
    else m.classList.remove("show");
    // Focus goes back to what opened the dialog. A fresh access state
    // re-renders the shelf, replacing that card button -- then use the
    // same book's new button.
    let target = lastTrigger && document.contains(lastTrigger) ? lastTrigger : null;
    if (!target && lastBookId != null) {
      target = [...document.querySelectorAll(".book-open-btn")].find((el) => el.getAttribute("onclick") === `openBookDetails(${lastBookId})`) || null;
    }
    if (target && typeof target.focus === "function") target.focus({ preventScroll: true });
    lastTrigger = null;
  }

  // One listener for the page's lifetime (not one per open).
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && isOpen()) close();
  });

  window.BookDetails = { open, close, _fileKind: fileKind };
})();
