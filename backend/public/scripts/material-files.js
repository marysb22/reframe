// Several files in one Learning Material (migration 043) -- the dashboard
// side, shared by Totdashboard.html, masterDashborad.html,
// PersonalProfile.html and scripts/trainer-space.js.
//
//   Picking files:  MaterialFiles.enhanceInput(input)   -> list with previews,
//                   add more in several steps, remove one, max 10
//                   MaterialFiles.files(input)          -> File[]
//                   MaterialFiles.reset(input)
//   Showing them:   MaterialFiles.list(m) / isMulti(m) / countText(m)
//                   MaterialFiles.pick(m, i)            -> m with file i as its file
//                   MaterialFiles.mountStrip(m, i, onPick) -> file switcher in the preview
//
// The server is the authority for every file (routes/files.js applies the
// material's own permissions to each of its files); this only displays.
// Relies on the host page's globals: escapeHtml, showToast, UPLOADS, TOKEN_Q.
(function () {
  const MAX_FILES = 10;
  const IMAGE = /\.(png|jpe?g|gif|webp)$/i;
  const VIDEO = /\.(mp4|mov|webm)$/i;
  const AUDIO = /\.(mp3|wav|m4a|ogg)$/i;
  const esc = (s) => escapeHtml(s == null ? "" : String(s));

  function injectCss() {
    if (document.getElementById("mf-css")) return;
    const st = document.createElement("style");
    st.id = "mf-css";
    st.textContent = `
      .mf-native { position: absolute !important; width: 1px !important; height: 1px !important; opacity: 0 !important; pointer-events: none; overflow: hidden; }
      .mf-add { display: inline-flex; align-items: center; gap: 8px; width: 100%; justify-content: center; padding: 12px; border: 1.5px dashed var(--border); border-radius: 10px; background: var(--surface-2, #fafbfa); color: var(--primary); font: inherit; font-size: 13px; font-weight: 600; cursor: pointer; }
      .mf-add:hover { border-color: var(--primary); background: var(--surface); }
      .mf-add:focus-visible { outline: 2px solid var(--primary); outline-offset: 2px; }
      .mf-chosen { list-style: none; margin: 8px 0 0; padding: 0; display: grid; gap: 6px; }
      .mf-chosen li { display: flex; align-items: center; gap: 10px; padding: 6px 8px; border: 1px solid var(--border); border-radius: 10px; background: var(--surface); font-size: 12.5px; }
      .mf-thumb { width: 38px; height: 38px; border-radius: 7px; object-fit: cover; flex: none; background: var(--surface-2, #fafbfa); display: flex; align-items: center; justify-content: center; color: var(--faint, #8b9997); border: 1px solid var(--border-soft, #eef2f1); }
      .mf-name { flex: 1; min-width: 0; overflow-wrap: anywhere; color: var(--text); }
      .mf-size { color: var(--muted); font-size: 11.5px; white-space: nowrap; }
      .mf-remove { border: 1px solid var(--border); background: var(--surface); color: var(--danger); border-radius: 7px; width: 28px; height: 28px; cursor: pointer; flex: none; }
      .mf-remove:hover { background: var(--danger-bg); }
      .mf-summary { margin-top: 6px; font-size: 11.5px; color: var(--muted); }
      .mf-strip { display: flex; gap: 8px; align-items: center; margin-top: 10px; overflow-x: auto; padding-bottom: 4px; }
      .mf-strip button.mf-chip { display: flex; align-items: center; gap: 7px; border: 1px solid var(--border); background: var(--surface); border-radius: 10px; padding: 4px 10px 4px 4px; font: inherit; font-size: 12px; color: var(--text); cursor: pointer; white-space: nowrap; max-width: 220px; flex: none; }
      .mf-strip button.mf-chip span { overflow: hidden; text-overflow: ellipsis; }
      .mf-strip button.mf-chip[aria-current="true"] { border-color: var(--primary); box-shadow: 0 0 0 2px rgba(46,125,120,.18); font-weight: 600; }
      .mf-strip .mf-thumb { width: 30px; height: 30px; border-radius: 6px; }
      .mf-nav { display: flex; align-items: center; gap: 6px; margin-top: 8px; font-size: 12px; color: var(--muted); flex-wrap: wrap; }
      .mf-nav button, .mf-nav a { border: 1px solid var(--border); background: var(--surface); border-radius: 8px; padding: 4px 10px; font: inherit; font-size: 12px; color: var(--text); cursor: pointer; text-decoration: none; }
      .mf-nav button[disabled] { opacity: .45; cursor: default; }
      .mf-count { display: inline-flex; align-items: center; gap: 4px; }
    `;
    document.head.appendChild(st);
  }

  function fileSize(bytes) {
    if (bytes == null) return "";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  function iconFor(name) {
    if (IMAGE.test(name)) return "fa-image";
    if (VIDEO.test(name)) return "fa-film";
    if (AUDIO.test(name)) return "fa-music";
    if (/\.pdf$/i.test(name)) return "fa-file-pdf";
    if (/\.(docx?|odt)$/i.test(name)) return "fa-file-word";
    if (/\.(pptx?)$/i.test(name)) return "fa-file-powerpoint";
    return "fa-file";
  }

  // ------------------------------------------------------------- choosing

  function enhanceInput(input, opts = {}) {
    injectCss();
    if (input) input._mfNoun = opts.noun || "material";
    if (!input || input._mfEnhanced) {
      if (input) reset(input);
      return;
    }
    input._mfEnhanced = true;
    input.multiple = true;
    input._mfFiles = [];
    const list = document.createElement("ul");
    list.className = "mf-chosen";
    const summary = document.createElement("div");
    summary.className = "mf-summary";
    // The native picker only ever shows its LAST pick ("No file chosen"
    // right after we collect it) -- hide it behind one clear button and
    // show the real chosen list below instead.
    const add = document.createElement("button");
    add.type = "button";
    add.className = "mf-add";
    add.innerHTML = `<i class="fa fa-plus" aria-hidden="true"></i> <span>Add files</span>`;
    add.addEventListener("click", () => input.click());
    input.classList.add("mf-native");
    input.insertAdjacentElement("afterend", summary);
    input.insertAdjacentElement("afterend", list);
    input.insertAdjacentElement("afterend", add);
    input._mfList = list;
    input._mfSummary = summary;
    input._mfAdd = add;
    input.addEventListener("change", () => {
      const picked = Array.from(input.files || []);
      for (const f of picked) {
        if (input._mfFiles.some((x) => x.name === f.name && x.size === f.size && x.lastModified === f.lastModified)) continue;
        if (input._mfFiles.length >= MAX_FILES) {
          if (typeof showToast === "function") showToast(`At most ${MAX_FILES} files per ${input._mfNoun}`, "error");
          break;
        }
        input._mfFiles.push(f);
      }
      // Clear the native picker so the same file can be picked again after
      // removing it; the chosen files live in input._mfFiles.
      input.value = "";
      render(input);
    });
    render(input);
  }

  function render(input) {
    input._mfList.querySelectorAll("img[data-url]").forEach((img) => URL.revokeObjectURL(img.dataset.url));
    const files = input._mfFiles;
    input._mfList.innerHTML = files
      .map((f, i) => {
        const isImg = /^image\//.test(f.type);
        const url = isImg ? URL.createObjectURL(f) : null;
        return `<li>
          ${url ? `<img class="mf-thumb" src="${url}" data-url="${url}" alt="">` : `<span class="mf-thumb"><i class="fa ${iconFor(f.name)}" aria-hidden="true"></i></span>`}
          <span class="mf-name" dir="auto">${esc(f.name)}</span>
          <span class="mf-size">${esc(fileSize(f.size))}</span>
          <button type="button" class="mf-remove" data-i="${i}" aria-label="Remove ${esc(f.name)}" title="Remove">&times;</button>
        </li>`;
      })
      .join("");
    input._mfList.querySelectorAll(".mf-remove").forEach((b) =>
      b.addEventListener("click", () => {
        input._mfFiles.splice(Number(b.dataset.i), 1);
        render(input);
      })
    );
    input._mfAdd.querySelector("span").textContent = files.length ? (files.length >= MAX_FILES ? "Maximum reached" : "Add more files") : "Add files";
    input._mfAdd.disabled = files.length >= MAX_FILES;
    input._mfSummary.textContent = files.length
      ? `${files.length} file${files.length === 1 ? "" : "s"} selected · you can add up to ${MAX_FILES}, together in one ${input._mfNoun}`
      : `Choose one or more files (up to ${MAX_FILES}). You can add more in several steps.`;
  }

  function files(input) {
    if (!input) return [];
    return input._mfEnhanced ? input._mfFiles.slice() : Array.from(input.files || []);
  }

  function reset(input) {
    if (!input || !input._mfEnhanced) return;
    input._mfFiles = [];
    input.value = "";
    render(input);
  }

  // -------------------------------------------------------------- showing

  function list(m) {
    if (m && Array.isArray(m.files) && m.files.length) return m.files;
    return m && m.filename ? [{ id: null, filename: m.filename, originalName: m.originalName || m.filename }] : [];
  }
  const isMulti = (m) => list(m).length > 1;
  const countText = (m) => (isMulti(m) ? `${list(m).length} files` : "");

  /** The material as if `i` were its only file (type from the file itself). */
  function pick(m, i) {
    const all = list(m);
    if (all.length <= 1) return m;
    const f = all[Math.max(0, Math.min(all.length - 1, Number(i) || 0))];
    const name = f.originalName || f.filename;
    const kind = IMAGE.test(name) ? "image" : VIDEO.test(name) ? "video" : AUDIO.test(name) ? "audio" : "document";
    return { ...m, filename: f.filename, originalName: f.originalName, materialType: m.materialType === "link" ? m.materialType : kind };
  }

  /**
   * File switcher inside the preview, appended to #matPreviewMeta (whose
   * text every preview resets, so it never leaks into another preview).
   */
  function mountStrip(m, index, onPick) {
    injectCss();
    const all = list(m);
    if (all.length <= 1) return;
    const meta = document.getElementById("matPreviewMeta");
    if (!meta) return;
    const i = Math.max(0, Math.min(all.length - 1, Number(index) || 0));
    const cur = all[i];
    const box = document.createElement("div");
    box.innerHTML = `
      <div class="mf-strip" role="tablist" aria-label="Files in this material">
        ${all
          .map((f, k) => {
            const name = f.originalName || f.filename;
            const thumb = IMAGE.test(name)
              ? `<img class="mf-thumb" src="${UPLOADS}/materials/${encodeURIComponent(f.filename)}${TOKEN_Q}" alt="" loading="lazy">`
              : `<span class="mf-thumb"><i class="fa ${iconFor(name)}" aria-hidden="true"></i></span>`;
            return `<button type="button" class="mf-chip" role="tab" aria-current="${k === i}" aria-selected="${k === i}" data-k="${k}" title="${esc(name)}">${thumb}<span dir="auto">${esc(name)}</span></button>`;
          })
          .join("")}
      </div>
      <div class="mf-nav">
        <button type="button" data-step="-1" ${i === 0 ? "disabled" : ""} aria-label="Previous file"><i class="fa fa-chevron-left"></i></button>
        <span>File ${i + 1} of ${all.length}</span>
        <button type="button" data-step="1" ${i === all.length - 1 ? "disabled" : ""} aria-label="Next file"><i class="fa fa-chevron-right"></i></button>
        <a href="${UPLOADS}/materials/${encodeURIComponent(cur.filename)}${TOKEN_Q}&mode=download" download="${esc(cur.originalName || "")}" target="_blank" rel="noopener"><i class="fa fa-download"></i> Download this file</a>
      </div>`;
    meta.appendChild(box);
    box.querySelectorAll("[data-k]").forEach((b) => b.addEventListener("click", () => onPick(Number(b.dataset.k))));
    box.querySelectorAll("[data-step]").forEach((b) => b.addEventListener("click", () => onPick(i + Number(b.dataset.step))));
    const active = box.querySelector('[aria-current="true"]');
    if (active && active.scrollIntoView) active.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  injectCss();
  window.MaterialFiles = { MAX_FILES, enhanceInput, files, reset, list, isMulti, countText, pick, mountStrip, fileSize, iconFor };
})();
