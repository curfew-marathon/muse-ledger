import type { LedgerEntry, MspEvent } from "@muse-ledger/core";

export type EventGroup = "session" | "message" | "call" | "result" | "approval" | "edit";

export interface EventSummary {
  /** Short noun phrase for the row. */
  readonly title: string;
  /** What it acted on: a path, a command, a decision. */
  readonly detail: string;
  readonly group: EventGroup;
  /** Approval outcome for approval events, so the row can carry a badge. */
  readonly approval?: "granted" | "denied";
}

export const EVENT_TYPES: readonly MspEvent["type"][] = [
  "session.started",
  "turn.item",
  "tool.call",
  "approval.requested",
  "approval.resolved",
  "edit",
  "tool.result",
  "session.ended",
];

const clip = (s: string, n = 140): string => (s.length > n ? s.slice(0, n - 1) + "..." : s);

/** The path or command a tool call's JSON arguments point at, for display. */
export function callTarget(args: string): string {
  try {
    const a: unknown = JSON.parse(args);
    if (typeof a === "object" && a !== null) {
      const o = a as Record<string, unknown>;
      for (const k of ["command", "cmd", "path", "file_path", "filePath", "file", "directory", "dir", "pattern"]) {
        if (typeof o[k] === "string") return o[k] as string;
      }
    }
  } catch {
    /* fall through */
  }
  return clip(args, 80);
}

export function describeEvent(entry: Pick<LedgerEntry, "event">): EventSummary {
  const e = entry.event;
  switch (e.type) {
    case "session.started":
      return { title: "Session started", detail: [e.model, e.cwd].filter(Boolean).join(" in ") || e.sessionId, group: "session" };
    case "session.ended":
      return { title: "Session ended", detail: e.reason, group: "session" };
    case "turn.item":
      if (e.itemKind === "userMessage") return { title: "You asked", detail: clip(e.text ?? ""), group: "message" };
      if (e.itemKind === "agentMessage") return { title: "Agent said", detail: clip(e.text ?? ""), group: "message" };
      return { title: `${e.itemKind} item`, detail: "text not kept", group: "message" };
    case "tool.call":
      return { title: e.toolName, detail: callTarget(e.args), group: "call" };
    case "tool.result":
      return { title: `Result: ${e.status}`, detail: e.output ? clip(e.output) : e.callId, group: "result" };
    case "approval.requested":
      return { title: "Approval requested", detail: `${e.toolName} on ${e.subject.command ?? e.subject.path ?? e.subject.host ?? e.subject.kind}`, group: "approval" };
    case "approval.resolved":
      return {
        title: e.policyResult === "allow" ? "Approval granted" : "Approval denied",
        detail: `by ${e.resolvedBy}${e.reason ? `: ${clip(e.reason, 120)}` : ""}`,
        group: "approval",
        approval: e.policyResult === "allow" ? "granted" : "denied",
      };
    case "edit":
      return { title: `File ${e.op}`, detail: e.path, group: "edit" };
  }
}
