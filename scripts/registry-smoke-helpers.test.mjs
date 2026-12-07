import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { absolutizeSpec, isLocalSpec, isUrlSpec, manifestFindings, packageNamesFromNpmLs, registryTargets, repoRootFromScriptUrl, specPackageName } from "./lib/registry-smoke-helpers.mjs";

test("REVIEW 1: a checkout path with a space resolves to the real directory, not one containing %20", () => {
  assert.equal(repoRootFromScriptUrl("file:///tmp/my%20checkout/scripts/smoke-registry.mjs"), "/tmp/my checkout");
  // the old expression, kept to show what it produced
  assert.equal(resolve(new URL("..", "file:///tmp/my%20checkout/scripts/smoke-registry.mjs").pathname), "/tmp/my%20checkout");
  assert.equal(repoRootFromScriptUrl("file:///tmp/plain/scripts/x.mjs"), "/tmp/plain");
});

test("REVIEW 2: each spec maps to its own package name, so checks follow the package and not the position", () => {
  assert.equal(specPackageName("muse-ledger@0.1.0"), "muse-ledger");
  assert.equal(specPackageName("@muse-ledger/core@0.1.0"), "@muse-ledger/core");
  assert.equal(specPackageName("@muse-ledger/core"), "@muse-ledger/core");
  assert.equal(specPackageName("muse-ledger"), "muse-ledger");
  assert.equal(specPackageName("/tmp/muse-ledger-0.1.0.tgz"), undefined, "a tarball path has no registry name");
  // order must not matter: whichever order the specs come in, the CLI one is found by name
  const specs = ["@muse-ledger/core@0.1.0", "muse-ledger@0.1.0"];
  assert.equal(specs.find((s) => specPackageName(s) === "muse-ledger"), "muse-ledger@0.1.0");
  assert.equal(specs.slice().reverse().find((s) => specPackageName(s) === "muse-ledger"), "muse-ledger@0.1.0");
});

test("REVIEW 3: relative tarball specs are resolved against the invocation directory; registry specs are left alone", () => {
  assert.equal(absolutizeSpec("./muse-ledger-0.1.0.tgz", "/work/packs"), "/work/packs/muse-ledger-0.1.0.tgz");
  assert.equal(absolutizeSpec("../out/core.tgz", "/work/packs"), "/work/out/core.tgz");
  assert.equal(absolutizeSpec("pkg.tar.gz", "/work"), "/work/pkg.tar.gz");
  assert.equal(absolutizeSpec("/abs/core.tgz", "/work"), "/abs/core.tgz", "already absolute: unchanged");
  assert.equal(absolutizeSpec("muse-ledger@0.1.0", "/work"), "muse-ledger@0.1.0");
  assert.equal(absolutizeSpec("@muse-ledger/core@0.1.0", "/work"), "@muse-ledger/core@0.1.0");
  assert.equal(absolutizeSpec("file:../x", "/work"), "file:../x");
  assert.equal(isLocalSpec("./a.tgz"), true);
  assert.equal(isLocalSpec("muse-ledger@0.1.0"), false);
  assert.equal(isLocalSpec("@scope/pkg@1.0.0"), false, "a scoped registry spec starts with @, which is not a path");
});

test("REVIEW 4: packages inside scope directories and nested node_modules are counted", () => {
  const tree = {
    dependencies: {
      "muse-ledger": { version: "0.1.0", dependencies: { "@muse-ledger/core": { version: "0.1.0" } } },
      "@muse-ledger/core": { version: "0.1.0" },
    },
  };
  assert.deepEqual([...packageNamesFromNpmLs(tree)].sort(), ["@muse-ledger/core", "muse-ledger"]);
  // a hidden extra dependency under the same scope, or nested deeper, must show up
  const sneaky = { dependencies: { ...tree.dependencies, "@muse-ledger/core": { version: "0.1.0", dependencies: { "@muse-ledger/helper": { version: "1.0.0" }, "left-pad": { version: "1.0.0" } } } } };
  assert.deepEqual([...packageNamesFromNpmLs(sneaky)].sort(), ["@muse-ledger/core", "@muse-ledger/helper", "left-pad", "muse-ledger"]);
  assert.deepEqual([...packageNamesFromNpmLs({})], []);
});

test("REGRESSION: a declared but uninstalled optional peer (an empty node in `npm ls`) is not counted as installed", () => {
  // Real output shape for muse-ledger installed without @muse-code/sdk.
  const tree = {
    dependencies: {
      "@muse-ledger/core": { version: "0.1.0" },
      "muse-ledger": { version: "0.1.0", dependencies: { "@muse-code/sdk": {}, "@muse-ledger/core": { version: "0.1.0" } } },
    },
  };
  assert.deepEqual([...packageNamesFromNpmLs(tree)].sort(), ["@muse-ledger/core", "muse-ledger"]);
  // but if the SDK IS installed it must show up, so the count still detects a real extra package
  tree.dependencies["muse-ledger"].dependencies["@muse-code/sdk"] = { version: "1.4.25" };
  assert.ok(packageNamesFromNpmLs(tree).has("@muse-code/sdk"));
});

// ---- second review round --------------------------------------------------------------------------------------

test("REVIEW 5: an https tarball URL is not a local file, is left untouched, and has no registry name", () => {
  const url = "https://registry.npmjs.org/muse-ledger/-/muse-ledger-0.1.0.tgz";
  assert.equal(isUrlSpec(url), true);
  assert.equal(isLocalSpec(url), false, "ending in .tgz must not make a URL local");
  assert.equal(absolutizeSpec(url, "/work"), url, "not rewritten into /work/https:/...");
  assert.equal(absolutizeSpec("http://example.test/a.tgz", "/work"), "http://example.test/a.tgz");
  assert.equal(specPackageName(url), undefined, "the full URL is not a package name");
  assert.equal(isLocalSpec("./a.tgz"), true, "a real local tarball is still local");
});

const installed = { "muse-ledger": "0.1.0", "@muse-ledger/core": "0.1.3" };
const versionOf = (name) => installed[name];

test("REVIEW 6: a mixed run still checks every registry spec, and skips only the local and URL ones", () => {
  const mixed = ["/tmp/muse-ledger-core-0.1.0.tgz", "muse-ledger@0.1.0", "https://example.test/x.tgz"];
  assert.deepEqual(registryTargets(mixed, versionOf).map((t) => t.exact), ["muse-ledger@0.1.0"]);
  const both = ["@muse-ledger/core@0.1.0", "/tmp/muse-ledger-0.1.0.tgz"];
  assert.deepEqual(registryTargets(both, versionOf).map((t) => t.exact), ["@muse-ledger/core@0.1.3"]);
  assert.deepEqual(registryTargets(["/tmp/a.tgz", "/tmp/b.tgz"], versionOf), [], "all local: no registry lookups at all");
  assert.deepEqual(registryTargets(["muse-ledger@0.1.0"], () => undefined), [], "a spec that did not install is not looked up");
});

test("REVIEW 7: a version range is looked up by the exact installed version, never by the range", () => {
  const targets = registryTargets(["@muse-ledger/core@^0.1.0", "muse-ledger@latest"], versionOf);
  assert.deepEqual(targets.map((t) => t.exact), ["@muse-ledger/core@0.1.3", "muse-ledger@0.1.0"]);
  assert.ok(targets.every((t) => /^[^@]*@?[^@]+@\d+\.\d+\.\d+$/.test(t.exact)), "every lookup is name@x.y.z");
  // and if npm still returned an array of manifests, the newest one is read instead of throwing
  const f = manifestFindings("@muse-ledger/core", [{ dist: { tarball: "https://registry.npmjs.org/a.tgz" }, exports: { ".": {}, "./node": {} } }, { dist: { tarball: "https://registry.npmjs.org/b.tgz" }, exports: { ".": {}, "./node": {} } }]);
  assert.ok(f.every((x) => x.ok), JSON.stringify(f));
});

test("manifestFindings applies each package's own rules, whatever order the packages came in", () => {
  const cli = { bin: { "muse-ledger": "./dist/cli.js" }, engines: { node: ">=22" }, dependencies: { "@muse-ledger/core": "^0.1.0" }, dist: { tarball: "https://registry.npmjs.org/m.tgz" } };
  const core = { exports: { ".": {}, "./node": {} }, dist: { tarball: "https://registry.npmjs.org/c.tgz" } };
  assert.ok(manifestFindings("muse-ledger", cli).every((x) => x.ok));
  assert.ok(manifestFindings("@muse-ledger/core", core).every((x) => x.ok));
  // the CLI rules fail on a core-shaped manifest, the core rules fail on a cli-shaped one: no cross-contamination
  assert.ok(manifestFindings("muse-ledger", core).some((x) => !x.ok));
  assert.ok(manifestFindings("@muse-ledger/core", cli).some((x) => !x.ok));
  assert.ok(manifestFindings("muse-ledger", { ...cli, dependencies: { "@muse-ledger/core": "file:../core" } }).some((x) => !x.ok), "file: dependency");
  assert.ok(manifestFindings("muse-ledger", { ...cli, dist: { tarball: "https://evil.example/m.tgz" } }).some((x) => !x.ok), "wrong host");
});
