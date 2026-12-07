// Installs muse-ledger the way a user would and checks it. Two modes, same checks:
//   node scripts/smoke-registry.mjs                      installs muse-ledger@<version in packages/cli> from the npm registry
//   node scripts/smoke-registry.mjs --spec A --spec B    installs any npm specs, e.g. local tarballs (used by smoke:pack)
// Options: --offline (no network, for local tarballs), --no-compare (skip comparing the installed files with a local build).
// Everything runs in a throwaway directory that is deleted afterwards.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { runInstalledChecks } from "./lib/installed-checks.mjs";
import { absolutizeSpec, isLocalSpec, packageNamesFromNpmLs, repoRootFromScriptUrl, specPackageName } from "./lib/registry-smoke-helpers.mjs";
import { tarFiles } from "./lib/tar.mjs";

const root = repoRootFromScriptUrl(import.meta.url);
const args = process.argv.slice(2);
const values = (name) => args.flatMap((a, i) => (a === name && args[i + 1] ? [args[i + 1]] : []));
const has = (name) => args.includes(name);

const cliVersion = JSON.parse(readFileSync(join(root, "packages/cli/package.json"), "utf8")).version;
const invocationDir = process.cwd();
// Local specs are made absolute now: npm runs in a throwaway directory, where a relative path would not exist.
const specs = (values("--spec").length ? values("--spec") : [`muse-ledger@${cliVersion}`]).map((s) => absolutizeSpec(s, invocationDir));
const fromRegistry = specs.every((s) => !isLocalSpec(s));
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
  console.log(`source: ${fromRegistry ? "npm registry" : "local specs"}  (${specs.join(", ")})`);
  const proj = join(tmp, "proj");
  mkdirSync(proj);
  writeFileSync(join(proj, "package.json"), JSON.stringify({ name: "smoke-registry", version: "1.0.0", private: true }));

  if (fromRegistry) {
    // Each spec is checked against the rules for ITS package, whatever order the specs were given in.
    let sawCli = false;
    for (const spec of specs) {
      const name = specPackageName(spec);
      const view = sh("npm", ["view", spec, "--json"], { cwd: proj });
      check(`${spec} exists on the registry`, view.status === 0, view.stderr);
      if (view.status !== 0) continue;
      const m = JSON.parse(view.stdout);
      check(`${spec}: tarball is served from registry.npmjs.org`, new URL(m.dist.tarball).hostname === "registry.npmjs.org", m.dist.tarball);
      check(`${spec}: no file: or wildcard dependencies`, !Object.values(m.dependencies ?? {}).some((r) => /^file:|^\*$|^latest$/.test(r)));
      if (name === "muse-ledger") {
        sawCli = true;
        check("muse-ledger manifest: bin, engines and a real dependency range", m.bin?.["muse-ledger"] !== undefined && m.engines?.node === ">=22" && /^\^\d+\.\d+\.\d+$/.test(m.dependencies?.["@muse-ledger/core"] ?? ""), JSON.stringify({ bin: m.bin, engines: m.engines, dependencies: m.dependencies }));
      } else if (name === "@muse-ledger/core") {
        check("@muse-ledger/core manifest: no runtime dependencies and both entry points", Object.keys(m.dependencies ?? {}).length === 0 && m.exports?.["."] !== undefined && m.exports?.["./node"] !== undefined, JSON.stringify({ dependencies: m.dependencies, exports: Object.keys(m.exports ?? {}) }));
      }
    }
    check("the muse-ledger CLI package was among the specs checked", sawCli, `specs: ${specs.join(", ")}`);
  }

  const inst = sh("npm", ["install", "--no-audit", "--no-fund", ...(offline ? ["--offline"] : []), ...specs], { cwd: proj });
  check("npm install succeeds", inst.status === 0, inst.stderr);
  if (inst.status !== 0) throw new Error("install failed, nothing else can be checked");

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
