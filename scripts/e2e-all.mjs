// Every live suite, in one run, with a verdict that cannot quietly omit one.
//
// `e2e:all` used to be a chain of `&&`. That chain named five suites of the
// nine that exist, so e2e:keri, e2e:authority, e2e:routing, e2e:claims and
// e2e:issuer — fifty-seven assertions at the time of writing — were outside
// anyone's test run. Nothing was failing. Nothing was being checked either.
//
// A suite that cannot run because its config is absent exits 2 and is
// reported SKIPPED, and a skip makes this runner exit non-zero. That is the
// point: "I could not check it" must not print like "I checked it and it
// passed". An absent KERIA agent is a gap in the evidence, not a pass.
//
// Serial on purpose. These suites all submit real Preprod transactions
// through one Blockfrost project, and a parallel run exhausts the burst
// allowance (429) and then the daily quota (402), which looks like a test
// failure and is not one.
import { spawn } from "node:child_process";

const SUITES = [
  { name: "e2e", file: "e2e.mjs" },
  { name: "e2e:dispute", file: "e2e-dispute.mjs" },
  { name: "e2e:timeout", file: "e2e-timeout.mjs" },
  { name: "e2e:identity", file: "identity-anchor.mjs" },
  { name: "e2e:attestations", file: "e2e-attestations.mjs" },
  { name: "e2e:routing", file: "e2e-routing.mjs", needs: "a dev server (APP_URL)" },
  { name: "e2e:claims", file: "e2e-claims.mjs", needs: "a dev server (APP_URL)" },
  { name: "e2e:issuer", file: "e2e-issuer.mjs", needs: "a dev server (APP_URL)" },
  { name: "e2e:keri", file: "e2e-keri.mjs", needs: "KERIA_URL, KERIA_BOOT_URL, KERIA_BRAN" },
  { name: "e2e:authority", file: "e2e-authority.mjs", needs: "KERIA_URL, KERIA_BOOT_URL, KERIA_BRAN" },
];

// Each suite prints its own tally. Sum what they print rather than inventing
// a number here, and say "—" for a suite that prints none.
//
// Two formats, and neither is this runner's to dictate: most suites print
// `=== N passed, M failed ===`, while identity-anchor.mjs prints
// `N passed, M failed, 3 unverifiable offline` with no rule. Match the
// common part, carry the remainder through verbatim, and take the LAST
// match so a suite that reports per-section cannot be read short.
const TALLY = /(\d+) passed,\s*(\d+) failed([^\n=]*)/g;

const tallyOf = (out) => {
  const all = [...out.matchAll(TALLY)];
  if (!all.length) return { passed: null, failed: null, note: "" };
  const m = all[all.length - 1];
  return { passed: Number(m[1]), failed: Number(m[2]), note: m[3].replace(/^[,\s]+/, "").trim() };
};

const run = (file) =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, [file], {
      cwd: new URL(".", import.meta.url).pathname,
      stdio: ["ignore", "pipe", "inherit"],
      env: process.env,
    });
    let out = "";
    child.stdout.on("data", (b) => {
      out += b;
      process.stdout.write(b);
    });
    child.on("close", (code) => resolve({ code, out }));
  });

const results = [];

for (const suite of SUITES) {
  console.log(`\n\u001b[1m##### ${suite.name}\u001b[0m\n`);
  const { code, out } = await run(suite.file);
  results.push({
    ...suite,
    status: code === 0 ? "PASS" : code === 2 ? "SKIP" : "FAIL",
    ...tallyOf(out),
  });
}

const colour = { PASS: "\u001b[32m", FAIL: "\u001b[31m", SKIP: "\u001b[33m" };
let passed = 0;
let failed = 0;

console.log(`\n\u001b[1m===== every live suite =====\u001b[0m\n`);
for (const r of results) {
  if (r.passed !== null) passed += r.passed;
  if (r.failed !== null) failed += r.failed;
  const tally =
    r.passed === null
      ? "—"
      : `${r.passed} passed, ${r.failed} failed${r.note ? `, ${r.note}` : ""}`;
  console.log(
    `  ${colour[r.status]}${r.status}\u001b[0m  ${r.name.padEnd(18)}${tally}` +
      (r.status === "SKIP" ? `  (needs ${r.needs})` : ""),
  );
}

const skipped = results.filter((r) => r.status === "SKIP");
const broke = results.filter((r) => r.status === "FAIL");

console.log(`\n  ${passed} assertions passed, ${failed} failed`);
if (skipped.length)
  console.log(
    `  ${skipped.length} suite(s) could not run. Their assertions are not\n` +
      `  evidence of anything until they do.`,
  );
console.log("");

process.exit(broke.length || skipped.length ? 1 : 0);
