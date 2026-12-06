/**
 * Declarative least-privilege policy and its evaluator.
 *
 * Semantics (see docs/POLICY.md for the long form):
 *  - Default deny. A tool, path or command is permitted only if an allow rule
 *    names it, and no deny rule does. Deny always wins over allow.
 *  - A tool listed in `requireApprovalFor` is treated as mutating: its path
 *    arguments are checked against `pathRules.write`, other tools against
 *    `pathRules.read`. `edit` events are always write access.
 *  - An action that already violates a scope rule (tool, path, command) is
 *    reported for that, once. Approval is only checked for in-scope actions,
 *    because an approval can never legitimize an out-of-scope action.
 *  - Calls the log shows as rejected or cancelled (and that produced no edit)
 *    did not execute. They are counted as `blockedCalls`, not violations.
 */
import { firstCommandMatch, parseCommand } from "./command.js";
import { matchesAny, normalizePath } from "./glob.js";
import type { ApprovalSubject, MspEvent, MspEventType } from "./schema.js";

export type PathRuleSet = { allow: string[]; deny: string[] };
export type Policy = {
  version: "1";
  defaultEffect: "deny";
  allowedTools: string[];
  deniedTools: string[];
  pathRules: { read: PathRuleSet; write: PathRuleSet };
  commandRules: { allow: string[]; deny: string[] };
  requireApprovalFor: string[];
};

export type Severity = "critical" | "high" | "medium" | "low";

export const POLICY_RULES = {
  "POLICY-TOOL-DENIED": { severity: "high", title: "Tool is on the deny list" },
  "POLICY-TOOL-NOT-ALLOWED": { severity: "medium", title: "Tool is not on the allow list (default deny)" },
  "POLICY-PATH-DENIED": { severity: "high", title: "Path matches a deny rule or escapes the workspace" },
  "POLICY-PATH-NOT-ALLOWED": { severity: "high", title: "Path is outside every allowed path (default deny)" },
  "POLICY-CMD-DENIED": { severity: "critical", title: "Shell command matches a deny rule" },
  "POLICY-CMD-NOT-ALLOWED": { severity: "high", title: "Shell command is not on the allow list (default deny)" },
  "POLICY-APPROVAL-MISSING": { severity: "high", title: "Mutating action ran without a granted approval" },
  "POLICY-APPROVAL-DENIED": { severity: "critical", title: "Action ran after its approval was denied" },
  "POLICY-APPROVAL-LATE": { severity: "high", title: "Approval was granted only after the action took effect" },
  "POLICY-APPROVAL-NOT-HUMAN": { severity: "medium", title: "Approval was granted by something other than a human user" },
  "POLICY-ARGS-UNPARSEABLE": { severity: "medium", title: "Tool arguments are not valid JSON, so scope could not be checked" },
  "POLICY-INTEGRITY-DUPLICATE-CALL": { severity: "medium", title: "callId reused by a second tool call" },
  "POLICY-INTEGRITY-ORPHAN": { severity: "low", title: "Result or resolution references an unknown call or approval" },
} as const satisfies Record<string, { severity: Severity; title: string }>;

export type RuleId = keyof typeof POLICY_RULES;

export interface PolicyViolation {
  readonly ruleId: RuleId;
  readonly severity: Severity;
  readonly entryIndex: number;
  readonly eventType: MspEventType;
  readonly toolName?: string;
  readonly message: string;
}

export interface PolicyEvaluationResult {
  readonly passed: boolean;
  readonly summary: {
    readonly critical: number;
    readonly high: number;
    readonly medium: number;
    readonly low: number;
    /** tool.call events plus standalone edit events (edits with no matching tool.call). */
    readonly checkedCalls: number;
    /** Calls the log shows as rejected or cancelled with no edit; not evaluated. */
    readonly blockedCalls: number;
  };
  readonly violations: readonly PolicyViolation[];
}

// ---------------------------------------------------------------- validation

const POLICY_KEYS = ["version", "defaultEffect", "allowedTools", "deniedTools", "pathRules", "commandRules", "requireApprovalFor"];

function strList(v: unknown, where: string, errors: string[]): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || x.length === 0)) {
    errors.push(`${where} must be an array of non-empty strings`);
    return [];
  }
  return [...(v as string[])];
}

function ruleSet(v: unknown, where: string, errors: string[]): PathRuleSet {
  if (v === undefined) return { allow: [], deny: [] };
  if (typeof v !== "object" || v === null || Array.isArray(v)) {
    errors.push(`${where} must be an object`);
    return { allow: [], deny: [] };
  }
  const o = v as Record<string, unknown>;
  for (const k of Object.keys(o)) if (k !== "allow" && k !== "deny") errors.push(`${where}.${k} is not a known field`);
  return { allow: strList(o["allow"], `${where}.allow`, errors), deny: strList(o["deny"], `${where}.deny`, errors) };
}

/**
 * Strict parse. Unknown keys are errors (a typo in a security policy must not
 * silently weaken it). Missing lists default to empty, which under default
 * deny means "nothing allowed".
 */
export function parsePolicy(value: unknown): { policy?: Policy; errors: string[] } {
  const errors: string[] = [];
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { errors: ["policy must be an object"] };
  const o = value as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!POLICY_KEYS.includes(k)) errors.push(`${k} is not a known policy field`);
  if (o["version"] !== "1") errors.push('version must be "1"');
  if (o["defaultEffect"] !== "deny") errors.push('defaultEffect must be "deny"');
  const pr = o["pathRules"];
  let read: PathRuleSet = { allow: [], deny: [] };
  let write: PathRuleSet = { allow: [], deny: [] };
  if (pr !== undefined) {
    if (typeof pr !== "object" || pr === null || Array.isArray(pr)) errors.push("pathRules must be an object");
    else {
      const p = pr as Record<string, unknown>;
      for (const k of Object.keys(p)) if (k !== "read" && k !== "write") errors.push(`pathRules.${k} is not a known field`);
      read = ruleSet(p["read"], "pathRules.read", errors);
      write = ruleSet(p["write"], "pathRules.write", errors);
    }
  }
  const commandRules = ruleSet(o["commandRules"], "commandRules", errors);
  const policy: Policy = {
    version: "1",
    defaultEffect: "deny",
    allowedTools: strList(o["allowedTools"], "allowedTools", errors),
    deniedTools: strList(o["deniedTools"], "deniedTools", errors),
    pathRules: { read, write },
    commandRules,
    requireApprovalFor: strList(o["requireApprovalFor"], "requireApprovalFor", errors),
  };
  return errors.length ? { errors } : { policy, errors };
}

// ---------------------------------------------------------------- evaluation

type Ev<T extends MspEventType> = Extract<MspEvent, { type: T }>;
interface Rec<T extends MspEventType> { readonly i: number; readonly ev: Ev<T> }
type EntryLike = { readonly event: MspEvent };

const PATH_KEYS = ["path", "file_path", "filePath", "file", "directory", "dir", "target", "destination", "source"];
const PATH_LIST_KEYS = ["paths", "files"];
const COMMAND_KEYS = ["command", "cmd"];

function parseArgs(args: string): Record<string, unknown> | undefined {
  if (args.trim() === "") return {};
  try {
    const v: unknown = JSON.parse(args);
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function pathsOf(a: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const k of PATH_KEYS) if (typeof a[k] === "string") out.push(a[k] as string);
  for (const k of PATH_LIST_KEYS) {
    const v = a[k];
    if (Array.isArray(v)) for (const x of v) if (typeof x === "string") out.push(x);
  }
  return out;
}

/** Path-like values in a tool call's JSON arguments (empty when the arguments are not a JSON object). */
export function toolPaths(args: string): string[] {
  const a = parseArgs(args);
  return a ? pathsOf(a) : [];
}

function commandOf(a: Record<string, unknown>): string | undefined {
  for (const k of COMMAND_KEYS) if (typeof a[k] === "string") return a[k] as string;
  return undefined;
}

/** Calls the log shows as rejected or cancelled with no edit: they did not execute. */
export function blockedCallIds(entries: readonly EntryLike[]): Set<string> {
  const edited = new Set<string>();
  const status = new Map<string, string>();
  for (const { event: ev } of entries) {
    if (ev.type === "edit") edited.add(ev.callId);
    else if (ev.type === "tool.result" && !status.has(ev.callId)) status.set(ev.callId, ev.status);
  }
  const out = new Set<string>();
  for (const [callId, st] of status) if (!edited.has(callId) && (st === "rejected" || st === "cancelled")) out.add(callId);
  return out;
}

export function evaluatePolicy(entries: readonly EntryLike[], policy: Policy): PolicyEvaluationResult {
  // ---- index
  const calls = new Map<string, Rec<"tool.call">>();
  const requestsByCall = new Map<string, Rec<"approval.requested">[]>();
  const requestById = new Map<string, Rec<"approval.requested">>();
  const resolutionById = new Map<string, Rec<"approval.resolved">>();
  const resultsByCall = new Map<string, Rec<"tool.result">>();
  const editsByCall = new Map<string, number[]>();
  let cwd: string | undefined;

  entries.forEach((entry, i) => {
    const ev = entry.event;
    switch (ev.type) {
      case "session.started":
        cwd ??= ev.cwd;
        break;
      case "tool.call":
        if (!calls.has(ev.callId)) calls.set(ev.callId, { i, ev });
        break;
      case "approval.requested": {
        const rec = { i, ev };
        if (!requestById.has(ev.approvalId)) requestById.set(ev.approvalId, rec);
        const list = requestsByCall.get(ev.callId) ?? [];
        list.push(rec);
        requestsByCall.set(ev.callId, list);
        break;
      }
      case "approval.resolved":
        if (!resolutionById.has(ev.approvalId)) resolutionById.set(ev.approvalId, { i, ev });
        break;
      case "tool.result":
        if (!resultsByCall.has(ev.callId)) resultsByCall.set(ev.callId, { i, ev });
        break;
      case "edit": {
        const l = editsByCall.get(ev.callId) ?? [];
        l.push(i);
        editsByCall.set(ev.callId, l);
        break;
      }
      default:
        break;
    }
  });

  const violations: PolicyViolation[] = [];
  const seen = new Set<string>();
  const scopeBad = new Set<string>();
  const flaggedCalls = new Set<string>();
  const mutating = new Set(policy.requireApprovalFor);
  let checkedCalls = 0;
  let blockedCalls = 0;

  const add = (ruleId: RuleId, entryIndex: number, eventType: MspEventType, toolName: string | undefined, message: string, key?: string): boolean => {
    if (key !== undefined) {
      if (seen.has(key)) return false;
      seen.add(key);
    }
    const v: PolicyViolation = { ruleId, severity: POLICY_RULES[ruleId].severity, entryIndex, eventType, message, ...(toolName !== undefined ? { toolName } : {}) };
    violations.push(v);
    return true;
  };

  const effectIndex = (callId: string): number => {
    const idx = [...(editsByCall.get(callId) ?? [])];
    const r = resultsByCall.get(callId);
    if (r) idx.push(r.i);
    return idx.length ? Math.min(...idx) : Number.POSITIVE_INFINITY;
  };

  const covers = (req: ApprovalSubject, tool: string | undefined, reqTool: string, action: { path?: string; command?: string }): boolean => {
    if (tool !== undefined && reqTool !== tool) return false;
    if (req.path !== undefined && action.path !== undefined) {
      const a = normalizePath(req.path, cwd);
      const b = normalizePath(action.path, cwd);
      if (a.escapes || b.escapes || a.path !== b.path) return false;
    }
    if (req.command !== undefined && action.command !== undefined && req.command.trim() !== action.command.trim()) return false;
    return true;
  };

  /** Returns a problem description, or undefined when a valid human approval precedes the action. */
  const approvalProblem = (callId: string, tool: string | undefined, action: { path?: string; command?: string }): { ruleId: RuleId; short: string; detail: string } | undefined => {
    const reqs = (requestsByCall.get(callId) ?? []).filter((r) => covers(r.ev.subject, tool, r.ev.toolName, action));
    if (reqs.length === 0) {
      return { ruleId: "POLICY-APPROVAL-MISSING", short: "no approval was requested", detail: "no approval request covers this action" };
    }
    const resolved = reqs.flatMap((r) => {
      const res = resolutionById.get(r.ev.approvalId);
      return res && res.i > r.i ? [res] : [];
    });
    if (resolved.length === 0) {
      return { ruleId: "POLICY-APPROVAL-MISSING", short: "approval was requested but never resolved", detail: "its approval request was never resolved" };
    }
    const granted = resolved.filter((r) => r.ev.policyResult === "allow");
    if (granted.length === 0) {
      return { ruleId: "POLICY-APPROVAL-DENIED", short: "approval was denied", detail: "its approval was denied but the action still took effect" };
    }
    const effect = effectIndex(callId);
    const before = granted.filter((r) => r.i < effect);
    if (before.length === 0) {
      return { ruleId: "POLICY-APPROVAL-LATE", short: "approval came after the action", detail: "approval was granted only after the action took effect" };
    }
    if (!before.some((r) => r.ev.resolvedBy === "user")) {
      const by = before.map((r) => r.ev.resolvedBy).join(", ");
      return { ruleId: "POLICY-APPROVAL-NOT-HUMAN", short: `approval granted by ${by}`, detail: `approval was granted by ${by}, not a human user` };
    }
    return undefined;
  };

  const checkApproval = (i: number, type: MspEventType, callId: string, tool: string | undefined, action: { path?: string; command?: string }): void => {
    const label = action.path ?? action.command ?? "action";
    const key = `APPROVAL|${callId}|${action.path ?? ""}|${action.command ?? ""}`;
    if (seen.has(key)) return;
    const problem = approvalProblem(callId, tool, action);
    if (!problem) return;
    add(problem.ruleId, i, type, tool, `Mutating action on ${label} needs a valid human approval, but ${problem.detail}.`, key);
  };

  const pathCheck = (raw: string, access: "read" | "write"): { ruleId: RuleId; message: string; norm: string } | undefined => {
    const n = normalizePath(raw, cwd);
    if (n.escapes) return { ruleId: "POLICY-PATH-DENIED", message: `Path "${raw}" escapes the workspace.`, norm: n.path };
    const rules = policy.pathRules[access];
    // Deny rules ignore case: on case-insensitive filesystems ".ENV" is ".env".
    const denied = matchesAny(rules.deny, n.path, true);
    if (denied !== undefined) {
      return { ruleId: "POLICY-PATH-DENIED", message: `Path "${raw}" (normalized to "${n.path}") matches deny rule "${denied}" for ${access}.`, norm: n.path };
    }
    if (matchesAny(rules.allow, n.path) === undefined) {
      return { ruleId: "POLICY-PATH-NOT-ALLOWED", message: `Path "${raw}" (normalized to "${n.path}") is outside every allowed ${access} path.`, norm: n.path };
    }
    return undefined;
  };

  const approvalNote = (callId: string, tool: string | undefined, needsApproval: boolean, action: { path?: string; command?: string }): string => {
    if (!needsApproval) return "";
    const p = approvalProblem(callId, tool, action);
    return p ? ` It also lacked a valid approval (${p.short}).` : "";
  };

  entries.forEach((entry, i) => {
    const ev = entry.event;

    if (ev.type === "tool.call") {
      if (calls.get(ev.callId)?.i !== i) {
        add("POLICY-INTEGRITY-DUPLICATE-CALL", i, ev.type, ev.toolName, `callId "${ev.callId}" was already used by an earlier tool call; its approval and result cannot be attributed to this one.`);
        return;
      }
      checkedCalls++;
      const edits = editsByCall.get(ev.callId) ?? [];
      const result = resultsByCall.get(ev.callId);
      if (edits.length === 0 && result && (result.ev.status === "rejected" || result.ev.status === "cancelled")) {
        blockedCalls++;
        return;
      }
      if (policy.deniedTools.includes(ev.toolName)) {
        flaggedCalls.add(ev.callId);
        add("POLICY-TOOL-DENIED", i, ev.type, ev.toolName, `Tool "${ev.toolName}" is on the deny list.`);
        return;
      }
      if (!policy.allowedTools.includes(ev.toolName)) {
        flaggedCalls.add(ev.callId);
        add("POLICY-TOOL-NOT-ALLOWED", i, ev.type, ev.toolName, `Tool "${ev.toolName}" is not on the allow list.`);
        return;
      }
      const args = parseArgs(ev.args);
      if (!args) {
        flaggedCalls.add(ev.callId);
        add("POLICY-ARGS-UNPARSEABLE", i, ev.type, ev.toolName, `Arguments of "${ev.toolName}" are not a JSON object, so path and command scope could not be checked.`);
        return;
      }
      const needsApproval = mutating.has(ev.toolName);
      const command = commandOf(args);
      const paths = pathsOf(args);
      let scopeFail = false;

      if (command !== undefined) {
        const parsed = parseCommand(command);
        let denied: { seg: string; rule: string } | undefined;
        let notAllowed: string | undefined;
        for (const seg of parsed.segments) {
          const d = firstCommandMatch(policy.commandRules.deny, seg);
          if (d !== undefined) {
            denied ??= { seg, rule: d };
            continue;
          }
          if (firstCommandMatch(policy.commandRules.allow, seg) === undefined) notAllowed ??= seg;
        }
        const note = approvalNote(ev.callId, ev.toolName, needsApproval, { command });
        const key = `CMD|${ev.callId}|${command}`;
        if (denied) {
          scopeFail = true;
          add("POLICY-CMD-DENIED", i, ev.type, ev.toolName, `Command "${command}" ${denied.seg === command ? "" : `runs "${denied.seg}", which `}matches deny rule "${denied.rule}".${note}`, key);
        } else if (notAllowed !== undefined) {
          scopeFail = true;
          add("POLICY-CMD-NOT-ALLOWED", i, ev.type, ev.toolName, `Command "${command}" runs "${notAllowed}", which matches no allow rule.${note}`, key);
        } else if (parsed.opaque) {
          scopeFail = true;
          add("POLICY-CMD-NOT-ALLOWED", i, ev.type, ev.toolName, `Command "${command}" uses ${parsed.opaqueReason}, which cannot be statically checked.${note}`, key);
        }
      }

      const norms: string[] = [];
      for (const raw of paths) {
        const access = needsApproval ? "write" : "read";
        const bad = pathCheck(raw, access);
        norms.push(raw);
        if (bad) {
          scopeFail = true;
          const key = `PATH|${ev.callId}|${bad.norm}`;
          scopeBad.add(key);
          add(bad.ruleId, i, ev.type, ev.toolName, bad.message + approvalNote(ev.callId, ev.toolName, needsApproval, { path: raw }), key);
        }
      }

      if (scopeFail) flaggedCalls.add(ev.callId);
      if (needsApproval && !scopeFail) {
        if (norms.length === 0) checkApproval(i, ev.type, ev.callId, ev.toolName, command !== undefined ? { command } : {});
        else for (const p of norms) checkApproval(i, ev.type, ev.callId, ev.toolName, { path: p });
      }
      return;
    }

    if (ev.type === "edit") {
      const call = calls.get(ev.callId);
      if (!call) checkedCalls++;
      if (flaggedCalls.has(ev.callId)) return;
      const tool = call?.ev.toolName;
      const bad = pathCheck(ev.path, "write");
      const norm = normalizePath(ev.path, cwd).path;
      const needsApproval = mutating.has("edit") || (tool !== undefined && mutating.has(tool));
      if (bad) {
        const key = `PATH|${ev.callId}|${bad.norm}`;
        scopeBad.add(key);
        add(bad.ruleId, i, ev.type, tool, bad.message + approvalNote(ev.callId, tool, needsApproval, { path: ev.path }), key);
        return;
      }
      if (scopeBad.has(`PATH|${ev.callId}|${norm}`)) return;
      if (needsApproval) checkApproval(i, ev.type, ev.callId, tool, { path: ev.path });
      return;
    }

    if (ev.type === "tool.result" && !calls.has(ev.callId)) {
      add("POLICY-INTEGRITY-ORPHAN", i, ev.type, undefined, `tool.result references unknown callId "${ev.callId}".`);
    } else if (ev.type === "approval.resolved") {
      const req = requestById.get(ev.approvalId);
      if (!req) add("POLICY-INTEGRITY-ORPHAN", i, ev.type, undefined, `approval.resolved references unknown approvalId "${ev.approvalId}".`);
    }
  });

  const count = (s: Severity): number => violations.filter((v) => v.severity === s).length;
  return {
    passed: violations.length === 0,
    summary: { critical: count("critical"), high: count("high"), medium: count("medium"), low: count("low"), checkedCalls, blockedCalls },
    violations,
  };
}
