// Files on announcements (migration 056) -- like an assignment's files.
//
// Verifies, against the running dev server and the real DB:
//  - without the 056 table: text announcements post as before, files are
//    refused with a clear message and nothing is left on disk (this part
//    runs only when the table is missing, then the table is created);
//  - posting with pictures / PDF / video / audio, Arabic file names kept;
//  - the trainer's and the trainee's lists both carry the files;
//  - who can open a file: the author, a co-Master Trainer, the author's own
//    trainee -- never another Group's trainer, another trainee or no login;
//  - refused uploads (wrong type, renamed file, too many) leave no row and
//    no file behind;
//  - editing: remove some files, add others, JSON edit keeps them, the
//    10-file limit counts kept files, another Group's trainer gets 404;
//  - deleting the announcement removes its rows and its files on disk.
//
// Run: node tests/announcement-files.test.js  (dev server must be running)

const fs = require("fs");
const path = require("path");
const jwt = require("jsonwebtoken");
const cfg = require(path.join(__dirname, "..", "src", "config"));
const { pool } = require(path.join(__dirname, "..", "src", "db"));

const BASE = "http://localhost:3000";
const P = "ZZAF";
const DIR = path.join(cfg.uploadsDir, "announcements");

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  ✓ ${name}`);
  } catch (err) {
    results.push({ name, ok: false });
    console.log(`  ✗ ${name}\n      ${err.message}`);
  }
}
function assert(c, m) { if (!c) throw new Error(m || "assertion failed"); }
function eq(a, b, m) { if (a !== b) throw new Error(`${m}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); }
const tok = (id, role) => jwt.sign({ id, role }, cfg.jwtSecret, { expiresIn: "1h" });

// A real 1x1 PNG, and the smallest bytes each content check accepts.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const PDF = Buffer.from("%PDF-1.4\n% ZZAF test file\n1 0 obj << >> endobj\ntrailer << >>\n%%EOF\n");
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypmp42"), Buffer.alloc(40, 1)]);
const MP3 = Buffer.concat([Buffer.from("ID3"), Buffer.alloc(40, 2)]);
const XLSX = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(40, 3)]);
const HTML = Buffer.from("<html><script>alert(1)</script></html>");
const EXE = Buffer.concat([Buffer.from("MZ"), Buffer.alloc(40, 4)]);

async function api(method, urlPath, token, { json, files, fields } = {}) {
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  let body;
  if (files || fields) {
    body = new FormData();
    for (const [k, v] of Object.entries(fields || {})) body.append(k, v);
    for (const f of files || []) body.append("attachments", new Blob([f.data]), f.name);
  } else if (json) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(json);
  }
  const res = await fetch(BASE + urlPath, { method, headers, body });
  const buf = Buffer.from(await res.arrayBuffer());
  let parsed = null;
  try { parsed = JSON.parse(buf.toString("utf8")); } catch {}
  return { status: res.status, body: parsed, raw: buf };
}
const fileUrl = (name, token) => `/uploads/announcements/${encodeURIComponent(name)}${token ? `?token=${encodeURIComponent(token)}` : ""}`;
const onDisk = () => (fs.existsSync(DIR) ? fs.readdirSync(DIR) : []);
const exists = (name) => fs.existsSync(path.join(DIR, name));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Files are removed from disk just after the response is sent.
async function goneSoon(name) {
  for (let i = 0; i < 20 && exists(name); i++) await sleep(50);
  return !exists(name);
}

const fx = {};

async function tableExists() {
  const { rows } = await pool.query(
    "SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'announcement_attachments'"
  );
  return Number(rows[0].n) === 1;
}

async function wipe() {
  const { rows: u } = await pool.query(`SELECT id FROM user_credentials WHERE member_code LIKE '${P}%'`);
  const ids = u.map((r) => r.id);
  if (ids.length) {
    if (await tableExists()) {
      const { rows: f } = await pool.query(
        "SELECT f.filename FROM announcement_attachments f JOIN announcements a ON a.id = f.announcement_id WHERE a.supervisor_id IN (?)",
        [ids]
      );
      f.forEach((r) => fs.existsSync(path.join(DIR, r.filename)) && fs.unlinkSync(path.join(DIR, r.filename)));
    }
    await pool.query("DELETE FROM announcements WHERE supervisor_id IN (?)", [ids]);
    await pool.query("DELETE FROM notifications WHERE recipient_id IN (?)", [ids]);
    await pool.query("DELETE FROM supervisor_students WHERE supervisor_id IN (?) OR student_id IN (?)", [ids, ids]);
    await pool.query("DELETE FROM students WHERE id IN (?)", [ids]);
    await pool.query("DELETE FROM supervisors WHERE id IN (?)", [ids]);
    await pool.query("DELETE FROM user_credentials WHERE id IN (?)", [ids]);
  }
  await pool.query(`DELETE FROM trainer_groups WHERE name LIKE '${P}%'`);
}

async function setup() {
  await wipe();
  fx.g = (await pool.query(`INSERT INTO trainer_groups (name) VALUES ('${P} Group')`)).insertId;
  fx.gx = (await pool.query(`INSERT INTO trainer_groups (name) VALUES ('${P} Other Group')`)).insertId;
  const cred = async (code, role) =>
    (await pool.query("INSERT INTO user_credentials (member_code, password_hash, role, status) VALUES (?, 'x', ?, 'active')", [code, role])).insertId;
  const sup = async (code, name, group) => {
    const id = await cred(code, "supervisor");
    await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id) VALUES (?, ?, 'primary', ?)", [id, name, group]);
    return id;
  };
  const trainee = async (code, name, group, supervisorId) => {
    const id = await cred(code, "trainee");
    await pool.query("INSERT INTO students (id, full_name, group_id) VALUES (?, ?, ?)", [id, name, group]);
    await pool.query("INSERT INTO supervisor_students (supervisor_id, student_id) VALUES (?, ?)", [supervisorId, id]);
    return id;
  };
  fx.a = await sup(`${P}A`, `${P} Trainer A`, fx.g);
  fx.b = await sup(`${P}B`, `${P} Trainer B (co-MT)`, fx.g);
  fx.x = await sup(`${P}X`, `${P} Trainer X (other group)`, fx.gx);
  fx.s = await trainee(`${P}S`, `${P} Trainee of A`, fx.g, fx.a);
  fx.sx = await trainee(`${P}SX`, `${P} Trainee of X`, fx.gx, fx.x);
  fx.ta = tok(fx.a, "supervisor");
  fx.tb = tok(fx.b, "supervisor");
  fx.tx = tok(fx.x, "supervisor");
  fx.ts = tok(fx.s, "trainee");
  fx.tsx = tok(fx.sx, "trainee");
}

async function rowsFor(announcementId) {
  const { rows } = await pool.query(
    "SELECT id, filename, original_name, position FROM announcement_attachments WHERE announcement_id = ? ORDER BY position, id",
    [announcementId]
  );
  return rows;
}

async function run() {
  console.log(`Setting up isolated ${P} fixtures...`);
  await setup();
  try {
    if (!(await tableExists())) {
      console.log("  (056 table missing: checking the app without it first)");
      await test("without 056: a text announcement posts as before", async () => {
        const r = await api("POST", "/api/supervisor/announcements", fx.ta, { json: { title: `${P} text only`, content: "Hello" } });
        eq(r.status, 201, "status");
        const list = await api("GET", "/api/supervisor/announcements", fx.ta);
        eq(list.body.attachmentsSupported, false, "attachmentsSupported");
        const mine = list.body.announcements.find((a) => a.title === `${P} text only`);
        assert(mine && Array.isArray(mine.attachments) && mine.attachments.length === 0, "empty attachments list");
        const t = await api("GET", "/api/profile/announcements", fx.ts);
        eq(t.status, 200, "trainee list status");
      });
      await test("without 056: files are refused clearly and nothing stays on disk", async () => {
        const before = onDisk().length;
        const r = await api("POST", "/api/supervisor/announcements", fx.ta, {
          fields: { title: `${P} with file`, content: "x" },
          files: [{ name: "a.png", data: PNG }],
        });
        eq(r.status, 400, "status");
        assert(/can't be attached/.test(r.body.error), `message: ${r.body.error}`);
        await sleep(200);
        eq(onDisk().length, before, "files on disk");
        const { rows } = await pool.query("SELECT COUNT(*) AS n FROM announcements WHERE title = ?", [`${P} with file`]);
        eq(Number(rows[0].n), 0, "no announcement row");
      });
      const sql = fs
        .readFileSync(path.join(__dirname, "..", "..", "database", "migrations", "056_announcement_attachments.sql"), "utf8")
        .split("\n")
        .filter((l) => !l.startsWith("--"))
        .join("\n");
      await pool.query(sql);
      // The server re-checks a missing table every 30 seconds.
      console.log("  (056 table created; waiting for the server to notice)");
      await sleep(31000);
    }

    let ann;
    await test("posting with a picture, PDF, video, audio and Excel file keeps them in order", async () => {
      const r = await api("POST", "/api/supervisor/announcements", fx.ta, {
        fields: { title: `${P} Welcome`, content: "Please see the files" },
        files: [
          { name: "صورة الترحيب.png", data: PNG },
          { name: "Program.pdf", data: PDF },
          { name: "clip.mp4", data: MP4 },
          { name: "voice.mp3", data: MP3 },
          { name: "hours.xlsx", data: XLSX },
        ],
      });
      eq(r.status, 201, `status (${JSON.stringify(r.body)})`);
      ann = r.body;
      eq(ann.attachments.length, 5, "files returned");
      eq(ann.attachments.map((f) => f.originalName).join("|"), "صورة الترحيب.png|Program.pdf|clip.mp4|voice.mp3|hours.xlsx", "names and order");
      for (const f of ann.attachments) assert(exists(f.filename), `${f.originalName} on disk`);
      const rows = await rowsFor(ann.id);
      eq(rows.map((x) => x.position).join(","), "1,2,3,4,5", "positions");
    });

    await test("the trainer's list and the co-Master Trainer's list carry the files", async () => {
      for (const t of [fx.ta, fx.tb]) {
        const r = await api("GET", "/api/supervisor/announcements", t);
        eq(r.body.attachmentsSupported, true, "attachmentsSupported");
        const a = r.body.announcements.find((x) => x.id === ann.id);
        assert(a, "announcement listed");
        eq(a.attachments.length, 5, "files listed");
      }
    });

    await test("the trainee's list carries the files; another Group's trainee doesn't see it", async () => {
      const r = await api("GET", "/api/profile/announcements", fx.ts);
      const a = r.body.announcements.find((x) => x.id === ann.id);
      assert(a, "listed for own trainee");
      eq(a.attachments.length, 5, "files listed");
      const rx = await api("GET", "/api/profile/announcements", fx.tsx);
      assert(!rx.body.announcements.some((x) => x.id === ann.id), "not listed for another Group's trainee");
    });

    await test("who can open a file: author, co-Master Trainer, own trainee only", async () => {
      const png = ann.attachments[0];
      for (const [who, t] of [["author", fx.ta], ["co-Master Trainer", fx.tb], ["own trainee", fx.ts]]) {
        const r = await api("GET", fileUrl(png.filename, t));
        eq(r.status, 200, `${who} status`);
        assert(r.raw.length > 0, `${who} gets bytes`);
      }
      const pdf = ann.attachments[1];
      const okPdf = await api("GET", fileUrl(pdf.filename, fx.ts));
      assert(okPdf.raw.equals(PDF), "PDF bytes unchanged");
      for (const [who, t] of [["other Group's trainer", fx.tx], ["other Group's trainee", fx.tsx]]) {
        const r = await api("GET", fileUrl(png.filename, t));
        eq(r.status, 403, `${who} status`);
      }
      const none = await api("GET", fileUrl(png.filename, null));
      eq(none.status, 401, "no login");
      const preview = await api("GET", `/uploads/preview-link?subfolder=announcements&filename=${encodeURIComponent(png.filename)}`, fx.tx);
      eq(preview.status, 403, "preview link for an outsider");
    });

    await test("a picture opens in the browser; Download saves it", async () => {
      const f = ann.attachments[0];
      const res = await fetch(BASE + fileUrl(f.filename, fx.ts));
      assert(/^inline/.test(res.headers.get("content-disposition") || ""), "inline");
      eq(res.headers.get("x-content-type-options"), "nosniff", "nosniff");
      const dl = await fetch(BASE + fileUrl(f.filename, fx.ts) + "&mode=download");
      assert(/^attachment/.test(dl.headers.get("content-disposition") || ""), "attachment on download");
    });

    const refused = [
      ["a web page", [{ name: "page.html", data: HTML }], /pictures, videos, audio/],
      ["a program", [{ name: "setup.exe", data: EXE }], /pictures, videos, audio/],
      ["a web page renamed to .png", [{ name: "fake.png", data: HTML }], /does not match/],
      ["a program renamed to .pdf", [{ name: "fake.pdf", data: EXE }], /does not match/],
      ["a PDF renamed to .mp4", [{ name: "fake.mp4", data: PDF }], /does not match/],
      ["11 files", Array.from({ length: 11 }, (_, i) => ({ name: `p${i}.png`, data: PNG })), /At most 10/],
    ];
    for (const [what, files, msg] of refused) {
      await test(`refused: ${what} -- no row, no file left behind`, async () => {
        const before = onDisk().length;
        const r = await api("POST", "/api/supervisor/announcements", fx.ta, {
          fields: { title: `${P} refused ${what}`, content: "x" },
          files: [{ name: "ok.png", data: PNG }, ...files],
        });
        eq(r.status, 400, "status");
        assert(msg.test(r.body && r.body.error), `message: ${r.body && r.body.error}`);
        await sleep(150);
        eq(onDisk().length, before, "files on disk");
        const { rows } = await pool.query("SELECT COUNT(*) AS n FROM announcements WHERE title = ?", [`${P} refused ${what}`]);
        eq(Number(rows[0].n), 0, "no announcement row");
      });
    }

    await test("edit: remove two files and add one, in one save", async () => {
      const [png, pdf] = ann.attachments;
      const r = await api("PUT", `/api/supervisor/announcements/${ann.id}`, fx.ta, {
        fields: { title: `${P} Welcome (edited)`, content: "Updated", removeAttachmentIds: JSON.stringify([png.id, pdf.id]) },
        files: [{ name: "new.pdf", data: PDF }],
      });
      eq(r.status, 200, `status (${JSON.stringify(r.body)})`);
      eq(r.body.title, `${P} Welcome (edited)`, "title");
      eq(r.body.attachments.map((f) => f.originalName).join("|"), "clip.mp4|voice.mp3|hours.xlsx|new.pdf", "files after edit");
      assert(await goneSoon(png.filename), "removed picture gone from disk");
      assert(await goneSoon(pdf.filename), "removed PDF gone from disk");
      const old = await api("GET", fileUrl(png.filename, fx.ta));
      eq(old.status, 403, "removed file can't be opened");
      ann = r.body;
    });

    await test("edit as text only (JSON) keeps the files", async () => {
      const r = await api("PUT", `/api/supervisor/announcements/${ann.id}`, fx.ta, { json: { title: `${P} Welcome`, content: "Text edit" } });
      eq(r.status, 200, "status");
      eq(r.body.attachments.length, 4, "files kept");
      for (const f of r.body.attachments) assert(exists(f.filename), `${f.originalName} still on disk`);
    });

    await test("edit: removing a file of another announcement is refused, nothing changes", async () => {
      const other = await api("POST", "/api/supervisor/announcements", fx.ta, {
        fields: { title: `${P} Other`, content: "x" },
        files: [{ name: "other.png", data: PNG }],
      });
      eq(other.status, 201, "other created");
      const otherFile = other.body.attachments[0];
      const before = onDisk().length;
      const r = await api("PUT", `/api/supervisor/announcements/${ann.id}`, fx.ta, {
        fields: { title: "x", content: "y", removeAttachmentIds: JSON.stringify([otherFile.id]) },
        files: [{ name: "extra.png", data: PNG }],
      });
      eq(r.status, 400, "status");
      await sleep(150);
      eq(onDisk().length, before, "new file not kept");
      eq((await rowsFor(other.body.id)).length, 1, "other file row kept");
      assert(exists(otherFile.filename), "other file on disk");
      eq((await rowsFor(ann.id)).length, 4, "this announcement unchanged");
      const { rows } = await pool.query("SELECT title FROM announcements WHERE id = ?", [ann.id]);
      eq(rows[0].title, `${P} Welcome`, "title unchanged");
    });

    await test("edit: the 10-file limit counts the files kept", async () => {
      const r = await api("PUT", `/api/supervisor/announcements/${ann.id}`, fx.ta, {
        fields: { title: "x", content: "y" },
        files: Array.from({ length: 7 }, (_, i) => ({ name: `more${i}.png`, data: PNG })),
      });
      eq(r.status, 400, "status");
      assert(/At most 10/.test(r.body.error), r.body.error);
      eq((await rowsFor(ann.id)).length, 4, "unchanged");
    });

    await test("edit by another Group's trainer: 404, nothing changes, their upload is removed", async () => {
      const before = onDisk().length;
      const r = await api("PUT", `/api/supervisor/announcements/${ann.id}`, fx.tx, {
        fields: { title: "Hijack", content: "y", removeAttachmentIds: JSON.stringify([ann.attachments[0].id]) },
        files: [{ name: "evil.png", data: PNG }],
      });
      eq(r.status, 404, "status");
      await sleep(150);
      eq(onDisk().length, before, "no file left");
      eq((await rowsFor(ann.id)).length, 4, "files unchanged");
    });

    await test("a co-Master Trainer can edit the files too", async () => {
      const r = await api("PUT", `/api/supervisor/announcements/${ann.id}`, fx.tb, {
        fields: { title: `${P} Welcome`, content: "Edited by B" },
        files: [{ name: "from-b.png", data: PNG }],
      });
      eq(r.status, 200, "status");
      eq(r.body.attachments.length, 5, "file added");
      eq(r.body.attachments[4].originalName, "from-b.png", "added last");
      ann = r.body;
    });

    await test("delete: rows go and the files leave the disk", async () => {
      const names = ann.attachments.map((f) => f.filename);
      const r = await api("DELETE", `/api/supervisor/announcements/${ann.id}`, fx.ta);
      eq(r.status, 200, "status");
      eq((await rowsFor(ann.id)).length, 0, "rows gone");
      for (const n of names) assert(await goneSoon(n), `${n} gone from disk`);
      const after = await api("GET", fileUrl(names[0], fx.ts));
      eq(after.status, 403, "can't be opened any more");
    });

    await test("delete by another Group's trainer: 404 and the files stay", async () => {
      const r0 = await api("POST", "/api/supervisor/announcements", fx.ta, {
        fields: { title: `${P} Keep`, content: "x" },
        files: [{ name: "keep.png", data: PNG }],
      });
      const r = await api("DELETE", `/api/supervisor/announcements/${r0.body.id}`, fx.tx);
      eq(r.status, 404, "status");
      await sleep(150);
      assert(exists(r0.body.attachments[0].filename), "file kept");
      eq((await rowsFor(r0.body.id)).length, 1, "row kept");
    });
  } finally {
    await wipe();
  }
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
}

run().catch(async (e) => {
  console.error(e);
  try { await wipe(); } catch {}
  process.exit(1);
});
