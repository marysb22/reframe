// Library borrowings (migration 058) -- workflow, permission, privacy,
// reminder and concurrency tests.
//
// Exercises the real HTTP API of a running dev server against isolated
// ZZLLN fixtures (two Groups, an Admin with and one without the Library
// manage permission, a Master Trainer, two ToTs, trainees on each ToT's
// caseload and a suspended trainee), then removes every fixture row.
//
// Run: node tests/library-loans.test.js (dev server must be running)

const http = require("http");
const path = require("path");
const jwt = require("jsonwebtoken");
const cfg = require(path.join(__dirname, "..", "src", "config"));
const { pool } = require(path.join(__dirname, "..", "src", "db"));
const loansUtil = require(path.join(__dirname, "..", "src", "utils", "libraryLoans"));

const BASE = "http://localhost:3000";
const P = "ZZLLN";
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

function request(method, urlPath, { token, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body !== undefined ? Buffer.from(JSON.stringify(body)) : null;
    const h = {};
    if (token) h.Authorization = `Bearer ${token}`;
    if (data) {
      h["Content-Type"] = "application/json";
      h["Content-Length"] = data.length;
    }
    const req = http.request(BASE + urlPath, { method, headers: h }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch {}
        resolve({ status: res.statusCode, body: json });
      });
    });
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}
const api = (method, p, opts) => request(method, "/api" + p, opts);

const fx = {};
const T = {};
let TODAY;

async function fixtureIds() {
  const { rows } = await pool.query(`SELECT id FROM user_credentials WHERE member_code LIKE '${P}%'`);
  return rows.map((r) => r.id);
}

async function wipe() {
  const ids = await fixtureIds();
  const { rows: mats } = await pool.query(`SELECT id FROM learning_materials WHERE title LIKE '${P}%'`);
  const matIds = mats.map((m) => m.id);
  const { rows: loans } = await pool.query(
    `SELECT id FROM library_loans WHERE book_title LIKE '${P}%' OR borrower_id IN (?) OR issued_by IN (?) OR material_id IN (?)`,
    [ids.length ? ids : [0], ids.length ? ids : [0], matIds.length ? matIds : [0]]
  );
  const loanIds = loans.map((l) => l.id);
  if (loanIds.length) {
    await pool.query("DELETE FROM notifications WHERE related_entity_type = 'library_loan' AND related_entity_id IN (?)", [loanIds]);
    await pool.query("DELETE FROM audit_logs WHERE entity_type = 'library_loans' AND entity_id IN (?)", [loanIds]);
    await pool.query("DELETE FROM library_loans WHERE id IN (?)", [loanIds]);
  }
  // Removed loans are gone from library_loans but their audit rows remain.
  if (ids.length) await pool.query("DELETE FROM audit_logs WHERE entity_type = 'library_loans' AND actor_id IN (?)", [ids]);
  if (matIds.length) {
    await pool.query("DELETE FROM audit_logs WHERE entity_type = 'learning_materials' AND entity_id IN (?)", [matIds]);
    await pool.query("DELETE FROM learning_materials WHERE id IN (?)", [matIds]);
  }
  if (ids.length) {
    await pool.query("DELETE FROM notifications WHERE recipient_id IN (?)", [ids]);
    await pool.query("DELETE FROM audit_logs WHERE actor_id IN (?)", [ids]);
    await pool.query("DELETE FROM admin_permissions WHERE admin_id IN (?)", [ids]);
    await pool.query("DELETE FROM admin_users WHERE id IN (?)", [ids]);
    await pool.query("DELETE FROM supervisor_students WHERE supervisor_id IN (?) OR student_id IN (?)", [ids, ids]);
    await pool.query("DELETE FROM students WHERE id IN (?)", [ids]);
    await pool.query("UPDATE supervisors SET primary_supervisor_id = NULL, supervisor_type = 'primary' WHERE id IN (?)", [ids]);
    await pool.query("DELETE FROM supervisors WHERE id IN (?)", [ids]);
    await pool.query("DELETE FROM user_credentials WHERE id IN (?)", [ids]);
  }
  await pool.query(`DELETE FROM trainer_groups WHERE name LIKE '${P}%'`);
}

async function cred(code, role, status = "active") {
  const r = await pool.query(
    "INSERT INTO user_credentials (member_code, password_hash, role, status, must_change_password) VALUES (?, 'x', ?, ?, FALSE)",
    [code, role, status]
  );
  return r.insertId;
}

async function setup() {
  await wipe();
  const { rows } = await pool.query("SELECT CURDATE() AS d");
  TODAY = String(rows[0].d).slice(0, 10);
  fx.groupA = (await pool.query(`INSERT INTO trainer_groups (name) VALUES ('${P} Group A')`)).insertId;
  fx.groupB = (await pool.query(`INSERT INTO trainer_groups (name) VALUES ('${P} Group B')`)).insertId;

  fx.admin = await cred(`${P}ADM`, "admin");
  await pool.query("INSERT INTO admin_users (id, full_name) VALUES (?, 'ZZLLN Admin')", [fx.admin]);
  await pool.query("INSERT INTO admin_permissions (admin_id, permission_code) VALUES (?, 'library.view'), (?, 'library.add')", [fx.admin, fx.admin]);
  fx.adminNo = await cred(`${P}ADMNO`, "admin");
  await pool.query("INSERT INTO admin_users (id, full_name) VALUES (?, 'ZZLLN Admin ViewOnly')", [fx.adminNo]);
  await pool.query("INSERT INTO admin_permissions (admin_id, permission_code) VALUES (?, 'library.view')", [fx.adminNo]);

  fx.mtA = await cred(`${P}MTA`, "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, group_id) VALUES (?, 'ZZLLN MT A', 'primary', ?)", [fx.mtA, fx.groupA]);
  fx.totA = await cred(`${P}TOTA`, "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, primary_supervisor_id, group_id) VALUES (?, 'ZZLLN ToT A', 'in_training', ?, ?)", [fx.totA, fx.mtA, fx.groupA]);
  fx.totB = await cred(`${P}TOTB`, "supervisor");
  await pool.query("INSERT INTO supervisors (id, full_name, supervisor_type, primary_supervisor_id, group_id) VALUES (?, 'ZZLLN ToT B', 'in_training', ?, ?)", [fx.totB, fx.mtA, fx.groupA]);

  for (const [key, code, group, tot, status] of [
    ["a1", "TRA1", fx.groupA, fx.totA, "active"],
    ["a2", "TRA2", fx.groupA, fx.totA, "active"],
    ["b1", "TRB1", fx.groupB, fx.totB, "active"],
    ["s1", "TRS1", fx.groupA, fx.totA, "suspended"],
  ]) {
    fx[key] = await cred(`${P}${code}`, "trainee", status);
    await pool.query("INSERT INTO students (id, full_name, group_id) VALUES (?, ?, ?)", [fx[key], `ZZLLN Trainee ${code}`, group]);
    await pool.query("INSERT INTO supervisor_students (supervisor_id, student_id) VALUES (?, ?)", [tot, fx[key]]);
  }
  for (const k of ["admin", "adminNo"]) T[k] = tok(fx[k], "admin");
  for (const k of ["mtA", "totA", "totB"]) T[k] = tok(fx[k], "supervisor");
  for (const k of ["a1", "a2", "b1"]) T[k] = tok(fx[k], "trainee");

  for (const [key, title, author, category] of [
    ["book1", `${P} Book One`, "ZZLLN Author One", "Psychology"],
    ["book2", `${P} Book Two`, "ZZLLN Author Two", "Leadership"],
    ["book3", `${P} Book Three`, null, null],
  ]) {
    fx[key] = (await pool.query(
      "INSERT INTO learning_materials (title, author, category, material_type, external_url, admin_id, resource_type) VALUES (?, ?, ?, 'book', 'https://example.org/zz', ?, 'book')",
      [title, author, category, fx.admin]
    )).insertId;
  }
}

const addDays = loansUtil.addDays;
const record = (token, bookId, body) => api("POST", `/library/books/${bookId}/loans`, { token, body });
async function loanRow(id) {
  const { rows } = await pool.query("SELECT * FROM library_loans WHERE id = ?", [id]);
  return rows[0];
}
async function notifs(recipient, loanId, title) {
  const { rows } = await pool.query(
    `SELECT * FROM notifications WHERE recipient_id = ? AND related_entity_type = 'library_loan' AND related_entity_id = ?${title ? " AND title = ?" : ""}`,
    title ? [recipient, loanId, title] : [recipient, loanId]
  );
  return rows;
}
// Simulates time passing: moves a loan's dates back by `days`.
async function shiftBack(loanId, days) {
  await pool.query(
    "UPDATE library_loans SET issued_on = DATE_SUB(issued_on, INTERVAL ? DAY), due_on = DATE_SUB(due_on, INTERVAL ? DAY) WHERE id = ?",
    [days, days, loanId]
  );
}

async function main() {
  console.log("Setting up isolated ZZLLN fixtures...");
  await setup();

  console.log("\nA. Who may record, and for whom\n");
  await test("Unauthenticated: 401", async () => {
    const r = await api("GET", "/library/loans/mine");
    assert(r.status === 401, `got ${r.status}`);
  });
  for (const [who, can] of [["a1", false], ["mtA", false], ["adminNo", false], ["totA", true], ["admin", true]]) {
    await test(`[${who}] My Borrowings loads (enabled, empty) and canManage = ${can}`, async () => {
      const r = await api("GET", "/library/loans/mine", { token: T[who] });
      assert(r.status === 200 && r.body.enabled === true && Array.isArray(r.body.loans) && r.body.loans.length === 0, JSON.stringify(r.body));
      assert(r.body.canManage === can, `canManage ${r.body.canManage}`);
      assert(r.body.isBorrower === !who.startsWith("admin"), `isBorrower ${r.body.isBorrower}`);
      assert(r.body.today === TODAY, `today ${r.body.today} vs ${TODAY}`);
    });
  }
  for (const who of ["a1", "mtA", "adminNo"]) {
    await test(`[${who}] cannot list borrowers, list loans or record a loan: 403`, async () => {
      const a = await api("GET", "/library/loans/borrowers", { token: T[who] });
      const b = await api("GET", "/library/loans", { token: T[who] });
      const c = await record(T[who], fx.book1, { borrowerId: fx.a1, loanDays: 14 });
      assert(a.status === 403 && b.status === 403 && c.status === 403, `${a.status} ${b.status} ${c.status}`);
    });
  }
  await test("ToT's borrower list = their own active trainees only (no other ToT's trainee, no suspended)", async () => {
    const r = await api("GET", "/library/loans/borrowers", { token: T.totA });
    const ids = r.body.borrowers.map((b) => b.id).sort();
    assert(JSON.stringify(ids) === JSON.stringify([fx.a1, fx.a2].sort()), JSON.stringify(r.body.borrowers));
    assert(r.body.borrowers.every((b) => b.role === "trainee" && b.roleLabel === "Trainee"), "roles");
  });
  await test("Admin's borrower list: every active trainee, ToT and Master Trainer (not the suspended one)", async () => {
    const r = await api("GET", `/library/loans/borrowers?q=${encodeURIComponent("ZZLLN")}`, { token: T.admin });
    const byId = new Map(r.body.borrowers.map((b) => [b.id, b]));
    for (const k of ["a1", "a2", "b1", "totA", "totB", "mtA"]) assert(byId.has(fx[k]), `missing ${k}`);
    assert(!byId.has(fx.s1), "suspended trainee listed");
    assert(byId.get(fx.mtA).role === "master_trainer" && byId.get(fx.totA).role === "tot", "roles");
    assert(byId.get(fx.b1).groupName === `${P} Group B`, "group name");
  });

  console.log("\nB. Recording a loan\n");
  let loan1;
  await test("ToT records Book One for their trainee: 201, 14 days, on loan, every detail returned", async () => {
    const r = await record(T.totA, fx.book1, { borrowerId: fx.a1, loanDays: 14, note: "Hard copy, shelf 2" });
    assert(r.status === 201, `got ${r.status} ${JSON.stringify(r.body)}`);
    loan1 = r.body.loan;
    assert(loan1.title === `${P} Book One` && loan1.author === "ZZLLN Author One" && loan1.category === "Psychology", JSON.stringify(loan1));
    assert(loan1.issuedOn === TODAY && loan1.dueOn === addDays(TODAY, 14) && loan1.loanDays === 14, JSON.stringify(loan1));
    assert(loan1.status === "on_loan" && loan1.daysLeft === 14, loan1.status);
    assert(loan1.borrowerName === "ZZLLN Trainee TRA1" && loan1.issuedByName === "ZZLLN ToT A" && loan1.groupName === `${P} Group A`, "names");
    assert(loan1.note === "Hard copy, shelf 2" && loan1.renewals === 0 && loan1.returnedOn === null, "note/renewals");
  });
  await test("The borrower is told (one 'Library book borrowed' notification with the return date)", async () => {
    const n = await notifs(fx.a1, loan1.id, "Library book borrowed");
    assert(n.length === 1 && n[0].notification_type === "system" && n[0].body.includes(loansUtil.fmtDate(loan1.dueOn)), JSON.stringify(n));
  });
  await test("A 14-day loan sends no 'due soon' reminder today", async () => {
    assert((await notifs(fx.a1, loan1.id, "Library book due soon")).length === 0, "sent");
  });
  await test("Same person, same book, still on loan: 409 and nothing created", async () => {
    const r = await record(T.admin, fx.book1, { borrowerId: fx.a1, loanDays: 7 });
    assert(r.status === 409, `got ${r.status}`);
    const { rows } = await pool.query("SELECT COUNT(*) AS c FROM library_loans WHERE borrower_id = ?", [fx.a1]);
    assert(Number(rows[0].c) === 1, `rows ${rows[0].c}`);
  });
  await test("ToT can't record for another ToT's trainee: 403", async () => {
    const r = await record(T.totA, fx.book1, { borrowerId: fx.b1, loanDays: 14 });
    assert(r.status === 403, `got ${r.status}`);
  });
  await test("Nobody can record for a suspended account: 403", async () => {
    const a = await record(T.totA, fx.book1, { borrowerId: fx.s1, loanDays: 14 });
    const b = await record(T.admin, fx.book1, { borrowerId: fx.s1, loanDays: 14 });
    assert(a.status === 403 && b.status === 403, `${a.status} ${b.status}`);
  });
  await test("ToT can't record a loan for themselves (not on their caseload): 403", async () => {
    const r = await record(T.totA, fx.book2, { borrowerId: fx.totA, loanDays: 14 });
    assert(r.status === 403, `got ${r.status}`);
  });
  for (const [label, body, code] of [
    ["no borrower", { loanDays: 14 }, 400],
    ["borrowed date in the future", { borrowerId: fx.a2, borrowedOn: addDays(TODAY, 1), loanDays: 14 }, 400],
    ["borrowed date not a real date", { borrowerId: fx.a2, borrowedOn: "2026-02-30", loanDays: 14 }, 400],
    ["borrowed date more than a year ago", { borrowerId: fx.a2, borrowedOn: addDays(TODAY, -400), loanDays: 14 }, 400],
    ["loan period 0", { borrowerId: fx.a2, loanDays: 0 }, 400],
    ["loan period 1.5", { borrowerId: fx.a2, loanDays: 1.5 }, 400],
    ["loan period over a year", { borrowerId: fx.a2, loanDays: 366 }, 400],
    ["return date before borrowed date", { borrowerId: fx.a2, dueOn: addDays(TODAY, -1) }, 400],
    ["return date same day", { borrowerId: fx.a2, dueOn: TODAY }, 400],
    ["return date malformed", { borrowerId: fx.a2, dueOn: "17/12/2026" }, 400],
    ["note over 500 characters", { borrowerId: fx.a2, loanDays: 14, note: "x".repeat(501) }, 400],
  ]) {
    await test(`Rejected (${code}): ${label}`, async () => {
      const r = await record(T.totA, fx.book2, body);
      assert(r.status === code, `got ${r.status} ${JSON.stringify(r.body)}`);
    });
  }
  await test("A book that doesn't exist: 404; a bad id: 400", async () => {
    const a = await record(T.admin, 999999999, { borrowerId: fx.a2, loanDays: 14 });
    const b = await record(T.admin, "abc", { borrowerId: fx.a2, loanDays: 14 });
    assert(a.status === 404 && b.status === 400, `${a.status} ${b.status}`);
  });
  await test("No row was created by any rejected attempt", async () => {
    const { rows } = await pool.query("SELECT COUNT(*) AS c FROM library_loans WHERE borrower_id IN (?)", [[fx.a2, fx.b1, fx.s1, fx.totA]]);
    assert(Number(rows[0].c) === 0, `rows ${rows[0].c}`);
  });

  console.log("\nC. Each person sees only their own borrowings\n");
  let loan2;
  await test("Admin records Book One for a different trainee (two people can borrow the same title)", async () => {
    const r = await record(T.admin, fx.book1, { borrowerId: fx.a2, dueOn: addDays(TODAY, 21) });
    assert(r.status === 201 && r.body.loan.loanDays === 21 && r.body.loan.issuedByName === "ZZLLN Admin", JSON.stringify(r.body));
    loan2 = r.body.loan;
  });
  await test("Trainee A1's My Borrowings: only their loan", async () => {
    const r = await api("GET", "/library/loans/mine", { token: T.a1 });
    assert(r.body.loans.length === 1 && r.body.loans[0].id === loan1.id, JSON.stringify(r.body.loans.map((l) => l.id)));
  });
  await test("Trainee A2's My Borrowings: only their loan", async () => {
    const r = await api("GET", "/library/loans/mine", { token: T.a2 });
    assert(r.body.loans.length === 1 && r.body.loans[0].id === loan2.id, JSON.stringify(r.body.loans.map((l) => l.id)));
  });
  await test("Trainee B1 sees none", async () => {
    const r = await api("GET", "/library/loans/mine", { token: T.b1 });
    assert(r.body.loans.length === 0, "leak");
  });
  let loanMt;
  await test("Admin records a loan for the Master Trainer: it shows in the MT's own My Borrowings", async () => {
    const r = await record(T.admin, fx.book3, { borrowerId: fx.mtA, loanDays: 30 });
    assert(r.status === 201 && r.body.loan.borrowerRole === "master_trainer", JSON.stringify(r.body));
    loanMt = r.body.loan;
    const m = await api("GET", "/library/loans/mine", { token: T.mtA });
    assert(m.body.loans.length === 1 && m.body.loans[0].id === loanMt.id && m.body.loans[0].author === null, JSON.stringify(m.body.loans));
    const a = await api("GET", "/library/loans/mine", { token: T.a1 });
    assert(!a.body.loans.some((l) => l.id === loanMt.id), "MT loan leaked to a trainee");
  });
  await test("ToT A's Borrowings list: their trainees' loans (incl. the one Admin recorded), not the MT's", async () => {
    const r = await api("GET", "/library/loans?status=all", { token: T.totA });
    const ids = r.body.loans.map((l) => l.id);
    assert(ids.includes(loan1.id) && ids.includes(loan2.id) && !ids.includes(loanMt.id), JSON.stringify(ids));
  });
  await test("ToT B's Borrowings list: none of ToT A's trainees' loans", async () => {
    const r = await api("GET", "/library/loans?status=all", { token: T.totB });
    assert(r.status === 200 && r.body.loans.every((l) => ![loan1.id, loan2.id, loanMt.id].includes(l.id)), JSON.stringify(r.body.loans));
  });
  await test("Admin's Borrowings list: every loan", async () => {
    const r = await api("GET", "/library/loans?status=all", { token: T.admin });
    const ids = r.body.loans.map((l) => l.id);
    assert([loan1.id, loan2.id, loanMt.id].every((id) => ids.includes(id)), JSON.stringify(ids));
  });
  await test("ToT B can't return, extend or remove ToT A's trainee's loan: 404 and nothing changes", async () => {
    const a = await api("POST", `/library/loans/${loan1.id}/return`, { token: T.totB });
    const b = await api("POST", `/library/loans/${loan1.id}/extend`, { token: T.totB, body: { dueOn: addDays(TODAY, 30) } });
    const c = await api("DELETE", `/library/loans/${loan1.id}`, { token: T.totB });
    assert(a.status === 404 && b.status === 404 && c.status === 404, `${a.status} ${b.status} ${c.status}`);
    const row = await loanRow(loan1.id);
    assert(row.returned_on === null && String(row.due_on) === addDays(TODAY, 14), "changed");
  });
  await test("A trainee can't return their own loan through the API: 403", async () => {
    const r = await api("POST", `/library/loans/${loan1.id}/return`, { token: T.a1 });
    assert(r.status === 403, `got ${r.status}`);
  });
  await test("Unknown status filter: 400", async () => {
    const r = await api("GET", "/library/loans?status=bogus", { token: T.admin });
    assert(r.status === 400, `got ${r.status}`);
  });

  console.log("\nD. Overdue: the alert and the reminders\n");
  let late;
  await test("A loan recorded late (borrowed 20 days ago for 14 days) is overdue by 6 days at once", async () => {
    const r = await record(T.totA, fx.book2, { borrowerId: fx.a1, borrowedOn: addDays(TODAY, -20), loanDays: 14 });
    assert(r.status === 201, `got ${r.status} ${JSON.stringify(r.body)}`);
    late = r.body.loan;
    assert(late.status === "overdue" && late.daysOverdue === 6 && late.dueOn === addDays(TODAY, -6), JSON.stringify(late));
  });
  await test("…the trainee AND their ToT are told it's overdue (once each); the Admin and other ToT are not", async () => {
    const t = await notifs(fx.a1, late.id, "Library book overdue");
    const s = await notifs(fx.totA, late.id, "Library book overdue");
    assert(t.length === 1 && s.length === 1, `${t.length} ${s.length}`);
    assert(t[0].body.includes("was due back on") && s[0].body.includes("ZZLLN Trainee TRA1"), `${t[0].body} | ${s[0].body}`);
    assert((await notifs(fx.totB, late.id)).length === 0 && (await notifs(fx.admin, late.id)).length === 0, "extra recipients");
  });
  await test("Opening the Library again (several times, in parallel) sends no second reminder", async () => {
    await Promise.all([1, 2, 3, 4].map(() => api("GET", "/library/loans/mine", { token: T.a1 })));
    await api("GET", "/library/loans", { token: T.totA });
    assert((await notifs(fx.a1, late.id, "Library book overdue")).length === 1, "trainee twice");
    assert((await notifs(fx.totA, late.id, "Library book overdue")).length === 1, "ToT twice");
  });
  await test("Time passing: a loan that becomes overdue is reminded on the next Library open (concurrent opens: still once)", async () => {
    await shiftBack(loan1.id, 15); // due 14 days from 'today' -> now 1 day overdue
    await Promise.all([api("GET", "/library/loans/mine", { token: T.a1 }), api("GET", "/library/loans/mine", { token: T.a1 }), api("GET", "/library/loans", { token: T.totA })]);
    assert((await notifs(fx.a1, loan1.id, "Library book overdue")).length === 1, "trainee");
    // ToT A both recorded it and has the trainee on their caseload: one notice, not two.
    assert((await notifs(fx.totA, loan1.id, "Library book overdue")).length === 1, "ToT");
    const r = await api("GET", "/library/loans/mine", { token: T.a1 });
    const l = r.body.loans.find((x) => x.id === loan1.id);
    assert(l.status === "overdue" && l.daysOverdue === 1, JSON.stringify(l));
  });
  await test("The background run finds nothing more to send (and doesn't fail)", async () => {
    const r = await loansUtil.runLoanRemindersOnce();
    assert(r && r.overdue === 0, JSON.stringify(r));
  });
  await test("Overdue filter + count: only overdue open loans in scope", async () => {
    const r = await api("GET", "/library/loans?status=overdue", { token: T.totA });
    const ids = r.body.loans.map((l) => l.id).sort();
    assert(JSON.stringify(ids) === JSON.stringify([loan1.id, late.id].sort()), JSON.stringify(ids));
    assert(r.body.overdueCount === 2 && r.body.loans.every((l) => l.status === "overdue"), JSON.stringify(r.body.overdueCount));
  });
  await test("My Borrowings lists open loans first, most urgent (earliest return date) first", async () => {
    const r = await api("GET", "/library/loans/mine", { token: T.a1 });
    assert(r.body.loans[0].id === late.id && r.body.loans[1].id === loan1.id, JSON.stringify(r.body.loans.map((l) => [l.id, l.dueOn])));
  });
  await test("Search finds by borrower name and by book title", async () => {
    const a = await api("GET", `/library/loans?status=all&q=${encodeURIComponent("Trainee TRA2")}`, { token: T.admin });
    assert(a.body.loans.length === 1 && a.body.loans[0].id === loan2.id, JSON.stringify(a.body.loans.map((l) => l.id)));
    const b = await api("GET", `/library/loans?status=all&q=${encodeURIComponent("Book Two")}`, { token: T.admin });
    assert(b.body.loans.length === 1 && b.body.loans[0].id === late.id, JSON.stringify(b.body.loans.map((l) => l.id)));
    const c = await api("GET", `/library/loans?status=all&q=${encodeURIComponent("%")}`, { token: T.admin });
    assert(c.status === 200 && c.body.loans.length === 0, "wildcard not escaped");
  });

  console.log("\nE. Due soon\n");
  let soon;
  await test("A loan due in 2 days (borrowed 10 days ago for 12) is 'due soon' and reminded once", async () => {
    const r = await record(T.admin, fx.book3, { borrowerId: fx.a2, borrowedOn: addDays(TODAY, -10), loanDays: 12 });
    assert(r.status === 201, `got ${r.status} ${JSON.stringify(r.body)}`);
    soon = r.body.loan;
    assert(soon.status === "due_soon" && soon.daysLeft === 2, JSON.stringify(soon));
    await api("GET", "/library/loans/mine", { token: T.a2 });
    const n = await notifs(fx.a2, soon.id, "Library book due soon");
    assert(n.length === 1 && n[0].body.includes(loansUtil.fmtDate(soon.dueOn)), JSON.stringify(n));
    assert((await notifs(fx.totA, soon.id)).length === 0, "ToT shouldn't get due-soon");
  });
  await test("A 1-day loan made today isn't reminded as 'due soon'", async () => {
    const r = await record(T.admin, fx.book2, { borrowerId: fx.b1, loanDays: 1 });
    assert(r.status === 201 && r.body.loan.status === "due_soon" && r.body.loan.daysLeft === 1, JSON.stringify(r.body));
    assert((await notifs(fx.b1, r.body.loan.id, "Library book due soon")).length === 0, "sent");
  });

  console.log("\nF. Extending\n");
  await test("Extend rejected: same/earlier date, today, malformed, over a year: 400", async () => {
    for (const dueOn of [late.dueOn, addDays(late.dueOn, -1), TODAY, "next week", addDays(late.issuedOn, 366)]) {
      const r = await api("POST", `/library/loans/${late.id}/extend`, { token: T.totA, body: { dueOn } });
      assert(r.status === 400, `${dueOn} -> ${r.status}`);
    }
  });
  await test("ToT extends the overdue loan by a week: on loan again, renewals 1, borrower told the new date", async () => {
    const r = await api("POST", `/library/loans/${late.id}/extend`, { token: T.totA, body: { dueOn: addDays(TODAY, 7) } });
    assert(r.status === 200 && r.body.loan.status === "on_loan" && r.body.loan.renewals === 1 && r.body.loan.lastRenewedOn === TODAY, JSON.stringify(r.body));
    const n = await notifs(fx.a1, late.id, "Library loan extended");
    assert(n.length === 1 && n[0].body.includes(loansUtil.fmtDate(addDays(TODAY, 7))), JSON.stringify(n));
    const row = await loanRow(late.id);
    assert(row.overdue_notified_at === null && row.due_soon_notified_at === null, "reminder flags not reset");
  });
  await test("…its old overdue reminders are marked read (nothing left to act on)", async () => {
    const all = [...(await notifs(fx.a1, late.id, "Library book overdue")), ...(await notifs(fx.totA, late.id, "Library book overdue"))];
    assert(all.length === 2 && all.every((n) => n.is_read === true || n.is_read === 1), JSON.stringify(all.map((n) => n.is_read)));
  });
  await test("If the new date passes too, it is reminded again (new notices, once)", async () => {
    await shiftBack(late.id, 9); // due today+7 -> 2 days overdue
    await api("GET", "/library/loans/mine", { token: T.a1 });
    await api("GET", "/library/loans/mine", { token: T.a1 });
    assert((await notifs(fx.a1, late.id, "Library book overdue")).length === 2, "trainee");
    assert((await notifs(fx.totA, late.id, "Library book overdue")).length === 2, "ToT");
  });

  console.log("\nG. Returning\n");
  await test("Return date in the future or before the borrowed date: 400", async () => {
    const a = await api("POST", `/library/loans/${late.id}/return`, { token: T.totA, body: { returnedOn: addDays(TODAY, 1) } });
    const b = await api("POST", `/library/loans/${late.id}/return`, { token: T.totA, body: { returnedOn: "2000-01-01" } });
    assert(a.status === 400 && b.status === 400, `${a.status} ${b.status}`);
  });
  await test("Two staff mark the same loan returned at once: one succeeds, the other gets 409", async () => {
    const [a, b] = await Promise.all([
      api("POST", `/library/loans/${late.id}/return`, { token: T.totA }),
      api("POST", `/library/loans/${late.id}/return`, { token: T.admin }),
    ]);
    const codes = [a.status, b.status].sort();
    assert(JSON.stringify(codes) === "[200,409]", JSON.stringify(codes));
    const ok = a.status === 200 ? a : b;
    assert(ok.body.loan.status === "returned" && ok.body.loan.returnedOn === TODAY && ok.body.loan.returnedLateDays === 2, JSON.stringify(ok.body.loan));
  });
  await test("Returned: unread reminders for it cleared, and the trainee's list shows it as returned (history)", async () => {
    const unread = (await notifs(fx.a1, late.id)).filter((n) => !n.is_read);
    assert(unread.length === 0, `${unread.length} unread`);
    const r = await api("GET", "/library/loans/mine", { token: T.a1 });
    const l = r.body.loans.find((x) => x.id === late.id);
    assert(l && l.status === "returned" && l.returnedByName, JSON.stringify(l));
    assert(r.body.loans[r.body.loans.length - 1].id === late.id, "returned loans come after open ones");
  });
  await test("A returned loan isn't reminded any more, can't be extended or removed (409)", async () => {
    const before = (await notifs(fx.a1, late.id)).length;
    await api("GET", "/library/loans/mine", { token: T.a1 });
    assert((await notifs(fx.a1, late.id)).length === before, "reminded after return");
    const e = await api("POST", `/library/loans/${late.id}/extend`, { token: T.totA, body: { dueOn: addDays(TODAY, 30) } });
    const d = await api("DELETE", `/library/loans/${late.id}`, { token: T.admin });
    assert(e.status === 409 && d.status === 409, `${e.status} ${d.status}`);
  });
  await test("After returning, the same person can borrow the same book again", async () => {
    const r = await record(T.totA, fx.book2, { borrowerId: fx.a1, loanDays: 7 });
    assert(r.status === 201, `got ${r.status} ${JSON.stringify(r.body)}`);
  });
  await test("Returned filter shows only returned loans", async () => {
    const r = await api("GET", "/library/loans?status=returned", { token: T.totA });
    assert(r.body.loans.length >= 1 && r.body.loans.every((l) => l.status === "returned"), JSON.stringify(r.body.loans.map((l) => l.status)));
  });

  console.log("\nH. Removing a loan recorded by mistake\n");
  await test("Two identical 'record' clicks at once: exactly one loan", async () => {
    const body = { borrowerId: fx.b1, loanDays: 10 };
    const [a, b] = await Promise.all([record(T.admin, fx.book1, body), record(T.admin, fx.book1, body)]);
    assert(JSON.stringify([a.status, b.status].sort()) === "[201,409]", `${a.status} ${b.status}`);
    const { rows } = await pool.query("SELECT COUNT(*) AS c FROM library_loans WHERE borrower_id = ? AND material_id = ?", [fx.b1, fx.book1]);
    assert(Number(rows[0].c) === 1, `rows ${rows[0].c}`);
  });
  await test("ToT removes an open loan they recorded: gone, audited, its notifications removed", async () => {
    const r = await record(T.totA, fx.book3, { borrowerId: fx.a1, loanDays: 14 });
    const id = r.body.loan.id;
    const d = await api("DELETE", `/library/loans/${id}`, { token: T.totA });
    assert(d.status === 200 && d.body.removed === true, `got ${d.status}`);
    assert(!(await loanRow(id)), "still there");
    assert((await notifs(fx.a1, id)).length === 0, "notifications left");
    const { rows } = await pool.query("SELECT old_values FROM audit_logs WHERE entity_type = 'library_loans' AND entity_id = ? AND action = 'library loan removed'", [id]);
    assert(rows.length === 1, "no audit");
  });
  await test("Every change is in the audit log (recorded, extended, returned)", async () => {
    const { rows } = await pool.query("SELECT action FROM audit_logs WHERE entity_type = 'library_loans' AND entity_id = ? ORDER BY id", [late.id]);
    const acts = rows.map((r) => r.action);
    assert(JSON.stringify(acts) === JSON.stringify(["library loan recorded", "library loan extended", "library loan returned"]), JSON.stringify(acts));
  });

  console.log("\nI. A book removed from the Library\n");
  await test("Removing a book keeps its loans (title kept, marked unavailable) and they can still be returned", async () => {
    await pool.query("DELETE FROM learning_materials WHERE id = ?", [fx.book3]);
    const r = await api("GET", "/library/loans/mine", { token: T.mtA });
    const l = r.body.loans.find((x) => x.id === loanMt.id);
    assert(l && l.title === `${P} Book Three` && l.bookAvailable === false && l.bookId === null && l.status === "on_loan", JSON.stringify(l));
    const ret = await api("POST", `/library/loans/${loanMt.id}/return`, { token: T.admin });
    assert(ret.status === 200 && ret.body.loan.status === "returned", `got ${ret.status}`);
    const again = await record(T.admin, fx.book3, { borrowerId: fx.mtA, loanDays: 7 });
    assert(again.status === 404, `record on removed book -> ${again.status}`);
  });

  console.log("\nK. One book for several people at once\n");
  const recordMany = (token, bookId, body) => api("POST", `/library/books/${bookId}/loans`, { token, body });
  const newBook = async (title) => (await pool.query(
    "INSERT INTO learning_materials (title, author, category, material_type, external_url, admin_id, resource_type) VALUES (?, 'ZZLLN Author', 'Group Reading', 'book', 'https://example.org/zz', ?, 'book')",
    [title, fx.admin]
  )).insertId;
  const openLoans = async (where, params) => (await pool.query(`SELECT * FROM library_loans WHERE returned_on IS NULL AND ${where} ORDER BY id`, params)).rows;
  fx.book4 = await newBook(`${P} Group Book`);
  fx.book5 = await newBook(`${P} Group Book Two`);
  let groupLoans;
  await test("ToT records one book for two trainees in one go: 201, one loan each, same dates", async () => {
    const r = await recordMany(T.totA, fx.book4, { borrowerIds: [fx.a1, fx.a2, fx.a1], loanDays: 21, note: "Group reading" });
    assert(r.status === 201, `got ${r.status} ${JSON.stringify(r.body)}`);
    groupLoans = r.body.loans;
    assert(Array.isArray(groupLoans) && groupLoans.length === 2 && r.body.skipped.length === 0, JSON.stringify(r.body));
    assert(new Set(groupLoans.map((l) => l.borrowerId)).size === 2, "duplicate id in the list made two loans");
    assert(groupLoans.every((l) => l.dueOn === addDays(TODAY, 21) && l.issuedOn === TODAY && l.note === "Group reading" && l.title === `${P} Group Book`), JSON.stringify(groupLoans));
    assert(r.body.loan && r.body.loan.id === groupLoans.find((l) => l.borrowerId === fx.a1).id, "loan = first person's");
  });
  await test("…each trainee is told once, sees only their own copy, and each loan is audited", async () => {
    for (const [who, key] of [[fx.a1, "a1"], [fx.a2, "a2"]]) {
      const l = groupLoans.find((x) => x.borrowerId === who);
      assert((await notifs(who, l.id, "Library book borrowed")).length === 1, `notified ${key}`);
      const mine = await api("GET", "/library/loans/mine", { token: T[key] });
      const g = mine.body.loans.filter((x) => x.bookId === fx.book4);
      assert(g.length === 1 && g[0].id === l.id, `${key} sees ${JSON.stringify(g)}`);
    }
    const { rows } = await pool.query("SELECT COUNT(*) AS n FROM audit_logs WHERE entity_type = 'library_loans' AND action = 'library loan recorded' AND entity_id IN (?)", [groupLoans.map((l) => l.id)]);
    assert(Number(rows[0].n) === 2, `audit ${rows[0].n}`);
  });
  await test("Recording again for people who already have it: 409, nothing doubled", async () => {
    const r = await recordMany(T.totA, fx.book4, { borrowerIds: [fx.a1, fx.a2], loanDays: 7 });
    assert(r.status === 409 && r.body.error.includes("All of them") && r.body.skipped.length === 2, JSON.stringify(r.body));
    const one = await recordMany(T.totA, fx.book4, { borrowerId: fx.a1, loanDays: 7 });
    assert(one.status === 409 && one.body.error.includes("already has"), JSON.stringify(one.body));
    assert((await openLoans("material_id = ?", [fx.book4])).length === 2, "doubled");
  });
  await test("Admin: people who already have it are skipped and listed back; the others are recorded", async () => {
    const r = await recordMany(T.admin, fx.book4, { borrowerIds: [fx.a1, fx.b1, fx.totA], loanDays: 14 });
    assert(r.status === 201, `got ${r.status} ${JSON.stringify(r.body)}`);
    assert(r.body.loans.length === 2 && r.body.loans.every((l) => l.borrowerId !== fx.a1), JSON.stringify(r.body.loans.map((l) => l.borrowerId)));
    assert(r.body.skipped.length === 1 && r.body.skipped[0].id === fx.a1 && r.body.skipped[0].name === "ZZLLN Trainee TRA1", JSON.stringify(r.body.skipped));
    assert((await openLoans("material_id = ? AND borrower_id = ?", [fx.book4, fx.a1])).length === 1, "a1 doubled");
  });
  await test("A ToT including someone outside their caseload: 403 and nothing at all is recorded", async () => {
    const r = await recordMany(T.totA, fx.book5, { borrowerIds: [fx.a2, fx.b1], loanDays: 14 });
    assert(r.status === 403, `got ${r.status}`);
    assert((await openLoans("material_id = ?", [fx.book5])).length === 0, "partly recorded");
  });
  await test("A suspended trainee in the list: 403 and nothing recorded", async () => {
    const r = await recordMany(T.admin, fx.book5, { borrowerIds: [fx.a2, fx.s1], loanDays: 14 });
    assert(r.status === 403 && (await openLoans("material_id = ?", [fx.book5])).length === 0, `got ${r.status}`);
  });
  await test("Bad lists are refused: empty, a non-number, over 200 people", async () => {
    for (const [ids, label] of [[[], "empty"], [["x"], "text"], [[fx.a2, -1], "negative"], [Array.from({ length: 201 }, (_, i) => i + 1), "201"]]) {
      const r = await recordMany(T.admin, fx.book5, { borrowerIds: ids, loanDays: 14 });
      assert(r.status === 400, `${label} -> ${r.status}`);
    }
    assert((await openLoans("material_id = ?", [fx.book5])).length === 0, "recorded");
  });
  await test("A Master Trainer still can't record for anyone, one or many: 403", async () => {
    const r = await recordMany(T.mtA, fx.book5, { borrowerIds: [fx.a2], loanDays: 14 });
    const m = await api("POST", "/library/loans", { token: T.mtA, body: { bookTitle: `${P} X`, borrowerIds: [fx.a2], loanDays: 14 } });
    assert(r.status === 403 && m.status === 403, `${r.status} ${m.status}`);
  });
  await test("Two staff recording the same book for the same people at the same moment: one loan each, never two", async () => {
    const body = { borrowerIds: [fx.a2, fx.b1], loanDays: 14 };
    const [x, y] = await Promise.all([recordMany(T.admin, fx.book5, body), recordMany(T.admin, fx.book5, body)]);
    assert([x.status, y.status].sort().join() === "201,409", `${x.status} ${y.status}`);
    for (const id of [fx.a2, fx.b1]) {
      assert((await openLoans("material_id = ? AND borrower_id = ?", [fx.book5, id])).length === 1, `doubled for ${id}`);
    }
  });

  console.log("\nL. A book that isn't in the Library\n");
  const recordManual = (token, body) => api("POST", "/library/loans", { token, body });
  let manualLoans;
  await test("ToT records a book typed by hand for two trainees: 201, title/author/category kept, not in the Library", async () => {
    const r = await recordManual(T.totA, { bookTitle: `  ${P}   Hand   Book `, bookAuthor: "ZZLLN Hand Author", bookCategory: "Field Guides", borrowerIds: [fx.a1, fx.a2], loanDays: 14 });
    assert(r.status === 201, `got ${r.status} ${JSON.stringify(r.body)}`);
    manualLoans = r.body.loans;
    assert(manualLoans.length === 2, JSON.stringify(r.body));
    for (const l of manualLoans) {
      assert(l.title === `${P} Hand Book` && l.author === "ZZLLN Hand Author" && l.category === "Field Guides", JSON.stringify(l));
      assert(l.bookAvailable === false && l.bookId === null && l.coverImage === null && l.status === "on_loan", JSON.stringify(l));
    }
    const rows = await openLoans("book_title = ? AND material_id IS NULL", [`${P} Hand Book`]);
    assert(rows.length === 2, `db rows ${rows.length}`);
    const { rows: books } = await pool.query("SELECT COUNT(*) AS n FROM learning_materials WHERE title LIKE ?", [`${P}%Hand%`]);
    assert(Number(books[0].n) === 0, "a Library book was created");
  });
  await test("…each trainee sees it in My Borrowings, is told once, and the audit says it's not in the Library", async () => {
    for (const [who, key] of [[fx.a1, "a1"], [fx.a2, "a2"]]) {
      const l = manualLoans.find((x) => x.borrowerId === who);
      const mine = await api("GET", "/library/loans/mine", { token: T[key] });
      assert(mine.body.loans.some((x) => x.id === l.id && x.title === `${P} Hand Book`), key);
      assert((await notifs(who, l.id, "Library book borrowed")).length === 1, `notified ${key}`);
    }
    const { rows } = await pool.query("SELECT new_values FROM audit_logs WHERE entity_type = 'library_loans' AND entity_id = ?", [manualLoans[0].id]);
    const v = typeof rows[0].new_values === "string" ? JSON.parse(rows[0].new_values) : rows[0].new_values;
    assert(v.notInLibrary === true && v.bookId === null && v.title === `${P} Hand Book`, JSON.stringify(v));
  });
  await test("The same typed title again for the same person (any letter case): 409, not doubled", async () => {
    const r = await recordManual(T.totA, { bookTitle: `${P.toLowerCase()} hand book`, borrowerIds: [fx.a1], loanDays: 7 });
    assert(r.status === 409, `got ${r.status} ${JSON.stringify(r.body)}`);
    assert((await openLoans("book_title = ? AND borrower_id = ?", [`${P} Hand Book`, fx.a1])).length === 1, "doubled");
  });
  await test("Two staff typing the same book for the same person at the same moment: one loan, never two", async () => {
    const body = { bookTitle: `${P} Race Book`, borrowerIds: [fx.a2, fx.b1], loanDays: 7 };
    const [x, y] = await Promise.all([recordManual(T.admin, body), recordManual(T.admin, body)]);
    assert([x.status, y.status].sort().join() === "201,409", `${x.status} ${y.status}`);
    for (const id of [fx.a2, fx.b1]) {
      assert((await openLoans("book_title = ? AND borrower_id = ?", [`${P} Race Book`, id])).length === 1, `doubled for ${id}`);
    }
  });
  await test("A different typed book for the same person is fine", async () => {
    const r = await recordManual(T.totA, { bookTitle: `${P} Second Hand Book`, borrowerIds: [fx.a1], loanDays: 7 });
    assert(r.status === 201 && r.body.loans.length === 1 && r.body.loan.author === null && r.body.loan.category === null, JSON.stringify(r.body));
  });
  await test("Typed book checks: title required, title/author up to 255, category up to 100", async () => {
    for (const [body, label] of [
      [{ bookTitle: "   " }, "blank"],
      [{}, "missing"],
      [{ bookTitle: `${P} ${"x".repeat(260)}` }, "long title"],
      [{ bookTitle: `${P} Ok`, bookAuthor: "y".repeat(256) }, "long author"],
      [{ bookTitle: `${P} Ok`, bookCategory: "z".repeat(101) }, "long category"],
    ]) {
      const r = await recordManual(T.totA, { ...body, borrowerIds: [fx.a2], loanDays: 7 });
      assert(r.status === 400, `${label} -> ${r.status}`);
    }
    assert((await openLoans("book_title = ?", [`${P} Ok`])).length === 0, "recorded");
  });
  await test("A typed book follows the same rules: a ToT only for their own trainees", async () => {
    const r = await recordManual(T.totA, { bookTitle: `${P} Not Mine`, borrowerIds: [fx.b1], loanDays: 7 });
    assert(r.status === 403 && (await openLoans("book_title = ?", [`${P} Not Mine`])).length === 0, `got ${r.status}`);
  });
  await test("Staff find it by search; overdue reminders reach the trainee and their ToT; it can be returned", async () => {
    const s = await api("GET", `/library/loans?status=active&q=${encodeURIComponent("Hand Book")}`, { token: T.totA });
    assert(s.status === 200 && manualLoans.every((l) => s.body.loans.some((x) => x.id === l.id)), JSON.stringify(s.body));
    const l = manualLoans.find((x) => x.borrowerId === fx.a2);
    await shiftBack(l.id, 16);
    await api("GET", "/library/loans/mine", { token: T.a2 });
    assert((await notifs(fx.a2, l.id, "Library book overdue")).length === 1, "trainee");
    assert((await notifs(fx.totA, l.id, "Library book overdue")).length === 1, "ToT");
    const ret = await api("POST", `/library/loans/${l.id}/return`, { token: T.totA });
    assert(ret.status === 200 && ret.body.loan.status === "returned", `got ${ret.status}`);
  });

  console.log("\nM. The numbers on top of the staff list\n");
  await test("Counts match the database for the caller's scope, whatever the filter or search", async () => {
    for (const [who, scopeSql, scopeParams] of [
      ["admin", "1 = 1", []],
      ["totA", "(issued_by = ? OR borrower_id IN (SELECT student_id FROM supervisor_students WHERE supervisor_id = ?))", [fx.totA, fx.totA]],
    ]) {
      const { rows } = await pool.query(
        `SELECT SUM(returned_on IS NULL) AS active, SUM(returned_on IS NULL AND due_on < CURDATE()) AS overdue,
                SUM(returned_on IS NULL AND due_on BETWEEN CURDATE() AND DATE_ADD(CURDATE(), INTERVAL 2 DAY)) AS due_soon,
                SUM(returned_on IS NOT NULL) AS returned
           FROM library_loans WHERE ${scopeSql}`,
        scopeParams
      );
      const want = { active: Number(rows[0].active || 0), dueSoon: Number(rows[0].due_soon || 0), overdue: Number(rows[0].overdue || 0), returned: Number(rows[0].returned || 0) };
      for (const qs of ["status=active", "status=returned&q=zzz-nothing"]) {
        const r = await api("GET", `/library/loans?${qs}`, { token: T[who] });
        assert(r.status === 200 && JSON.stringify(r.body.counts) === JSON.stringify(want), `${who} ${qs}: ${JSON.stringify(r.body.counts)} vs ${JSON.stringify(want)}`);
        assert(r.body.overdueCount === want.overdue && r.body.truncated === false, "overdueCount/truncated");
      }
      assert(want.active > 0 && want.returned > 0, `${who}: fixtures should have both`);
    }
  });
  await test("Due soon filter: only open loans due today to 2 days from now", async () => {
    const r1 = await recordMany(T.admin, fx.book5, { borrowerIds: [fx.totA], borrowedOn: addDays(TODAY, -5), dueOn: addDays(TODAY, 1) });
    assert(r1.status === 201, `got ${r1.status} ${JSON.stringify(r1.body)}`);
    const r = await api("GET", "/library/loans?status=due_soon", { token: T.admin });
    assert(r.status === 200 && r.body.loans.length > 0, JSON.stringify(r.body));
    assert(r.body.loans.every((l) => l.returnedOn === null && l.dueOn >= TODAY && l.dueOn <= addDays(TODAY, 2) && l.status === "due_soon"), JSON.stringify(r.body.loans.map((l) => [l.dueOn, l.status])));
    assert(r.body.loans.some((l) => l.id === r1.body.loan.id), "new one missing");
    assert(r.body.loans.length === r.body.counts.dueSoon, `${r.body.loans.length} vs ${r.body.counts.dueSoon}`);
    const bad = await api("GET", "/library/loans?status=soonish", { token: T.admin });
    assert(bad.status === 400, `bad filter ${bad.status}`);
  });
  await test("Search also finds a typed-in book by its author", async () => {
    const r = await api("GET", `/library/loans?status=all&q=${encodeURIComponent("Hand Author")}`, { token: T.totA });
    assert(r.status === 200 && r.body.loans.length === 2 && r.body.loans.every((l) => l.author === "ZZLLN Hand Author"), JSON.stringify(r.body.loans.map((l) => l.title)));
  });

  console.log("\nJ. Without migration 058 the app works as before\n");
  await test("No table: the check answers false and a reminder run does nothing (in-process)", async () => {
    await pool.query("RENAME TABLE library_loans TO library_loans_zz058");
    try {
      loansUtil.resetLoansTableCache();
      assert((await loansUtil.hasLoansTable(pool)) === false, "still true");
      const r = await loansUtil.sweepLoanReminders(pool);
      assert(r.overdue === 0 && r.dueSoon === 0, JSON.stringify(r));
    } finally {
      await pool.query("RENAME TABLE library_loans_zz058 TO library_loans");
      loansUtil.resetLoansTableCache();
    }
    assert((await loansUtil.hasLoansTable(pool)) === true, "not back");
  });
  await test("Date helpers: real dates only; day counts across months/leap years", async () => {
    assert(loansUtil.isDate("2028-02-29") && !loansUtil.isDate("2027-02-29") && !loansUtil.isDate("2026-13-01") && !loansUtil.isDate(""), "isDate");
    assert(loansUtil.daysBetween("2026-12-25", "2027-01-08") === 14 && loansUtil.addDays("2028-02-28", 2) === "2028-03-01", "days");
    assert(loansUtil.fmtDate("2026-12-05") === "5 Dec 2026", loansUtil.fmtDate("2026-12-05"));
  });

  console.log("\nTearing down ZZLLN fixtures...");
  await wipe();
  const left = await fixtureIds();
  const { rows: leftLoans } = await pool.query(`SELECT COUNT(*) AS c FROM library_loans WHERE book_title LIKE '${P}%'`);
  console.log(`Teardown verification: ${left.length} leftover ZZLLN accounts, ${leftLoans[0].c} loans (both should be 0).`);

  const failed = results.filter((r) => !r.ok);
  console.log("\n" + "=".repeat(60));
  console.log(`${results.length - failed.length}/${results.length} passed`);
  console.log("=".repeat(60));
  process.exit(failed.length ? 1 : 0);
}

main().catch(async (err) => {
  console.error("FATAL", err);
  try { await pool.query("RENAME TABLE library_loans_zz058 TO library_loans"); } catch {}
  try { await wipe(); } catch {}
  process.exit(1);
});
