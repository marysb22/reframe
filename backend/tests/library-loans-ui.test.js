// Library borrowings (migration 058) -- the dashboard side, without a
// browser: runs public/scripts/library-loans.js in a sandbox and checks the
// HTML it builds (escaping, statuses, day counts in English and Arabic, the
// overdue alert, the staff row actions), plus static checks that all four
// dashboards load it and hook it up the same way. No server needed.
//
// Run: node tests/library-loans-ui.test.js

const fs = require("fs");
const path = require("path");
const vm = require("vm");

const PUB = path.join(__dirname, "..", "public");
const PAGES = ["AdminDashboard.html", "masterDashborad.html", "Totdashboard.html", "PersonalProfile.html"];
const results = [];
function test(name, fn) {
  try {
    fn();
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

const src = fs.readFileSync(path.join(PUB, "scripts", "library-loans.js"), "utf8");
const sandbox = {
  window: {},
  document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], head: { appendChild() {} }, createElement: () => ({}) },
  UPLOADS: "/uploads",
  TOKEN_Q: "?token=T",
  console,
};
vm.createContext(sandbox);
vm.runInContext(src, sandbox);
const LL = sandbox.window.LibraryLoans;
const X = LL._test;

const base = {
  id: 7, bookId: 3, bookAvailable: true, title: "Book", author: "Author", category: "Psychology", coverImage: null,
  borrowerId: 1, borrowerName: "Hassan", borrowerRole: "trainee", borrowerRoleLabel: "Trainee", groupName: "Group A",
  issuedById: 2, issuedByName: "ToT A", issuedOn: "2026-12-01", dueOn: "2026-12-15", returnedOn: null, returnedByName: null,
  renewals: 0, note: null, loanDays: 14,
};
const loan = (o) => ({ ...base, ...o });

console.log("\nPublic surface\n");
test("window.LibraryLoans exposes onLibraryLoaded, handleNotification, refresh", () => {
  for (const k of ["onLibraryLoaded", "handleNotification", "refresh"]) assert(typeof LL[k] === "function", k);
});
test("handleNotification ignores every other notification type", () => {
  for (const t of ["download_request", "library_book", "assignment", "", null]) assert(LL.handleNotification(t, 1) === false, String(t));
});

console.log("\nDates and counts\n");
test("Dates are shown as calendar dates, never shifted by timezone", () => {
  assert(X.fmtDay("2026-12-05") === "5 Dec 2026", X.fmtDay("2026-12-05"));
  assert(X.fmtDay("2027-01-01") === "1 Jan 2027", X.fmtDay("2027-01-01"));
  assert(/Thu/.test(X.fmtDay("2026-12-31", true)), X.fmtDay("2026-12-31", true));
});
test("Return date = borrowed date + period, across months and leap years", () => {
  assert(X.addDays("2026-12-20", 14) === "2027-01-03" && X.addDays("2028-02-28", 1) === "2028-02-29", "addDays");
  assert(X.daysBetween("2026-12-01", "2026-12-15") === 14, "daysBetween");
});
test("English and Arabic day/book counts", () => {
  assert(X.daysEn(1) === "1 day" && X.daysEn(5) === "5 days", "en days");
  assert(X.daysAr(1) === "يوم واحد" && X.daysAr(2) === "يومان" && X.daysAr(5) === "5 أيام" && X.daysAr(14) === "14 يومًا", "ar days");
  assert(X.booksEn(1) === "1 book" && X.booksEn(3) === "3 books", "en books");
  assert(X.booksAr(1) === "كتاب واحد" && X.booksAr(2) === "كتابان" && X.booksAr(3) === "3 كتب" && X.booksAr(12) === "12 كتابًا", "ar books");
});
test("Status line for each state", () => {
  assert(X.statusDetail(loan({ status: "overdue", daysOverdue: 3 })).en === "3 days overdue", "overdue");
  assert(X.statusDetail(loan({ status: "due_soon", daysLeft: 0 })).en === "Due today", "today");
  assert(X.statusDetail(loan({ status: "due_soon", daysLeft: 1 })).en === "Due tomorrow", "tomorrow");
  assert(X.statusDetail(loan({ status: "due_soon", daysLeft: 2 })).en === "2 days left", "2 left");
  assert(X.statusDetail(loan({ status: "on_loan", daysLeft: 9 })).en === "9 days left", "on loan");
  assert(X.statusDetail(loan({ status: "returned", returnedLateDays: 0 })).en === "Returned on time", "on time");
  assert(X.statusDetail(loan({ status: "returned", returnedLateDays: 2 })).en === "Returned 2 days late", "late");
});

console.log("\nMy Borrowings card\n");
test("Shows book, author, category, borrowed date, loan period, return date and status", () => {
  const h = X.cardHtml(loan({ status: "on_loan", daysLeft: 9 }));
  for (const s of ["Book", "Author", "Psychology", "1 Dec 2026", "14 days", "15 Dec 2026", "Return by", "On loan", "9 days left"]) assert(h.includes(s), `missing ${s}`);
});
test("Every text field is escaped (title, author, category, note, cover file name)", () => {
  const evil = "<img src=x onerror=alert(1)>";
  const h = X.cardHtml(loan({ status: "on_loan", daysLeft: 9, title: evil, author: evil, category: evil, note: evil, coverImage: 'a"b.png' }));
  assert(!h.includes("<img src=x"), "raw HTML from data");
  assert(h.includes("&lt;img src=x onerror=alert(1)&gt;"), "not escaped");
  assert(h.includes("a%22b.png") && !h.includes('a"b.png'), "cover file name not encoded");
});
test("Overdue card is marked overdue, its return date in red", () => {
  const h = X.cardHtml(loan({ status: "overdue", daysOverdue: 4 }));
  assert(/class="lln-card overdue"/.test(h) && /class="late"/.test(h) && h.includes("4 days overdue") && h.includes("متأخر"), h);
});
test("Returned card shows the returned date instead of the return-by date", () => {
  const h = X.cardHtml(loan({ status: "returned", returnedOn: "2026-12-17", returnedLateDays: 2 }));
  assert(h.includes("Returned") && h.includes("17 Dec 2026") && h.includes("Returned 2 days late") && !h.includes("Return by"), h);
});
test("A book not in the Library (removed, or never added) says so and isn't clickable", () => {
  const h = X.cardHtml(loan({ status: "on_loan", daysLeft: 3, bookAvailable: false, bookId: null }));
  assert(h.includes("Not in the Library catalogue") && !h.includes("data-lln-open"), h);
  const r = X.staffRowHtml(loan({ status: "on_loan", daysLeft: 3, bookAvailable: false, bookId: null, author: null, category: null }));
  assert(r.includes("not in the Library"), r);
});
test("Extended loans say so", () => {
  assert(X.cardHtml(loan({ status: "on_loan", daysLeft: 3, renewals: 1 })).includes("Extended once"), "once");
  assert(X.cardHtml(loan({ status: "on_loan", daysLeft: 3, renewals: 2 })).includes("Extended 2 times"), "twice");
});
test("My Borrowings: open loans listed, returned ones in a history section, empty state when none", () => {
  const h = X.mineHtml([loan({ id: 1, status: "overdue", daysOverdue: 1 }), loan({ id: 2, status: "returned", returnedOn: "2026-12-10", returnedLateDays: 0 })]);
  assert(h.includes("My Borrowings") && h.includes("استعاراتي") && h.includes("Borrowing history (1)"), "sections");
  assert(h.indexOf('data-lln-card="1"') < h.indexOf("Borrowing history"), "open loan should come first");
  const e = X.mineHtml([]);
  assert(e.includes("You have no borrowed books right now") && e.includes("لا توجد لديك كتب مستعارة"), "empty");
});

console.log("\nOverdue alert in the Library\n");
test("No alert when nothing is overdue or due soon", () => {
  assert(X.alertHtml([loan({ status: "on_loan", daysLeft: 9 }), loan({ status: "returned", returnedOn: "2026-12-10" })]) === "", "alert shown");
});
test("Overdue: red alert (role=alert) naming each late book, in English and Arabic", () => {
  const h = X.alertHtml([loan({ id: 1, title: "A", status: "overdue", daysOverdue: 2 }), loan({ id: 2, title: "B", status: "overdue", daysOverdue: 5, dueOn: "2026-12-10" })]);
  assert(/lln-alert overdue/.test(h) && /role="alert"/.test(h), "not an alert");
  assert(h.includes("You have 2 books past the return date") && h.includes("كتابان"), h);
  assert(h.includes("<strong>A</strong>") && h.includes("<strong>B</strong>") && h.includes("5 days overdue") && h.includes("10 Dec 2026"), h);
});
test("Overdue alert wins over due-soon; due-soon alone shows the amber reminder", () => {
  const both = X.alertHtml([loan({ status: "overdue", daysOverdue: 1 }), loan({ id: 9, status: "due_soon", daysLeft: 1 })]);
  assert(/lln-alert overdue/.test(both) && !/lln-alert due_soon/.test(both), "overdue first");
  const soon = X.alertHtml([loan({ status: "due_soon", daysLeft: 1 })]);
  assert(/lln-alert due_soon/.test(soon) && soon.includes("Due tomorrow") && soon.includes("اقترب موعد إرجاع"), soon);
});
test("Staff alert counts overdue borrowings and offers to show them", () => {
  assert(X.staffAlertHtml(0) === "", "shown with 0");
  const h = X.staffAlertHtml(3);
  assert(h.includes("3 books are past the return date") && h.includes("3 كتب") && h.includes("data-lln-show-overdue"), h);
  assert(X.staffAlertHtml(1).includes("1 book is past the return date"), "singular");
});

console.log("\nStaff Borrowings table\n");
test("Open loan row: borrower, group, book, dates, who recorded it (on hover), and the three actions for that loan", () => {
  const h = X.staffRowHtml(loan({ id: 42, status: "overdue", daysOverdue: 2 }));
  for (const s of ["Hassan", "Trainee · Group A", "Book", "1 Dec 2026", "14 days · recorded by ToT A", "15 Dec 2026", "2 days overdue", "Overdue"]) assert(h.includes(s), `missing ${s}`);
  for (const a of ["return", "extend", "remove"]) assert(h.includes(`data-lln-act="${a}" data-id="42"`), `missing ${a}`);
  assert(/<tr data-lln-row="42" class="overdue">/.test(h), "row not marked overdue");
});
test("Returned row: no actions, shows who took it back", () => {
  const h = X.staffRowHtml(loan({ id: 5, status: "returned", returnedOn: "2026-12-14", returnedByName: "Admin", returnedLateDays: 0 }));
  assert(!h.includes("data-lln-act") && h.includes("by Admin") && h.includes("14 Dec 2026"), h);
});
test("Staff row escapes borrower name, note and group", () => {
  const evil = "<b onmouseover=x>";
  const h = X.staffRowHtml(loan({ status: "on_loan", daysLeft: 3, borrowerName: evil, groupName: evil, note: evil, issuedByName: evil }));
  assert(!h.includes("<b onmouseover"), h);
});

console.log("\nThe staff list with many borrowings\n");
// 20 trainees reading one book, plus 20 different books each with one reader.
const many = [];
for (let i = 1; i <= 20; i++) {
  many.push(loan({ id: 100 + i, bookId: 50, title: "Group Read", borrowerId: 200 + i, borrowerName: `Reader ${i}`, status: i <= 2 ? "overdue" : "on_loan", daysOverdue: 3, daysLeft: 5, dueOn: i <= 2 ? "2026-12-10" : "2026-12-20" }));
  many.push(loan({ id: 300 + i, bookId: 400 + i, title: `Solo ${String(i).padStart(2, "0")}`, borrowerId: 500 + i, borrowerName: `Solo Reader ${i}`, status: "on_loan", daysLeft: 9, dueOn: "2026-12-24" }));
}
test("By book: 20 people with the same book make ONE group, not 20 rows", () => {
  const g = X.groupLoans(many, "book");
  assert(g.length === 21, `groups ${g.length}`);
  const gr = g.find((x) => x.key === "b50");
  assert(gr && gr.loans.length === 20 && gr.overdue === 2 && gr.open === 20 && gr.nextDue === "2026-12-10", JSON.stringify(gr && { n: gr.loans.length, o: gr.overdue, d: gr.nextDue }));
  assert(g[0].key === "b50", "group with late books comes first");
});
test("By person: one group per person, with how many books each has", () => {
  const g = X.groupLoans([loan({ id: 1, bookId: 1 }), loan({ id: 2, bookId: 2, status: "due_soon" }), loan({ id: 3, borrowerId: 9, borrowerName: "Other" })], "person");
  const p = g.find((x) => x.key === "p1");
  assert(g.length === 2 && p.loans.length === 2 && p.dueSoon === 1 && p.sub === "Trainee · Group A", JSON.stringify(g.map((x) => [x.key, x.loans.length])));
});
test("A typed-in book groups by its title and author (any letter case), apart from Library books", () => {
  const g = X.groupLoans([
    loan({ id: 1, bookId: null, bookAvailable: false, title: "Hand Book", author: "X" }),
    loan({ id: 2, bookId: null, bookAvailable: false, title: "hand book", author: "x", borrowerId: 2 }),
    loan({ id: 3, bookId: null, bookAvailable: false, title: "Hand Book", author: "Y", borrowerId: 3 }),
  ], "book");
  assert(g.length === 2 && g.some((x) => x.loans.length === 2) && g[0].sub.includes("not in the Library"), JSON.stringify(g.map((x) => [x.key, x.loans.length])));
});
test("Pages of 15: page 2 of 21 groups shows 16-21; out-of-range pages are clamped", () => {
  const groups = X.groupLoans(many, "book");
  const p = X.paginate(groups, 2, X.PAGE_SIZE);
  assert(p.page === 2 && p.pages === 2 && p.from === 16 && p.to === 21 && p.items.length === 6, JSON.stringify({ ...p, items: p.items.length }));
  assert(X.paginate(groups, 9, 15).page === 2 && X.paginate(groups, 0, 15).page === 1 && X.paginate([], 1, 15).from === 0, "clamp");
});
test("The body shows one page of groups with a pager; the 20 readers are inside one group", () => {
  const out = X.staffBodyHtml(many, { view: "book", page: 1, status: "active", q: "", openKeys: new Set(), truncated: false });
  const groups = (out.html.match(/data-lln-group=/g) || []).length;
  assert(groups === 15 && out.html.includes("1–15 of 21 books") && out.html.includes('data-lln-page="2"'), `groups ${groups}`);
  assert(/data-lln-group="b50"(?![^>]*open)/.test(out.html), "groups start closed");
  assert(out.html.includes("20 people") && out.html.includes("2 overdue"), "group summary");
});
test("List view pages the loans themselves (40 loans -> 15 per page)", () => {
  const out = X.staffBodyHtml(many, { view: "list", page: 3, status: "active", q: "", openKeys: new Set(), truncated: false });
  const rows = (out.html.match(/data-lln-row=/g) || []).length;
  assert(rows === 10 && out.page === 3 && out.html.includes("31–40 of 40 borrowings"), `rows ${rows}`);
});
test("A search or the Overdue filter opens every group on the page; open groups stay open", () => {
  const s = X.staffBodyHtml(many, { view: "book", page: 1, status: "active", q: "read", openKeys: new Set(), truncated: false });
  assert((s.html.match(/data-lln-group="[^"]+" open/g) || []).length === 15, "search");
  const o = X.staffBodyHtml(many, { view: "book", page: 1, status: "overdue", q: "", openKeys: new Set(), truncated: false });
  assert((o.html.match(/data-lln-group="[^"]+" open/g) || []).length === 15, "overdue");
  const k = X.staffBodyHtml(many, { view: "book", page: 1, status: "active", q: "", openKeys: new Set(["b50"]), truncated: false });
  assert((k.html.match(/data-lln-group="[^"]+" open/g) || []).length === 1, "kept");
});
test("Inside a book's group each line names the person (not the book again); inside a person's group, the book", () => {
  const b = X.groupHtml(X.groupLoans(many, "book")[0], "book", true);
  assert(b.includes("<th>Borrower</th>") && !b.includes("<th>Book</th>") && b.includes("Reader 1"), "book group");
  const p = X.groupHtml(X.groupLoans(many, "person")[0], "person", true);
  assert(p.includes("<th>Book</th>") && !p.includes("<th>Borrower</th>"), "person group");
});
test("The numbers on top: counts per filter, All = on loan + returned, the pressed one marked, overdue in red", () => {
  const h = X.statsHtml({ active: 12, dueSoon: 3, overdue: 2, returned: 40 }, "overdue");
  for (const n of ["12", "3", "2", "40", "52"]) assert(h.includes(`<span class="lln-stat-n">${n}</span>`), n);
  assert(/class="lln-stat danger" data-lln-filter="overdue" aria-pressed="true"/.test(h) && /class="lln-stat warn" data-lln-filter="due_soon"/.test(h), h);
  assert(!/lln-stat danger/.test(X.statsHtml({ active: 1, dueSoon: 0, overdue: 0, returned: 0 }, "active")), "no red at 0");
  assert(X.filterCount(null, "all") === 0, "null counts");
});
test("Group titles and subtitles are escaped", () => {
  const evil = "<img src=x onerror=1>";
  const h = X.groupHtml(X.groupLoans([loan({ title: evil, author: evil, borrowerName: evil })], "book")[0], "book", true);
  assert(!h.includes("<img"), h);
});
test("Empty and cut-off lists say so", () => {
  assert(X.staffBodyHtml([], { view: "book", page: 1, status: "due_soon", q: "" }).html.includes("next 2 days"), "empty");
  assert(X.staffBodyHtml([], { view: "list", page: 1, status: "active", q: "zz" }).html.includes("match your search"), "search empty");
  assert(X.staffBodyHtml(many, { view: "list", page: 1, status: "all", q: "", truncated: true }).html.includes("Showing the newest 40"), "truncated");
});

console.log("\nRecording for several people\n");
const PEOPLE = [
  { id: 1, name: "Rana Haddad", roleLabel: "Trainee", groupName: "Group A" },
  { id: 2, name: "Ali Saad", roleLabel: "Trainee", groupName: "Group B" },
  { id: 3, name: "Hasan Kassem", roleLabel: "Trainee", groupName: "group a" },
  { id: 4, name: "Lina Farah", roleLabel: "ToT", groupName: null },
];
test("Group filter lists each group once, sorted, with No group last", () => {
  const g = X.groupChoices(PEOPLE);
  assert(JSON.stringify(g.map((x) => x.label)) === JSON.stringify(["Group A", "Group B", "No group"]), JSON.stringify(g));
  assert(g[g.length - 1].value === X.NO_GROUP, "No group last");
});
test("Group filter keeps a whole group (any letter case)", () => {
  const ids = X.filterPeople(PEOPLE, "", "Group A").map((p) => p.id);
  assert(JSON.stringify(ids) === "[1,3]", JSON.stringify(ids));
});
test("No group keeps only people without a group", () => {
  assert(JSON.stringify(X.filterPeople(PEOPLE, "", X.NO_GROUP).map((p) => p.id)) === "[4]", "no group");
});
test("Search matches name or group, and combines with the group filter", () => {
  assert(JSON.stringify(X.filterPeople(PEOPLE, "group b", "").map((p) => p.id)) === "[2]", "by group");
  assert(JSON.stringify(X.filterPeople(PEOPLE, "hasan", "Group A").map((p) => p.id)) === "[3]", "both");
  assert(X.filterPeople(PEOPLE, "hasan", "Group B").length === 0, "none");
  assert(X.filterPeople(PEOPLE, "", "").length === 4, "all");
});
test("Person row is a checkbox and escapes the name and group", () => {
  const evil = "<img src=x onerror=1>";
  const h = X.personRowHtml({ id: 9, name: evil, roleLabel: "Trainee", groupName: evil }, true);
  assert(!h.includes("<img") && /type="checkbox" value="9" data-lln-person checked/.test(h), h);
  assert(!/checked/.test(X.personRowHtml(PEOPLE[0], false)), "unchecked");
});
test("Recorded message: one person, many people, and the skipped ones", () => {
  const one = X.recordedMessage([{ borrowerName: "Rana", dueOn: "2026-12-31" }], [], "Book");
  assert(one === "Recorded: Rana borrowed “Book” until 31 Dec 2026.", one);
  const many = X.recordedMessage([{ borrowerName: "a", dueOn: "2026-12-31" }, { borrowerName: "b", dueOn: "2026-12-31" }], [{ name: "Ali" }], "Book");
  assert(many.includes("2 people borrowed") && many.includes("Skipped (already on loan): Ali."), many);
  const lots = X.recordedMessage([{ borrowerName: "a", dueOn: "2026-12-31" }], [1, 2, 3, 4, 5, 6, 7].map((n) => ({ name: "P" + n })), "Book");
  assert(lots.includes("Skipped 7 (already on loan): P1, P2, P3, P4, P5, …."), lots);
});

console.log("\nThe four dashboards\n");
const pages = Object.fromEntries(PAGES.map((p) => [p, fs.readFileSync(path.join(PUB, p), "utf8")]));
for (const p of PAGES) {
  const html = pages[p];
  test(`${p}: has the Borrowings slot right after the download-requests panel`, () => {
    assert(/<div id="libraryAccessPanel"><\/div>\s*<div id="libraryLoansPanel"><\/div>/.test(html), "slot missing or moved");
  });
  test(`${p}: loads library-loans.js after library-access.js`, () => {
    const a = html.indexOf('src="scripts/library-access.js');
    const b = html.indexOf('src="scripts/library-loans.js?v=');
    assert(a > -1 && b > a, `${a} ${b}`);
  });
  test(`${p}: loadLibrary() refreshes the borrowings after the books`, () => {
    const m = /async function loadLibrary\(\) \{([\s\S]*?)\n\}/.exec(html);
    assert(m && /LibraryAccess\.onLibraryLoaded\(data\);\s*LibraryLoans\.onLibraryLoaded\(\);/.test(m[1]), m && m[1]);
  });
  if (p !== "AdminDashboard.html") {
    test(`${p}: a borrowing notification opens the Library`, () => {
      const m = /async function handleNotifClick\([^)]*\) \{([\s\S]*?)\n        \}/.exec(html);
      assert(m && /LibraryLoans\.handleNotification\(relatedEntityType, relatedEntityId\)/.test(m[1]), "not hooked");
    });
  }
}
test("All four pages load the same version of library-loans.js", () => {
  const v = PAGES.map((p) => /scripts\/library-loans\.js\?v=([\w.-]+)/.exec(pages[p])[1]);
  assert(new Set(v).size === 1, JSON.stringify(v));
});

const failed = results.filter((r) => !r.ok);
console.log("\n" + "=".repeat(60));
console.log(`${results.length - failed.length}/${results.length} passed`);
console.log("=".repeat(60));
process.exit(failed.length ? 1 : 0);
