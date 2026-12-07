// Installs muse-ledger the way a user would and checks it. Two modes, same checks:
//   node scripts/smoke-registry.mjs                      installs muse-ledger@<version in packages/cli> from the npm registry
//   node scripts/smoke-registry.mjs --spec A --spec B    installs any npm specs, e.g. local tarballs (used by smoke:pack)
// Options: --offline (no network, for local tarballs), --no-compare (skip comparing the installed files with a local build).
// Registry specs get registry manifest checks (by the exact installed version); local and URL specs are installed and
// checked like the rest but are not sent to `npm view`. Everything runs in a throwaway directory deleted afterwards.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { runInstalledChecks } from "./lib/installed-checks.mjs";
import { absolutizeSpec, manifestFindings, packageNamesFromNpmLs, registryTargets, repoRootFromScriptUrl } from "./lib/registry-smoke-helpers.mjs";
import { tarFiles } from "./lib/tar.mjs";

const root = repoRootFromScriptUrl(import.meta.url);
const args = process.argv.slice(2);
const values = (name) => args.flatMap((a, i) => (a === name && args[i + 1] ? [args[i + 1]] : []));
const has = (name) => args.includes(name);

const cliVersion = JSON.parse(readFileSync(join(root, "packages/cli/package.json"), "utf8")).version;
const invocationDir = process.cwd();
// Local specs are made absolute now: npm runs in a throwaway directory, where a relative path would not exist.
const specs = (values("--spec").length ? values("--spec") : [`muse-ledger@${cliVersion}`]).map((s) => absolutizeSpec(s, invocationDir));
const offline = has("--offline");
const compare = !has("--no-compare") && existsSync(join(root, "packages/core/dist")) && existsSync(join(root, "packages/cli/dist"));

const tmp = mkdtempSync(join(tmpdir(), "muse-ledger-registry-"));
let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : "\n      " + String(detail).trim().split("\n").join("\n      ")}`);
  if (!ok) failures++;
};
const sh = (cmd, a, opts = {}) => {
  const r = spawnSync(cmd, a, { encoding: "utf8", ...opts });
  if (r.error) throw r.error;
  return r;
};
const sha = (buf) => createHash("sha256").update(buf).digest("hex");

function filesOf(dir, base = dir, out = new Map()) {
  for (const n of readdirSync(dir)) {
    if (n === "node_modules") continue;
    const p = join(dir, n);
    if (statSync(p).isDirectory()) filesOf(p, base, out);
    else out.set(relative(base, p), { hash: sha(readFileSync(p)), exec: (statSync(p).mode & 0o111) !== 0 });
  }
  return out;
}

try {
  console.log(`specs: ${specs.join(", ")}`);
  const proj = join(tmp, "proj");
  mkdirSync(proj);
  writeFileSync(join(proj, "package.json"), JSON.stringify({ name: "smoke-registry", version: "1.0.0", private: true }));

  const inst = sh("npm", ["install", "--no-audit", "--no-fund", ...(offline ? ["--offline"] : []), ...specs], { cwd: proj });
  check("npm install succeeds", inst.status === 0, inst.stderr);
  if (inst.status !== 0) throw new Error("install failed, nothing else can be checked");

  check("the muse-ledger CLI is installed (one of the specs must provide it)", existsSync(join(proj, "node_modules/muse-ledger/package.json")));

  // Registry specs only (local and URL specs are skipped one by one), looked up by the exact version npm installed, so a
  // range such as @muse-ledger/core@^0.1.0 resolves to one release and `npm view` returns a single manifest.
  const installedVersionOf = (name) => {
    try {
      return JSON.parse(readFileSync(join(proj, "node_modules", name, "package.json"), "utf8")).version;
    } catch {
      return undefined;
    }
  };
  const targets = registryTargets(specs, installedVersionOf);
  console.log(targets.length ? `registry checks for: ${targets.map((t) => t.exact).join(", ")}` : "no registry specs, so no registry manifest checks");
  for (const t of targets) {
    const view = sh("npm", ["view", t.exact, "--json"], { cwd: proj });
    check(`${t.exact} exists on the registry`, view.status === 0, view.stderr);
    if (view.status === 0) for (const f of manifestFindings(t.name, JSON.parse(view.stdout))) check(f.label, f.ok, f.detail);
  }

  const cliPkg = JSON.parse(readFileSync(join(proj, "node_modules/muse-ledger/package.json"), "utf8"));
  const corePkg = JSON.parse(readFileSync(join(proj, "node_modules/@muse-ledger/core/package.json"), "utf8"));
  check("muse-ledger and @muse-ledger/core are both installed and share the 0.1 line", cliPkg.version.split(".").slice(0, 2).join(".") === corePkg.version.split(".").slice(0, 2).join("."), `${cliPkg.version} / ${corePkg.version}`);
  const tree = sh("npm", ["ls", "--all", "--json"], { cwd: proj });
  const names = [...packageNamesFromNpmLs(JSON.parse(tree.stdout || "{}"))].sort();
  check("only the two muse-ledger packages were installed, counting scoped and nested ones", names.join(",") === "@muse-ledger/core,muse-ledger", names.join(", "));

  runInstalledChecks({ proj, root, check });

  // @muse-ledger/core as a library: both entry points load, signatures made by one provider verify in the other.
  writeFileSync(join(proj, "check-core.mjs"), `
    import * as web from "@muse-ledger/core";
    import * as node from "@muse-ledger/core/node";
    const input = [{ timestamp: "2026-01-01T00:00:00.000Z", event: { type: "session.started", sessionId: "s" } }, { timestamp: "2026-01-01T00:00:01.000Z", event: { type: "session.ended", reason: "done" } }];
    const out = { defaultHasNodeProvider: "nodeCryptoProvider" in web, nodeHasNodeProvider: typeof node.nodeCryptoProvider?.sign === "function" };
    for (const [signer, verifier, key] of [[node.nodeCryptoProvider, web.webCryptoProvider, "nodeToWeb"], [web.webCryptoProvider, node.nodeCryptoProvider, "webToNode"]]) {
      const keyPair = await signer.generateKeyPair();
      const entries = await web.buildChain(input, signer);
      const bundle = await web.createBundle({ mode: "post-hoc", entries, keyPair }, signer);
      const r = await web.verifyBundle(JSON.parse(JSON.stringify(bundle)), verifier);
      out[key] = r.ok;
    }
    out.sameHashes = JSON.stringify(await web.buildChain(input, node.nodeCryptoProvider)) === JSON.stringify(await web.buildChain(input, web.webCryptoProvider));
    console.log(JSON.stringify(out));
  `);
  const lib = sh(process.execPath, ["check-core.mjs"], { cwd: proj });
  let libOut = {};
  try {
    libOut = JSON.parse(lib.stdout);
  } catch {
    /* reported below */
  }
  check("core: the default entry has no node:crypto provider, /node does", libOut.defaultHasNodeProvider === false && libOut.nodeHasNodeProvider === true, lib.stdout + lib.stderr);
  check("core: a bundle signed with node:crypto verifies with Web Crypto, and the reverse", libOut.nodeToWeb === true && libOut.webToNode === true, lib.stdout + lib.stderr);
  check("core: both providers produce identical hash chains", libOut.sameHashes === true);
  const coreDist = join(proj, "node_modules/@muse-ledger/core/dist/src");
  const withNode = readdirSync(coreDist, { recursive: true }).filter((f) => String(f).endsWith(".js") && f !== "node.js").filter((f) => /from\s+["']node:/.test(readFileSync(join(coreDist, String(f)), "utf8")));
  check("core: no installed file other than node.js imports a node: module (browser-safe)", withNode.length === 0, withNode.join(", "));

  if (compare) {
    // The installed files must be byte for byte what this checkout builds and packs.
    const packs = join(tmp, "local-packs");
    mkdirSync(packs);
    for (const [dir, installedDir] of [["packages/core", "node_modules/@muse-ledger/core"], ["packages/cli", "node_modules/muse-ledger"]]) {
      const packed = sh("npm", ["pack", "--pack-destination", packs, "--silent"], { cwd: join(root, dir) });
      const tgz = join(packs, packed.stdout.trim().split("\n").pop());
      const local = new Map(tarFiles(tgz).map((e) => [e.name, { hash: sha(e.data), exec: (e.mode & 0o111) !== 0 }]));
      const got = filesOf(join(proj, installedDir));
      const missing = [...local.keys()].filter((k) => !got.has(k));
      const extra = [...got.keys()].filter((k) => !local.has(k));
      const differ = [...local.keys()].filter((k) => got.has(k) && got.get(k).hash !== local.get(k).hash);
      check(`${dir}: installed files are identical to this checkout's build (${local.size} files)`, !missing.length && !extra.length && !differ.length, `missing: ${missing}\nextra: ${extra}\ndiffer: ${differ}`);
    }
  } else console.log("SKIP  comparison with a local build (no local dist, or --no-compare)");
} catch (e) {
  console.log(`FAIL  smoke-registry crashed: ${e instanceof Error ? e.message : e}`);
  failures++;
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
console.log(failures === 0 ? "smoke-registry: all checks passed" : `smoke-registry: ${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
