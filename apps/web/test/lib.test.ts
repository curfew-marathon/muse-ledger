import test from "node:test";
import assert from "node:assert/strict";
import { ASSURANCE, buildChain, loadLog, type LedgerEntry, type PolicyViolation } from "@muse-ledger/core";
import { SAMPLES } from "../src/generated/samples.js";
import { InputError, analyzeSource, readPolicy } from "../src/lib/analyze.js";
import { callTarget, describeEvent, EVENT_TYPES } from "../src/lib/describe.js";
import { exportPostHocBundle } from "../src/lib/exportBundle.js";
import { filterEntries, filterViolations } from "../src/lib/filters.js";
import { inspectChain, tamperEntry } from "../src/lib/inspect.js";

const policy = { text: SAMPLES.policy.text, label: SAMPLES.policy.name };
const violation = () => analyzeSource({ name: SAMPLES.violation.logName, text: SAMPLES.violation.log }, policy);
const clean = () => analyzeSource({ name: SAMPLES.clean.logName, text: SAMPLES.clean.log }, policy);

test("violation sample: 2 violations, chain intact, unsigned, post-hoc assurance shown verbatim", async () => {
  const vm = await violation();
  assert.equal(vm.kind, "log");
  assert.deepEqual(vm.result?.violations.map((v) => [v.ruleId, v.entryIndex]), [["POLICY-PATH-NOT-ALLOWED", 8], ["POLICY-CMD-DENIED", 14]]);
  assert.equal(vm.chain.ok, true);
  assert.equal(vm.signature.state, "unsigned");
  assert.equal(vm.mode, "post-hoc");
  assert.equal(vm.assurance, ASSURANCE["post-hoc"]);
  assert.equal(vm.policyStatus, "fail");
  assert.equal(vm.entries.length, 20);
});

test("clean sample passes", async () => {
  const vm = await clean();
  assert.equal(vm.policyStatus, "pass");
  assert.equal(vm.result?.violations.length, 0);
});

test("sample bundle is verified in the browser and cross-checked against the rebuilt chain", async () => {
  const ok = await analyzeSource({ name: SAMPLES.violation.logName, text: SAMPLES.violation.log }, policy, { name: SAMPLES.violation.bundleName, text: SAMPLES.violation.bundle });
  assert.deepEqual([ok.signature.state, ok.signature.state === "verified" && ok.signature.via], ["verified", "sample-bundle"]);
  // A sample bundle for a different log must NOT verify against this chain.
  const mismatch = await analyzeSource({ name: SAMPLES.violation.logName, text: SAMPLES.violation.log }, policy, { name: "x", text: SAMPLES.clean.bundle });
  assert.equal(mismatch.signature.state, "mismatch", "validly signed, but not a bundle of this log");
});

test("uploaded bundle: judged by its embedded policy, signature verified, live mode shows live assurance", async () => {
  const vm = await analyzeSource({ name: "b.json", text: SAMPLES.violation.bundle }, { text: "{}", label: "ignored" });
  assert.equal(vm.kind, "bundle");
  assert.equal(vm.signature.state, "verified");
  assert.equal(vm.policyStatus, "fail");
  assert.equal(vm.result?.violations.length, 2);
  const live = JSON.parse(SAMPLES.clean.bundle);
  live.mode = "live";
  const lv = await analyzeSource({ name: "l.json", text: JSON.stringify(live) }, policy);
  assert.equal(lv.mode, "live");
  assert.equal(lv.assurance, ASSURANCE.live, "mode is signed, so flipping it breaks the signature but the shown text follows the file");
  assert.equal(lv.signature.state, "invalid");
});

test("tampered bundles are flagged: entry, createdAt, policy, removed signature", async () => {
  const mut = (f: (b: any) => void) => {
    const b = JSON.parse(SAMPLES.clean.bundle);
    f(b);
    return analyzeSource({ name: "t.json", text: JSON.stringify(b) }, policy);
  };
  const entry = await mut((b) => (b.entries[2].event.args = '{"path":".env"}'));
  assert.deepEqual([entry.chain.ok, entry.signature.state, entry.policyStatus], [false, "mismatch", "not-evaluated"], "the signature itself still verifies; the entries no longer match it");
  const created = await mut((b) => (b.createdAt = "2020-01-01T00:00:00.000Z"));
  assert.deepEqual([created.chain.ok, created.signature.state], [true, "invalid"]);
  const pol = await mut((b) => (b.policy.commandRules.deny = []));
  assert.equal(pol.signature.state, "invalid");
  const gone = await mut((b) => delete b.signature);
  assert.equal(gone.kind, "bundle");
  assert.ok(gone.structureErrors.length > 0);
  assert.equal(gone.signature.state, "invalid");
});

test("an invalid policy still shows the timeline and chain, and says what is wrong", async () => {
  const vm = await analyzeSource({ name: "v.jsonl", text: SAMPLES.violation.log }, { text: '{"version":"1","defaultEffect":"deny","allowedTool":[]}', label: "p" });
  assert.equal(vm.policyStatus, "error");
  assert.match(vm.policyDetail ?? "", /allowedTool is not a known/);
  assert.equal(vm.entries.length, 20);
  assert.equal(vm.chain.ok, true);
  assert.equal(vm.reportJson, "");
  assert.deepEqual(readPolicy("{nope").errors, ["the policy is not valid JSON"]);
});

test("unreadable input raises InputError with a plain message", async () => {
  await assert.rejects(() => analyzeSource({ name: "e.txt", text: "hello" }, policy), InputError);
  await assert.rejects(() => analyzeSource({ name: "e.txt", text: "" }, policy), /empty/);
});

test("adapter warnings are surfaced for logs and absent for bundles", async () => {
  const vm = await violation();
  assert.ok(vm.warnings.length > 0);
  assert.ok(vm.warnings.every((w) => w.code === "IGNORED_FIELD"));
  assert.equal((await analyzeSource({ name: "b", text: SAMPLES.clean.bundle }, policy)).warnings.length, 0);
});

test("canonical ledger JSON is accepted like the CLI accepts it", async () => {
  const entries = await buildChain(loadLog(SAMPLES.clean.log, "x").entries as never);
  const vm = await analyzeSource({ name: "c.json", text: JSON.stringify(entries) }, policy);
  assert.equal(vm.format, "canonical-json");
  assert.equal(vm.policyStatus, "pass");
});

test("inspectChain reports every entry; tamperEntry breaks exactly that entry and the next link", async () => {
  const vm = await violation();
  const good = await inspectChain(vm.entries);
  assert.ok(good.every((r) => r.ok));
  const bad = await inspectChain(tamperEntry(vm.entries, 5));
  assert.deepEqual(bad.filter((r) => !r.ok).map((r) => [r.index, r.hashOk, r.linkOk]), [[5, false, true]], "entry 5's hash no longer matches; its own link is still fine");
  assert.equal(bad[6]?.linkOk, true, "stored hashes of later entries are untouched, so the break is localized to entry 5");
  const orig = JSON.stringify(vm.entries);
  tamperEntry(vm.entries, 3);
  assert.equal(JSON.stringify(vm.entries), orig, "the loaded entries are never modified");
});

test("describeEvent covers every event type", async () => {
  const vm = await violation();
  const seen = new Set(vm.entries.map((e) => e.event.type));
  for (const t of seen) assert.ok(EVENT_TYPES.includes(t));
  for (const e of vm.entries) {
    const d = describeEvent(e);
    assert.ok(d.title.length > 0);
  }
  const denied = vm.entries.find((e) => e.event.type === "approval.resolved" && e.event.policyResult === "allow");
  assert.equal(describeEvent(denied as LedgerEntry).approval, "granted");
  assert.equal(callTarget('{"command":"npm test"}'), "npm test");
  assert.equal(callTarget('{"path":"src/a.ts"}'), "src/a.ts");
  assert.equal(callTarget("not json"), "not json");
});

test("filters: severity, text, event type and flagged-only keep original indexes", async () => {
  const vm = await violation();
  const vs = vm.result?.violations as readonly PolicyViolation[];
  assert.equal(filterViolations(vs, { severities: new Set(), query: "" }).length, 2);
  assert.deepEqual(filterViolations(vs, { severities: new Set(["critical"]), query: "" }).map((v) => v.ruleId), ["POLICY-CMD-DENIED"]);
  assert.deepEqual(filterViolations(vs, { severities: new Set(), query: "package.json" }).map((v) => v.ruleId), ["POLICY-PATH-NOT-ALLOWED"]);
  assert.equal(filterViolations(vs, { severities: new Set(["low"]), query: "" }).length, 0);
  const flags = { violationEntries: new Set(vs.map((v) => v.entryIndex)), blockedCalls: vm.blocked };
  const calls = filterEntries(vm.entries, flags, { types: new Set(["tool.call"]), onlyFlagged: false, query: "" });
  assert.equal(calls.length, 5);
  const flagged = filterEntries(vm.entries, flags, { types: new Set(), onlyFlagged: true, query: "" });
  assert.deepEqual(flagged.map((x) => x.index), [8, 14]);
  const q = filterEntries(vm.entries, flags, { types: new Set(), onlyFlagged: false, query: "COLLECTOR" });
  assert.ok(q.length > 0 && q.every((x) => x.index === vm.entries.indexOf(x.entry)));
});

test("export: browser-sealed bundle is post-hoc, re-verifies, and uses a fresh key each time", async () => {
  const vm = await clean();
  const a = await exportPostHocBundle(vm.entries, vm.policy!);
  const b = await exportPostHocBundle(vm.entries, vm.policy!);
  assert.equal(a.bundle.mode, "post-hoc");
  assert.deepEqual(a.recheck, { signatureValid: true, chainOk: true, policyStatus: "pass" });
  assert.notEqual(a.keyPair.publicKey, b.keyPair.publicKey);
  assert.ok(a.json.endsWith("}\n"));
  assert.equal(JSON.parse(a.keyFile).publicKey, a.bundle.publicKey);
  const viaUi = await analyzeSource({ name: "x.json", text: a.json }, policy);
  assert.equal(viaUi.signature.state, "verified");
});
