/**
 * On-disk log adapter: normalizes a Muse Code local append-only event log into
 * canonical ledger inputs (EntryInput[]).
 *
 * ISOLATION RULE: every assumption about the on-disk format lives in this file.
 * The canonical schema never imports from here, and no raw field name (seq, ts,
 * method, params, toolCallId, sha256Before, ...) appears in canonical events.
 *
 * ASSUMED FORMAT ("muse-ondisk-v0"). The published @muse-code/sdk documents the
 * wire protocol (MSP) but not a stable on-disk export, so this adapter assumes
 * each record mirrors an MSP notification in a small envelope:
 *
 *   { "seq": 12, "ts": "2026-01-01T10:00:00Z", "method": "item/completed", "params": { ... } }
 *
 * Recognized methods: session/started, session/ended, item/started,
 * item/completed, approval/requested, approval/resolved, file/edited.
 * `file/edited` is an ASSUMED record: MSP has no edit event, see docs/RFC_NOTES.md.
 * Anything else is skipped with a warning, never silently.
 */
import type { ApprovalSubject, EntryInput, MspEvent, ToolStatus } from "../schema.js";

export type AdapterWarningCode =
  | "INVALID_JSON"
  | "NOT_AN_OBJECT"
  | "MISSING_METHOD"
  | "UNKNOWN_METHOD"
  | "MALFORMED_RECORD"
  | "IGNORED_FIELD"
  | "TIMESTAMP_MISSING"
  | "TIMESTAMP_NORMALIZED"
  | "SEQ_NOT_INCREASING"
  | "SEQ_GAP"
  | "UNKNOWN_STATUS"
  | "POLICY_RESULT_DERIVED"
  | "CALL_ID_FALLBACK"
  | "TOOL_CALL_NO_START"
  | "ITEM_NEVER_COMPLETED"
  | "ITEM_TEXT_DROPPED"
  | "MISSING_TURN_ID"
  | "ARGS_NOT_STRING";

export interface AdapterWarning {
  readonly code: AdapterWarningCode;
  readonly message: string;
  /** 1-based line (JSONL) or record number (JSON array) of the first occurrence. */
  readonly at?: number;
  /** Number of occurrences when several identical warnings were merged. */
  readonly count: number;
}

export interface AdapterResult {
  readonly format: "jsonl" | "json-array";
  readonly entries: EntryInput[];
  readonly warnings: AdapterWarning[];
  readonly stats: { readonly records: number; readonly emitted: number; readonly skipped: number };
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

const EPOCH = "1970-01-01T00:00:00.000Z";
const TRANSPORT_FIELDS = new Set(["sessionId", "viewCursor", "sourceRange"]);
const TOOL_STATUS: Record<string, ToolStatus> = {
  completed: "completed",
  failed: "failed",
  cancelled: "cancelled",
  rejected: "rejected",
  timedOut: "timedOut",
};
const KNOWN = {
  "session/started": ["sessionId", "cwd", "model"],
  "session/ended": ["reason"],
  "item/started": ["item"],
  "item/completed": ["item"],
  item: ["itemId", "kind", "status", "turnId", "callId", "tool", "args", "text", "recordedAt"],
  "approval/requested": ["approvalId", "toolCallId", "toolName", "subject"],
  subject: ["kind", "access", "path", "command", "host"],
  "approval/resolved": ["approvalId", "decision", "policyResult", "resolvedBy", "decidedAt"],
  "file/edited": ["callId", "path", "op", "sha256Before", "sha256After"],
} as const;
const SHA256 = /^[0-9a-f]{64}$/;

class Warnings {
  private readonly map = new Map<string, { code: AdapterWarningCode; message: string; at: number | undefined; count: number }>();
  /** `key` merges repeats of the same problem; omit it to record each occurrence. */
  add(code: AdapterWarningCode, message: string, at?: number, key?: string): void {
    const k = key === undefined ? `${code}|${this.map.size}|${message}` : `${code}|${key}`;
    const hit = this.map.get(k);
    if (hit) hit.count++;
    else this.map.set(k, { code, message, at, count: 1 });
  }
  list(): AdapterWarning[] {
    return [...this.map.values()].map((w) => ({
      code: w.code,
      message: w.count > 1 ? `${w.message.replace(/\.$/, "")} (${w.count} records)` : w.message,
      ...(w.at !== undefined ? { at: w.at } : {}),
      count: w.count,
    }));
  }
}

/** Parse JSONL or a JSON array of records and normalize it. Never throws on bad content. */
export function parseOnDiskLog(text: string): AdapterResult {
  const w = new Warnings();
  const body = text.replace(/^﻿/, "");
  const records: { value: unknown; at: number }[] = [];
  let format: "jsonl" | "json-array" = "jsonl";

  if (body.trimStart().startsWith("[")) {
    format = "json-array";
    try {
      const arr: unknown = JSON.parse(body);
      if (Array.isArray(arr)) arr.forEach((value, i) => records.push({ value, at: i + 1 }));
      else w.add("INVALID_JSON", "Top-level JSON value is not an array of records.", 1);
    } catch (e) {
      w.add("INVALID_JSON", `Could not parse JSON array: ${(e as Error).message}`, 1);
    }
  } else {
    body.split(/\r?\n/).forEach((line, i) => {
      if (line.trim() === "") return;
      try {
        records.push({ value: JSON.parse(line), at: i + 1 });
      } catch {
        w.add("INVALID_JSON", `Line ${i + 1} is not valid JSON and was skipped (possible truncated write).`, i + 1);
      }
    });
  }
  return normalize(records, format, w);
}

function normalize(records: { value: unknown; at: number }[], format: "jsonl" | "json-array", w: Warnings): AdapterResult {
  const entries: EntryInput[] = [];
  let lastTs = EPOCH;
  let tsKnown = false;
  let prevSeq: number | undefined;
  const emittedCalls = new Set<string>();
  const startedOther = new Map<string, number>();
  let skipped = 0;

  const ignoredFields = (method: string, level: string, o: Obj, known: readonly string[], at: number): void => {
    for (const k of Object.keys(o)) {
      if (known.includes(k) || TRANSPORT_FIELDS.has(k)) continue;
      w.add("IGNORED_FIELD", `Ignored field "${k}" on ${level} of ${method}.`, at, `${method}|${level}|${k}`);
    }
  };

  for (const { value, at } of records) {
    if (!isObj(value)) {
      w.add("NOT_AN_OBJECT", `Record ${at} is not an object and was skipped.`, at);
      skipped++;
      continue;
    }
    const method = str(value["method"]);
    if (method === undefined) {
      w.add("MISSING_METHOD", `Record ${at} has no "method" and was skipped.`, at);
      skipped++;
      continue;
    }

    const seq = value["seq"];
    if (typeof seq === "number") {
      if (prevSeq !== undefined && seq <= prevSeq) w.add("SEQ_NOT_INCREASING", `seq ${seq} follows ${prevSeq}; the log may have been reordered or concatenated.`, at);
      else if (prevSeq !== undefined && seq > prevSeq + 1) w.add("SEQ_GAP", `seq jumps from ${prevSeq} to ${seq}: ${seq - prevSeq - 1} record(s) missing.`, at);
      prevSeq = seq;
    }

    let timestamp = lastTs;
    let rawTs: unknown = value["ts"];
    let parsed = typeof rawTs === "string" ? Date.parse(rawTs) : NaN;
    if (Number.isNaN(parsed) && isObj(value["params"])) {
      // MSP puts a time on the record itself: items carry `recordedAt`, approval resolutions `decidedAt`.
      const p = value["params"];
      const item = isObj(p["item"]) ? p["item"] : undefined;
      const alt = item?.["recordedAt"] ?? p["decidedAt"];
      if (typeof alt === "string" && !Number.isNaN(Date.parse(alt))) {
        rawTs = alt;
        parsed = Date.parse(alt);
      }
    }
    if (Number.isNaN(parsed)) {
      w.add("TIMESTAMP_MISSING", `Record without a usable "ts"; ${tsKnown ? "the previous timestamp" : "the Unix epoch"} was used.`, at, "ts");
    } else {
      timestamp = new Date(parsed).toISOString();
      if (timestamp !== rawTs) w.add("TIMESTAMP_NORMALIZED", `Timestamps were normalized to ISO 8601 UTC with milliseconds (for example "${String(rawTs)}").`, at, "tsn");
      lastTs = timestamp;
      tsKnown = true;
    }

    const params = isObj(value["params"]) ? value["params"] : undefined;
    ignoredFields(method, "record", value, ["seq", "ts", "method", "params"], at);
    if (!params) {
      w.add("MALFORMED_RECORD", `Record ${at} (${method}) has no params object and was skipped.`, at);
      skipped++;
      continue;
    }

    const out: MspEvent[] = [];
    let intentionallyEmpty = false;
    switch (method) {
      case "session/started": {
        ignoredFields(method, "params", params, KNOWN[method], at);
        const sessionId = str(params["sessionId"]);
        if (!sessionId) break;
        out.push({
          type: "session.started",
          sessionId,
          ...(str(params["cwd"]) !== undefined ? { cwd: str(params["cwd"]) as string } : {}),
          ...(str(params["model"]) !== undefined ? { model: str(params["model"]) as string } : {}),
        });
        break;
      }
      case "session/ended":
        ignoredFields(method, "params", params, KNOWN[method], at);
        out.push({ type: "session.ended", reason: str(params["reason"]) ?? "unspecified" });
        break;
      case "item/started":
      case "item/completed": {
        ignoredFields(method, "params", params, KNOWN[method], at);
        const item = isObj(params["item"]) ? params["item"] : undefined;
        if (!item || !str(item["itemId"]) || !str(item["kind"])) break;
        ignoredFields(method, "item", item, KNOWN.item, at);
        const mapped = mapItem(method, item, at, w, emittedCalls, startedOther);
        if (mapped === undefined) break;
        intentionallyEmpty = mapped.length === 0;
        out.push(...mapped);
        break;
      }
      case "approval/requested": {
        ignoredFields(method, "params", params, KNOWN[method], at);
        const subj = isObj(params["subject"]) ? params["subject"] : undefined;
        const approvalId = str(params["approvalId"]);
        const callId = str(params["toolCallId"]);
        const toolName = str(params["toolName"]);
        if (!subj || !approvalId || !callId || !toolName || !str(subj["kind"])) break;
        ignoredFields(method, "subject", subj, KNOWN.subject, at);
        const subject: ApprovalSubject = {
          kind: str(subj["kind"]) as string,
          ...(str(subj["access"]) !== undefined ? { access: str(subj["access"]) as string } : {}),
          ...(str(subj["path"]) !== undefined ? { path: str(subj["path"]) as string } : {}),
          ...(str(subj["command"]) !== undefined ? { command: str(subj["command"]) as string } : {}),
          ...(str(subj["host"]) !== undefined ? { host: str(subj["host"]) as string } : {}),
        };
        out.push({ type: "approval.requested", approvalId, callId, toolName, subject });
        break;
      }
      case "approval/resolved": {
        ignoredFields(method, "params", params, KNOWN[method], at);
        const approvalId = str(params["approvalId"]);
        const decision = str(params["decision"]);
        if (!approvalId || !decision) break;
        let policyResult = params["policyResult"];
        if (policyResult !== "allow" && policyResult !== "deny") {
          policyResult = decision.startsWith("approved") ? "allow" : "deny";
          w.add("POLICY_RESULT_DERIVED", 'approval/resolved had no valid "policyResult"; it was derived from "decision" (approved* means allow, anything else deny).', at, "pr");
        }
        out.push({ type: "approval.resolved", approvalId, decision, policyResult: policyResult as "allow" | "deny", resolvedBy: str(params["resolvedBy"]) ?? "unknown" });
        break;
      }
      case "file/edited": {
        ignoredFields(method, "params", params, KNOWN[method], at);
        const callId = str(params["callId"]);
        const path = str(params["path"]);
        const op = params["op"];
        if (!callId || !path || (op !== "create" && op !== "modify" && op !== "delete")) break;
        const before = str(params["sha256Before"]);
        const after = str(params["sha256After"]);
        out.push({
          type: "edit",
          callId,
          path,
          op,
          ...(before !== undefined && SHA256.test(before) ? { beforeSha256: before } : {}),
          ...(after !== undefined && SHA256.test(after) ? { afterSha256: after } : {}),
        });
        break;
      }
      default:
        w.add("UNKNOWN_METHOD", `Skipped records with unknown method "${method}".`, at, method);
        skipped++;
        continue;
    }
    if (out.length === 0 && intentionallyEmpty) continue;
    if (out.length === 0) {
      w.add("MALFORMED_RECORD", `Record ${at} (${method}) is missing required fields and was skipped.`, at);
      skipped++;
      continue;
    }
    for (const event of out) entries.push({ timestamp, event });
  }

  for (const [itemId, at] of startedOther) {
    w.add("ITEM_NEVER_COMPLETED", `Item "${itemId}" started but never completed; it was not emitted (log may be truncated).`, at);
  }
  return { format, entries, warnings: w.list(), stats: { records: records.length, emitted: entries.length, skipped } };
}

function mapItem(method: "item/started" | "item/completed", item: Obj, at: number, w: Warnings, emittedCalls: Set<string>, startedOther: Map<string, number>): MspEvent[] | undefined {
  const itemId = str(item["itemId"]) as string;
  const kind = str(item["kind"]) as string;
  const turnIdRaw = str(item["turnId"]);
  const turnId = turnIdRaw ?? "unknown";
  if (turnIdRaw === undefined) w.add("MISSING_TURN_ID", 'Items without "turnId" were given turnId "unknown".', at, "turn");

  if (kind === "toolCall") {
    let callId = str(item["callId"]);
    if (callId === undefined) {
      callId = itemId;
      w.add("CALL_ID_FALLBACK", "toolCall items without callId used itemId as the callId.", at, "callid");
    }
    const toolName = str(item["tool"]);
    if (!toolName) return undefined;
    const out: MspEvent[] = [];
    if (!emittedCalls.has(callId)) {
      if (method === "item/completed") w.add("TOOL_CALL_NO_START", "toolCall completed without an item/started record; the call was emitted at completion.", at, "nostart");
      let args = item["args"];
      if (args !== undefined && typeof args !== "string") {
        w.add("ARGS_NOT_STRING", "toolCall args were an object; serialized with JSON.stringify.", at, "args");
        args = JSON.stringify(args);
      }
      out.push({ type: "tool.call", turnId, callId, toolName, args: typeof args === "string" ? args : "" });
      emittedCalls.add(callId);
    }
    if (method === "item/completed") {
      const raw = str(item["status"]) ?? "";
      let status = TOOL_STATUS[raw];
      if (status === undefined) {
        w.add("UNKNOWN_STATUS", `Unknown or non-terminal toolCall status "${raw}" on completion was mapped to "failed".`, at, `st|${raw}`);
        status = "failed";
      }
      out.push({ type: "tool.result", callId, status });
    }
    return out;
  }

  if (method === "item/started") {
    startedOther.set(itemId, at);
    return [];
  }
  startedOther.delete(itemId);
  const carriesText = kind === "userMessage" || kind === "agentMessage";
  const text = str(item["text"]);
  if (!carriesText && text !== undefined) {
    w.add("ITEM_TEXT_DROPPED", `Text on "${kind}" items was dropped; only user and agent message text is kept.`, at, `drop|${kind}`);
  }
  return [{ type: "turn.item", turnId, itemId, itemKind: kind, ...(carriesText && text !== undefined ? { text } : {}) }];
}
