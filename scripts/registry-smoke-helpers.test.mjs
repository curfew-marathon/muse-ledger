import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { absolutizeSpec, isLocalSpec, packageNamesFromNpmLs, repoRootFromScriptUrl, specPackageName } from "./lib/registry-smoke-helpers.mjs";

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
