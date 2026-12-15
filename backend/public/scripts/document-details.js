// Document Title + Description (migration 054) -- shared by the Master
// Trainer, ToT and Trainee pages.
//
//   DocumentDetails.fieldsHtml(prefix)   Title + Description inputs for an
//                                         upload form (ids prefix+"Title" /
//                                         prefix+"Description")
//   DocumentDetails.read(prefix)          { title, description } from those
//                                         inputs, or null (toast shown) when
//                                         the title is missing/too long
//   DocumentDetails.append(form, details) adds them to a FormData
//   DocumentDetails.reset(prefix)         clears the inputs
//   DocumentDetails.headHtml(d)           the list heading: title (or the
//                                         file name on older documents),
//                                         description, and the file name
//   DocumentDetails.displayName(d)        title, else the file name
//   DocumentDetails.editButtonHtml(d)     "Edit details" button
//   DocumentDetails.wireEdit(root, find, { endpoint, onSaved })
//                                         makes those buttons open the editor
//
// Everything a user typed is escaped here (quotes included) and only ever
// set as text or an input's .value -- never inside an HTML attribute.
// Uses the page's own apiRequest(), showToast(), openModal()/closeModal().
(function () {
  const TITLE_MAX = 200;
  const DESCRIPTION_MAX = 2000;

  function esc(v) {
    return String(v == null ? "" : v)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function displayName(d) {
    const t = d && typeof d.title === "string" ? d.title.trim() : "";
    return t || (d && (d.originalName || d.original_name)) || "Document";
  }

  function fieldsHtml(prefix) {
    return `
      <label for="${prefix}Title">Title *</label>
      <input type="text" id="${prefix}Title" maxlength="${TITLE_MAX}" dir="auto" autocomplete="off" placeholder="e.g. Consent form" required>
      <label for="${prefix}Description">Description</label>
      <textarea id="${prefix}Description" maxlength="${DESCRIPTION_MAX}" rows="3" dir="auto" style="padding:10px 13px;resize:vertical;" placeholder="What is this document for? (optional)"></textarea>`;
  }

  function readValues(title, description) {
    const t = String(title || "").replace(/[\u0000-\u001F\u007F]/g, " ").replace(/ {2,}/g, " ").trim();
    if (!t) {
      showToast("Add a title for this document", "error");
      return null;
    }
    if ([...t].length > TITLE_MAX) {
      showToast(`The title can be at most ${TITLE_MAX} characters`, "error");
      return null;
    }
    const d = String(description || "").trim();
    if ([...d].length > DESCRIPTION_MAX) {
      showToast(`The description can be at most ${DESCRIPTION_MAX} characters`, "error");
      return null;
    }
    return { title: t, description: d };
  }

  function read(prefix) {
    const t = document.getElementById(prefix + "Title");
    const d = document.getElementById(prefix + "Description");
    const v = readValues(t && t.value, d && d.value);
    if (!v && t) t.focus();
    return v;
  }

  function append(form, details) {
    form.append("title", details.title);
    form.append("description", details.description);
  }

  function reset(prefix) {
    const t = document.getElementById(prefix + "Title");
    const d = document.getElementById(prefix + "Description");
    if (t) t.value = "";
    if (d) d.value = "";
  }

  function headHtml(d) {
    const file = d.originalName || d.original_name || "";
    const hasTitle = typeof d.title === "string" && d.title.trim();
    return `
      <div class="mrow-title" dir="auto">${esc(displayName(d))}</div>
      ${d.description ? `<div class="doc-desc" dir="auto" style="white-space:pre-line;margin-top:2px;font-size:13px;color:var(--text, inherit);">${esc(d.description)}</div>` : ""}
      ${hasTitle && file ? `<div class="rmeta" dir="auto"><i class="fa fa-paperclip" aria-hidden="true"></i> ${esc(file)}</div>` : ""}`;
  }

  function editButtonHtml(d) {
    return `<button type="button" class="mrow-btn" data-doc-edit="${Number(d.id)}"><i class="fa fa-pen" aria-hidden="true"></i> Edit details</button>`;
  }

  // ---- The editor: one modal per page, created on first use. -------------
  let current = null; // { doc, endpoint, onSaved }

  function ensureModal() {
    let m = document.getElementById("docDetailsModal");
    if (m) return m;
    m = document.createElement("div");
    m.className = "modal-overlay";
    m.id = "docDetailsModal";
    m.innerHTML = `
      <div class="modal-box">
        <button class="close-modal" type="button" data-dd-close>&times;</button>
        <h3>Edit document details</h3>
        <form id="docDetailsForm">
          <p class="muted" id="docDetailsFile" dir="auto" style="margin:0 0 8px;font-size:12.5px;"></p>
          ${fieldsHtml("docDetails")}
          <div class="modal-actions">
            <button type="button" class="btn btn-secondary" data-dd-close>Cancel</button>
            <button type="submit" class="btn">Save</button>
          </div>
        </form>
      </div>`;
    document.body.appendChild(m);
    m.querySelectorAll("[data-dd-close]").forEach((b) => b.addEventListener("click", () => closeModal("docDetailsModal")));
    m.querySelector("#docDetailsForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!current) return;
      const details = read("docDetails");
      if (!details) return;
      const btn = e.target.querySelector('button[type="submit"]');
      btn.disabled = true;
      try {
        const saved = await apiRequest(`${current.endpoint}/${Number(current.doc.id)}/details`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(details),
        });
        if (!saved) return; // apiRequest already showed the error
        closeModal("docDetailsModal");
        showToast("Document details saved", "success");
        const done = current.onSaved;
        current = null;
        if (done) await done(saved);
      } finally {
        btn.disabled = false;
      }
    });
    return m;
  }

  function openEditor(doc, opts) {
    ensureModal();
    current = { doc, endpoint: opts.endpoint, onSaved: opts.onSaved };
    document.getElementById("docDetailsFile").textContent = doc.originalName ? `File: ${doc.originalName}` : "";
    // Older documents have no title yet: start from the file name without
    // its extension, so saving once gives them a readable one.
    const start = doc.title || String(doc.originalName || "").replace(/\.[A-Za-z0-9]{1,5}$/, "");
    document.getElementById("docDetailsTitle").value = start.slice(0, TITLE_MAX);
    document.getElementById("docDetailsDescription").value = doc.description || "";
    openModal("docDetailsModal");
    document.getElementById("docDetailsTitle").focus();
  }

  // find(id) -> the document object the list was drawn from (so nothing is
  // ever read back out of the HTML).
  function wireEdit(root, find, opts) {
    if (!root) return;
    root.querySelectorAll("[data-doc-edit]").forEach((b) => {
      b.addEventListener("click", () => {
        const doc = find(Number(b.getAttribute("data-doc-edit")));
        if (doc) openEditor(doc, opts);
      });
    });
  }

  window.DocumentDetails = { TITLE_MAX, DESCRIPTION_MAX, esc, displayName, fieldsHtml, read, append, reset, headHtml, editButtonHtml, openEditor, wireEdit };
})();
