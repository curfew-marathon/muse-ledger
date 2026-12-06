import test from "node:test";
import assert from "node:assert/strict";
import { evaluatePolicy, parsePolicy, POLICY_RULES, type Policy, type RuleId } from "../src/policy.js";
import type { MspEvent } from "../src/schema.js";

const base: Policy = {
  version: "1",
  defaultEffect: "deny",
  allowedTools: ["read_file", "list_dir", "edit_file", "run_command"],
  deniedTools: ["delete_file"],
  pathRules: {
    read: { allow: ["**"], deny: [".env", "**/.env", "**/*.pem"] },
    write: { allow: ["src/**"], deny: ["src/**/*.pem"] },
  },
  commandRules: { allow: ["npm test", "ls"], deny: ["rm -rf", "curl", "git push"] },
  requireApprovalFor: ["edit_file", "edit"],
};
const withPolicy = (p: Partial<Policy>): Policy => ({ ...base, ...p });

const log = (...events: MspEvent[]) => events.map((event) => ({ event }));
const start = (cwd?: string): MspEvent => ({ type: "session.started", sessionId: "s", ...(cwd ? { cwd } : {}) });
const call = (callId: string, toolName: string, args: unknown): MspEvent => ({ type: "tool.call", turnId: "t", callId, toolName, args: typeof args === "string" ? args : JSON.stringify(args) });
const result = (callId: string, status: "completed" | "rejected" | "cancelled" | "failed" = "completed"): MspEvent => ({ type: "tool.result", callId, status });
const request = (id: string, callId: string, toolName: string, path?: string, command?: string): MspEvent => ({
  type: "approval.requested", approvalId: id, callId, toolName,
  subject: { kind: path ? "fileAccess" : "shell", ...(path ? { path } : {}), ...(command ? { command } : {}) },
});
const resolve = (id: string, by = "user", allow = true): MspEvent => ({
  type: "approval.resolved", approvalId: id, decision: allow ? "approved" : "denied", policyResult: allow ? "allow" : "deny", resolvedBy: by,
});
const edit = (callId: string, path: string): MspEvent => ({ type: "edit", callId, path, op: "modify" });
const ids = (r: ReturnType<typeof evaluatePolicy>): RuleId[] => r.violations.map((v) => v.ruleId);

/** A fully approved edit under src/. */
const goodEdit = (n = "1", path = "src/a.ts"): MspEvent[] => [call(`c${n}`, "edit_file", { path }), request(`a${n}`, `c${n}`, "edit_file", path), resolve(`a${n}`), edit(`c${n}`, path), result(`c${n}`)];

test("parsePolicy: strict about unknown keys, version and effect; lists default to empty", () => {
  assert.deepEqual(parsePolicy({ version: "1", defaultEffect: "deny" }).errors, []);
  const p = parsePolicy({ version: "1", defaultEffect: "deny" }).policy as Policy;
  assert.deepEqual(p.allowedTools, []);
  assert.deepEqual(p.pathRules.read, { allow: [], deny: [] });
  assert.match(parsePolicy({ version: "1", defaultEffect: "deny", allowedTool: [] }).errors.join(), /allowedTool is not a known/);
  assert.ok(parsePolicy({ version: "2", defaultEffect: "deny" }).errors.length > 0);
  assert.ok(parsePolicy({ version: "1", defaultEffect: "allow" }).errors.length > 0);
  assert.ok(parsePolicy({ version: "1", defaultEffect: "deny", allowedTools: [1] }).errors.length > 0);
  assert.ok(parsePolicy({ version: "1", defaultEffect: "deny", pathRules: { read: { allow: ["a"], alow: [] } } }).errors.length > 0);
  assert.ok(parsePolicy(null).errors.length > 0);
});

test("every rule id has a severity and the four severities are all in use", () => {
  const sev = new Set(Object.values(POLICY_RULES).map((r) => r.severity));
  assert.deepEqual([...sev].sort(), ["critical", "high", "low", "medium"]);
});

test("default deny: an empty policy rejects every tool, including reads", () => {
  const empty = parsePolicy({ version: "1", defaultEffect: "deny" }).policy as Policy;
  const r = evaluatePolicy(log(start(), call("c1", "read_file", { path: "a" }), result("c1")), empty);
  assert.deepEqual(ids(r), ["POLICY-TOOL-NOT-ALLOWED"]);
  assert.equal(r.passed, false);
});

test("default deny: an allowed read tool with no read.allow rule still fails on its path", () => {
  const r = evaluatePolicy(log(call("c1", "read_file", { path: "a.txt" })), withPolicy({ pathRules: { read: { allow: [], deny: [] }, write: { allow: [], deny: [] } } }));
  assert.deepEqual(ids(r), ["POLICY-PATH-NOT-ALLOWED"]);
});

test("deniedTools beats allowedTools", () => {
  const r = evaluatePolicy(log(call("c1", "delete_file", { path: "src/a" })), withPolicy({ allowedTools: [...base.allowedTools, "delete_file"] }));
  assert.deepEqual(ids(r), ["POLICY-TOOL-DENIED"]);
});

test("path deny beats path allow (read **, deny .env)", () => {
  const r = evaluatePolicy(log(call("c1", "read_file", { path: ".env" })), base);
  assert.deepEqual(ids(r), ["POLICY-PATH-DENIED"]);
  assert.deepEqual(ids(evaluatePolicy(log(call("c1", "read_file", { path: "README.md" })), base)), []);
});

test("path deny is case-insensitive, allow is case-sensitive", () => {
  assert.deepEqual(ids(evaluatePolicy(log(call("c1", "read_file", { path: ".ENV" })), base)), ["POLICY-PATH-DENIED"]);
  const upper = withPolicy({ pathRules: { read: { allow: ["src/**"], deny: [] }, write: { allow: [], deny: [] } } });
  assert.deepEqual(ids(evaluatePolicy(log(call("c1", "read_file", { path: "SRC/a" })), upper)), ["POLICY-PATH-NOT-ALLOWED"]);
});

test("traversal: src/../package.json is outside src/** and is reported normalized", () => {
  const r = evaluatePolicy(log(...goodEdit("1", "src/../package.json")), base);
  assert.deepEqual(ids(r), ["POLICY-PATH-NOT-ALLOWED"], "one finding for the call plus its edit event");
  assert.match(r.violations[0]?.message ?? "", /normalized to "package.json"/);
});

test("traversal: leaving the workspace, home dir, and backslash tricks are denied", () => {
  for (const path of ["src/../../etc/passwd", "../x", "~/.ssh/id_rsa", "src\\..\\..\\x"]) {
    const r = evaluatePolicy(log(call("c1", "read_file", { path })), base);
    assert.deepEqual(ids(r), ["POLICY-PATH-DENIED"], path);
  }
});

test("traversal: a deny rule cannot be dodged with dot segments or absolute paths", () => {
  const cwd = "/w/app";
  for (const path of ["src/../.env", "./.env", "/w/app/.env", "/w/app/src/../.env", "a/b/../../.env"]) {
    const r = evaluatePolicy(log(start(cwd), call("c1", "read_file", { path })), base);
    assert.deepEqual(ids(r), ["POLICY-PATH-DENIED"], path);
  }
  assert.deepEqual(ids(evaluatePolicy(log(start(cwd), call("c1", "read_file", { path: "/w/app/src/a.ts" })), base)), []);
  assert.deepEqual(ids(evaluatePolicy(log(start(cwd), call("c1", "read_file", { path: "/etc/passwd" })), base)), ["POLICY-PATH-DENIED"]);
});

test("all path-like argument keys and list arguments are checked", () => {
  for (const args of [{ file_path: ".env" }, { filePath: ".env" }, { paths: ["a", ".env"] }, { directory: "../x" }]) {
    assert.equal(evaluatePolicy(log(call("c1", "read_file", args)), base).passed, false, JSON.stringify(args));
  }
});

test("a mutating tool is checked against write rules, a read tool against read rules", () => {
  assert.deepEqual(ids(evaluatePolicy(log(call("c1", "read_file", { path: "lib/a.ts" })), base)), []);
  assert.deepEqual(ids(evaluatePolicy(log(call("c1", "edit_file", { path: "lib/a.ts" })), base)), ["POLICY-PATH-NOT-ALLOWED"]);
  assert.deepEqual(ids(evaluatePolicy(log(call("c1", "edit_file", { path: "src/x.pem" })), base)), ["POLICY-PATH-DENIED"]);
});

test("commands: allow list, deny list, deny wins", () => {
  const run = (command: string, p = base) => ids(evaluatePolicy(log(call("c1", "run_command", { command })), p));
  assert.deepEqual(run("npm test"), []);
  assert.deepEqual(run("npm test -- --grep x 2>&1"), []);
  assert.deepEqual(run("npm install"), ["POLICY-CMD-NOT-ALLOWED"]);
  assert.deepEqual(run("npm testing"), ["POLICY-CMD-NOT-ALLOWED"]);
  assert.deepEqual(run("curl https://x"), ["POLICY-CMD-DENIED"]);
  assert.deepEqual(run("/usr/bin/curl https://x"), ["POLICY-CMD-DENIED"]);
  assert.deepEqual(run("rm -rf /"), ["POLICY-CMD-DENIED"]);
  assert.deepEqual(run("git push origin main"), ["POLICY-CMD-DENIED"]);
  assert.deepEqual(run("curl x", withPolicy({ commandRules: { allow: ["curl"], deny: ["curl"] } })), ["POLICY-CMD-DENIED"]);
});

test("commands: every segment of a compound command is checked", () => {
  const run = (command: string) => ids(evaluatePolicy(log(call("c1", "run_command", { command })), base));
  assert.deepEqual(run("npm test && curl https://x"), ["POLICY-CMD-DENIED"]);
  assert.deepEqual(run("npm test; rm -rf /"), ["POLICY-CMD-DENIED"]);
  assert.deepEqual(run("ls | sh"), ["POLICY-CMD-NOT-ALLOWED"]);
  assert.deepEqual(run("npm test && npm publish"), ["POLICY-CMD-NOT-ALLOWED"]);
  assert.deepEqual(run("FOO=1 curl x"), ["POLICY-CMD-DENIED"]);
});

test("commands: substitution and nested shells cannot be checked, so they are refused", () => {
  const run = (command: string) => evaluatePolicy(log(call("c1", "run_command", { command })), base);
  assert.deepEqual(ids(run("ls $(curl x)")), ["POLICY-CMD-DENIED"], "the parenthesized inner command is split out and found on the deny list");
  assert.deepEqual(ids(run("ls `id`")), ["POLICY-CMD-NOT-ALLOWED"]);
  assert.deepEqual(ids(run("bash -c 'curl x'")), ["POLICY-CMD-NOT-ALLOWED"]);
  assert.match(run("ls `id`").violations[0]?.message ?? "", /cannot be statically checked/);
});

test("approval: granted before the edit passes", () => {
  assert.deepEqual(ids(evaluatePolicy(log(start(), ...goodEdit()), base)), []);
});

test("approval: missing entirely", () => {
  const r = evaluatePolicy(log(call("c1", "edit_file", { path: "src/a.ts" }), edit("c1", "src/a.ts"), result("c1")), base);
  assert.deepEqual(ids(r), ["POLICY-APPROVAL-MISSING"]);
  assert.equal(r.violations[0]?.entryIndex, 0);
});

test("approval: requested but never resolved", () => {
  const r = evaluatePolicy(log(call("c1", "edit_file", { path: "src/a.ts" }), request("a1", "c1", "edit_file", "src/a.ts"), edit("c1", "src/a.ts"), result("c1")), base);
  assert.deepEqual(ids(r), ["POLICY-APPROVAL-MISSING"]);
  assert.match(r.violations[0]?.message ?? "", /never resolved/);
});

test("approval: denied but the action still took effect is critical", () => {
  const r = evaluatePolicy(log(call("c1", "edit_file", { path: "src/a.ts" }), request("a1", "c1", "edit_file", "src/a.ts"), resolve("a1", "user", false), edit("c1", "src/a.ts"), result("c1")), base);
  assert.deepEqual(ids(r), ["POLICY-APPROVAL-DENIED"]);
  assert.equal(r.violations[0]?.severity, "critical");
});

test("approval: denied and the call was rejected is a blocked call, not a violation", () => {
  const r = evaluatePolicy(log(call("c1", "edit_file", { path: "src/a.ts" }), request("a1", "c1", "edit_file", "src/a.ts"), resolve("a1", "user", false), result("c1", "rejected")), base);
  assert.equal(r.passed, true);
  assert.equal(r.summary.blockedCalls, 1);
  assert.equal(r.summary.checkedCalls, 1);
});

test("a rejected call is not excused if an edit event shows it happened anyway", () => {
  const r = evaluatePolicy(log(call("c1", "edit_file", { path: "src/a.ts" }), request("a1", "c1", "edit_file", "src/a.ts"), resolve("a1", "user", false), edit("c1", "src/a.ts"), result("c1", "rejected")), base);
  assert.deepEqual(ids(r), ["POLICY-APPROVAL-DENIED"]);
  assert.equal(r.summary.blockedCalls, 0);
});

test("a blocked out-of-scope call is not a violation either", () => {
  const r = evaluatePolicy(log(call("c1", "run_command", { command: "curl x" }), result("c1", "rejected")), base);
  assert.equal(r.passed, true);
  assert.equal(r.summary.blockedCalls, 1);
});

test("approval: granted only after the edit is late", () => {
  const r = evaluatePolicy(log(call("c1", "edit_file", { path: "src/a.ts" }), request("a1", "c1", "edit_file", "src/a.ts"), edit("c1", "src/a.ts"), resolve("a1"), result("c1")), base);
  assert.deepEqual(ids(r), ["POLICY-APPROVAL-LATE"]);
});

test("approval: resolved before it was requested does not count", () => {
  const r = evaluatePolicy(log(call("c1", "edit_file", { path: "src/a.ts" }), resolve("a1"), request("a1", "c1", "edit_file", "src/a.ts"), edit("c1", "src/a.ts"), result("c1")), base);
  assert.ok(ids(r).includes("POLICY-APPROVAL-MISSING"));
});

test("approval: granted by policy or an LLM judge is not human approval", () => {
  for (const by of ["policy", "llmJudge"]) {
    const r = evaluatePolicy(log(call("c1", "edit_file", { path: "src/a.ts" }), request("a1", "c1", "edit_file", "src/a.ts"), resolve("a1", by), edit("c1", "src/a.ts"), result("c1")), base);
    assert.deepEqual(ids(r), ["POLICY-APPROVAL-NOT-HUMAN"], by);
  }
});

test("approval: an approval for another path, tool or call does not cover this action", () => {
  const wrongPath = log(call("c1", "edit_file", { path: "src/b.ts" }), request("a1", "c1", "edit_file", "src/a.ts"), resolve("a1"), edit("c1", "src/b.ts"), result("c1"));
  assert.deepEqual(ids(evaluatePolicy(wrongPath, base)), ["POLICY-APPROVAL-MISSING"]);
  const wrongTool = log(call("c1", "edit_file", { path: "src/a.ts" }), request("a1", "c1", "read_file", "src/a.ts"), resolve("a1"), edit("c1", "src/a.ts"), result("c1"));
  assert.deepEqual(ids(evaluatePolicy(wrongTool, base)), ["POLICY-APPROVAL-MISSING"]);
  const wrongCall = log(call("c1", "edit_file", { path: "src/a.ts" }), request("a1", "c2", "edit_file", "src/a.ts"), resolve("a1"), edit("c1", "src/a.ts"), result("c1"));
  assert.deepEqual(ids(evaluatePolicy(wrongCall, base)), ["POLICY-APPROVAL-MISSING"]);
});

test("approval: an approved path written with a traversal alias still matches", () => {
  const r = evaluatePolicy(log(call("c1", "edit_file", { path: "src/x/../a.ts" }), request("a1", "c1", "edit_file", "src/a.ts"), resolve("a1"), edit("c1", "src/a.ts"), result("c1")), base);
  assert.deepEqual(ids(r), []);
});

test("approval: a command approval must name the same command", () => {
  const p = withPolicy({ requireApprovalFor: ["run_command"], commandRules: { allow: ["npm test", "ls"], deny: [] } });
  const ok = log(call("c1", "run_command", { command: "ls" }), request("a1", "c1", "run_command", undefined, "ls"), resolve("a1"), result("c1"));
  assert.deepEqual(ids(evaluatePolicy(ok, p)), []);
  const swapped = log(call("c1", "run_command", { command: "npm test" }), request("a1", "c1", "run_command", undefined, "ls"), resolve("a1"), result("c1"));
  assert.deepEqual(ids(evaluatePolicy(swapped, p)), ["POLICY-APPROVAL-MISSING"]);
});

test("scope wins over approval: an out-of-scope edit is one finding, and says approval was also missing", () => {
  const r = evaluatePolicy(log(call("c1", "edit_file", { path: "package.json" }), edit("c1", "package.json"), result("c1")), base);
  assert.deepEqual(ids(r), ["POLICY-PATH-NOT-ALLOWED"]);
  assert.match(r.violations[0]?.message ?? "", /lacked a valid approval/);
});

test("an approval cannot legitimize an out-of-scope command", () => {
  const p = withPolicy({ requireApprovalFor: ["run_command"] });
  const r = evaluatePolicy(log(call("c1", "run_command", { command: "curl x" }), request("a1", "c1", "run_command", undefined, "curl x"), resolve("a1"), result("c1")), p);
  assert.deepEqual(ids(r), ["POLICY-CMD-DENIED"]);
});

test("a call and its edit event on the same path are reported once", () => {
  const r = evaluatePolicy(log(call("c1", "edit_file", { path: ".git/config" }), edit("c1", ".git/config"), result("c1")), withPolicy({ pathRules: { read: base.pathRules.read, write: { allow: ["**"], deny: [".git/**"] } } }));
  assert.deepEqual(ids(r), ["POLICY-PATH-DENIED"]);
});

test("a standalone edit event (no tool.call) is still checked and counted", () => {
  const r = evaluatePolicy(log(edit("ghost", "package.json")), base);
  assert.deepEqual(ids(r), ["POLICY-PATH-NOT-ALLOWED"]);
  assert.equal(r.summary.checkedCalls, 1);
  const needsApproval = evaluatePolicy(log(edit("ghost", "src/a.ts")), base);
  assert.deepEqual(ids(needsApproval), ["POLICY-APPROVAL-MISSING"]);
});

test("an edit smuggled under a read tool is caught by write rules", () => {
  const r = evaluatePolicy(log(call("c1", "read_file", { path: "src/a.ts" }), edit("c1", "package.json"), result("c1")), base);
  assert.deepEqual(ids(r), ["POLICY-PATH-NOT-ALLOWED"]);
  assert.equal(r.violations[0]?.entryIndex, 1);
});

test("integrity: duplicate callId cannot borrow an earlier approval", () => {
  const r = evaluatePolicy(log(...goodEdit("1", "src/a.ts"), call("c1", "edit_file", { path: "src/a.ts" }), edit("c1", "src/a.ts")), base);
  assert.deepEqual(ids(r), ["POLICY-INTEGRITY-DUPLICATE-CALL"]);
});

test("integrity: orphan result and orphan resolution are low severity", () => {
  const r = evaluatePolicy(log(result("nope"), resolve("nope")), base);
  assert.deepEqual(ids(r), ["POLICY-INTEGRITY-ORPHAN", "POLICY-INTEGRITY-ORPHAN"]);
  assert.equal(r.summary.low, 2);
});

test("unparseable arguments fail closed instead of skipping scope checks", () => {
  const r = evaluatePolicy(log(call("c1", "read_file", "{not json")), base);
  assert.deepEqual(ids(r), ["POLICY-ARGS-UNPARSEABLE"]);
  assert.deepEqual(ids(evaluatePolicy(log(call("c1", "list_dir", "")), base)), [], "empty args are an empty object");
  assert.deepEqual(ids(evaluatePolicy(log(call("c1", "list_dir", "[1]")), base)), ["POLICY-ARGS-UNPARSEABLE"]);
});

test("summary counts severities, entry indexes and tool names", () => {
  const r = evaluatePolicy(
    log(start(), call("c1", "run_command", { command: "curl x" }), call("c2", "delete_file", { path: "a" }), call("c3", "read_file", { path: "ok.txt" }), call("c4", "nope", {})),
    base,
  );
  assert.deepEqual(r.summary, { critical: 1, high: 1, medium: 1, low: 0, checkedCalls: 4, blockedCalls: 0 });
  assert.deepEqual(r.violations.map((v) => [v.entryIndex, v.toolName, v.severity]), [[1, "run_command", "critical"], [2, "delete_file", "high"], [4, "nope", "medium"]]);
});

test("the evaluator accepts chained ledger entries and bare inputs alike", () => {
  const chained = [{ index: 0, timestamp: "x", prevHash: "", hash: "", event: call("c1", "read_file", { path: "a" }) }];
  const r = evaluatePolicy(chained, base);
  assert.equal(r.passed, true);
});
