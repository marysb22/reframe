// Library "View Details" dialog -- ONE shared implementation for every role.
//
// AdminDashboard (Admin), masterDashborad (Master Trainer), Totdashboard
// (ToT) and PersonalProfile (Trainee) each used to carry their own copy of
// the dialog's markup, CSS and render function -- they had already drifted
// apart (different widths, RTL handled on one page only, a cropped cover on
// all four). The dialog now lives in public/scripts/book-details.js; this
// guard fails if a page grows a private copy again or stops using the
// shared one. Static checks only: no server needed.
//
// Run: node tests/library-book-details-shared.test.js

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

const shared = fs.readFileSync(path.join(PUB, "scripts", "book-details.js"), "utf8");
const pages = Object.fromEntries(PAGES.map((p) => [p, fs.readFileSync(path.join(PUB, p), "utf8")]));

for (const p of PAGES) {
  const html = pages[p];
  test(`${p}: loads the shared dialog before library-access.js`, () => {
    const a = html.indexOf('src="scripts/book-details.js');
    const b = html.indexOf('src="scripts/library-access.js');
    assert(a > -1 && b > -1 && a < b, `book-details.js at ${a}, library-access.js at ${b}`);
  });
  test(`${p}: openBookDetails delegates to BookDetails.open with LibraryAccess actions`, () => {
    const m = /function openBookDetails\(id\) \{([\s\S]*?)\n\}/.exec(html);
    assert(m, "openBookDetails not found");
    assert(/BookDetails\.open\(/.test(m[1]) && /LibraryAccess\.renderDetailsActions/.test(m[1]), m[1]);
    assert(!/innerHTML/.test(m[1]), "builds its own markup again");
  });
  test(`${p}: no private copy of the dialog's CSS or markup`, () => {
    assert(!/\.book-details-(layout|cover|info|meta)\b/.test(html), "old .book-details-* rules are back");
    assert(!/function bookFileInfo\(/.test(html), "old bookFileInfo helper is back");
    const modal = /<div class="modal-overlay" id="bookDetailsModal">[\s\S]*?<div id="bookDetailsBody"><\/div>/.exec(html);
    assert(modal && /class="modal-box wide bd-modal"/.test(modal[0]) && /BookDetails\.close\(\)/.test(modal[0]), "dialog shell differs from the shared one");
  });
}

test("All four dialog shells are identical", () => {
  const shells = PAGES.map((p) => /<div class="modal-overlay" id="bookDetailsModal">[\s\S]*?<\/div>\s*<\/div>/.exec(pages[p])[0].replace(/\s+/g, " "));
  assert(shells.every((s) => s === shells[0]), shells.join("\n"));
});

test("Cover sized from its own image: never cropped, proportions kept, enlargement capped", () => {
  assert(!/object-fit:\s*cover/.test(shared), "object-fit: cover found");
  assert(/const MAX_UPSCALE = 2;/.test(shared), "upscale cap missing");
  assert(/Math\.min\(lim\.w \/ nw, lim\.h \/ nh, MAX_UPSCALE\)/.test(shared), "one scale for both sides (aspect ratio) within limits");
  assert(/grid-template-columns: auto minmax\(0, 1fr\)/.test(shared), "cover column follows the cover");
});

test("Every user-supplied value is escaped and gets dir=auto", () => {
  for (const field of ["b.title", "b.author", "b.category"]) {
    assert(new RegExp(`esc\\(${field.replace(".", "\\.")}\\)`).test(shared), `${field} not escaped`);
  }
  assert(/<h2 class="bd-title" id="bookDetailsTitle" dir="auto">/.test(shared), "title has no dir=auto");
  assert(/<p class="bd-author" dir="auto">/.test(shared) && /<p class="bd-desc is-clamped" dir="auto">/.test(shared), "author/description have no dir=auto");
});

test("Renders safely in isolation: escaped HTML, no empty or 'null' labels, missing cover -> fallback", () => {
  const nodes = {};
  const fakeEl = () => ({
    classList: { add() {}, remove() {}, contains: () => false, toggle: () => true },
    setAttribute() {}, getAttribute: () => null, querySelector: () => null, querySelectorAll: () => [], focus() {}, addEventListener() {},
    innerHTML: "", style: {},
  });
  nodes.bookDetailsModal = fakeEl();
  nodes.bookDetailsBody = fakeEl();
  const box = fakeEl();
  nodes.bookDetailsModal.querySelector = (sel) => (sel === ".modal-box" ? box : null);
  const ctx = {
    window: {},
    document: {
      getElementById: (id) => nodes[id] || null,
      createElement: () => ({}),
      head: { appendChild() {} },
      addEventListener() {},
      querySelectorAll: () => [],
      contains: () => false,
      activeElement: null,
    },
    requestAnimationFrame: () => {},
  };
  vm.createContext(ctx);
  vm.runInContext(shared, ctx);
  const BD = ctx.window.BookDetails;
  BD.open(
    { id: 1, title: '<img src=x onerror="alert(1)">', author: "<script>x</script>", category: null, publisher: "null", country: "", publicationYear: null, description: undefined, originalName: "a.pdf", createdByName: "Admin", createdByRole: "Admin", createdAt: "2026-12-10 10:00:00" },
    { typeLabel: "Book", coverUrl: "" }
  );
  const html = nodes.bookDetailsBody.innerHTML;
  assert(!/<img src=x/.test(html) && !/<script>/.test(html), "unescaped HTML rendered");
  assert(/&lt;img src=x/.test(html), "title missing");
  assert(!/>null<|>undefined<|Publisher|Country|Publication year|About this book/.test(html), "empty/null field rendered");
  assert(/bd-fallback/.test(html), "missing cover did not render the fallback");
  assert(/PDF document/.test(html), "file type label missing");
});

const failed = results.filter((r) => !r.ok);
console.log("\n" + "=".repeat(60));
console.log(`${results.length - failed.length}/${results.length} passed`);
console.log("=".repeat(60));
process.exit(failed.length ? 1 : 0);
