import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { dependabotProblems, groupBlock } from "./lib/dependabot-rules.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const real = readFileSync(join(root, ".github/dependabot.yml"), "utf8");

// The configuration that produced the pile of broken PRs: only minor and patch dev dependencies were grouped, so
// react and react-dom, and vite and @vitejs/plugin-react, were bumped as separate pull requests.
const OLD = `version: 2
updates:
  - package-ecosystem: npm
    directory: /
    schedule:
      interval: weekly
    open-pull-requests-limit: 10
    groups:
      dev-dependencies:
        dependency-type: development
        update-types:
          - minor
          - patch
    ignore:
      - dependency-name: "@types/node"
        update-types:
          - version-update:semver-major

  - package-ecosystem: github-actions
    directory: /
    schedule:
      interval: weekly
    open-pull-requests-limit: 5
`;

test("the real dependabot.yml satisfies every rule", () => {
  assert.deepEqual(dependabotProblems(real), []);
});

test("REGRESSION: the old config, which split react from react-dom, is rejected", () => {
  const problems = dependabotProblems(OLD);
  assert.ok(problems.some((p) => /"react" group must contain react-dom/.test(p)), problems.join("\n"));
  assert.ok(problems.some((p) => /"vite" group must contain @vitejs\/\*/.test(p)));
  assert.ok(problems.some((p) => /"security" group/.test(p)));
});

test("groupBlock reads one group and stops at the next", () => {
  assert.match(groupBlock(real, "react"), /react-dom/);
  assert.doesNotMatch(groupBlock(real, "react"), /esbuild/);
  assert.match(groupBlock(real, "vite"), /@vitejs\/\*/);
  assert.equal(groupBlock(real, "nope"), undefined);
});

test("removing any of the four React packages from the react group is rejected", () => {
  for (const pkg of ["react", "react-dom", "@types/react", "@types/react-dom"]) {
    const broken = real.replace(`          - "${pkg}"\n`, "");
    assert.notEqual(broken, real, `${pkg} was removed`);
    assert.ok(dependabotProblems(broken).some((p) => p.includes(pkg)), pkg);
  }
});

test("a vite group without the plugin pattern is rejected", () => {
  assert.ok(dependabotProblems(real.replace('          - "@vitejs/*"\n', "")).some((p) => /@vitejs/.test(p)));
});

test("REGRESSION: groups defined AFTER the catch-all would never match, and are rejected", () => {
  // Move the catch-all above the react and vite groups.
  const catchAll = real.match(/      # Everything else[\s\S]*?          - patch\n/)[0];
  const without = real.replace(catchAll, "");
  const reordered = without.replace("    groups:\n", `    groups:\n${catchAll}`);
  assert.notEqual(reordered, real);
  const problems = dependabotProblems(reordered);
  assert.ok(problems.some((p) => /"react" group must be defined before "dev-dependencies"/.test(p)), problems.join("\n"));
  assert.ok(problems.some((p) => /"vite" group must be defined before/.test(p)));
});

test("losing the security group, the @types/node ignore or the actions ecosystem is rejected", () => {
  assert.ok(dependabotProblems(real.replace("applies-to: security-updates", "applies-to: version-updates")).some((p) => /security/.test(p)));
  assert.ok(dependabotProblems(real.replace('dependency-name: "@types/node"', 'dependency-name: "other"')).some((p) => /@types\/node/.test(p)));
  assert.ok(dependabotProblems(real.replace("package-ecosystem: github-actions", "package-ecosystem: pip")).some((p) => /github-actions/.test(p)));
});
