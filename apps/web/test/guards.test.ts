import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DISCLAIMER } from "../src/lib/disclaimer.js";

const web = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

function files(dir: string, out: string[] = []): string[] {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) files(p, out);
    else out.push(p);
  }
  return out;
}

test("the web app imports only the isomorphic core: never /node, never the SDK", () => {
  const sources = [...files(join(web, "src")), ...files(join(web, "scripts")), join(web, "vite.config.ts"), join(web, "package.json")];
  for (const f of sources) {
    const code = readFileSync(f, "utf8");
    assert.doesNotMatch(code, /@muse-ledger\/core\/node/, `${f} imports the Node entry point`);
    assert.doesNotMatch(code, /@muse-code\/sdk/, `${f} mentions the SDK`);
  }
  // Browser code must not import Node built-ins. (The build-time script and vite config run in Node, so they may.)
  for (const f of files(join(web, "src")).filter((p) => !p.includes("generated"))) {
    assert.doesNotMatch(readFileSync(f, "utf8"), /from\s+["']node:/, `${f} imports a Node built-in`);
  }
  const pkg = JSON.parse(readFileSync(join(web, "package.json"), "utf8"));
  assert.deepEqual(Object.keys(pkg.dependencies).sort(), ["@muse-ledger/core", "react", "react-dom"]);
});

test("the app never renders raw HTML and has no inline styles (the CSP forbids them)", () => {
  for (const f of files(join(web, "src")).filter((p) => /\.tsx?$/.test(p) && !p.includes("generated"))) {
    const code = readFileSync(f, "utf8");
    assert.doesNotMatch(code, /dangerouslySetInnerHTML|innerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/, f);
    assert.doesNotMatch(code, /style=\{\{/, `${f} uses an inline style attribute`);
  }
});

test("the production bundle (when built) has no Node built-ins, SDK, polyfills or network calls", () => {
  const assets = join(web, "dist", "assets");
  if (!existsSync(assets)) return; // `npm test` builds first; a bare tsc run may not have dist
  for (const f of readdirSync(assets).filter((n) => n.endsWith(".js"))) {
    const code = readFileSync(join(assets, f), "utf8");
    assert.doesNotMatch(code, /@muse-code\/sdk/);
    assert.doesNotMatch(code, /require\(["']node:|from"node:|from ?["']crypto["']/);
    assert.doesNotMatch(code, /\bBuffer\.from\b|XMLHttpRequest|sendBeacon|WebSocket|EventSource/);
    assert.doesNotMatch(code, /\bfetch\(/, "no fetch: the sample data is bundled");
  }
  const html = readFileSync(join(web, "dist", "index.html"), "utf8");
  assert.match(html, /Content-Security-Policy/);
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>[^<]/, "no inline scripts");
});

test("generated samples are in sync with the repo fixtures", () => {
  const generated = readFileSync(join(web, "src", "generated", "samples.ts"), "utf8");
  const root = join(web, "..", "..");
  for (const f of ["clean-session.jsonl", "violation-session.jsonl", "default-policy.json"]) {
    assert.ok(generated.includes(JSON.stringify(readFileSync(join(root, "fixtures", f), "utf8")).slice(1, -1)) || generated.includes(JSON.stringify(readFileSync(join(root, "fixtures", f), "utf8")).slice(1, 200)), `${f} is bundled`);
  }
});

test("the non-affiliation disclaimer is the same sentence in the viewer and in every README", () => {
  assert.equal(DISCLAIMER, "Independent open-source project; not affiliated with or endorsed by Muse Code or Meta Models.");
  const root = join(web, "..", "..");
  for (const f of ["README.md", "packages/cli/README.md", "packages/core/README.md"]) {
    assert.ok(readFileSync(join(root, f), "utf8").includes(DISCLAIMER), `${f} is missing the disclaimer`);
  }
  // Both screens of the viewer render it (checked in the browser by e2e.mjs); here, that the components use the constant.
  for (const f of ["src/components/Landing.tsx", "src/components/Viewer.tsx"]) {
    assert.match(readFileSync(join(web, f), "utf8"), /\{DISCLAIMER\}/, `${f} does not render the disclaimer`);
  }
});
