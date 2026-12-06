import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { cancelInProgress, genericProblems, jobBlock, pagesProblems, publishingProblems } from "./lib/workflow-rules.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pages = readFileSync(join(root, ".github/workflows/pages.yml"), "utf8");
const ci = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
const all = (t) => [...genericProblems("pages.yml", t), ...pagesProblems("pages.yml", t)];

test("the real workflows satisfy every rule", () => {
  assert.deepEqual(all(pages), []);
  assert.deepEqual(genericProblems("ci.yml", ci), []);
  assert.deepEqual(publishingProblems("ci.yml", ci), []);
  assert.equal(cancelInProgress(ci), "true");
  assert.equal(cancelInProgress(pages), "false");
});

test("jobBlock reads one job's body and stops at the next job", () => {
  assert.match(jobBlock(pages, "build"), /upload-pages-artifact/);
  assert.doesNotMatch(jobBlock(pages, "build"), /deploy-pages/);
  assert.match(jobBlock(pages, "deploy"), /deploy-pages/);
  assert.equal(jobBlock(pages, "nope"), undefined);
});

// The review finding: permissions moved to the wrong job used to pass, because the old check searched the whole file.
test("REGRESSION: pages: write and id-token: write moved from deploy to build are rejected", () => {
  const moved = pages
    .replace("    permissions:\n      pages: write\n      id-token: write\n", "")
    .replace("    timeout-minutes: 15\n    steps:", "    timeout-minutes: 15\n    permissions:\n      pages: write\n      id-token: write\n    steps:");
  assert.notEqual(moved, pages, "the mutation applied");
  const problems = all(moved);
  assert.ok(problems.some((p) => /deploy job must declare its own permissions/.test(p)), problems.join("\n"));
  assert.ok(problems.some((p) => /build job must not have pages: write/.test(p)));
  assert.ok(problems.some((p) => /build job must not have id-token: write/.test(p)));
});

test("REGRESSION: permissions on BOTH jobs are rejected (the build job must not be able to publish)", () => {
  const both = pages.replace("    timeout-minutes: 15\n    steps:", "    timeout-minutes: 15\n    permissions:\n      pages: write\n    steps:");
  assert.notEqual(both, pages);
  assert.ok(all(both).some((p) => /build job must not have pages: write/.test(p)));
});

test("deploy permissions missing, or only half present, are rejected", () => {
  assert.ok(all(pages.replace("      pages: write\n", "")).some((p) => /deploy job must declare/.test(p)));
  assert.ok(all(pages.replace("      id-token: write\n", "")).some((p) => /deploy job must declare/.test(p)));
  assert.ok(all(pages.replace("    permissions:\n      pages: write\n      id-token: write\n", "")).some((p) => /deploy job must declare/.test(p)));
});

test("workflow-level Pages permissions are rejected", () => {
  const top = pages.replace("permissions:\n  contents: read\n", "permissions:\n  contents: read\n  pages: write\n");
  assert.ok(all(top).some((p) => /must not be granted at the workflow level/.test(p)));
});

test("never cancelling a deployment, the build/deploy dependency, and no checkout in deploy are enforced", () => {
  assert.ok(all(pages.replace("cancel-in-progress: false", "cancel-in-progress: true")).some((p) => /NOT cancel/.test(p)));
  assert.ok(all(pages.replace("    needs: build\n", "")).some((p) => /needs: build/.test(p)));
  const withCheckout = pages.replace("    steps:\n      - id: deployment", "    steps:\n      - uses: actions/checkout@v7.0.1\n        with:\n          persist-credentials: false\n      - id: deployment");
  assert.notEqual(withCheckout, pages);
  assert.ok(all(withCheckout).some((p) => /must not check out code/.test(p)));
});

test("generic rules: permissions, concurrency, pinning, credentials, dangerous triggers", () => {
  assert.ok(genericProblems("x", pages.replace("permissions:\n  contents: read\n", "")).some((p) => /least-privilege/.test(p)));
  assert.ok(genericProblems("x", pages.replace(/concurrency:\n  group: pages\n  cancel-in-progress: false\n/, "")).some((p) => /concurrency/.test(p)));
  assert.ok(genericProblems("x", pages.replace("deploy-pages@v5.0.1", "deploy-pages@v5")).some((p) => /not pinned/.test(p)));
  assert.ok(genericProblems("x", pages.replace("          persist-credentials: false\n", "          fetch-depth: 1\n")).some((p) => /persist-credentials/.test(p)));
  assert.ok(genericProblems("x", pages.replace("  workflow_dispatch:", "  workflow_dispatch:\n  pull_request_target:")).some((p) => /pull_request_target/.test(p)));
  assert.ok(genericProblems("x", pages.replace("contents: read", "contents: write")).some((p) => /broad write/.test(p)));
});

test("only pages.yml may hold pages or id-token write", () => {
  assert.ok(publishingProblems("ci.yml", ci.replace("permissions:\n  contents: read\n", "permissions:\n  contents: read\n  id-token: write\n")).length > 0);
});
