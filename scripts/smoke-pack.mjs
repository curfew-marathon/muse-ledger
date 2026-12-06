// Packed tarball smoke test. Packs core and cli, inspects the tarball, installs
// both into a fresh /tmp directory with no registry access, runs the installed
// binary against the fixtures, then deletes the temp directory.
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";

const root = resolve(new URL("..", import.meta.url).pathname);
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

/** Minimal tar reader: returns [{ name, mode }] for regular files. */
function tarEntries(tgz) {
  const buf = gunzipSync(readFileSync(tgz));
  const out = [];
  for (let off = 0; off + 512 <= buf.length; ) {
    const name = buf.toString("utf8", off, off + 100).replace(/\0.*$/s, "");
    if (!name) break;
    const size = parseInt(buf.toString("utf8", off + 124, off + 136).replace(/\0.*$/s, "").trim() || "0", 8);
    const type = String.fromCharCode(buf[off + 156] || 48);
    if (type === "0") out.push({ name, mode: parseInt(buf.toString("utf8", off + 100, off + 108).replace(/\0.*$/s, "").trim(), 8) & 0o777 });
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}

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
  const installed = JSON.parse(readFileSync(join(proj, "node_modules/muse-ledger/package.json"), "utf8"));
  check("installed cli depends only on @muse-ledger/core", JSON.stringify(Object.keys(installed.dependencies)) === '["@muse-ledger/core"]');
  const binPath = join(proj, "node_modules/.bin/muse-ledger");
  check("installed bin link exists and the target is executable", existsSync(binPath) && (statSync(binPath).mode & 0o111) !== 0);

  const fx = (f) => join(root, "fixtures", f);
  const run = (args) => sh(binPath, args, { cwd: proj });
  const policy = fx("default-policy.json");

  const v = run(["--version"]);
  check("--version runs via the installed bin", v.status === 0 && v.stdout.trim() === installed.version, v.stderr);
  const clean = run(["verify", fx("clean-session.jsonl"), "--policy", policy, "--out", "clean.bundle.json"]);
  check("verify clean fixture exits 0", clean.status === 0, clean.stdout + clean.stderr);
  const viol = run(["verify", fx("violation-session.jsonl"), "--policy", policy, "--out", "viol.bundle.json", "--json"]);
  const vj = JSON.parse(viol.stdout);
  check("verify violation fixture exits 1 with 2 violations", viol.status === 1 && vj.result.violations.length === 2, viol.stdout);
  const c1 = run(["check-bundle", "clean.bundle.json"]);
  check("check-bundle on clean bundle exits 0", c1.status === 0, c1.stdout);
  const c2 = run(["check-bundle", "viol.bundle.json"]);
  check("check-bundle on violation bundle exits 1 (valid chain + signature, failed policy)", c2.status === 1 && /chain:\s+OK/.test(c2.stdout) && /signature: VALID/.test(c2.stdout), c2.stdout);
  const b = JSON.parse(readFileSync(join(proj, "clean.bundle.json"), "utf8"));
  b.createdAt = "2020-01-01T00:00:00.000Z";
  writeFileSync(join(proj, "tampered.bundle.json"), JSON.stringify(b));
  const c3 = run(["check-bundle", "tampered.bundle.json"]);
  check("check-bundle on tampered bundle exits 1", c3.status === 1 && /signature: INVALID/.test(c3.stdout), c3.stdout);
  const k = run(["keygen", "--out", "keys"]);
  check("keygen exits 0", k.status === 0, k.stderr);
  const mode = statSync(join(proj, "keys/muse-ledger.key")).mode & 0o777;
  check("private key is mode 0600", mode === 0o600, mode.toString(8));
  const k2 = run(["keygen", "--out", "keys"]);
  check("keygen refuses overwrite (exit 2)", k2.status === 2, k2.stderr);
  const signed = run(["verify", fx("clean-session.jsonl"), "--policy", policy, "--out", "signed.bundle.json", "--key", "keys/muse-ledger.key"]);
  const c4 = run(["check-bundle", "signed.bundle.json"]);
  check("bundle signed with the generated key verifies", signed.status === 0 && c4.status === 0, signed.stderr + c4.stdout);
  check("verify without --policy exits 2", run(["verify", fx("clean-session.jsonl")]).status === 2);

  // Live mode: the SDK is an optional peer, so a plain install must not contain it and record must fail cleanly.
  check("installing the cli did not pull in @muse-code/sdk", !existsSync(join(proj, "node_modules/@muse-code")));
  check("the SDK is declared as an optional peer", installed.peerDependencies?.["@muse-code/sdk"] !== undefined && installed.peerDependenciesMeta?.["@muse-code/sdk"]?.optional === true);
  const rec = run(["record", "--policy", policy, "--out", "live.bundle.json", "--prompt", "hello"]);
  check("record without the SDK exits 2 with install guidance", rec.status === 2 && /npm install @muse-code\/sdk/.test(rec.stderr) && /verify and check-bundle work without it/.test(rec.stderr), rec.stderr);
  check("record wrote no bundle when the SDK is missing", !existsSync(join(proj, "live.bundle.json")));
  check("verify and check-bundle still work after that", run(["check-bundle", "clean.bundle.json"]).status === 0);
} catch (e) {
  console.log(`FAIL  smoke test crashed: ${e instanceof Error ? e.stack : e}`);
  failures++;
} finally {
  rmSync(tmp, { recursive: true, force: true });
  console.log(`cleaned up ${tmp}: ${existsSync(tmp) ? "FAILED" : "ok"}`);
}
console.log(failures === 0 ? "smoke test: all checks passed" : `smoke test: ${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
