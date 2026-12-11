// Runs every suite listed in package.json's "test" script, one after the
// other, and records the result of EACH file (not just the first failure,
// unlike `npm test`'s && chain).
//
//   node tests/run-all.js [--out report.json] [--only chat]
//
// Requires the dev server on :3000 and the local database. Prints one line
// per suite and a total, and writes a JSON report (per-suite exit code,
// passed/total parsed from the suite's own summary line, failing test
// names, duration). Exit code 1 if any suite failed or printed no summary.
//
// Suites are independent: each creates and removes its own prefixed
// fixtures. Order is the package.json order, so a run is reproducible.

const { spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const files = (pkg.scripts.test.match(/tests\/[A-Za-z0-9._-]+\.test\.js/g) || []);
const args = process.argv.slice(2);
const outIdx = args.indexOf("--out");
const out = outIdx >= 0 ? args[outIdx + 1] : null;
const onlyIdx = args.indexOf("--only");
const only = onlyIdx >= 0 ? args[onlyIdx + 1] : null;

const report = { startedAt: new Date().toISOString(), node: process.version, suites: [] };
let passed = 0;
let total = 0;
let bad = 0;
for (const file of files.filter((f) => !only || f.includes(only))) {
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [file], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 10 * 60 * 1000 });
  const output = `${r.stdout || ""}\n${r.stderr || ""}`;
  // Every suite ends with "N/M passed" (some print "N/M tests passed").
  const m = [...output.matchAll(/(\d+)\/(\d+)\s+(?:tests\s+)?passed/g)].pop();
  const p = m ? Number(m[1]) : 0;
  const n = m ? Number(m[2]) : 0;
  const failedNames = output.split("\n").filter((l) => /^\s*(✗|FAIL\b)/.test(l)).map((l) => l.trim()).slice(0, 20);
  const ok = r.status === 0 && !!m && p === n;
  const entry = { file, exitCode: r.status, passed: p, total: n, ok, seconds: Math.round((Date.now() - t0) / 100) / 10, failed: failedNames };
  if (!m) entry.note = "no summary line found";
  if (r.error) entry.note = String(r.error.message || r.error);
  report.suites.push(entry);
  passed += p;
  total += n;
  if (!ok) bad++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${file.padEnd(52)} ${String(p).padStart(3)}/${String(n).padEnd(3)} ${entry.seconds}s${ok ? "" : "  " + (entry.note || failedNames.join(" | "))}`);
}
report.finishedAt = new Date().toISOString();
report.totals = { suites: report.suites.length, failedSuites: bad, passed, total };
console.log(`\n${report.suites.length - bad}/${report.suites.length} suites passed, ${passed}/${total} tests passed`);
if (out) fs.writeFileSync(out, JSON.stringify(report, null, 2));
process.exit(bad ? 1 : 0);
