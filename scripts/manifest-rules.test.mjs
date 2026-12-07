import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { manifestProblems } from "./lib/manifest-rules.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => JSON.parse(readFileSync(join(root, rel), "utf8"));

test("the published packages declare bin paths that npm publish keeps", () => {
  for (const rel of ["packages/core/package.json", "packages/cli/package.json"]) {
    const pkg = read(rel);
    assert.deepEqual(manifestProblems(pkg.name, pkg), [], rel);
  }
});

test("the CLI still declares the muse-ledger command (the fix must not remove it)", () => {
  assert.equal(read("packages/cli/package.json").bin["muse-ledger"], "dist/cli.js");
});

test("a leading ./ is rejected: the form that npm publish silently stripped", () => {
  const found = manifestProblems("muse-ledger", { bin: { "muse-ledger": "./dist/cli.js" } });
  assert.equal(found.length, 1);
  assert.match(found[0], /dist\/cli\.js/);
});

test("string, absolute and backslash bin forms are handled", () => {
  assert.deepEqual(manifestProblems("a", { bin: "dist/cli.js" }), []);
  assert.equal(manifestProblems("a", { bin: "./dist/cli.js" }).length, 1);
  assert.equal(manifestProblems("a", { bin: { a: "/abs/cli.js" } }).length, 1);
  assert.equal(manifestProblems("a", { bin: { a: "dist\\cli.js" } }).length, 1);
  assert.equal(manifestProblems("a", { bin: { a: "" } }).length, 1);
  assert.deepEqual(manifestProblems("a", {}), []);
});
