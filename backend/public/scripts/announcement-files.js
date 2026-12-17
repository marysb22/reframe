// Files on an announcement (migration 056): pictures show as pictures,
// videos and audio play in place, other files (PDF, Word, Excel,
// PowerPoint) are a row with Open and Download. Used by the trainer's
// Announcements list and the trainee's.
//
// Needs, on the page: UPLOADS and TOKEN_Q (as for assignment files).
(function () {
  const MAX_FILES = 10;
  const IMAGE = /\.(jpe?g|png|gif|webp)$/i;
  const VIDEO = /\.(mp4|mov)$/i;
  const AUDIO = /\.(m4a|mp3|wav)$/i;
  const ACCEPT = ".jpg,.jpeg,.png,.gif,.webp,.pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.mp4,.mov,.m4a,.mp3,.wav";

  function esc(v) {
    return String(v == null ? "" : v)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function url(f, download) {
    const base = `${UPLOADS}/announcements/${encodeURIComponent(f.filename)}${TOKEN_Q}`;
    return download ? `${base}&mode=download` : base;
  }

  function injectCss() {
    if (document.getElementById("annFilesCss")) return;
    const st = document.createElement("style");
    st.id = "annFilesCss";
    st.textContent = `
      .ann-files { margin-top: 10px; display: flex; flex-direction: column; gap: 8px; }
      .ann-media { display: flex; flex-wrap: wrap; gap: 8px; }
      .ann-media a.ann-img { display: block; border-radius: 10px; overflow: hidden; border: 1px solid rgba(0,0,0,.08); }
      .ann-media img { display: block; width: 160px; height: 120px; object-fit: cover; }
      .ann-media video { max-width: 320px; width: 100%; border-radius: 10px; background: #000; }
      .ann-media audio { max-width: 320px; width: 100%; }
      .ann-file { display: flex; align-items: center; gap: 8px; font-size: 13px; }
      .ann-file span { overflow-wrap: anywhere; }
      .ann-file a { font-weight: 600; white-space: nowrap; }
      .ann-existing { list-style: none; padding: 0; margin: 6px 0 0; display: flex; flex-direction: column; gap: 6px; }
      .ann-existing li { display: flex; align-items: center; gap: 8px; font-size: 13px; }
      .ann-existing li.removed span { text-decoration: line-through; opacity: .55; }
      .ann-existing button { margin-left: auto; border: 0; background: none; color: #b03a2e; font-weight: 600; cursor: pointer; }
      .ann-existing li.removed button { color: inherit; }`;
    document.head.appendChild(st);
  }

  /** The files of one announcement, ready to put under its message. */
  function listHtml(a) {
    const list = (a && a.attachments) || [];
    if (!list.length) return "";
    injectCss();
    const media = [];
    const others = [];
    for (const f of list) {
      const name = esc(f.originalName || f.filename);
      if (IMAGE.test(f.filename)) {
        media.push(`<a class="ann-img" href="${url(f)}" target="_blank" rel="noopener" title="${name}"><img src="${url(f)}" alt="${name}" loading="lazy"></a>`);
      } else if (VIDEO.test(f.filename)) {
        media.push(`<video controls preload="metadata" src="${url(f)}" title="${name}"></video>`);
      } else if (AUDIO.test(f.filename)) {
        media.push(`<audio controls preload="metadata" src="${url(f)}" title="${name}"></audio>`);
      }
      // Every file also gets its own row, so it can always be opened or saved.
      others.push(
        `<div class="ann-file"><i class="fa fa-paperclip" aria-hidden="true"></i><span dir="auto">${name}</span>` +
          `<a href="${url(f)}" target="_blank" rel="noopener">Open</a><a href="${url(f, true)}">Download</a></div>`
      );
    }
    return `<div class="ann-files">${media.length ? `<div class="ann-media">${media.join("")}</div>` : ""}${others.join("")}</div>`;
  }

  /** The files already on an announcement being edited, each with Remove / Keep. */
  function renderExisting(host, a, removeSet, onChange) {
    injectCss();
    const list = ((a && a.attachments) || []).filter((f) => f.id);
    host.innerHTML = list.length
      ? `<ul class="ann-existing">${list
          .map(
            (f) =>
              `<li class="${removeSet.has(f.id) ? "removed" : ""}"><i class="fa fa-paperclip" aria-hidden="true"></i><span dir="auto">${esc(f.originalName)}</span>` +
              `<button type="button" data-id="${Number(f.id)}">${removeSet.has(f.id) ? "Keep" : "Remove"}</button></li>`
          )
          .join("")}</ul>`
      : "";
    host.querySelectorAll("button[data-id]").forEach((b) =>
      b.addEventListener("click", () => {
        const id = Number(b.dataset.id);
        removeSet.has(id) ? removeSet.delete(id) : removeSet.add(id);
        renderExisting(host, a, removeSet, onChange);
        if (onChange) onChange();
      })
    );
  }

  window.AnnouncementFiles = { MAX_FILES, ACCEPT, listHtml, renderExisting };
})();
