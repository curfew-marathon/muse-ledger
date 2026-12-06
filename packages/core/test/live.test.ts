import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ASSURANCE, verifyBundle } from "../src/bundle.js";
import { verifyChain } from "../src/chain.js";
import { createLiveRecorder, type HumanApprovalContext, type LiveRecorderOptions, type MspApprovalRequestLike, type MspSessionLike, type MspTurnLike } from "../src/live.js";
import { evaluatePolicy, parsePolicy, type Policy } from "../src/policy.js";
import type { LedgerEntry } from "../src/schema.js";
import { providers } from "./helpers.js";

const FIX = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "fixtures");
const policy = parsePolicy(JSON.parse(readFileSync(join(FIX, "default-policy.json"), "utf8"))).policy as Policy;
const mock = (await import(pathToFileURL(join(FIX, "mock-msp-sdk", "index.js")).href)) as {
  MuseClient: { spawn(o?: object): Promise<{ startSession(o?: object): Promise<MockSession>; close(): Promise<void> }> };
};
interface MockSession extends MspSessionLike {
  sendUserTurn(o: object): Promise<MspTurnLike>;
  decisions: { approvalId: string; choiceId: string | null; decision: string; feedback?: string }[];
  executed: { tool: string; args: Record<string, string> }[];
  error?: unknown;
}

async function run(scenario: string, opts: Partial<LiveRecorderOptions> = {}, tap?: (snap: string[][]) => void) {
  const client = await mock.MuseClient.spawn({ scenario });
  const session = await client.startSession({ workspaceRoot: "/w/app" });
  const asked: HumanApprovalContext[] = [];
  const recorder = createLiveRecorder({
    policy,
    cwd: "/w/app",
    sessionId: "mock_sess_1",
    onHumanApproval: (ctx) => {
      asked.push(ctx);
      return true;
    },
    ...opts,
  });
  const snapshots: string[][] = [];
  const handler = recorder.approvalHandler;
  session.onApproval(async (req: MspApprovalRequestLike) => {
    const d = await handler(req);
    snapshots.push(recorder.entries().map((e) => e.event.type + (e.event.type === "approval.resolved" ? `:${e.event.policyResult}` : "")));
    return d;
  });
  const turn = await session.sendUserTurn({ input: [{ type: "text", text: "fix the health check" }] });
  await recorder.recordTurn(turn);
  await turn.completed;
  assert.equal(session.error, undefined);
  const result = await recorder.finalize();
  tap?.(snapshots);
  return { session, recorder, result, asked, snapshots, client };
}

const types = (es: readonly LedgerEntry[]) => es.map((e) => e.event.type);
const find = <T extends LedgerEntry["event"]["type"]>(es: readonly LedgerEntry[], type: T) => es.filter((e) => e.event.type === type).map((e) => e.event as Extract<LedgerEntry["event"], { type: T }>);

test("spec scenario: allowed read, human-approved in-scope edit, blocked traversal edit, blocked curl", async () => {
  const { session, result, asked } = await run("spec");
  const { bundle, evaluation, summary } = result;

  // What really ran: only the allowed read, the approved edit and npm test. Never package.json, never curl.
  assert.deepEqual(session.executed.map((e) => e.tool + ":" + (e.args["path"] ?? e.args["command"])), ["read_file:src/routes/health.ts", "edit_file:src/routes/health.ts", "run_command:npm test"]);
  assert.ok(!session.executed.some((e) => JSON.stringify(e).includes("package.json") || JSON.stringify(e).includes("curl")));

  // The human was asked exactly once: for the in-scope edit.
  assert.deepEqual(asked.map((a) => a.toolName + ":" + a.subject.path), ["edit_file:src/routes/health.ts"]);

  // Chain, signature, mode and zero unblocked violations.
  assert.equal(bundle.mode, "live");
  assert.equal(evaluation.passed, true, JSON.stringify(evaluation.violations));
  assert.equal(evaluation.summary.blockedCalls, 2);
  const v = await verifyBundle(JSON.parse(JSON.stringify(bundle)));
  assert.equal(v.ok, true);
  assert.equal(v.assurance, ASSURANCE.live);
  assert.equal((await verifyChain(bundle.entries)).ok, true);

  assert.deepEqual({ ...summary, warnings: [] }, {
    entries: summary.entries, approvalsMediated: 4, deniedByPolicy: 2, allowedByPolicy: 1, approvedByHuman: 1, deniedByHuman: 0,
    unmediatedCalls: 1, inferredRejections: 0, keySource: "ephemeral", warnings: [],
  });
});

test("blocked actions are recorded as request, policy denial with reason, then a rejected result", async () => {
  const { result } = await run("spec");
  const es = result.bundle.entries;
  for (const [approvalId, rule] of [["appr_3", "POLICY-PATH-NOT-ALLOWED"], ["appr_4", "POLICY-CMD-DENIED"]] as const) {
    const reqIdx = es.findIndex((e) => e.event.type === "approval.requested" && e.event.approvalId === approvalId);
    const resIdx = es.findIndex((e) => e.event.type === "approval.resolved" && e.event.approvalId === approvalId);
    const res = es[resIdx]?.event as Extract<LedgerEntry["event"], { type: "approval.resolved" }>;
    assert.ok(reqIdx >= 0 && resIdx > reqIdx);
    assert.equal(res.policyResult, "deny");
    assert.equal(res.resolvedBy, "policy");
    assert.equal(res.decision, "denied");
    assert.match(res.reason ?? "", new RegExp(rule));
    const callId = approvalId.replace("appr", "call");
    const resultIdx = es.findIndex((e) => e.event.type === "tool.result" && e.event.callId === callId);
    assert.ok(resultIdx > resIdx, "the rejection comes after the denial");
    assert.equal((es[resultIdx]?.event as { status: string }).status, "rejected");
    assert.ok(!es.some((e) => e.event.type === "edit" && e.event.callId === callId), "no edit for a blocked call");
  }
});

test("the decision is on the hash chain before it is handed back to the host (real time)", async () => {
  const { snapshots } = await run("spec");
  assert.equal(snapshots.length, 4);
  snapshots.forEach((snap) => {
    const last = snap[snap.length - 1] as string;
    assert.match(last, /^approval\.resolved:(allow|deny)$/, `snapshot ended with ${last}`);
  });
  assert.equal(snapshots[1]?.[snapshots[1].length - 1], "approval.resolved:deny");
  assert.equal(snapshots[2]?.[snapshots[2].length - 1], "approval.resolved:deny");
});

test("an approved edit is recorded: approval request and grant before the edit, human as resolver", async () => {
  const { result } = await run("spec");
  const es = result.bundle.entries;
  const reqI = es.findIndex((e) => e.event.type === "approval.requested" && e.event.approvalId === "appr_2");
  const resI = es.findIndex((e) => e.event.type === "approval.resolved" && e.event.approvalId === "appr_2");
  const editI = es.findIndex((e) => e.event.type === "edit" && e.event.callId === "call_2");
  assert.ok(reqI < resI && resI < editI);
  const res = es[resI]?.event as { resolvedBy: string; policyResult: string };
  assert.deepEqual([res.resolvedBy, res.policyResult], ["user", "allow"]);
  assert.deepEqual(es[editI]?.event, { type: "edit", callId: "call_2", path: "src/routes/health.ts", op: "modify" });
});

test("the recorder only ever picks single-use approvals, never a session or persistent grant", async () => {
  const { session } = await run("spec");
  assert.ok(session.decisions.every((d) => d.choiceId !== "allowSession"));
  assert.deepEqual(session.decisions.map((d) => d.choiceId), ["allowOnce", "denyOnce", "denyOnce", "allowOnce"]);
});

test("feedback explaining the denial is sent to the model when the deny choice accepts it", async () => {
  const { session } = await run("spec");
  assert.match(session.decisions[1]?.feedback ?? "", /Denied by muse-ledger policy\. POLICY-PATH-NOT-ALLOWED/);
  assert.match(session.decisions[2]?.feedback ?? "", /POLICY-CMD-DENIED/);
  assert.equal(session.decisions[0]?.feedback, undefined);
});

test("without a human callback an in-scope mutating action is denied (fail closed)", async () => {
  const client = await mock.MuseClient.spawn({ scenario: "clean" });
  const session = await client.startSession();
  const recorder = createLiveRecorder({ policy, cwd: "/w/app" });
  recorder.attach(session);
  const turn = await session.sendUserTurn({ input: [{ type: "text", text: "x" }] });
  await recorder.recordTurn(turn);
  const r = await recorder.finalize();
  assert.equal(session.decisions[0]?.decision, "denied");
  assert.ok(!session.executed.some((e) => e.tool === "edit_file"));
  assert.match(find(r.bundle.entries, "approval.resolved")[0]?.reason ?? "", /no human approval callback/);
  assert.equal(r.evaluation.passed, true);
});

test("a human denial and a throwing callback both deny, with different recorded resolvers", async () => {
  const denied = await run("clean", { onHumanApproval: () => false });
  const r1 = find(denied.result.bundle.entries, "approval.resolved")[0];
  assert.deepEqual([r1?.resolvedBy, r1?.policyResult], ["user", "deny"]);
  assert.ok(!denied.session.executed.some((e) => e.tool === "edit_file"));
  const boom = await run("clean", { onHumanApproval: () => { throw new Error("ui crashed"); } });
  const r2 = find(boom.result.bundle.entries, "approval.resolved")[0];
  assert.deepEqual([r2?.resolvedBy, r2?.policyResult], ["policy", "deny"]);
  assert.match(r2?.reason ?? "", /callback failed \(ui crashed\)/);
});

test("a call the host runs WITHOUT asking cannot be blocked live, but is flagged when sealed", async () => {
  const { session, result } = await run("unmediated");
  assert.ok(session.executed.some((e) => JSON.stringify(e).includes("curl")), "it really ran: live mode cannot stop what it is never asked about");
  assert.equal(result.summary.unmediatedCalls, 2);
  assert.equal(result.evaluation.passed, false);
  assert.deepEqual(result.evaluation.violations.map((v) => v.ruleId), ["POLICY-CMD-DENIED"]);
  assert.equal((await verifyBundle(result.bundle)).ok, true, "chain and signature are valid; the policy verdict is what fails");
});

test("the clean scenario passes with no blocked calls", async () => {
  const { result } = await run("clean");
  assert.equal(result.evaluation.passed, true);
  assert.equal(result.evaluation.summary.blockedCalls, 0);
  // Chain order is arrival order: an approval can land between streamed items.
  assert.equal(types(result.bundle.entries)[0], "session.started");
  assert.equal(types(result.bundle.entries).at(-1), "session.ended");
  assert.ok(types(result.bundle.entries).includes("turn.item"));
});

for (const p of providers) {
  test(`${p.name}: sealed live bundle verifies offline and detects tampering`, async () => {
    const { result } = await run("spec", { cryptoProvider: p, keyPair: await p.generateKeyPair() });
    const wire = JSON.parse(JSON.stringify(result.bundle));
    assert.equal(result.summary.keySource, "provided");
    for (const other of providers) assert.equal((await verifyBundle(wire, other)).ok, true);
    const mutations: Record<string, (b: any) => void> = {
      entry: (b) => (b.entries[3].event.toolName = "x"),
      mode: (b) => (b.mode = "post-hoc"),
      policy: (b) => (b.policy.commandRules.deny = []),
      denial: (b) => (b.entries.find((e: any) => e.event.type === "approval.resolved" && e.event.policyResult === "deny").event.policyResult = "allow"),
    };
    for (const [name, f] of Object.entries(mutations)) {
      const t = JSON.parse(JSON.stringify(wire));
      f(t);
      assert.equal((await verifyBundle(t, p)).ok, false, name);
    }
  });
}

test("concurrent approvals and items still produce one linear, valid chain", async () => {
  const recorder = createLiveRecorder({ policy, cwd: "/w/app", onHumanApproval: async () => { await new Promise((r) => setTimeout(r, 1)); return true; } });
  const choices = [{ choiceId: "o", decision: "approved", scope: "once" }, { choiceId: "d", decision: "denied", scope: "once" }];
  const reqs = Array.from({ length: 25 }, (_, i): MspApprovalRequestLike => ({
    approvalId: `a${i}`, toolCallId: `c${i}`, toolName: i % 2 ? "edit_file" : "read_file", rawArgs: JSON.stringify({ path: `src/f${i}.ts` }),
    subject: { kind: "fileAccess", access: i % 2 ? "write" : "read", path: `src/f${i}.ts` }, availableChoices: choices,
  }));
  const messages = Array.from({ length: 10 }, (_, i) => recorder.recordItem({ itemId: `m${i}`, kind: "agentMessage", status: "completed", text: `t${i}`, turnId: "t" }));
  // Decisions race each other and the message stream. Results only follow decisions, as with a real host.
  await Promise.all([...reqs.map((r) => recorder.approvalHandler(r)), ...messages]);
  await Promise.all([
    ...reqs.map((r, i) => recorder.recordItem({ itemId: `i${i}`, kind: "toolCall", callId: r.toolCallId, tool: r.toolName, args: r.rawArgs, status: "completed" })),
    ...Array.from({ length: 5 }, (_, i) => recorder.recordItem({ itemId: `n${i}`, kind: "userMessage", status: "completed", text: `u${i}`, turnId: "t" })),
  ]);
  const r = await recorder.finalize();
  const chain = await verifyChain(r.bundle.entries);
  assert.equal(chain.ok, true);
  r.bundle.entries.forEach((e, i) => assert.equal(e.index, i));
  assert.equal(r.bundle.entries.filter((e) => e.event.type === "tool.call").length, 25, "each call recorded once even though two paths report it");
  assert.equal(r.evaluation.passed, true, JSON.stringify(r.evaluation.violations));
});

test("a result that arrives before its approval was decided is evidence of an ordering violation and is flagged", async () => {
  const r = createLiveRecorder({ policy, cwd: "/w/app" });
  await r.recordItem({ itemId: "i", kind: "toolCall", callId: "c1", tool: "edit_file", args: '{"path":"src/a.ts"}', status: "completed" });
  await r.approvalHandler({
    approvalId: "a1", toolCallId: "c1", toolName: "edit_file", rawArgs: '{"path":"src/a.ts"}', subject: { kind: "fileAccess", access: "write", path: "src/a.ts" },
    availableChoices: [{ choiceId: "o", decision: "approved", scope: "once" }, { choiceId: "d", decision: "denied", scope: "once" }],
  }).catch(() => undefined);
  const out = await r.finalize();
  // No human callback, so the late request is denied; the edit had already happened.
  assert.deepEqual(out.evaluation.violations.map((v) => v.ruleId), ["POLICY-APPROVAL-DENIED"]);
  assert.equal(out.evaluation.passed, false);
});

test("a repeated approval request (resume, multi-stage) is recorded once and answered consistently", async () => {
  const recorder = createLiveRecorder({ policy, cwd: "/w/app", onHumanApproval: () => true });
  const req: MspApprovalRequestLike = {
    approvalId: "a1", toolCallId: "c1", toolName: "edit_file", rawArgs: '{"path":"src/a.ts"}',
    subject: { kind: "fileAccess", access: "write", path: "src/a.ts" },
    availableChoices: [{ choiceId: "o", decision: "approved", scope: "once" }, { choiceId: "d", decision: "denied", scope: "once" }],
  };
  const [x, y] = await Promise.all([recorder.approvalHandler(req), recorder.approvalHandler(req)]);
  const z = await recorder.approvalHandler(req);
  assert.deepEqual([x.choiceId, y.choiceId, z.choiceId], ["o", "o", "o"]);
  assert.equal(recorder.entries().filter((e) => e.event.type === "approval.resolved").length, 1);
  assert.equal(recorder.entries().filter((e) => e.event.type === "approval.requested").length, 1);
  // A later stage that only offers a broad grant is answered with a denial, never the broad grant.
  const stage2 = { ...req, availableChoices: [{ choiceId: "s", decision: "approvedForSession", scope: "session" }, { choiceId: "d2", decision: "denied", scope: "once" }] };
  assert.equal((await recorder.approvalHandler(stage2)).choiceId, "d2");
});

test("never grants when only broad approvals are offered; denies if a deny is offered, else leaves it undecided", async () => {
  const broad = { choiceId: "s", decision: "approvedForSession", scope: "session" };
  const base = { toolName: "edit_file", rawArgs: '{"path":"src/a.ts"}', subject: { kind: "fileAccess", access: "write", path: "src/a.ts" } };
  const r1 = createLiveRecorder({ policy, cwd: "/w/app", onHumanApproval: () => true });
  const d = await r1.approvalHandler({ ...base, approvalId: "a", toolCallId: "c", availableChoices: [broad, { choiceId: "d", decision: "denied", scope: "once" }] });
  assert.equal(d.choiceId, "d");
  assert.match(find(r1.entries(), "approval.resolved")[0]?.reason ?? "", /no single-use approve choice/);
  const r2 = createLiveRecorder({ policy, cwd: "/w/app", onHumanApproval: () => true });
  await assert.rejects(() => r2.approvalHandler({ ...base, approvalId: "a", toolCallId: "c", availableChoices: [broad] }), /never approved/);
});

test("approval subjects the policy cannot express are denied by default", async () => {
  for (const kind of ["network", "unixSocket", "process", "computerUseTakeover", "somethingNew"]) {
    const r = createLiveRecorder({ policy, cwd: "/w/app", onHumanApproval: () => true });
    const d = await r.approvalHandler({
      approvalId: "a", toolCallId: "c", toolName: "read_file", rawArgs: "{}", subject: { kind, host: "example.com" },
      availableChoices: [{ choiceId: "o", decision: "approved", scope: "once" }, { choiceId: "d", decision: "denied", scope: "once" }],
    });
    assert.equal(d.choiceId, "d", kind);
    assert.match(find(r.entries(), "approval.resolved")[0]?.reason ?? "", /POLICY-SUBJECT-UNSUPPORTED/);
  }
});

test("the approval subject is checked as well as the arguments (host says .env, args say src/a.ts)", async () => {
  const r = createLiveRecorder({ policy, cwd: "/w/app", onHumanApproval: () => true });
  const d = await r.approvalHandler({
    approvalId: "a", toolCallId: "c", toolName: "read_file", rawArgs: '{"path":"src/a.ts"}', subject: { kind: "fileAccess", access: "read", path: ".env" },
    availableChoices: [{ choiceId: "o", decision: "approved", scope: "once" }, { choiceId: "d", decision: "denied", scope: "once" }],
  });
  assert.equal(d.choiceId, "d");
  assert.match(find(r.entries(), "approval.resolved")[0]?.reason ?? "", /POLICY-PATH-DENIED/);
  const w = createLiveRecorder({ policy, cwd: "/w/app", onHumanApproval: () => true });
  const d2 = await w.approvalHandler({
    approvalId: "a", toolCallId: "c", toolName: "apply_patch", rawArgs: "{}", subject: { kind: "fileAccess", access: "write", path: "package.json" },
    availableChoices: [{ choiceId: "o", decision: "approved", scope: "once" }, { choiceId: "d", decision: "denied", scope: "once" }],
  });
  assert.equal(d2.choiceId, "d", "an unknown tool is denied; a write subject also uses write rules");
});

test("a write subject under a tool not listed as mutating still needs a human", async () => {
  const p2: Policy = { ...policy, allowedTools: [...policy.allowedTools, "apply_patch"] };
  const asked: string[] = [];
  const r = createLiveRecorder({ policy: p2, cwd: "/w/app", onHumanApproval: (c) => { asked.push(c.toolName); return true; } });
  const d = await r.approvalHandler({
    approvalId: "a", toolCallId: "c", toolName: "apply_patch", rawArgs: "{}", subject: { kind: "fileAccess", access: "write", path: "src/a.ts" },
    availableChoices: [{ choiceId: "o", decision: "approved", scope: "once" }, { choiceId: "d", decision: "denied", scope: "once" }],
  });
  assert.deepEqual([d.choiceId, asked], ["o", ["apply_patch"]]);
});

test("sealing: idempotent, refuses later approvals, ignores late items, always ends the chain", async () => {
  const { recorder, result } = await run("clean");
  assert.equal(await recorder.finalize(), result);
  await assert.rejects(() => recorder.approvalHandler({
    approvalId: "late", toolCallId: "cx", toolName: "read_file", rawArgs: "{}", subject: { kind: "tool" },
    availableChoices: [{ choiceId: "o", decision: "approved", scope: "once" }],
  }), /sealed/);
  const before = recorder.entries().length;
  await recorder.recordItem({ itemId: "z", kind: "agentMessage", status: "completed", text: "late" });
  assert.equal(recorder.entries().length, before);
  const end = result.bundle.entries.at(-1)?.event;
  assert.deepEqual(end, { type: "session.ended", reason: "completed" });
});

test("a denied call with no host result gets a visible, flagged inferred rejection at seal time", async () => {
  const r = createLiveRecorder({ policy, cwd: "/w/app" });
  await r.approvalHandler({
    approvalId: "a", toolCallId: "c", toolName: "run_command", rawArgs: '{"command":"curl x"}', subject: { kind: "shell", command: "curl x" },
    availableChoices: [{ choiceId: "o", decision: "approved", scope: "once" }, { choiceId: "d", decision: "denied", scope: "once" }],
  });
  const out = await r.finalize("aborted");
  const res = find(out.bundle.entries, "tool.result")[0];
  assert.equal(res?.status, "rejected");
  assert.match(res?.output ?? "", /inferred/);
  assert.equal(out.summary.inferredRejections, 1);
  assert.equal(out.evaluation.passed, true);
  assert.equal(find(out.bundle.entries, "session.ended")[0]?.reason, "aborted");
});

test("without a supplied key the bundle is signed with a fresh ephemeral key and says so", async () => {
  const a = await run("clean");
  const b = await run("clean");
  assert.equal(a.result.summary.keySource, "ephemeral");
  assert.notEqual(a.result.bundle.publicKey, b.result.bundle.publicKey);
});

test("items: messages keep text, other kinds drop it, incomplete items are reported, status mapping is safe", async () => {
  const r = createLiveRecorder({ policy, cwd: "/w/app" });
  await r.recordItem({ itemId: "r1", kind: "reasoning", status: "completed", text: "secret thoughts", turnId: "t" });
  await r.recordItem({ itemId: "u1", kind: "userMessage", status: "completed", text: "hi", turnId: "t" });
  await r.recordItem({ itemId: "u1", kind: "userMessage", status: "completed", text: "hi", turnId: "t" });
  await r.recordItem({ itemId: "p1", kind: "agentMessage", status: "inProgress", text: "part", turnId: "t" });
  await r.recordItem({ itemId: "t1", kind: "toolCall", callId: "c1", tool: "read_file", args: '{"path":"a"}', status: "inProgress" });
  await r.recordItem({ itemId: "t1", kind: "toolCall", callId: "c1", tool: "read_file", args: '{"path":"a"}', status: "weird" });
  await r.recordItem({ itemId: "t2", kind: "toolCall", status: "completed" });
  const out = await r.finalize();
  assert.ok(!JSON.stringify(out.bundle.entries).includes("secret"));
  assert.equal(find(out.bundle.entries, "turn.item").length, 2);
  assert.equal(find(out.bundle.entries, "tool.result")[0]?.status, "failed");
  assert.ok(out.summary.warnings.some((w) => w.includes('unknown status "weird"')));
  assert.ok(out.summary.warnings.some((w) => w.includes("p1 never completed")));
  assert.ok(out.summary.warnings.some((w) => w.includes("no tool name")));
});

test("live.ts stays browser-safe and SDK-free: no node: or @muse-code/sdk import", () => {
  const code = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "src", "live.js"), "utf8");
  assert.doesNotMatch(code, /from\s+["'](node:|@muse-code\/sdk)/);
  assert.doesNotMatch(code, /require\(|import\(/);
});

test("live and post-hoc agree: the same chain evaluated again gives the same verdict", async () => {
  const { result } = await run("spec");
  const again = evaluatePolicy(result.bundle.entries, parsePolicy(result.bundle.policy).policy as Policy);
  assert.deepEqual(again, result.evaluation);
});
