import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as core from "../src/index.js";

const srcDir = join(dirname(fileURLToPath(import.meta.url)), "..", "src");

test("browser-safe entry point has no runtime dependency on Node built-ins", () => {
  const files = [...readdirSync(srcDir), ...readdirSync(join(srcDir, "adapters")).map((f) => join("adapters", f))].filter((f) => f.endsWith(".js") && f !== "node.js");
  assert.ok(files.includes("index.js"));
  assert.ok(files.includes(join("adapters", "ondisk.js")), "adapters are covered by the guard");
  for (const f of files) {
    const code = readFileSync(join(srcDir, f), "utf8");
    assert.doesNotMatch(code, /from\s+["']node:/, `${f} imports a node: module`);
    assert.doesNotMatch(code, /require\(/, `${f} uses require`);
    assert.doesNotMatch(code, /\bBuffer\b/, `${f} uses Buffer`);
    assert.doesNotMatch(code, /from\s+["'](fs|path|crypto)["']/, `${f} imports a bare Node built-in`);
  }
});

test("web crypto harness: whole flow runs on globalThis.crypto.subtle only", async () => {
  // Same API surface a browser exposes. No node:crypto involved on this path.
  assert.equal(typeof globalThis.crypto.subtle.digest, "function");
  const kp = await core.webCryptoProvider.generateKeyPair();
  const entries = await core.buildChain([
    { timestamp: "2026-01-01T00:00:00.000Z", event: { type: "session.started", sessionId: "w" } },
    { timestamp: "2026-01-01T00:00:01.000Z", event: { type: "session.ended", reason: "done" } },
  ]);
  const bundle = await core.createBundle({ mode: "live", entries, keyPair: kp });
  const r = await core.verifyBundle(JSON.parse(JSON.stringify(bundle)));
  assert.equal(r.ok, true);
  const t = JSON.parse(JSON.stringify(bundle));
  t.entries[0].event.sessionId = "evil";
  assert.equal((await core.verifyBundle(t)).ok, false);
});

test("canonical modules never import the on-disk adapter (adapter isolation)", () => {
  for (const f of ["schema.js", "chain.js", "bundle.js", "canonical.js", "crypto.js", "policy.js", "glob.js", "command.js"]) {
    assert.doesNotMatch(readFileSync(join(srcDir, f), "utf8"), /adapters\//, `${f} must not depend on an adapter`);
  }
});
