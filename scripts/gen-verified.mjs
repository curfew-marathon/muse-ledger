// Writes VERIFIED.md from checks it actually runs. Nothing in the output is typed by hand except the
// "not verified" list at the end. Usage:
//   node scripts/gen-verified.mjs [--node <label>=<path-to-node> ...]
// With no --node it uses the node running this script. Each given node runs the full gate
// (build, tests, smoke:pack, lint) with that node first on PATH.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { bySuite, passedLine } from "./lib/test-summaries.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const nodes = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--node") {
    const [label, path] = args[++i].split("=");
    nodes.push({ label, bin: path });
  }
}
if (nodes.length === 0) nodes.push({ label: "current", bin: process.execPath });

const sh = (cmd, cmdArgs, opts = {}) => spawnSync(cmd, cmdArgs, { encoding: "utf8", cwd: root, maxBuffer: 64 * 1024 * 1024, ...opts });
const withNode = (bin) => ({ ...process.env, PATH: `${dirname(bin)}:${process.env.PATH}`, REQUIRE_BROWSER: "1" });
const KEY_TESTS = [
  "browser-side verification matches the CLI byte for byte",
  "a bundle sealed in the browser with Web Crypto passes the CLI's offline check",
  "the page cannot talk to the network",
  "untrusted log content is rendered as text",
  "1-click violation sample",
  "works when hosted under a sub-path",
];

// ---------------------------------------------------------------- per-node gate
const runs = [];
for (const n of nodes) {
  const env = withNode(n.bin);
  const version = sh(n.bin, ["-v"]).stdout.trim();
  console.log(`== ${n.label} (${version})`);
  const r = { label: n.label, version };
  const t = () => Date.now();
  let s = t();
  const build = sh("npm", ["run", "build"], { env });
  r.build = { ok: build.status === 0, seconds: Math.round((t() - s) / 1000) };
  s = t();
  const test = sh("npm", ["test"], { env });
  r.testOk = test.status === 0;
  r.seconds = Math.round((t() - s) / 1000);
  r.suites = bySuite(test.stdout);
  r.docs = /docs check passed/.test(test.stdout);
  r.keyTests = KEY_TESTS.map((name) => ({ name, passed: passedLine(test.stdout, name) }));
  r.timing = test.stdout.match(/# sample flow: click to rendered timeline in (\d+) ms/)?.[1];
  const smoke = sh("npm", ["run", "smoke:pack"], { env });
  r.smoke = { ok: smoke.status === 0, pass: (smoke.stdout.match(/^PASS /gm) ?? []).length, fail: (smoke.stdout.match(/^FAIL /gm) ?? []).length, mode0755: /PASS  dist\/cli\.js is mode 0755 inside the tarball/.test(smoke.stdout) };
  const lint = sh("npm", ["run", "lint:emdash"], { env });
  r.lint = { ok: lint.status === 0 && /no em dashes found/.test(lint.stdout) };
  runs.push(r);
  console.log(JSON.stringify({ build: r.build.ok, test: r.testOk, suites: r.suites, smoke: r.smoke.ok, lint: r.lint.ok }));
}

// ---------------------------------------------------------------- once-only checks (current checkout)
const tmp = mkdtempSync(join(tmpdir(), "muse-ledger-verified-"));
function tarEntries(tgz) {
  const buf = gunzipSync(readFileSync(tgz));
  const out = [];
  for (let off = 0; off + 512 <= buf.length; ) {
    const name = buf.toString("utf8", off, off + 100).replace(/\0.*$/s, "");
    if (!name) break;
    const size = parseInt(buf.toString("utf8", off + 124, off + 136).replace(/\0.*$/s, "").trim() || "0", 8);
    const type = String.fromCharCode(buf[off + 156] || 48);
    if (type === "0") out.push({ name, mode: parseInt(buf.toString("utf8", off + 100, off + 108).replace(/\0.*$/s, "").trim(), 8) & 0o777, size, text: buf.toString("utf8", off + 512, off + 512 + size) });
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}
const packs = {};
for (const [label, dir] of [["@muse-ledger/core", "packages/core"], ["muse-ledger", "packages/cli"]]) {
  const dry = JSON.parse(sh("npm", ["pack", "--dry-run", "--json"], { cwd: join(root, dir) }).stdout)[0];
  const real = sh("npm", ["pack", "--pack-destination", tmp, "--silent"], { cwd: join(root, dir) }).stdout.trim().split("\n").pop();
  const files = tarEntries(join(tmp, real));
  const names = files.map((f) => f.name.replace(/^package\//, ""));
  const stray = names.filter((n) => /(^|\/)(test|tests|dist-test|src)\//.test(n) && !/^dist\/src\//.test(n) || /\.(map|tsbuildinfo|key|pem|env|tgz)$/.test(n) || /(^|\/)\.(env|git|npmrc)/.test(n) || /node_modules/.test(n));
  const secrets = files.filter((f) => /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(f.text) || /"privateKey"\s*:\s*"[0-9a-f]{64}"/.test(f.text)).map((f) => f.name);
  packs[label] = {
    tarball: real,
    count: dry.files.length,
    sameAsReal: dry.files.length === files.length,
    unpackedKB: Math.round(dry.unpackedSize / 1024),
    names,
    stray,
    secrets,
    cliMode: files.find((f) => f.name === "package/dist/cli.js")?.mode,
    hasReadmeLicense: ["README.md", "LICENSE", "package.json"].every((n) => names.includes(n)),
  };
}
const grepFiles = (dir, re, skip = () => false) => {
  const hits = [];
  const walk = (d) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith(".js") && !skip(p) && re.test(readFileSync(p, "utf8"))) hits.push(p.replace(root + "/", ""));
    }
  };
  walk(dir);
  return hits;
};
const guards = {
  coreNodeImports: grepFiles(join(root, "packages/core/dist/src"), /from\s+["']node:/, (p) => p.endsWith("/node.js")),
  webBundleNode: grepFiles(join(root, "apps/web/dist/assets"), /require\(["']node:|from"node:|from ?["']crypto["']|@muse-code\/sdk|\bBuffer\.from\b/),
  webSrcNodeEntry: sh("git", ["grep", "-l", "-E", "@muse-ledger/core/node|@muse-code/sdk", "--", "apps/web/src", "apps/web/vite.config.ts", "apps/web/package.json"]).stdout.trim().split("\n").filter(Boolean),
  cliRuntimeDeps: Object.keys(JSON.parse(readFileSync(join(root, "packages/cli/package.json"), "utf8")).dependencies),
  coreRuntimeDeps: Object.keys(JSON.parse(readFileSync(join(root, "packages/core/package.json"), "utf8")).dependencies ?? {}),
  sdkPeerOptional: JSON.parse(readFileSync(join(root, "packages/cli/package.json"), "utf8")).peerDependenciesMeta?.["@muse-code/sdk"]?.optional === true,
};
const emdash = {
  gitGrep: sh("git", ["grep", "-nP", "\\x{2014}"]).stdout.trim().split("\n").filter(Boolean).length,
  untracked: sh("git", ["ls-files", "--others", "--exclude-standard"]).stdout.trim().split("\n").filter(Boolean),
};
const chromeBin = ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome"].find(existsSync);
const chromeVersion = chromeBin ? sh(chromeBin, ["--version"]).stdout.trim() : "not found";
const head = sh("git", ["rev-parse", "--short", "HEAD"]).stdout.trim();
const dirty = sh("git", ["status", "--porcelain"]).stdout.trim().split("\n").filter(Boolean);
rmSync(tmp, { recursive: true, force: true });

// ---------------------------------------------------------------- write VERIFIED.md
const ok = (b) => (b ? "pass" : "FAIL");
const sumCell = (x) => (x.error ? x.error : `${x.pass}/${x.tests}${x.skipped ? `, ${x.skipped} skipped` : ""}${x.fail ? `, ${x.fail} FAILED` : ""}`);
const L = [];
L.push("# VERIFIED");
L.push("");
L.push("What has actually been run against this checkout, and what has not. Generated by `scripts/gen-verified.mjs`; every");
L.push("number below comes from a command it ran, not from memory. Re-generate with:");
L.push("");
L.push("```sh");
L.push("node scripts/gen-verified.mjs --node 22=/path/to/node22 --node 24=/path/to/node24 --node 26=$(command -v node)");
L.push("```");
L.push("");
L.push("## Environment");
L.push("");
L.push(`- Generated: ${new Date().toISOString()}`);
L.push(`- Commit: \`${head}\`${dirty.length ? ` plus ${dirty.length} uncommitted file(s) at generation time` : " (clean working tree)"}`);
L.push(`- Platform: ${process.platform} ${process.arch}`);
L.push(`- Browser for the web smoke test: ${chromeVersion}`);
L.push("");
L.push("## Gate results by Node version");
L.push("");
L.push("Each Node ran `npm run build`, `npm test` (core, cli and web suites plus the docs check), `npm run smoke:pack` and");
L.push("`npm run lint:emdash`, with that Node first on `PATH`. Counts are passed/total.");
L.push("");
L.push("| Node | build | core tests | cli tests | web tests (incl. browser) | repo script tests | docs check | smoke:pack | em-dash lint |");
L.push("|---|---|---|---|---|---|---|---|---|");
for (const r of runs) {
  L.push(`| ${r.version} | ${ok(r.build.ok)} | ${sumCell(r.suites.core ?? r.suites)} | ${sumCell(r.suites.cli ?? r.suites)} | ${sumCell(r.suites.web ?? r.suites)} | ${sumCell(r.suites.scripts ?? r.suites)} | ${ok(r.docs)} | ${ok(r.smoke.ok)} (${r.smoke.pass} checks) | ${ok(r.lint.ok)} |`);
}
L.push("");
L.push(`The web suite includes a real-browser test that runs with \`REQUIRE_BROWSER=1\`, so a missing browser fails the run instead of skipping it. Sample flow, click to rendered timeline: ${runs.map((r) => `${r.timing ?? "n/a"} ms on Node ${r.version.replace("v", "").split(".")[0]}`).join(", ")} (limit 5000 ms).`);
L.push("");
L.push("## Isomorphic and zero-dependency guards");
L.push("");
L.push(`- \`@muse-ledger/core\` compiled files other than \`node.js\` importing a \`node:*\` module: **${guards.coreNodeImports.length}** ${guards.coreNodeImports.length ? guards.coreNodeImports.join(", ") : ""}`);
L.push(`- \`@muse-ledger/core\` runtime dependencies: **${guards.coreRuntimeDeps.length}**. \`muse-ledger\` runtime dependencies: ${guards.cliRuntimeDeps.map((d) => `\`${d}\``).join(", ")} only.`);
L.push(`- \`@muse-code/sdk\` is an optional peer of \`muse-ledger\`: ${guards.sdkPeerOptional ? "yes" : "NO"}. It is loaded only by \`record\`; \`smoke:pack\` checks a plain install does not contain it and that \`record\` exits 2 with install guidance without it.`);
L.push(`- \`apps/web\` source importing \`@muse-ledger/core/node\` or the SDK: **${guards.webSrcNodeEntry.length}**`);
L.push(`- Production web bundle (\`apps/web/dist/assets\`) containing Node built-in imports, the SDK or \`Buffer.from\`: **${guards.webBundleNode.length}**`);
L.push("");
L.push("## Client and CLI parity, zero egress");
L.push("");
L.push("These tests ran inside `npm test` and passed on every Node above:");
L.push("");
for (const k of runs[0]?.keyTests ?? []) L.push(`- ${k.name}: ${runs.every((r) => r.keyTests.find((x) => x.name === k.name)?.passed) ? "pass" : "NOT confirmed on every Node"}`);
L.push("");
L.push("In plain terms: the report the viewer downloads is byte-identical to `muse-ledger verify --json` for both fixtures; a");
L.push("proof bundle sealed in the browser with Web Crypto passes `muse-ledger check-bundle`; and a recording HTTP server");
L.push("received nothing from the page while it tried `fetch`, XHR, a beacon, an image and a prefetch (a control page without");
L.push("the Content-Security-Policy did reach the server).");
L.push("");
L.push("## Tarball hygiene");
L.push("");
L.push("`npm pack --dry-run --json` in each package, cross-checked against the real tarball, which was also scanned for private-key material.");
L.push("");
for (const [name, p] of Object.entries(packs)) {
  L.push(`### ${name}`);
  L.push("");
  L.push(`- ${p.count} files, ${p.unpackedKB} KB unpacked. Dry run and real tarball list the same number of files: ${p.sameAsReal ? "yes" : "NO"}.`);
  L.push(`- README, LICENSE and package.json present: ${p.hasReadmeLicense ? "yes" : "NO"}.`);
  L.push(`- Stray files (tests, sources, source maps, keys, env files, node_modules): **${p.stray.length}** ${p.stray.join(", ")}`);
  L.push(`- Files containing private-key material: **${p.secrets.length}** ${p.secrets.join(", ")}`);
  if (p.cliMode !== undefined) L.push(`- \`dist/cli.js\` mode inside the tarball: \`${p.cliMode.toString(8)}\`.`);
  L.push("");
  L.push("```text");
  L.push(...p.names);
  L.push("```");
  L.push("");
}
L.push("## Em dashes");
L.push("");
L.push(`- \`git grep -nP "\\x{2014}"\` matches in tracked files: **${emdash.gitGrep}**`);
L.push(`- \`npm run lint:emdash\` (also covers untracked files): ${runs.every((r) => r.lint.ok) ? "0 matches on every Node" : "FAILED on at least one Node"}`);
L.push("");
L.push("## Not verified");
L.push("");
L.push("- CI status on GitHub is not recorded here (this report is generated locally); see the Actions tab. The CI matrix is Node 22 and 24. Node 26 was run locally only.");
L.push("- The registry install of 0.1.0 was checked once, by hand, right after publishing (`npm run smoke:registry` and `npx muse-ledger@0.1.0 --version`; all checks passed). This report does not re-run it, so it says nothing about later versions. The install path it does test is the packed tarballs in a clean directory.");
L.push("- This report does not check the live site. `.github/workflows/pages.yml` publishes the viewer to GitHub Pages on pushes to `main`. Locally the viewer is tested from a static server, at the root and under a `/muse-ledger/` sub-path, in Chrome only (no Safari or Firefox).");
L.push("- `muse-ledger record` has never run against a real Muse Code host or the real `@muse-code/sdk`. It is tested against a scripted mock of the MSP session, and the recorder's types were checked against the published SDK 1.4.25 declarations.");
L.push("- The on-disk log format the adapter reads is assumed, not documented by the SDK, and the sample logs are synthetic. See `docs/RFC_MUSE_EXPORT.md`.");
L.push("- The sample bundles in the viewer are signed with a published demo key, so their signature proves the check works, not who signed.");
L.push("- Windows was not tested (file-mode checks are skipped there).");
L.push("");
// A report is only worth writing when everything it reports passed. A failed run must not overwrite VERIFIED.md.
const failed = runs.some((r) => !r.build.ok || !r.testOk || !r.smoke.ok || !r.lint.ok || r.suites.error) || Object.values(packs).some((p) => p.stray.length || p.secrets.length) || guards.coreNodeImports.length || guards.webBundleNode.length;
if (failed) {
  console.error("A gate failed or could not be read, so VERIFIED.md was NOT written. Run summary:");
  console.error(JSON.stringify(runs.map((r) => ({ node: r.version, build: r.build.ok, test: r.testOk, suites: r.suites, smoke: r.smoke.ok, lint: r.lint.ok })), null, 1));
  process.exit(1);
}
writeFileSync(join(root, "VERIFIED.md"), L.join("\n"));
console.log("wrote VERIFIED.md");
process.exit(0);
