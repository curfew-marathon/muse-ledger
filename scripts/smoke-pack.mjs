// Packed tarball smoke test. Packs core and cli, inspects the tarball, installs
// both into a fresh /tmp directory with no registry access, runs the installed
// binary against the fixtures, then deletes the temp directory.
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { runInstalledChecks } from "./lib/installed-checks.mjs";
import { repoRootFromScriptUrl } from "./lib/registry-smoke-helpers.mjs";
import { tarFiles } from "./lib/tar.mjs";

const root = repoRootFromScriptUrl(import.meta.url);
const tmp = mkdtempSync("/tmp/muse-ledger-smoke-");
let failures = 0;

function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : "\n      " + detail}`);
  if (!ok) failures++;
}
function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", ...opts });
  if (r.error) throw r.error;
  return r;
}

/** Regular files in a tarball, with the leading "package/" kept so the checks below read as before. */
const tarEntries = (tgz) => tarFiles(tgz).map((e) => ({ name: `package/${e.name}`, mode: e.mode }));

try {
  console.log(`temp dir: ${tmp}`);
  const packs = join(tmp, "packs");
  mkdirSync(packs);
  for (const ws of ["packages/core", "packages/cli"]) {
    const r = sh("npm", ["pack", "--pack-destination", packs, "--silent"], { cwd: join(root, ws) });
    if (r.status !== 0) throw new Error(`npm pack failed in ${ws}: ${r.stderr}`);
  }
  const tgzs = readdirSync(packs).filter((f) => f.endsWith(".tgz"));
  const cliTgz = join(packs, tgzs.find((f) => f.startsWith("muse-ledger-0")));
  const coreTgz = join(packs, tgzs.find((f) => f.startsWith("muse-ledger-core-")));

  const entries = tarEntries(cliTgz);
  const bin = entries.find((e) => e.name === "package/dist/cli.js");
  check("cli tarball contains package/dist/cli.js", !!bin);
  check("dist/cli.js is mode 0755 inside the tarball", bin?.mode === 0o755, `mode ${bin?.mode?.toString(8)}`);
  check("cli tarball ships README.md and LICENSE", ["package/README.md", "package/LICENSE"].every((n) => entries.some((e) => e.name === n)));
  check("cli tarball has no tests, sources or dist-test", !entries.some((e) => /dist-test|\/test\/|\/src\//.test(e.name)), entries.map((e) => e.name).join(", "));
  const coreFiles = tarEntries(coreTgz);
  check("neither tarball ships source maps", ![...entries, ...coreFiles].some((e) => e.name.endsWith(".map")), [...entries, ...coreFiles].filter((e) => e.name.endsWith(".map")).map((e) => e.name).join(", "));
  const gz = (f) => gunzipSync(readFileSync(f)).toString("latin1");
  check("no published file points at a missing source map", !/sourceMappingURL=/.test(gz(cliTgz)) && !/sourceMappingURL=/.test(gz(coreTgz)));
  check("core tarball has no compiled tests", !coreFiles.some((e) => /dist\/test\//.test(e.name)));

  const proj = join(tmp, "proj");
  mkdirSync(proj);
  writeFileSync(join(proj, "package.json"), JSON.stringify({ name: "smoke", version: "1.0.0", private: true }));
  const inst = sh("npm", ["install", "--no-audit", "--no-fund", "--offline", coreTgz, cliTgz], { cwd: proj });
  check("npm install of both tarballs succeeds offline", inst.status === 0, inst.stderr);
  runInstalledChecks({ proj, root, check });

  // The registry smoke test is the same checks plus a registry install. Run it here on the local tarballs so that it
  // is exercised in CI long before it is pointed at the real registry.
  const reg = sh(process.execPath, [join(root, "scripts/smoke-registry.mjs"), "--spec", coreTgz, "--spec", cliTgz, "--offline"], { cwd: root });
  check("smoke-registry passes against the local tarballs", reg.status === 0, reg.stdout + reg.stderr);
} catch (e) {
  console.log(`FAIL  smoke test crashed: ${e instanceof Error ? e.stack : e}`);
  failures++;
} finally {
  rmSync(tmp, { recursive: true, force: true });
  console.log(`cleaned up ${tmp}: ${existsSync(tmp) ? "FAILED" : "ok"}`);
}
console.log(failures === 0 ? "smoke test: all checks passed" : `smoke test: ${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
