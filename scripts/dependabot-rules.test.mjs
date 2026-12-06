import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import * as rules from "./lib/dependabot-rules.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const real = readFileSync(join(root, ".github/dependabot.yml"), "utf8");
const problems = (text) => rules.dependabotProblems(text);
const mutate = (from, to) => {
  assert.ok(real.includes(from), `the real file contains: ${from}`);
  return real.replace(from, to);
};

// The configuration that produced the pile of broken PRs: only minor and patch dev dependencies were grouped, so
// react and react-dom, and vite and @vitejs/plugin-react, were bumped as separate pull requests.
const OLD = `version: 2
updates:
  - package-ecosystem: npm
    directory: /
    groups:
      dev-dependencies:
        dependency-type: development
        update-types:
          - minor
          - patch

  - package-ecosystem: github-actions
    directory: /
`;

test("the real dependabot.yml satisfies every rule", () => {
  assert.deepEqual(problems(real), []);
});

test("parseYamlSubset reads maps, lists, quoted scalars and ignores comments", () => {
  const d = rules.parseYamlSubset('# top\na:\n  # inside\n  b: "x:y"\n  c:\n    - "1"\n    - 2\n    - k: v\n      w: z\nd: plain\n');
  assert.deepEqual(d, { a: { b: "x:y", c: ["1", "2", { k: "v", w: "z" }] }, d: "plain" });
  assert.deepEqual(rules.parseYamlSubset(""), {});
});

test("the old config, which split react from react-dom, is rejected", () => {
  const p = problems(OLD);
  assert.ok(p.some((m) => /"react" group is missing/.test(m)), p.join("\n"));
  assert.ok(p.some((m) => /"vite" group is missing/.test(m)));
  assert.ok(p.some((m) => /"security" group/.test(m)));
});

test("removing any of the four React packages from the react group is rejected", () => {
  for (const pkg of ["react", "react-dom", "@types/react", "@types/react-dom"]) {
    const p = problems(mutate(`          - "${pkg}"\n`, ""));
    assert.ok(p.some((m) => m.includes(pkg)), `${pkg}: ${p.join("; ")}`);
  }
});

test("a vite group without the plugin pattern is rejected", () => {
  assert.ok(problems(mutate('          - "@vitejs/*"\n', "")).some((m) => /@vitejs/.test(m)));
});

test("groups defined AFTER the catch-all would never match, and are rejected", () => {
  const catchAll = real.match(/      # Everything else[\s\S]*?          - patch\n/)[0];
  const reordered = real.replace(catchAll, "").replace("    groups:\n", `    groups:\n${catchAll}`);
  assert.notEqual(reordered, real);
  const p = problems(reordered);
  assert.ok(p.some((m) => /"react" group must be defined before "dev-dependencies"/.test(m)), p.join("\n"));
  assert.ok(p.some((m) => /"vite" group must be defined before/.test(m)));
});

// ---- the six review findings, each as a regression test --------------------------------------------------------

test("REVIEW 1: a comment inside a group does not end it (no false failure)", () => {
  const commented = mutate("      react:\n", "      react:\n        # react and react-dom must move together\n");
  assert.deepEqual(problems(commented), []);
  assert.deepEqual(problems(mutate("      vite:\n        patterns:\n", "      vite:\n      # a comment at the group's own indent\n        patterns:\n")), []);
});

test("REVIEW 2: a package moved to exclude-patterns is NOT counted as included", () => {
  const moved = mutate('          - "react-dom"\n', "").replace("      vite:\n", '      vite:\n');
  // react-dom now sits under exclude-patterns of the react group
  const excluded = moved.replace('          - "@types/react-dom"\n', '          - "@types/react-dom"\n        exclude-patterns:\n          - "react-dom"\n');
  const p = problems(excluded);
  assert.ok(p.some((m) => /react.*react-dom/.test(m)), p.join("\n"));
  // and listing it in both places is rejected too, because exclusion wins
  const both = mutate('          - "@types/react-dom"\n', '          - "@types/react-dom"\n        exclude-patterns:\n          - "react-dom"\n');
  assert.ok(problems(both).some((m) => /excludes react-dom/.test(m)));
});

test("REVIEW 3: the react and vite groups must let major updates through", () => {
  const filtered = (group) => mutate(`      ${group}:\n        patterns:\n`, `      ${group}:\n        update-types:\n          - minor\n          - patch\n        patterns:\n`);
  assert.ok(problems(filtered("react")).some((m) => /"react" group filters out major updates/.test(m)));
  assert.ok(problems(filtered("vite")).some((m) => /"vite" group filters out major updates/.test(m)));
  // an explicit filter that includes major is fine
  assert.deepEqual(problems(mutate("      react:\n        patterns:\n", "      react:\n        update-types:\n          - major\n          - minor\n          - patch\n        patterns:\n")), []);
});

test("REVIEW 4: the security group must match every package", () => {
  const narrowed = mutate('        applies-to: security-updates\n        patterns:\n          - "*"\n', '        applies-to: security-updates\n        patterns:\n          - "react"\n');
  assert.ok(problems(narrowed).some((m) => /must match every package/.test(m)));
  const excluding = mutate('        applies-to: security-updates\n        patterns:\n          - "*"\n', '        applies-to: security-updates\n        patterns:\n          - "*"\n        exclude-patterns:\n          - "vite"\n');
  assert.ok(problems(excluding).some((m) => /must not exclude/.test(m)));
  assert.ok(problems(mutate("applies-to: security-updates", "applies-to: version-updates")).some((m) => /"security" group/.test(m)));
});

test("POLICY: nothing may be held back by an ignore rule (latest major and minor, no exceptions)", () => {
  const withIgnore = (types) => mutate("    groups:\n", `    ignore:\n      - dependency-name: "@types/node"\n${types}    groups:\n`);
  const major = problems(withIgnore("        update-types:\n          - version-update:semver-major\n"));
  assert.ok(major.some((m) => /holds back major or minor updates/.test(m)), major.join("\n"));
  assert.ok(problems(withIgnore("        update-types:\n          - version-update:semver-minor\n")).some((m) => /holds back/.test(m)));
  assert.ok(problems(withIgnore("")).some((m) => /holds back/.test(m)), "an ignore rule with no update-types ignores everything");
  // patch-only ignores do not hold a version line back
  assert.deepEqual(problems(withIgnore("        update-types:\n          - version-update:semver-patch\n")), []);
  assert.deepEqual(problems(real), [], "the real file has no ignore rules");
});

test("REVIEW 6: the github-actions entry must really exist; a comment mentioning it does not count", () => {
  const withoutActions = real.slice(0, real.indexOf("  - package-ecosystem: github-actions"));
  assert.ok(problems(withoutActions).some((m) => /no github-actions entry/.test(m)));
  const faked = `${withoutActions}  # package-ecosystem: github-actions\n`;
  assert.ok(problems(faked).some((m) => /no github-actions entry/.test(m)));
  assert.ok(problems(mutate("package-ecosystem: github-actions", "package-ecosystem: pip")).some((m) => /no github-actions entry/.test(m)));
});

test("unreadable input is reported, not thrown", () => {
  assert.ok(problems("updates:\n  - package-ecosystem: npm\n  this is not yaml at all\n").length > 0);
  assert.ok(problems("").some((m) => /no npm entry/.test(m)));
});
