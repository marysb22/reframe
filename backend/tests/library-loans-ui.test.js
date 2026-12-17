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
test("A book removed from the Library says so and isn't clickable", () => {
  const h = X.cardHtml(loan({ status: "on_loan", daysLeft: 3, bookAvailable: false, bookId: null }));
  assert(h.includes("No longer in the Library catalogue") && !h.includes("data-lln-open"), h);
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
test("Open loan row: borrower, group, book, dates, who recorded it, and the three actions for that loan", () => {
  const h = X.staffRowHtml(loan({ id: 42, status: "overdue", daysOverdue: 2 }));
  for (const s of ["Hassan", "Trainee · Group A", "Book", "1 Dec 2026", "14 days · by ToT A", "15 Dec 2026", "2 days overdue", "Overdue"]) assert(h.includes(s), `missing ${s}`);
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
