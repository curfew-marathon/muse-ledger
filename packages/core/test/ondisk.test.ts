import test from "node:test";
import assert from "node:assert/strict";
import { parseOnDiskLog, type AdapterResult } from "../src/adapters/ondisk.js";
import { buildChain, verifyChain } from "../src/chain.js";
import { validateEvent } from "../src/schema.js";

const rec = (seq: number, method: string, params: unknown, ts = `2026-01-01T00:00:${String(seq).padStart(2, "0")}.000Z`) => ({ seq, ts, method, params });
const jsonl = (...r: unknown[]) => r.map((x) => JSON.stringify(x)).join("\n") + "\n";
const codes = (r: AdapterResult) => r.warnings.map((w) => w.code);
const toolItem = (n: number, status: string, extra: object = {}) => ({ itemId: `i${n}`, kind: "toolCall", turnId: "t1", callId: `c${n}`, tool: "read_file", args: '{"path":"a"}', status, ...extra });

const sample = [
  rec(1, "session/started", { sessionId: "s1", cwd: "/w", model: "m" }),
  rec(2, "item/completed", { item: { itemId: "u1", kind: "userMessage", turnId: "t1", status: "completed", text: "hi" } }),
  rec(3, "item/started", { item: toolItem(1, "inProgress") }),
  rec(4, "item/completed", { item: toolItem(1, "completed") }),
  rec(5, "session/ended", { reason: "completed" }),
];

test("JSONL and JSON array of the same records normalize identically", () => {
  const a = parseOnDiskLog(jsonl(...sample));
  const b = parseOnDiskLog(JSON.stringify(sample, null, 2));
  assert.equal(a.format, "jsonl");
  assert.equal(b.format, "json-array");
  assert.deepEqual(a.entries, b.entries);
  assert.deepEqual(a.entries.map((e) => e.event.type), ["session.started", "turn.item", "tool.call", "tool.result", "session.ended"]);
  assert.deepEqual(a.warnings, []);
  assert.deepEqual(a.stats, { records: 5, emitted: 5, skipped: 0 });
});

test("tolerates BOM, CRLF line endings and blank lines", () => {
  const text = "﻿" + sample.map((r) => JSON.stringify(r)).join("\r\n\r\n") + "\r\n";
  const r = parseOnDiskLog(text);
  assert.equal(r.entries.length, 5);
  assert.deepEqual(r.warnings, []);
});

test("output is canonical: valid events, chainable, no raw on-disk field names", async () => {
  const r = parseOnDiskLog(jsonl(...sample));
  for (const e of r.entries) assert.deepEqual(validateEvent(e.event), []);
  const chain = await buildChain(r.entries);
  assert.equal((await verifyChain(chain)).ok, true);
  const text = JSON.stringify(chain);
  for (const raw of ['"seq"', '"method"', '"params"', '"ts"', '"toolCallId"', '"sha256Before"', '"tool"']) assert.ok(!text.includes(raw), `${raw} leaked into canonical output`);
});

test("tool call fields map to canonical names; result carries status", () => {
  const { entries } = parseOnDiskLog(jsonl(...sample));
  assert.deepEqual(entries[2]?.event, { type: "tool.call", turnId: "t1", callId: "c1", toolName: "read_file", args: '{"path":"a"}' });
  assert.deepEqual(entries[3]?.event, { type: "tool.result", callId: "c1", status: "completed" });
});

test("unknown fields are ignored with one merged warning per field, never silently", () => {
  const r = parseOnDiskLog(jsonl(
    rec(1, "item/completed", { item: { itemId: "a", kind: "agentMessage", turnId: "t", text: "x", revision: 3, displayLabel: "L" } }),
    rec(2, "item/completed", { item: { itemId: "b", kind: "agentMessage", turnId: "t", text: "y", revision: 4 } }),
  ));
  assert.equal(r.entries.length, 2);
  const rev = r.warnings.find((w) => w.message.includes('"revision"'));
  assert.equal(rev?.code, "IGNORED_FIELD");
  assert.equal(rev?.count, 2);
  assert.match(rev?.message ?? "", /2 records/);
  assert.ok(r.warnings.some((w) => w.message.includes('"displayLabel"')));
  assert.ok(!JSON.stringify(r.entries).includes("revision"));
});

test("known transport fields (sessionId, viewCursor, sourceRange) are dropped quietly", () => {
  const r = parseOnDiskLog(jsonl(rec(1, "item/completed", { sessionId: "s", viewCursor: "v", sourceRange: {}, item: { itemId: "a", kind: "agentMessage", turnId: "t", text: "x" } })));
  assert.deepEqual(r.warnings, []);
});

test("unknown methods and unknown record fields are skipped with a warning", () => {
  const r = parseOnDiskLog(jsonl(rec(1, "recovery/replayed", { n: 1 }), rec(2, "recovery/replayed", { n: 2 }), { ...rec(3, "session/ended", { reason: "x" }), junk: 1 }));
  assert.deepEqual(r.entries.map((e) => e.event.type), ["session.ended"]);
  const w = r.warnings.find((x) => x.code === "UNKNOWN_METHOD");
  assert.equal(w?.count, 2);
  assert.equal(r.stats.skipped, 2);
  assert.ok(r.warnings.some((x) => x.code === "IGNORED_FIELD" && x.message.includes('"junk"')));
});

test("invalid JSON lines are skipped with their line number (truncated write)", () => {
  const text = JSON.stringify(sample[0]) + "\n" + '{"seq":2,"ts":"2026-01-01T00:00:02Z","meth' + "\n" + JSON.stringify(sample[4]) + "\n";
  const r = parseOnDiskLog(text);
  assert.equal(r.entries.length, 2);
  const w = r.warnings.find((x) => x.code === "INVALID_JSON");
  assert.equal(w?.at, 2);
});

test("a broken JSON array and a non-array top level are reported, not thrown", () => {
  assert.deepEqual(codes(parseOnDiskLog("[{")), ["INVALID_JSON"]);
  assert.equal(parseOnDiskLog("[{").entries.length, 0);
  assert.deepEqual(codes(parseOnDiskLog("")), []);
  assert.equal(parseOnDiskLog("").entries.length, 0);
});

test("non-object records, missing method and missing params are skipped with warnings", () => {
  const r = parseOnDiskLog(JSON.stringify([5, null, { seq: 1 }, { seq: 2, method: "session/ended" }, sample[4]]));
  assert.equal(r.entries.length, 1);
  assert.deepEqual(codes(r).filter((c) => c !== "SEQ_NOT_INCREASING" && c !== "SEQ_GAP").sort(), ["MALFORMED_RECORD", "MISSING_METHOD", "NOT_AN_OBJECT", "NOT_AN_OBJECT", "TIMESTAMP_MISSING"]);
});

test("sequence gaps and reordering are surfaced as integrity warnings", () => {
  const gap = parseOnDiskLog(jsonl(rec(1, "session/started", { sessionId: "s" }), rec(5, "session/ended", { reason: "x" })));
  assert.match(gap.warnings.find((w) => w.code === "SEQ_GAP")?.message ?? "", /3 record\(s\) missing/);
  const back = parseOnDiskLog(jsonl(rec(2, "session/started", { sessionId: "s" }), rec(1, "session/ended", { reason: "x" })));
  assert.ok(codes(back).includes("SEQ_NOT_INCREASING"));
});

test("timestamps are normalized to ISO UTC; missing ones reuse the previous and warn", () => {
  const r = parseOnDiskLog(jsonl(
    { seq: 1, ts: "2026-01-01T00:00:00Z", method: "session/started", params: { sessionId: "s" } },
    { seq: 2, method: "session/ended", params: { reason: "x" } },
  ));
  assert.equal(r.entries[0]?.timestamp, "2026-01-01T00:00:00.000Z");
  assert.equal(r.entries[1]?.timestamp, "2026-01-01T00:00:00.000Z");
  assert.ok(codes(r).includes("TIMESTAMP_NORMALIZED"));
  assert.ok(codes(r).includes("TIMESTAMP_MISSING"));
  const first = parseOnDiskLog(jsonl({ seq: 1, method: "session/ended", params: { reason: "x" } }));
  assert.equal(first.entries[0]?.timestamp, "1970-01-01T00:00:00.000Z");
});

test("approval records map by approvalId; policyResult is derived when absent and flagged", () => {
  const r = parseOnDiskLog(jsonl(
    rec(1, "approval/requested", { approvalId: "a", toolCallId: "c", toolName: "edit_file", subject: { kind: "fileAccess", access: "write", path: "src/a.ts", stages: [] } }),
    rec(2, "approval/resolved", { approvalId: "a", decision: "approvedForSession", resolvedBy: "user" }),
    rec(3, "approval/resolved", { approvalId: "b", decision: "timedOut", resolvedBy: "policy" }),
  ));
  assert.deepEqual(r.entries[0]?.event, { type: "approval.requested", approvalId: "a", callId: "c", toolName: "edit_file", subject: { kind: "fileAccess", access: "write", path: "src/a.ts" } });
  assert.equal((r.entries[1]?.event as { policyResult: string }).policyResult, "allow");
  assert.equal((r.entries[2]?.event as { policyResult: string }).policyResult, "deny");
  assert.equal(r.warnings.find((w) => w.code === "POLICY_RESULT_DERIVED")?.count, 2);
  assert.ok(r.warnings.some((w) => w.message.includes('"stages"')));
});

test("file/edited maps to a canonical edit and drops malformed hashes", () => {
  const r = parseOnDiskLog(jsonl(rec(1, "file/edited", { callId: "c", path: "src/a.ts", op: "create", sha256After: "f".repeat(64), sha256Before: "short" })));
  assert.deepEqual(r.entries[0]?.event, { type: "edit", callId: "c", path: "src/a.ts", op: "create", afterSha256: "f".repeat(64) });
  assert.equal(parseOnDiskLog(jsonl(rec(1, "file/edited", { callId: "c", path: "p", op: "rename" }))).entries.length, 0);
});

test("tool statuses: unknown or non-terminal maps to failed with a warning", () => {
  const r = parseOnDiskLog(jsonl(rec(1, "item/completed", { item: toolItem(1, "inProgress") }), rec(2, "item/completed", { item: toolItem(2, "weird") }), rec(3, "item/completed", { item: toolItem(3, "timedOut") })));
  assert.deepEqual(r.entries.filter((e) => e.event.type === "tool.result").map((e) => (e.event as { status: string }).status), ["failed", "failed", "timedOut"]);
  assert.ok(codes(r).includes("UNKNOWN_STATUS"));
  assert.ok(codes(r).includes("TOOL_CALL_NO_START"));
});

test("tool args that are objects are serialized and flagged; callId falls back to itemId", () => {
  const r = parseOnDiskLog(jsonl(rec(1, "item/started", { item: { itemId: "i9", kind: "toolCall", turnId: "t", tool: "read_file", args: { path: "a" }, status: "inProgress" } })));
  assert.deepEqual(r.entries[0]?.event, { type: "tool.call", turnId: "t", callId: "i9", toolName: "read_file", args: '{"path":"a"}' });
  assert.ok(codes(r).includes("ARGS_NOT_STRING"));
  assert.ok(codes(r).includes("CALL_ID_FALLBACK"));
});

test("a call started twice is emitted once", () => {
  const r = parseOnDiskLog(jsonl(rec(1, "item/started", { item: toolItem(1, "inProgress") }), rec(2, "item/started", { item: toolItem(1, "inProgress") })));
  assert.equal(r.entries.length, 1);
});

test("non-message items keep their kind but drop text; internal items are not lost", () => {
  const r = parseOnDiskLog(jsonl(
    rec(1, "item/completed", { item: { itemId: "r1", kind: "reasoning", turnId: "t", text: "private chain of thought" } }),
    rec(2, "item/completed", { item: { itemId: "d1", kind: "damagedRange", turnId: "t" } }),
  ));
  assert.deepEqual(r.entries.map((e) => e.event), [
    { type: "turn.item", turnId: "t", itemId: "r1", itemKind: "reasoning" },
    { type: "turn.item", turnId: "t", itemId: "d1", itemKind: "damagedRange" },
  ]);
  assert.ok(!JSON.stringify(r.entries).includes("private"));
  assert.ok(codes(r).includes("ITEM_TEXT_DROPPED"));
});

test("an item that starts but never completes is reported, and a missing turnId is flagged", () => {
  const r = parseOnDiskLog(jsonl(rec(1, "item/started", { item: { itemId: "m1", kind: "agentMessage", turnId: "t" } }), rec(2, "item/completed", { item: { itemId: "m2", kind: "agentMessage", text: "x" } })));
  assert.equal(r.entries.length, 1);
  assert.deepEqual((r.entries[0]?.event as { turnId: string }).turnId, "unknown");
  assert.ok(codes(r).includes("ITEM_NEVER_COMPLETED"));
  assert.ok(codes(r).includes("MISSING_TURN_ID"));
});

test("without an envelope ts, the record's own time is used: item.recordedAt and decidedAt", () => {
  const r = parseOnDiskLog(jsonl(
    { seq: 1, method: "session/started", params: { sessionId: "s" }, ts: "2026-01-01T00:00:00Z" },
    { seq: 2, method: "item/completed", params: { item: { itemId: "a", kind: "agentMessage", turnId: "t", text: "x", recordedAt: "2026-01-01T00:00:05Z" } } },
    { seq: 3, method: "approval/resolved", params: { approvalId: "p", decision: "approved", policyResult: "allow", resolvedBy: "user", decidedAt: "2026-01-01T00:00:09Z" } },
  ));
  assert.deepEqual(r.entries.map((e) => e.timestamp), ["2026-01-01T00:00:00.000Z", "2026-01-01T00:00:05.000Z", "2026-01-01T00:00:09.000Z"]);
  assert.ok(!codes(r).includes("TIMESTAMP_MISSING"), "no warning when the record carries its own time");
  assert.ok(!r.warnings.some((w) => w.message.includes('"recordedAt"') || w.message.includes('"decidedAt"')), "those fields are consumed, not ignored");
});

test("the envelope ts wins over recordedAt, and a record with neither still warns", () => {
  const r = parseOnDiskLog(jsonl(
    rec(1, "item/completed", { item: { itemId: "a", kind: "agentMessage", turnId: "t", text: "x", recordedAt: "2030-01-01T00:00:00Z" } }),
    { seq: 2, method: "item/completed", params: { item: { itemId: "b", kind: "agentMessage", turnId: "t", text: "y" } } },
  ));
  assert.equal(r.entries[0]?.timestamp, "2026-01-01T00:00:01.000Z");
  assert.equal(r.entries[1]?.timestamp, "2026-01-01T00:00:01.000Z");
  assert.ok(codes(r).includes("TIMESTAMP_MISSING"));
  const bad = parseOnDiskLog(jsonl({ seq: 1, method: "item/completed", params: { item: { itemId: "a", kind: "agentMessage", turnId: "t", text: "x", recordedAt: "not a date" } } }));
  assert.ok(codes(bad).includes("TIMESTAMP_MISSING"), "an unparseable recordedAt is not trusted");
});
