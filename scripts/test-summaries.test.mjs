import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { SUITES, bySuite, passedLine, summaries } from "./lib/test-summaries.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const spec = (n) => `ℹ tests ${n}\nℹ suites 0\nℹ pass ${n}\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0\n`;
const tap = (n) => `# tests ${n}\n# suites 0\n# pass ${n}\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n`;

test("reads the spec format (Node 24 and later)", () => {
  assert.deepEqual(summaries(spec(164)), [{ tests: 164, pass: 164, fail: 0, skipped: 0 }]);
});

test("REGRESSION: reads the TAP format Node 22 prints when output is piped", () => {
  assert.deepEqual(summaries(tap(164)), [{ tests: 164, pass: 164, fail: 0, skipped: 0 }]);
});

test("reads several summaries in order, mixing noise and both formats", () => {
  const out = `noise\n${tap(1)}more noise\n${spec(2)}${tap(3)}`;
  assert.deepEqual(summaries(out).map((s) => s.tests), [1, 2, 3]);
});

test("counts failures and skips", () => {
  const out = "ℹ tests 10\nℹ suites 0\nℹ pass 7\nℹ fail 2\nℹ cancelled 0\nℹ skipped 1\n";
  assert.deepEqual(summaries(out), [{ tests: 10, pass: 7, fail: 2, skipped: 1 }]);
});

test("bySuite names the summaries core, cli, web, scripts", () => {
  const r = bySuite(spec(164) + spec(40) + spec(47) + spec(9));
  assert.deepEqual(Object.keys(r), SUITES);
  assert.deepEqual(Object.values(r).map((s) => s.tests), [164, 40, 47, 9]);
});

test("REGRESSION: a wrong number of summaries is an explicit error, never a silent mislabel", () => {
  assert.match(bySuite(spec(1) + spec(2) + spec(3)).error, /expected 4 test summaries .* found 3/);
  assert.match(bySuite(spec(1) + spec(2) + spec(3) + spec(4) + spec(5)).error, /found 5/);
  assert.match(bySuite("no test output at all").error, /found 0/);
});

// The drift that broke the generator: a new `node --test` run was added to `npm test` and SUITES was not updated.
test("REGRESSION: SUITES matches the number of `node --test` runs that `npm test` really performs", () => {
  const scripts = (f) => JSON.parse(readFileSync(join(root, f), "utf8")).scripts;
  const runs = ["packages/core/package.json", "packages/cli/package.json", "apps/web/package.json", "package.json"].map((f) => {
    const s = scripts(f);
    return Object.values(s).filter((cmd) => /node --test/.test(cmd)).length;
  });
  const reachedFromNpmTest = runs[0] + runs[1] + runs[2] + (/node --test/.test(scripts("package.json")["test:docs"] ?? "") ? 1 : 0);
  assert.equal(SUITES.length, reachedFromNpmTest, `npm test runs ${reachedFromNpmTest} node --test invocations but SUITES lists ${SUITES.length}`);
});

test("passedLine finds a passing test in either format, and not a failing one", () => {
  assert.ok(passedLine("✔ the page cannot talk to the network (5ms)\n", "the page cannot talk"));
  assert.ok(passedLine("ok 12 - the page cannot talk to the network\n", "the page cannot talk"));
  assert.ok(!passedLine("✖ the page cannot talk to the network\n", "the page cannot talk"));
  assert.ok(!passedLine("not ok 12 - the page cannot talk to the network\n", "the page cannot talk"));
});
