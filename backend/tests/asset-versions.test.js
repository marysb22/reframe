// Script and style versions (2026-12-17).
// The pages are checked with the server on every load, but the site's .js
// and .css files are cached by the browser for a day (src/server.js). So when
// a shared file changes, every page that loads it must change its ?v=,
// otherwise a returning browser runs the NEW page with the OLD script. That
// is how "Add Session" stopped opening after the "together / separately"
// change: the dashboards called TrainerRows.dayHours, which the cached
// guest-providers.js did not have yet.
//
// This test keeps a fingerprint of each referenced file at its version in
// tests/asset-versions.json and fails when a file's content changed while
// its ?v= stayed the same. After bumping a ?v=, record the new fingerprint:
//   node tests/asset-versions.test.js --update
// It also checks that every TrainerRows / GuestProviders call the pages make
// exists in scripts/guest-providers.js.
//
// Run: node tests/asset-versions.test.js (no server or database needed)

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PUBLIC = path.join(__dirname, "..", "public");
const MANIFEST = path.join(__dirname, "asset-versions.json");
const update = process.argv.includes("--update");

const results = [];
const check = (name, ok, detail) => results.push({ name, ok: !!ok, detail });

const pages = fs.readdirSync(PUBLIC).filter((f) => f.endsWith(".html"));
const refs = new Map(); // "scripts/x.js@v" -> Set(pages)
for (const page of pages) {
  const html = fs.readFileSync(path.join(PUBLIC, page), "utf8");
  const re = /(?:src|href)="((?:scripts|styles)\/[\w.\-\/]+\.(?:js|css))\?v=([\w.\-]+)"/g;
  let m;
  while ((m = re.exec(html))) {
    const key = `${m[1]}@${m[2]}`;
    if (!refs.has(key)) refs.set(key, new Set());
    refs.get(key).add(page);
  }
}

// One version per file across all pages (a page left on an older ?v= would
// share the old cached copy).
const versionsByFile = new Map();
for (const key of refs.keys()) {
  const [file, v] = key.split("@");
  if (!versionsByFile.has(file)) versionsByFile.set(file, new Set());
  versionsByFile.get(file).add(v);
}
for (const [file, vs] of versionsByFile) {
  check(`${file}: same ?v= on every page`, vs.size === 1, [...vs].join(", "));
}

const sha = (file) => crypto.createHash("sha256").update(fs.readFileSync(path.join(PUBLIC, file))).digest("hex");
const current = {};
for (const key of [...refs.keys()].sort()) {
  const [file] = key.split("@");
  if (!fs.existsSync(path.join(PUBLIC, file))) {
    check(`${key}: file exists`, false, `missing, used by ${[...refs.get(key)].join(", ")}`);
    continue;
  }
  current[key] = sha(file);
}

if (update) {
  const before = fs.existsSync(MANIFEST) ? JSON.parse(fs.readFileSync(MANIFEST, "utf8")) : {};
  for (const [key, hash] of Object.entries(current)) {
    if (before[key] && before[key] !== hash) {
      console.error(`REFUSED: ${key} changed but its ?v= was not bumped. Bump the ?v= on every page that loads it first.`);
      process.exit(1);
    }
  }
  fs.writeFileSync(MANIFEST, JSON.stringify(current, null, 2) + "\n");
  console.log(`asset-versions.json updated (${Object.keys(current).length} files)`);
  process.exit(0);
}

const manifest = JSON.parse(fs.readFileSync(MANIFEST, "utf8"));
for (const [key, hash] of Object.entries(current)) {
  if (!(key in manifest)) {
    check(`${key}: fingerprint recorded`, false, "new file or new ?v= -- run: node tests/asset-versions.test.js --update");
  } else {
    check(`${key}: unchanged at this ?v=`, manifest[key] === hash, `content changed but ?v= is still the same -- bump it on ${[...refs.get(key)].join(", ")}`);
  }
}

// Every TrainerRows.x / GuestProviders.x the pages call exists in the script.
const gp = fs.readFileSync(path.join(PUBLIC, "scripts", "guest-providers.js"), "utf8");
const exported = (name) => {
  const m = gp.match(new RegExp(`window\\.${name}\\s*=\\s*\\{([\\s\\S]*?)\\};`));
  if (!m) return new Set();
  return new Set(m[1].split(",").map((s) => s.trim().split(":")[0].trim()).filter(Boolean));
};
for (const api of ["TrainerRows", "GuestProviders"]) {
  const names = exported(api);
  check(`guest-providers.js exports ${api}`, names.size > 0);
  for (const page of pages) {
    const html = fs.readFileSync(path.join(PUBLIC, page), "utf8");
    const used = new Set([...html.matchAll(new RegExp(`\\b${api}\\.(\\w+)\\(`, "g"))].map((m) => m[1]));
    for (const fn of used) check(`${page}: ${api}.${fn} exists`, names.has(fn));
  }
}

const failed = results.filter((r) => !r.ok);
for (const r of results) if (!r.ok) console.log(`FAIL ${r.name}${r.detail ? " -- " + r.detail : ""}`);
console.log(`${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
