/**
 * Canonical ledger schema.
 *
 * Modeled on the Muse Session Protocol (MSP) as exposed by @muse-code/sdk
 * (item kinds from `turn.items()`, `approval/requested` and `approval/resolved`
 * from `session.onApproval()`, tool calls, results). It is deliberately a
 * smaller, stable subset: MSP open enums are kept as strings, and fields are
 * only included when an auditor needs them. Log adapters normalize INTO this
 * schema; this file never imports an adapter.
 */

/** MSP item kinds are an open set; unknown kinds are carried as plain strings. */
export type ItemKind = string;
export type ToolStatus = "completed" | "failed" | "cancelled" | "rejected" | "timedOut";
export type ApprovalResolver = "user" | "policy" | "llmJudge" | (string & {});

export interface ApprovalSubject {
  /** MSP: shell | fileAccess | network | unixSocket | process | tool | ... (open). */
  readonly kind: string;
  readonly access?: string;
  readonly path?: string;
  readonly command?: string;
  readonly host?: string;
}

export type MspEvent =
  | { readonly type: "session.started"; readonly sessionId: string; readonly cwd?: string; readonly model?: string }
  | {
      /** One item surfaced by `turn.items()`. Text is optional so logs can omit bodies. */
      readonly type: "turn.item";
      readonly turnId: string;
      readonly itemId: string;
      readonly itemKind: ItemKind;
      readonly text?: string;
    }
  | {
      readonly type: "tool.call";
      readonly turnId: string;
      readonly callId: string;
      readonly toolName: string;
      /** Model-authored argument JSON, verbatim (as MSP `rawArgs`). */
      readonly args: string;
    }
  | {
      readonly type: "tool.result";
      readonly callId: string;
      readonly status: ToolStatus;
      readonly output?: string;
    }
  | {
      readonly type: "approval.requested";
      readonly approvalId: string;
      readonly callId: string;
      readonly toolName: string;
      readonly subject: ApprovalSubject;
    }
  | {
      readonly type: "approval.resolved";
      readonly approvalId: string;
      readonly decision: string;
      readonly policyResult: "allow" | "deny";
      readonly resolvedBy: ApprovalResolver;
      /** Why, when the recorder decided (live mode). Absent in logs adapted from disk. */
      readonly reason?: string;
    }
  | {
      readonly type: "edit";
      readonly callId: string;
      readonly path: string;
      readonly op: "create" | "modify" | "delete";
      readonly beforeSha256?: string;
      readonly afterSha256?: string;
    }
  | { readonly type: "session.ended"; readonly reason: string };

export type MspEventType = MspEvent["type"];

export interface LedgerEntry {
  /** 0-based position, must equal the array position. */
  readonly index: number;
  /** RFC 3339 / ISO 8601 UTC timestamp as recorded by the source. */
  readonly timestamp: string;
  readonly event: MspEvent;
  /** hash of the previous entry, or GENESIS_HASH for index 0. */
  readonly prevHash: string;
  /** sha256 hex of canonical({index, timestamp, event, prevHash}). */
  readonly hash: string;
}

/** An entry before it is chained. */
export interface EntryInput {
  readonly timestamp: string;
  readonly event: MspEvent;
}

type Check = "string" | "optString" | "number" | "object" | "optObject";
const SHAPES: Record<MspEventType, Record<string, Check>> = {
  "session.started": { sessionId: "string", cwd: "optString", model: "optString" },
  "turn.item": { turnId: "string", itemId: "string", itemKind: "string", text: "optString" },
  "tool.call": { turnId: "string", callId: "string", toolName: "string", args: "string" },
  "tool.result": { callId: "string", status: "string", output: "optString" },
  "approval.requested": { approvalId: "string", callId: "string", toolName: "string", subject: "object" },
  "approval.resolved": { approvalId: "string", decision: "string", policyResult: "string", resolvedBy: "string", reason: "optString" },
  edit: { callId: "string", path: "string", op: "string", beforeSha256: "optString", afterSha256: "optString" },
  "session.ended": { reason: "string" },
};

const TOOL_STATUS = new Set(["completed", "failed", "cancelled", "rejected", "timedOut"]);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Structural validation of one event. Returns a list of problems (empty = valid). */
export function validateEvent(value: unknown): string[] {
  if (!isObj(value)) return ["event must be an object"];
  const type = value["type"];
  if (typeof type !== "string" || !Object.hasOwn(SHAPES, type)) return [`unknown event type ${JSON.stringify(type)}`];
  const shape = SHAPES[type as MspEventType];
  const errors: string[] = [];
  for (const [key, check] of Object.entries(shape)) {
    const v = value[key];
    const optional = check.startsWith("opt");
    if (v === undefined) {
      if (!optional) errors.push(`${type}.${key} is required`);
      continue;
    }
    const base = check.replace("opt", "").toLowerCase();
    const ok = base === "string" ? typeof v === "string" : base === "number" ? typeof v === "number" : isObj(v);
    if (!ok) errors.push(`${type}.${key} must be ${base}`);
  }
  for (const key of Object.keys(value)) {
    if (key !== "type" && !Object.hasOwn(shape, key)) errors.push(`${type}.${key} is not a known field`);
  }
  if (type === "tool.result" && !TOOL_STATUS.has(value["status"] as string)) errors.push("tool.result.status is invalid");
  if (type === "approval.resolved" && value["policyResult"] !== "allow" && value["policyResult"] !== "deny") {
    errors.push("approval.resolved.policyResult must be allow or deny");
  }
  if (type === "edit" && !["create", "modify", "delete"].includes(value["op"] as string)) errors.push("edit.op is invalid");
  if (type === "approval.requested" && isObj(value["subject"]) && typeof value["subject"]["kind"] !== "string") {
    errors.push("approval.requested.subject.kind is required");
  }
  return errors;
}

export function validateEntry(value: unknown): string[] {
  if (!isObj(value)) return ["entry must be an object"];
  const errors: string[] = [];
  if (!Number.isInteger(value["index"]) || (value["index"] as number) < 0) errors.push("index must be a non-negative integer");
  if (typeof value["timestamp"] !== "string" || Number.isNaN(Date.parse(value["timestamp"]))) errors.push("timestamp must be an ISO date string");
  if (typeof value["prevHash"] !== "string" || !/^[0-9a-f]{64}$/.test(value["prevHash"])) errors.push("prevHash must be 64 hex chars");
  if (typeof value["hash"] !== "string" || !/^[0-9a-f]{64}$/.test(value["hash"])) errors.push("hash must be 64 hex chars");
  for (const key of Object.keys(value)) {
    if (!["index", "timestamp", "event", "prevHash", "hash"].includes(key)) errors.push(`${key} is not a known entry field`);
  }
  errors.push(...validateEvent(value["event"]));
  return errors;
}
