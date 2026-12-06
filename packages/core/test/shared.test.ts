import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createBundle } from "../src/bundle.js";
import { buildChain } from "../src/chain.js";
import { IngestError, loadLog, looksLikeBundle } from "../src/ingest.js";
import { KEY_FORMAT, keyFileContent, parseKeyFile } from "../src/keys.js";
import { blockedCallIds, parsePolicy, type Policy } from "../src/policy.js";
import { analyzeBundle, analyzeLog, reportToJson } from "../src/report.js";
import type { LedgerEntry } from "../src/schema.js";
import { clone, providers } from "./helpers.js";

const FIX = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "fixtures");
const read = (f: string) => readFileSync(join(FIX, f), "utf8");
const policy = parsePolicy(JSON.parse(read("default-policy.json"))).policy as Policy;
const labels = { log: "fixtures/violation-session.jsonl", policy: "fixtures/default-policy.json" };

test("loadLog detects every supported shape", async () => {
  const onDisk = read("violation-session.jsonl");
  assert.equal(loadLog(onDisk, "x").format, "on-disk-jsonl");
  const arr = JSON.stringify(onDisk.trim().split("\n").map((l) => JSON.parse(l)));
  assert.equal(loadLog(arr, "x").format, "on-disk-json-array");
  const entries = await buildChain(loadLog(onDisk, "x").entries as never);
  assert.equal(loadLog(JSON.stringify(entries), "x").format, "canonical-json");
  assert.equal(loadLog(JSON.stringify({ entries }), "x").format, "canonical-json");
  assert.equal(loadLog(entries.map((e) => JSON.stringify(e)).join("\n"), "x").format, "canonical-jsonl");
  assert.equal(loadLog("﻿" + onDisk, "x").entries.length, 20);
});

test("loadLog rejects empty, unreadable and half-broken canonical input with IngestError", () => {
  assert.throws(() => loadLog("  \n", "e"), IngestError);
  assert.throws(() => loadLog("garbage\nmore", "g"), /no ledger entries/);
  const entry = JSON.stringify({ index: 0, timestamp: "t", event: {}, prevHash: "x", hash: "y" });
  assert.throws(() => loadLog(entry + "\n{broken", "c"), /line 2 is not valid JSON/);
});

test("looksLikeBundle only accepts signed bundles", async () => {
  assert.equal(looksLikeBundle({ bundleVersion: 1, signature: "s", publicKey: "p", entries: [] }), true);
  assert.equal(looksLikeBundle({ entries: [] }), false);
  assert.equal(looksLikeBundle([]), false);
  assert.equal(looksLikeBundle(null), false);
});

for (const p of providers) {
  test(`${p.name}: key files round trip and reject mismatched or foreign files`, async () => {
    const kp = await p.generateKeyPair();
    const text = keyFileContent(kp);
    assert.ok(text.endsWith("\n"));
    assert.deepEqual(await parseKeyFile(JSON.parse(text), p), kp);
    const other = await p.generateKeyPair();
    await assert.rejects(() => parseKeyFile({ format: KEY_FORMAT, publicKey: other.publicKey, privateKey: kp.privateKey }, p), /inconsistent/);
    await assert.rejects(() => parseKeyFile({ format: "nope" }, p), /not a muse-ledger key file/);
    await assert.rejects(() => parseKeyFile(null, p), /not a muse-ledger key file/);
  });

  test(`${p.name}: analyzeLog gives the same report for the same input and labels`, async () => {
    const loaded = loadLog(read("violation-session.jsonl"), labels.log);
    const a = await analyzeLog(loaded, policy, labels, p);
    const b = await analyzeLog(loaded, policy, labels, providers[0] as never);
    assert.equal(reportToJson(a.report), reportToJson(b.report), "providers agree byte for byte");
  });
}

test("analyzeLog: violation fixture fails with 2 violations, clean fixture passes", async () => {
  const v = await analyzeLog(loadLog(read("violation-session.jsonl"), labels.log), policy, labels);
  assert.equal(v.passed, false);
  assert.equal(v.result?.violations.length, 2);
  assert.deepEqual(Object.keys(v.report), ["command", "ok", "input", "policyPath", "chain", "adapterWarnings", "result", "mode", "assurance"]);
  assert.equal(v.report.input.entries, 20);
  const c = await analyzeLog(loadLog(read("clean-session.jsonl"), "c"), policy, { log: "c", policy: "p" });
  assert.equal(c.passed, true);
  assert.ok(reportToJson(c.report).endsWith("}\n"));
});

test("analyzeLog: a tampered canonical ledger fails the chain and skips the policy", async () => {
  const entries = clone(await buildChain(loadLog(read("clean-session.jsonl"), "c").entries as never)) as LedgerEntry[];
  (entries[2] as { event: { args: string } }).event.args = '{"path":".env"}';
  const a = await analyzeLog(loadLog(JSON.stringify(entries), "t"), policy, { log: "t", policy: "p" });
  assert.equal(a.chain.ok, false);
  assert.equal(a.result, undefined);
  assert.equal(a.report.result, null);
  assert.equal(a.report.ok, false);
  assert.equal(a.report.chain.failure?.index, 2);
});

test("analyzeBundle: statuses for pass, fail, missing, invalid and not-evaluated", async () => {
  const kp = await providers[0]!.generateKeyPair();
  const make = async (log: string, pol: unknown) =>
    JSON.parse(JSON.stringify(await createBundle({ mode: "post-hoc", entries: await buildChain(loadLog(read(log), "x").entries as never), policy: pol as never, keyPair: kp })));
  const pass = await analyzeBundle(await make("clean-session.jsonl", policy));
  assert.deepEqual([pass.ok, pass.policyStatus, pass.report.signature.valid], [true, "pass", true]);
  const fail = await analyzeBundle(await make("violation-session.jsonl", policy));
  assert.deepEqual([fail.ok, fail.policyStatus, fail.result?.violations.length], [false, "fail", 2]);
  assert.equal(fail.verification.ok, true, "chain and signature are fine; the policy is what fails");
  assert.equal((await analyzeBundle(await make("clean-session.jsonl", null))).policyStatus, "missing");
  const inv = await analyzeBundle(await make("clean-session.jsonl", { version: "9" }));
  assert.equal(inv.policyStatus, "invalid");
  assert.match(inv.policyDetail ?? "", /version/);
  const broken = await make("clean-session.jsonl", policy);
  broken.entries[3].event.toolName = "x";
  const b = await analyzeBundle(broken);
  assert.deepEqual([b.ok, b.policyStatus, b.report.policy.result], [false, "not-evaluated", null]);
  const bad = await analyzeBundle({ nope: 1 });
  assert.deepEqual([bad.ok, bad.report.structure.ok, bad.report.mode], [false, false, null]);
});

test("blockedCallIds: rejected or cancelled without an edit; an edit overrides", () => {
  const ev = (event: object) => ({ event }) as never;
  const log = [
    ev({ type: "tool.result", callId: "a", status: "rejected" }),
    ev({ type: "tool.result", callId: "b", status: "cancelled" }),
    ev({ type: "tool.result", callId: "c", status: "completed" }),
    ev({ type: "tool.result", callId: "d", status: "rejected" }),
    ev({ type: "edit", callId: "d", path: "x", op: "modify" }),
  ];
  assert.deepEqual([...blockedCallIds(log)].sort(), ["a", "b"]);
});
