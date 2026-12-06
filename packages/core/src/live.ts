/**
 * Live session recorder.
 *
 * Wraps an MSP session (the shape exposed by @muse-code/sdk 1.4.25) WITHOUT
 * importing the SDK: the interfaces below are structural, so this module stays
 * browser-safe and the SDK stays an optional peer. Pass any object that
 * satisfies them (the real Session, or a mock in tests).
 *
 * What is enforced live: every approval the host asks this client to decide is
 * checked against the policy BEFORE a decision is returned, the decision is
 * appended to the hash chain BEFORE it is returned, and items are appended as
 * they arrive. What is not: anything the host does without asking (host-side
 * allow rules, other processes, OS or filesystem effects). Those are recorded
 * when visible and judged by the same policy engine when the session is sealed.
 *
 * The live check reuses evaluatePolicy, so live and post-hoc verdicts cannot drift.
 */
import { appendEntry } from "./chain.js";
import { createBundle, type ProofBundle } from "./bundle.js";
import type { Json } from "./canonical.js";
import { webCryptoProvider, type CryptoProvider, type KeyPair } from "./crypto.js";
import { evaluatePolicy, toolPaths, type Policy, type PolicyEvaluationResult, type PolicyViolation } from "./policy.js";
import type { ApprovalSubject, LedgerEntry, MspEvent, ToolStatus } from "./schema.js";

// ---------------------------------------------------------------- structural MSP types

export interface MspApprovalChoiceLike {
  readonly choiceId: string;
  /** `approved`, `approvedForSession`, `approvedPolicyAmendment`, `denied`, `deniedPolicyAmendment`, `timedOut`, `abort` (open set). */
  readonly decision: string;
  /** `once`, `session`, `localPersistent` (open set). */
  readonly scope?: string;
  readonly acceptsFeedback?: boolean;
  readonly label?: string;
}

export interface MspApprovalRequestLike {
  readonly approvalId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly turnId?: string;
  readonly rawArgs: string;
  readonly subject: {
    readonly kind: string;
    readonly access?: string;
    readonly path?: string;
    readonly command?: string;
    readonly host?: string;
  };
  readonly availableChoices: readonly MspApprovalChoiceLike[];
}

export interface MspApprovalDecisionLike {
  readonly choiceId: string;
  readonly feedback?: string;
}
export type MspApprovalHandler = (request: MspApprovalRequestLike) => Promise<MspApprovalDecisionLike>;

export interface MspItemLike {
  readonly itemId: string;
  /**
   * `unknown` on purpose: the SDK's DeepReadonly turns its open string unions
   * (`string & {}`) into object types, so a real FoldedItem is not assignable
   * to `string` here. Runtime values are strings and are coerced below.
   */
  readonly kind: unknown;
  readonly status?: unknown;
  readonly turnId?: string | null;
  readonly callId?: string;
  readonly tool?: string;
  readonly args?: string;
  readonly text?: string;
}

export interface MspTurnLike {
  items(): AsyncIterable<MspItemLike>;
  readonly completed: PromiseLike<unknown>;
}

/** The part of an MSP session the recorder needs. The SDK's Session satisfies it. */
export interface MspSessionLike {
  onApproval(handler: MspApprovalHandler): void;
}

// ---------------------------------------------------------------- options and results

export interface HumanApprovalContext {
  readonly approvalId: string;
  readonly callId: string;
  readonly toolName: string;
  readonly subject: MspApprovalRequestLike["subject"];
  readonly rawArgs: string;
}

export interface LiveRecorderOptions {
  readonly policy: Policy;
  readonly cryptoProvider?: CryptoProvider;
  /** Signing key. When omitted an ephemeral key is generated at seal time and reported as such. */
  readonly keyPair?: KeyPair;
  /** Decide in-scope actions that need a human. Without it such actions are denied (fail closed). */
  readonly onHumanApproval?: (ctx: HumanApprovalContext) => boolean | Promise<boolean>;
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly model?: string;
  readonly now?: () => Date;
}

export interface LiveSummary {
  readonly entries: number;
  /** Approvals decided by the policy hook. */
  readonly approvalsMediated: number;
  readonly deniedByPolicy: number;
  readonly allowedByPolicy: number;
  readonly approvedByHuman: number;
  readonly deniedByHuman: number;
  /** Tool calls that never went through the approval hook (the host ran them without asking). Not enforced live. */
  readonly unmediatedCalls: number;
  /** Denied calls whose rejection was inferred at seal time because the host never reported a result. */
  readonly inferredRejections: number;
  readonly keySource: "provided" | "ephemeral";
  readonly warnings: readonly string[];
}

export interface LiveResult {
  readonly bundle: ProofBundle;
  readonly evaluation: PolicyEvaluationResult;
  readonly summary: LiveSummary;
}

export interface LiveRecorder {
  /** Pass to `session.onApproval`, or to `resumeSession({ onApproval })`. */
  readonly approvalHandler: MspApprovalHandler;
  /** Convenience: `session.onApproval(approvalHandler)`. */
  attach(session: MspSessionLike): void;
  /** Append one streamed item (idempotent per item and per call). */
  recordItem(item: MspItemLike): Promise<void>;
  /** Consume `turn.items()` to the end, appending each item. */
  recordTurn(turn: MspTurnLike): Promise<void>;
  /** Entries appended so far (a copy). */
  entries(): readonly LedgerEntry[];
  /** Append `session.ended`, evaluate the policy over the whole chain and seal a signed `mode: "live"` bundle. Idempotent. */
  finalize(reason?: string): Promise<LiveResult>;
}

// ---------------------------------------------------------------- helpers

const TERMINAL: Record<string, ToolStatus> = { completed: "completed", failed: "failed", cancelled: "cancelled", rejected: "rejected", timedOut: "timedOut" };
const UNSUPPORTED_SUBJECTS = new Set(["network", "unixSocket", "process", "computerUseTakeover"]);
const SUPPORTED_SUBJECTS = new Set(["shell", "fileAccess", "tool"]);

interface Verdict {
  readonly allow: boolean;
  readonly resolvedBy: "policy" | "user";
  readonly reason?: string;
}

function pickChoice(choices: readonly MspApprovalChoiceLike[], allow: boolean): MspApprovalChoiceLike | undefined {
  const once = (c: MspApprovalChoiceLike) => c.scope === undefined || c.scope === "once";
  if (allow) {
    // Only a single-use approve. Session or persistent grants would let later calls skip this hook.
    return choices.find((c) => c.decision === "approved" && once(c));
  }
  return (
    choices.find((c) => c.decision === "denied" && once(c)) ??
    choices.find((c) => c.decision.startsWith("denied") && once(c)) ??
    choices.find((c) => c.decision === "abort")
  );
}

function editOp(toolName: string): "create" | "modify" | "delete" {
  return /delete|remove/i.test(toolName) ? "delete" : "modify";
}

/** Policy findings for an approval request. Approval and integrity rules are not scope, so they are ignored here. */
function scopeFindings(policy: Policy, cwd: string | undefined, req: MspApprovalRequestLike): PolicyViolation[] {
  const events: MspEvent[] = [];
  if (cwd !== undefined) events.push({ type: "session.started", sessionId: "precheck", cwd });
  const call = (callId: string, args: string): MspEvent => ({ type: "tool.call", turnId: "precheck", callId, toolName: req.toolName, args });
  events.push(call("c0", req.rawArgs));
  const { path, command, access } = req.subject;
  if (path !== undefined) {
    if (access === "write") events.push({ type: "edit", callId: "c0", path, op: "modify" });
    else events.push(call("c1", JSON.stringify({ path })));
  }
  if (command !== undefined) events.push(call("c2", JSON.stringify({ command })));
  const result = evaluatePolicy(events.map((event) => ({ event })), policy);
  const seen = new Set<string>();
  return result.violations.filter((v) => {
    if (v.ruleId.startsWith("POLICY-APPROVAL-") || v.ruleId.startsWith("POLICY-INTEGRITY-")) return false;
    const k = v.ruleId + v.message;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

// ---------------------------------------------------------------- recorder

class Recorder implements LiveRecorder {
  readonly approvalHandler: MspApprovalHandler = (req) => this.handleApproval(req);

  private readonly provider: CryptoProvider;
  private readonly now: () => Date;
  private chain: LedgerEntry[] = [];
  private tail: Promise<unknown> = Promise.resolve();
  private started = false;
  private closing = false;
  private sealed: Promise<LiveResult> | undefined;

  private readonly calls = new Set<string>();
  private readonly results = new Set<string>();
  private readonly items = new Set<string>();
  private readonly pendingItems = new Set<string>();
  private readonly verdicts = new Map<string, Promise<Verdict>>();
  private readonly mediatedCalls = new Set<string>();
  private readonly deniedCalls = new Set<string>();
  private readonly toolOf = new Map<string, string>();
  private readonly argsOf = new Map<string, string>();
  private readonly warnings: string[] = [];
  private cwd: string | undefined;
  private counts = { policyDeny: 0, policyAllow: 0, humanAllow: 0, humanDeny: 0, inferred: 0 };

  constructor(private readonly o: LiveRecorderOptions) {
    this.provider = o.cryptoProvider ?? webCryptoProvider;
    this.now = o.now ?? (() => new Date());
    this.cwd = o.cwd;
  }

  attach(session: MspSessionLike): void {
    session.onApproval(this.approvalHandler);
  }

  entries(): readonly LedgerEntry[] {
    return [...this.chain];
  }

  // Appends are serialized so concurrent events always produce one linear, verifiable chain.
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(fn);
    this.tail = run.catch(() => undefined);
    return run;
  }

  private async push(event: MspEvent): Promise<void> {
    const add = async (e: MspEvent) => {
      this.chain.push(await appendEntry(this.chain[this.chain.length - 1], { timestamp: this.now().toISOString(), event: e }, this.provider));
    };
    if (!this.started) {
      this.started = true;
      await add({
        type: "session.started",
        sessionId: this.o.sessionId ?? "live",
        ...(this.o.cwd !== undefined ? { cwd: this.o.cwd } : {}),
        ...(this.o.model !== undefined ? { model: this.o.model } : {}),
      });
    }
    await add(event);
  }

  private append(event: MspEvent): Promise<void> {
    if (this.closing) return Promise.reject(new Error("muse-ledger recorder is sealed; no more events can be recorded"));
    return this.enqueue(() => this.push(event));
  }

  private async ensureCall(callId: string, toolName: string, args: string, turnId: string): Promise<void> {
    if (this.calls.has(callId)) return;
    this.calls.add(callId);
    this.toolOf.set(callId, toolName);
    this.argsOf.set(callId, args);
    await this.append({ type: "tool.call", turnId, callId, toolName, args });
  }

  // ---- approvals

  private handleApproval(req: MspApprovalRequestLike): Promise<MspApprovalDecisionLike> {
    if (this.closing) return Promise.reject(new Error("muse-ledger recorder is sealed; leaving the approval undecided (never approved)"));
    let verdict = this.verdicts.get(req.approvalId);
    if (!verdict) {
      verdict = this.decideAndRecord(req);
      this.verdicts.set(req.approvalId, verdict);
    }
    return verdict.then((v) => this.answer(req, v));
  }

  private async decideAndRecord(req: MspApprovalRequestLike): Promise<Verdict> {
    this.mediatedCalls.add(req.toolCallId);
    await this.ensureCall(req.toolCallId, req.toolName, req.rawArgs, req.turnId ?? "unknown");
    const subject: ApprovalSubject = {
      kind: req.subject.kind,
      ...(req.subject.access !== undefined ? { access: req.subject.access } : {}),
      ...(req.subject.path !== undefined ? { path: req.subject.path } : {}),
      ...(req.subject.command !== undefined ? { command: req.subject.command } : {}),
      ...(req.subject.host !== undefined ? { host: req.subject.host } : {}),
    };
    await this.append({ type: "approval.requested", approvalId: req.approvalId, callId: req.toolCallId, toolName: req.toolName, subject });

    const verdict = await this.decide(req);
    if (!verdict.allow) this.deniedCalls.add(req.toolCallId);
    const choice = pickChoice(req.availableChoices, verdict.allow);
    const fixed: Verdict =
      verdict.allow && !choice
        ? { allow: false, resolvedBy: "policy", reason: "the host offered no single-use approve choice, so approval cannot be granted without creating a standing grant" }
        : verdict;
    if (!fixed.allow) this.deniedCalls.add(req.toolCallId);
    if (fixed.resolvedBy === "policy") fixed.allow ? this.counts.policyAllow++ : this.counts.policyDeny++;
    else fixed.allow ? this.counts.humanAllow++ : this.counts.humanDeny++;

    const shown = (fixed.allow ? pickChoice(req.availableChoices, true) : pickChoice(req.availableChoices, false))?.decision ?? (fixed.allow ? "approved" : "denied");
    // The decision is on the chain before it is handed back to the host.
    await this.append({
      type: "approval.resolved",
      approvalId: req.approvalId,
      decision: shown,
      policyResult: fixed.allow ? "allow" : "deny",
      resolvedBy: fixed.resolvedBy,
      ...(fixed.reason !== undefined ? { reason: fixed.reason } : {}),
    });
    return fixed;
  }

  private async decide(req: MspApprovalRequestLike): Promise<Verdict> {
    const kind = req.subject.kind;
    if (UNSUPPORTED_SUBJECTS.has(kind) || !SUPPORTED_SUBJECTS.has(kind)) {
      return { allow: false, resolvedBy: "policy", reason: `POLICY-SUBJECT-UNSUPPORTED: policies have no rules for "${kind}" approvals, so they are denied by default` };
    }
    const findings = scopeFindings(this.o.policy, this.cwd, req);
    if (findings.length > 0) {
      const first = findings[0] as PolicyViolation;
      return { allow: false, resolvedBy: "policy", reason: `${first.ruleId}: ${first.message}` };
    }
    const needsHuman = this.o.policy.requireApprovalFor.includes(req.toolName) || req.subject.access === "write";
    if (!needsHuman) return { allow: true, resolvedBy: "policy" };
    if (!this.o.onHumanApproval) {
      return { allow: false, resolvedBy: "policy", reason: "this action requires human approval and no human approval callback is configured (fail closed)" };
    }
    try {
      const ok = await this.o.onHumanApproval({
        approvalId: req.approvalId,
        callId: req.toolCallId,
        toolName: req.toolName,
        subject: req.subject,
        rawArgs: req.rawArgs,
      });
      return ok ? { allow: true, resolvedBy: "user" } : { allow: false, resolvedBy: "user", reason: "denied by the human approver" };
    } catch (e) {
      return { allow: false, resolvedBy: "policy", reason: `human approval callback failed (${e instanceof Error ? e.message : String(e)}); denied (fail closed)` };
    }
  }

  private answer(req: MspApprovalRequestLike, v: Verdict): MspApprovalDecisionLike {
    // A later stage of a multi-stage approval reuses the verdict. If this stage has no
    // single-use approve choice, fall back to a denial rather than any broader grant.
    const wantAllow = v.allow && pickChoice(req.availableChoices, true) !== undefined;
    const choice = pickChoice(req.availableChoices, wantAllow);
    if (!choice) throw new Error(`no ${wantAllow ? "approve" : "deny"} choice is offered for approval ${req.approvalId}; leaving it undecided (never approved)`);
    return choice.acceptsFeedback && !wantAllow && v.reason !== undefined
      ? { choiceId: choice.choiceId, feedback: `Denied by muse-ledger policy. ${v.reason}` }
      : { choiceId: choice.choiceId };
  }

  // ---- items

  async recordItem(raw: MspItemLike): Promise<void> {
    const item = { ...raw, kind: String(raw.kind), status: raw.status === undefined ? undefined : String(raw.status) };
    if (this.closing) {
      this.warnings.push(`item ${item.itemId} arrived after the session was sealed and was not recorded`);
      return;
    }
    const turnId = item.turnId ?? "unknown";
    if (item.kind === "toolCall") {
      const tool = item.tool;
      if (!tool) {
        this.warnings.push(`toolCall item ${item.itemId} has no tool name and was not recorded`);
        return;
      }
      const callId = item.callId ?? item.itemId;
      await this.ensureCall(callId, tool, item.args ?? "", turnId);
      const status = item.status === undefined ? undefined : (TERMINAL[item.status] ?? (item.status === "inProgress" ? undefined : "failed"));
      if (status === undefined || this.results.has(callId)) return;
      if (item.status !== undefined && !(item.status in TERMINAL)) this.warnings.push(`tool call ${callId} ended with unknown status "${item.status}", recorded as failed`);
      this.results.add(callId);
      if (status === "completed" && this.o.policy.requireApprovalFor.includes(tool)) {
        // MSP has no edit event; an edit is inferred from a completed mutating call.
        for (const path of toolPaths(item.args ?? this.argsOf.get(callId) ?? "")) {
          await this.append({ type: "edit", callId, path, op: editOp(tool) });
        }
      }
      await this.append({ type: "tool.result", callId, status });
      return;
    }
    const terminal = item.status !== undefined && item.status !== "inProgress";
    if (!terminal) {
      this.pendingItems.add(item.itemId);
      return;
    }
    if (this.items.has(item.itemId)) return;
    this.items.add(item.itemId);
    this.pendingItems.delete(item.itemId);
    const text = item.kind === "userMessage" || item.kind === "agentMessage" ? item.text : undefined;
    await this.append({ type: "turn.item", turnId, itemId: item.itemId, itemKind: item.kind, ...(text !== undefined ? { text } : {}) });
  }

  async recordTurn(turn: MspTurnLike): Promise<void> {
    for await (const item of turn.items()) await this.recordItem(item);
  }

  // ---- seal

  finalize(reason = "completed"): Promise<LiveResult> {
    this.sealed ??= this.seal(reason);
    return this.sealed;
  }

  private async seal(reason: string): Promise<LiveResult> {
    this.closing = true; // new approvals are refused from here on
    await this.tail;
    await this.enqueue(async () => {
      for (const callId of this.deniedCalls) {
        if (this.results.has(callId)) continue;
        this.results.add(callId);
        this.counts.inferred++;
        await this.push({ type: "tool.result", callId, status: "rejected", output: "recorded by muse-ledger: approval was denied and the host reported no result (rejection inferred)" });
      }
      for (const id of this.pendingItems) this.warnings.push(`item ${id} never completed and was not recorded`);
      await this.push({ type: "session.ended", reason });
    });

    const evaluation = evaluatePolicy(this.chain, this.o.policy);
    const keyPair = this.o.keyPair ?? (await this.provider.generateKeyPair());
    const bundle = await createBundle({ mode: "live", entries: this.chain, policy: this.o.policy as unknown as Json, keyPair }, this.provider);
    const unmediated = [...this.calls].filter((c) => !this.mediatedCalls.has(c)).length;
    return {
      bundle,
      evaluation,
      summary: {
        entries: this.chain.length,
        approvalsMediated: this.verdicts.size,
        deniedByPolicy: this.counts.policyDeny,
        allowedByPolicy: this.counts.policyAllow,
        approvedByHuman: this.counts.humanAllow,
        deniedByHuman: this.counts.humanDeny,
        unmediatedCalls: unmediated,
        inferredRejections: this.counts.inferred,
        keySource: this.o.keyPair ? "provided" : "ephemeral",
        warnings: this.warnings,
      },
    };
  }
}

export function createLiveRecorder(options: LiveRecorderOptions): LiveRecorder {
  return new Recorder(options);
}
