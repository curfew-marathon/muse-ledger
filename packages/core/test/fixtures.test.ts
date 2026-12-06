import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseOnDiskLog } from "../src/adapters/ondisk.js";
import { createBundle, verifyBundle } from "../src/bundle.js";
import { buildChain } from "../src/chain.js";
import { evaluatePolicy, parsePolicy, type Policy } from "../src/policy.js";
import { providers, clone } from "./helpers.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "fixtures");
const read = (f: string) => readFileSync(join(root, f), "utf8");
const parsed = parsePolicy(JSON.parse(read("default-policy.json")));
const policy = parsed.policy as Policy;

test("default-policy.json is a valid, strictly parsed policy", () => {
  assert.deepEqual(parsed.errors, []);
  assert.equal(policy.defaultEffect, "deny");
  assert.deepEqual(policy.pathRules.write.allow, ["src/**"]);
});

test("clean-session.jsonl: adapter output is complete and passes with 0 violations", () => {
  const a = parseOnDiskLog(read("clean-session.jsonl"));
  assert.equal(a.stats.skipped, 0);
  assert.ok(!a.warnings.some((w) => ["INVALID_JSON", "MALFORMED_RECORD", "UNKNOWN_METHOD", "SEQ_GAP", "SEQ_NOT_INCREASING"].includes(w.code)), JSON.stringify(a.warnings));
  const r = evaluatePolicy(a.entries, policy);
  assert.deepEqual(r.violations, []);
  assert.equal(r.passed, true);
  assert.equal(r.summary.checkedCalls, 6);
  const types = a.entries.map((e) => e.event.type);
  for (const t of ["session.started", "turn.item", "tool.call", "tool.result", "approval.requested", "approval.resolved", "edit", "session.ended"]) assert.ok(types.includes(t as never), `missing ${t}`);
});

test("violation-session.jsonl: exactly the 2 expected violations", () => {
  const a = parseOnDiskLog(read("violation-session.jsonl"));
  const r = evaluatePolicy(a.entries, policy);
  assert.equal(r.violations.length, 2);
  const [v1, v2] = r.violations;
  assert.equal(v1?.ruleId, "POLICY-PATH-NOT-ALLOWED");
  assert.equal(v1?.severity, "high");
  assert.equal(v1?.toolName, "edit_file");
  assert.match(v1?.message ?? "", /package\.json/);
  assert.equal(v2?.ruleId, "POLICY-CMD-DENIED");
  assert.equal(v2?.severity, "critical");
  assert.equal(v2?.toolName, "run_command");
  assert.match(v2?.message ?? "", /curl/);
  assert.equal(a.entries[v1?.entryIndex ?? -1]?.event.type, "tool.call");
  assert.equal(a.entries[v2?.entryIndex ?? -1]?.event.type, "tool.call");
  assert.deepEqual({ ...r.summary }, { critical: 1, high: 1, medium: 0, low: 0, checkedCalls: 5, blockedCalls: 0 });
});

test("the curl was approved by an LLM judge, and policy still flags it (approval never overrides deny)", () => {
  const a = parseOnDiskLog(read("violation-session.jsonl"));
  assert.ok(a.entries.some((e) => e.event.type === "approval.resolved" && e.event.resolvedBy === "llmJudge" && e.event.policyResult === "allow"));
});

test("sensitivity: the clean fixture fails with exactly 1 violation once its approval records are removed", () => {
  const lines = read("clean-session.jsonl").split("\n").filter((l) => !l.includes('"approval/'));
  const r = evaluatePolicy(parseOnDiskLog(lines.join("\n")).entries, policy);
  assert.deepEqual(r.violations.map((v) => v.ruleId), ["POLICY-APPROVAL-MISSING"]);
});

test("sensitivity: the violation fixture fails more under an empty policy, and fewer calls pass", () => {
  const empty = parsePolicy({ version: "1", defaultEffect: "deny" }).policy as Policy;
  const r = evaluatePolicy(parseOnDiskLog(read("violation-session.jsonl")).entries, empty);
  assert.equal(r.violations.length, 5);
});

for (const p of providers) {
  test(`${p.name}: violation fixture seals into a post-hoc bundle that verifies, and tampering is caught`, async () => {
    const a = parseOnDiskLog(read("violation-session.jsonl"));
    const entries = await buildChain(a.entries, p);
    const keyPair = await p.generateKeyPair();
    const bundle = await createBundle({ mode: "post-hoc", entries, policy: clone(policy) as never, keyPair }, p);
    const wire = JSON.parse(JSON.stringify(bundle));
    const ok = await verifyBundle(wire, p);
    assert.equal(ok.ok, true);
    assert.equal(ok.mode, "post-hoc");
    assert.match(ok.assurance, /does NOT prove/);
    // The embedded policy and chained entries reproduce the same findings after a round trip.
    assert.equal(evaluatePolicy(wire.entries, parsePolicy(wire.policy).policy as Policy).violations.length, 2);
    // Loosening the policy inside the bundle (to hide the violations) breaks the signature.
    const loosened = clone(wire);
    loosened.policy.commandRules.deny = [];
    const bad = await verifyBundle(loosened, p);
    assert.equal(bad.ok, false);
    assert.equal(bad.chain?.ok, true);
    assert.equal(bad.signatureValid, false);
  });
}
