// Library book DOWNLOAD filename -- a downloaded book is saved under the
// name it was uploaded with, never the random stored name.
//
// Before: routes/files.js sent `attachment; filename="<stored name>"`, and a
// Content-Disposition filename overrides the link's own `download`
// attribute, so every book downloaded as "1796938212555-f6f104cd85ad.pdf".
// Now the original name is used for Library books only, header-safe (quotes,
// backslashes and control characters removed; non-ASCII via RFC 5987
// filename*), and the stored extension always wins. Reading (inline) and
// every authorization rule are unchanged -- checked here too.
//
// Isolated ZZLDF fixtures (an Admin and a Trainee), removed at the end with
// their uploaded files.
//
// Run: node tests/library-download-filename.test.js (dev server must be running)

const http = require("http");
const fs = require("fs");
const path = require("path");
const jwt = require("jsonwebtoken");
const cfg = require(path.join(__dirname, "..", "src", "config"));
const { pool } = require(path.join(__dirname, "..", "src", "db"));

const BASE = `http://localhost:${process.env.PORT || 3000}`;
const P = "ZZLDF";
const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  ✓ ${name}`);
  } catch (err) {
    results.push({ name, ok: false, error: err.message });
    console.log(`  ✗ ${name}`);
    console.log(`      ${err.message}`);
  }
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg || "assertion failed");
}
const tok = (id, role) => jwt.sign({ id, role }, cfg.jwtSecret, { expiresIn: "1h" });

function pdf(text) {
  const stream = `BT /F1 24 Tf 72 720 Td (${text}) Tj ET`;
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  ];
  let body = "%PDF-1.4\n";
  const offs = [];
  objs.forEach((o, i) => { offs.push(body.length); body += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = body.length;
  body += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + offs.map((o) => String(o).padStart(10, "0") + " 00000 n \n").join("");
  body += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, "latin1");
}

function upload(token, title, fileName, fileBuf) {
  return new Promise((resolve, reject) => {
    const boundary = "----zzldf" + Date.now() + Math.random().toString(16).slice(2);
    const fields = { title, author: `${P} Author`, resourceType: "book" };
    const parts = [];
    for (const [k, v] of Object.entries(fields)) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${fileName}"\r\nContent-Type: application/pdf\r\n\r\n`, "utf8"), fileBuf, Buffer.from("\r\n"));
    parts.push(Buffer.from(`--${boundary}--\r\n`));
    const body = Buffer.concat(parts);
    const req = http.request(`${BASE}/api/library/books`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": `multipart/form-data; boundary=${boundary}`, "Content-Length": body.length },
    }, (res) => {
      let raw = "";
      res.on("data", (c) => (raw += c));
      res.on("end", () => resolve({ status: res.statusCode, raw }));
    });
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

function get(urlPath) {
  return new Promise((resolve, reject) => {
    http.get(BASE + urlPath, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on("error", reject);
  });
}

async function wipe() {
  const { rows: books } = await pool.query("SELECT id, filename, cover_image FROM learning_materials WHERE title LIKE ?", [`${P}%`]);
  for (const b of books) {
    for (const f of [b.filename, b.cover_image]) if (f) { try { fs.unlinkSync(path.join(cfg.uploadsDir, "materials", f)); } catch {} }
  }
  if (books.length) {
    const ids = books.map((b) => b.id);
    await pool.query("DELETE FROM audit_logs WHERE entity_type = 'learning_materials' AND entity_id IN (?)", [ids]);
    await pool.query("DELETE FROM learning_materials WHERE id IN (?)", [ids]);
  }
  const { rows: creds } = await pool.query("SELECT id FROM user_credentials WHERE member_code LIKE ?", [`${P}%`]);
  const ids = creds.map((c) => c.id);
  if (ids.length) {
    await pool.query("DELETE FROM audit_logs WHERE actor_id IN (?)", [ids]);
    await pool.query("DELETE FROM admin_permissions WHERE admin_id IN (?)", [ids]);
    await pool.query("DELETE FROM admin_users WHERE id IN (?)", [ids]);
    await pool.query("DELETE FROM students WHERE id IN (?)", [ids]);
    await pool.query("DELETE FROM user_credentials WHERE id IN (?)", [ids]);
  }
  await pool.query(`DELETE FROM trainer_groups WHERE name LIKE '${P}%'`);
}

async function cred(code, role) {
  const r = await pool.query(
    "INSERT INTO user_credentials (member_code, password_hash, role, status, must_change_password) VALUES (?, 'x', ?, 'active', FALSE)",
    [code, role]
  );
  return r.insertId;
}

async function main() {
  console.log(`Setting up isolated ${P} fixtures...`);
  await wipe();
  const group = (await pool.query(`INSERT INTO trainer_groups (name) VALUES ('${P} Group')`)).insertId;
  const admin = await cred(`${P}ADM`, "admin");
  await pool.query("INSERT INTO admin_users (id, full_name) VALUES (?, 'ZZLDF Admin')", [admin]);
  await pool.query("INSERT INTO admin_permissions (admin_id, permission_code) VALUES (?, 'library.view'), (?, 'library.add')", [admin, admin]);
  const trainee = await cred(`${P}TR`, "trainee");
  await pool.query("INSERT INTO students (id, full_name, group_id) VALUES (?, 'ZZLDF Trainee', ?)", [trainee, group]);
  const TA = tok(admin, "admin");
  const TT = tok(trainee, "trainee");

  const cases = [
    { key: "ascii", title: `${P} Ascii`, name: "Clinical Supervision Handbook.pdf" },
    { key: "arabic", title: `${P} Arabic`, name: "دليل الإشراف السريري.pdf" },
    { key: "quotes", title: `${P} Quotes`, name: "quotes.pdf" },
    { key: "ext", title: `${P} Ext`, name: "renamed.pdf" },
  ];
  const stored = {};
  for (const c of cases) {
    const r = await upload(TA, c.title, c.name, pdf(`${P} ${c.key} ${Date.now()}`));
    assert(r.status === 201 || r.status === 200, `${c.key} upload: ${r.status} ${r.raw}`);
    const { rows } = await pool.query("SELECT filename, original_name FROM learning_materials WHERE title = ?", [c.title]);
    stored[c.key] = rows[0];
  }
  // A stored name a client could never send in a multipart header -- set on
  // this fixture row only, to prove the header stays well-formed anyway.
  await pool.query("UPDATE learning_materials SET original_name = 'setup.exe' WHERE title = ?", [`${P} Ext`]);
  await pool.query("UPDATE learning_materials SET original_name = ? WHERE title = ?", ['Book "special" \\ name\r\nX-Injected: 1.pdf', `${P} Quotes`]);
  const url = (key, mode) => `/uploads/materials/${stored[key].filename}?token=${encodeURIComponent(TA)}${mode ? `&mode=${mode}` : ""}`;
  const cd = async (key, mode) => (await get(url(key, mode))).headers["content-disposition"] || "";

  await test("ASCII name: download is saved as the uploaded name, not the stored one", async () => {
    const h = await cd("ascii", "download");
    assert(h.startsWith('attachment; filename="Clinical Supervision Handbook.pdf"'), h);
    assert(!h.includes(stored.ascii.filename), `stored name leaked: ${h}`);
  });
  await test("Arabic name: RFC 5987 filename* carries it exactly; the plain fallback is ASCII-only", async () => {
    const h = await cd("arabic", "download");
    const star = /filename\*=UTF-8''([^;]+)/.exec(h);
    assert(star && decodeURIComponent(star[1]) === stored.arabic.original_name, h);
    const plain = /filename="([^"]*)"/.exec(h);
    assert(plain && /^[\x20-\x7e]+$/.test(plain[1]) && plain[1].endsWith(".pdf"), h);
  });
  await test("Quotes, backslashes and CR/LF in a stored name cannot break out of the header", async () => {
    const h = await cd("quotes", "download");
    const plain = /filename="([^"]*)"(;|$)/.exec(h);
    assert(plain && !plain[1].includes("\\") && !plain[1].includes('"'), h);
    assert((h.match(/"/g) || []).length === 2, `unbalanced quotes: ${h}`);
    const r = await get(url("quotes", "download"));
    assert(!("x-injected" in r.headers), "header injection");
  });
  await test("The stored extension always wins: a stored .pdf named \"setup.exe\" downloads as setup.exe.pdf", async () => {
    const h = await cd("ext", "download");
    assert(/filename="[^"]*\.pdf"/.test(h), h);
  });
  await test("Reading is unchanged: PDF opened without ?mode=download is still inline", async () => {
    const r = await get(url("ascii"));
    assert(r.status === 200 && String(r.headers["content-disposition"]).startsWith("inline"), r.headers["content-disposition"]);
    assert(r.body.slice(0, 5).toString() === "%PDF-", "not the PDF bytes");
  });
  await test("Authorization unchanged: a Trainee without approval still gets 403 on download, inline read only", async () => {
    const dl = await get(`/uploads/materials/${stored.ascii.filename}?token=${encodeURIComponent(TT)}&mode=download`);
    assert(dl.status === 403, `download ${dl.status}`);
    const rd = await get(`/uploads/materials/${stored.ascii.filename}?token=${encodeURIComponent(TT)}`);
    assert(rd.status === 200 && rd.headers["content-disposition"] === "inline", `${rd.status} ${rd.headers["content-disposition"]}`);
  });
  await test("No token / forged token: 401", async () => {
    const a = await get(`/uploads/materials/${stored.ascii.filename}?mode=download`);
    const b = await get(`/uploads/materials/${stored.ascii.filename}?token=forged.token.value&mode=download`);
    assert(a.status === 401 && b.status === 401, `${a.status} ${b.status}`);
  });

  console.log(`\nTearing down ${P} fixtures...`);
  await wipe();
  const failed = results.filter((r) => !r.ok);
  console.log("\n" + "=".repeat(60));
  console.log(`${results.length - failed.length}/${results.length} passed`);
  console.log("=".repeat(60));
  process.exit(failed.length ? 1 : 0);
}

main().catch(async (err) => {
  console.error("FATAL", err);
  try { await wipe(); } catch {}
  process.exit(1);
});
