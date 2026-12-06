import test, { after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SAMPLES } from "../src/generated/samples.js";
import { analyzeSource } from "../src/lib/analyze.js";
import { buildChain } from "@muse-ledger/core";
import { exportPostHocBundle } from "../src/lib/exportBundle.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const CLI = join(root, "packages", "cli", "dist", "cli.js");
const tmp = mkdtempSync(join(tmpdir(), "muse-ledger-parity-"));
after(() => rmSync(tmp, { recursive: true, force: true }));
let n = 0;

function cli(...args: string[]) {
  assert.ok(existsSync(CLI), "build the CLI first (npm run build): parity compares against the real binary");
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", cwd: root });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
const policy = { text: SAMPLES.policy.text, label: SAMPLES.policy.name };
const cases = [
  ["violation-session.jsonl", SAMPLES.violation],
  ["clean-session.jsonl", SAMPLES.clean],
] as const;

for (const [file, sample] of cases) {
  test(`${file}: browser-side verification matches the CLI byte for byte`, async () => {
    const vm = await analyzeSource({ name: sample.logName, text: sample.log }, policy);
    const c = cli("verify", sample.logName, "--policy", SAMPLES.policy.name, "--json");
    assert.equal(vm.reportJson, c.out, "the report the viewer downloads is identical to `verify --json`");

    const j = JSON.parse(c.out);
    assert.equal(vm.result?.violations.length, j.result.violations.length);
    assert.deepEqual(vm.result?.violations.map((v) => v.ruleId), j.result.violations.map((v: { ruleId: string }) => v.ruleId));
    assert.deepEqual(vm.result?.violations.map((v) => v.entryIndex), j.result.violations.map((v: { entryIndex: number }) => v.entryIndex));
    assert.equal(vm.chain.rootHash, j.chain.rootHash);
    assert.deepEqual(vm.result?.summary, j.result.summary);
    assert.deepEqual(vm.warnings, j.adapterWarnings);
    assert.equal(c.code, vm.policyStatus === "pass" ? 0 : 1);
  });

  test(`${file}: the pre-signed sample bundle is judged identically by the browser and by check-bundle`, async () => {
    const f = join(tmp, `${n++}-sample.json`);
    writeFileSync(f, sample.bundle);
    const vm = await analyzeSource({ name: "sample.json", text: sample.bundle }, policy);
    const c = cli("check-bundle", f, "--json");
    assert.equal(vm.reportJson, c.out);
    assert.equal(vm.signature.state, "verified");
  });

  test(`${file}: a bundle sealed in the browser with Web Crypto passes the CLI's offline check`, async () => {
    const vm = await analyzeSource({ name: sample.logName, text: sample.log }, policy);
    const exported = await exportPostHocBundle(vm.entries, vm.policy!);
    const f = join(tmp, `${n++}-browser.json`);
    writeFileSync(f, exported.json);
    const c = cli("check-bundle", f, "--json");
    const j = JSON.parse(c.out);
    assert.equal(j.mode, "post-hoc");
    assert.equal(j.chain.ok, true);
    assert.equal(j.signature.valid, true);
    assert.equal(j.signature.publicKey, exported.keyPair.publicKey);
    assert.equal(j.chain.rootHash, vm.chain.rootHash, "same chain as the CLI builds from the raw log");
    if (file === "clean-session.jsonl") {
      assert.equal(c.code, 0, c.out);
      assert.equal(j.policy.status, "pass");
    } else {
      assert.equal(c.code, 1, "valid chain and signature, but the policy fails");
      assert.equal(j.policy.status, "fail");
      assert.deepEqual(j.policy.result.violations.map((v: { ruleId: string }) => v.ruleId), ["POLICY-PATH-NOT-ALLOWED", "POLICY-CMD-DENIED"]);
    }
    // The CLI can also read the exported key file and sign a new bundle with the same signer.
    const k = join(tmp, `${n++}.key`);
    writeFileSync(k, exported.keyFile, { mode: 0o600 });
    const out = join(tmp, `${n++}-resigned.json`);
    cli("verify", sample.logName, "--policy", SAMPLES.policy.name, "--out", out, "--key", k);
    assert.equal(JSON.parse(cli("check-bundle", out, "--json").out).signature.publicKey, exported.keyPair.publicKey);
  });
}

test("tampering is judged the same way by the browser and by check-bundle", async () => {
  const b = JSON.parse(SAMPLES.clean.bundle);
  b.entries[4].event.reason = "edited";
  b.createdAt = "2001-01-01T00:00:00.000Z";
  const text = JSON.stringify(b);
  const f = join(tmp, `${n++}-tampered.json`);
  writeFileSync(f, text);
  const vm = await analyzeSource({ name: "t.json", text }, policy);
  const c = cli("check-bundle", f, "--json");
  assert.equal(c.code, 1);
  assert.equal(vm.reportJson, c.out);
  assert.equal(vm.chain.ok, false);
  assert.equal(vm.signature.state, "invalid");
});

// The viewer folds "does the signature verify" and "do the entries still match what was signed" into one badge.
// It must never contradict the CLI: where the CLI says `signature: VALID`, the viewer may not say "invalid".
const TAMPER_CASES: { name: string; mutate: (b: any) => void; sigValid: boolean; chainOk: boolean; state: string }[] = [
  { name: "untouched", mutate: () => {}, sigValid: true, chainOk: true, state: "verified" },
  { name: "an entry field changed (chain breaks, signed root untouched)", mutate: (b) => (b.entries[4].event.reason = "edited"), sigValid: true, chainOk: false, state: "mismatch" },
  { name: "a denial flipped to allow (the demo tamper)", mutate: (b) => (b.entries.find((e: any) => e.event.type === "approval.resolved").event.policyResult = "deny"), sigValid: true, chainOk: false, state: "mismatch" },
  { name: "trailing entries dropped (the entry count is signed, so the signature itself fails)", mutate: (b) => b.entries.splice(-3), sigValid: false, chainOk: true, state: "invalid" },
  { name: "createdAt changed", mutate: (b) => (b.createdAt = "2001-01-01T00:00:00.000Z"), sigValid: false, chainOk: true, state: "invalid" },
  { name: "embedded policy changed", mutate: (b) => (b.policy.commandRules.deny = []), sigValid: false, chainOk: true, state: "invalid" },
  { name: "mode flipped", mutate: (b) => (b.mode = "live"), sigValid: false, chainOk: true, state: "invalid" },
  { name: "signature byte flipped", mutate: (b) => (b.signature = (b.signature[0] === "0" ? "1" : "0") + b.signature.slice(1)), sigValid: false, chainOk: true, state: "invalid" },
  { name: "signer key swapped", mutate: (b) => (b.publicKey = "ab".repeat(32)), sigValid: false, chainOk: true, state: "invalid" },
  { name: "rootHash replaced", mutate: (b) => (b.rootHash = "f".repeat(64)), sigValid: false, chainOk: true, state: "invalid" },
];

for (const c of TAMPER_CASES) {
  test(`signature badge agrees with the CLI when: ${c.name}`, async () => {
    const b = JSON.parse(SAMPLES.violation.bundle);
    c.mutate(b);
    const text = JSON.stringify(b);
    const f = join(tmp, `${n++}-badge.json`);
    writeFileSync(f, text);
    const vm = await analyzeSource({ name: "t.json", text }, policy);
    const cliReport = JSON.parse(cli("check-bundle", f, "--json").out);
    assert.equal(cliReport.signature.valid, c.sigValid, "the case is what the test says it is (CLI view)");
    assert.equal(cliReport.chain.ok, c.chainOk, "the case is what the test says it is (chain)");
    assert.equal(vm.signature.state, c.state);
    // The invariant that matters on camera:
    const viewerSaysSignatureValid = vm.signature.state === "verified" || vm.signature.state === "mismatch";
    assert.equal(viewerSaysSignatureValid, cliReport.signature.valid, "viewer and CLI agree on whether the signature itself verifies");
    assert.equal(vm.chain.ok, cliReport.chain.ok);
  });
}

test("a rewritten but internally consistent chain of the same length: signature valid, root no longer matches", async () => {
  const b = JSON.parse(SAMPLES.violation.bundle);
  const inputs = b.entries.map((e: any) => ({ timestamp: e.timestamp, event: e.event }));
  const message = inputs.find((i: any) => i.event.type === "turn.item" && i.event.text !== undefined);
  message.event.text = "rewritten after the fact"; // a field that event type allows, so the rebuilt chain stays schema-valid
  b.entries = await buildChain(inputs); // hashes recomputed so the chain is valid; the signed rootHash is left as it was
  const text = JSON.stringify(b);
  const f = join(tmp, `${n++}-rewritten.json`);
  writeFileSync(f, text);
  const vm = await analyzeSource({ name: "r.json", text }, policy);
  const report = JSON.parse(cli("check-bundle", f, "--json").out);
  assert.deepEqual([report.chain.ok, report.rootHashMatches, report.signature.valid], [true, false, true]);
  assert.equal(vm.signature.state, "mismatch");
  assert.equal(vm.chain.ok, true, "the chain is valid; it is the signed root that no longer matches");
  assert.match((vm.signature as { detail: string }).detail, /root hash it signed/);
});
