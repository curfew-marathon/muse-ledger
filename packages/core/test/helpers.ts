import type { CryptoProvider } from "../src/crypto.js";
import { webCryptoProvider } from "../src/crypto.js";
import { nodeCryptoProvider } from "../src/node.js";
import type { EntryInput } from "../src/schema.js";

export const providers: readonly CryptoProvider[] = [nodeCryptoProvider, webCryptoProvider];

export const sampleInputs: EntryInput[] = [
  { timestamp: "2026-01-01T10:00:00.000Z", event: { type: "session.started", sessionId: "s1", cwd: "/work/app", model: "muse-x" } },
  { timestamp: "2026-01-01T10:00:01.000Z", event: { type: "turn.item", turnId: "t1", itemId: "i1", itemKind: "userMessage", text: "fix the bug" } },
  { timestamp: "2026-01-01T10:00:02.000Z", event: { type: "tool.call", turnId: "t1", callId: "c1", toolName: "write_file", args: '{"path":"src/a.ts"}' } },
  {
    timestamp: "2026-01-01T10:00:03.000Z",
    event: { type: "approval.requested", approvalId: "a1", callId: "c1", toolName: "write_file", subject: { kind: "fileAccess", access: "write", path: "src/a.ts" } },
  },
  { timestamp: "2026-01-01T10:00:04.000Z", event: { type: "approval.resolved", approvalId: "a1", decision: "approved", policyResult: "allow", resolvedBy: "user" } },
  { timestamp: "2026-01-01T10:00:05.000Z", event: { type: "edit", callId: "c1", path: "src/a.ts", op: "modify", beforeSha256: "a".repeat(64), afterSha256: "b".repeat(64) } },
  { timestamp: "2026-01-01T10:00:06.000Z", event: { type: "tool.result", callId: "c1", status: "completed", output: "ok" } },
  { timestamp: "2026-01-01T10:00:07.000Z", event: { type: "session.ended", reason: "completed" } },
];

/** Every leaf path in a JSON value. */
export function leafPaths(v: unknown, prefix: (string | number)[] = []): (string | number)[][] {
  if (v !== null && typeof v === "object") {
    return Object.entries(v as object).flatMap(([k, c]) => leafPaths(c, [...prefix, Array.isArray(v) ? Number(k) : k]));
  }
  return [prefix];
}

export function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

/** Return a deep copy with the leaf at `path` changed to a different value of the same type. */
export function mutateLeaf<T>(root: T, path: (string | number)[]): T {
  const copy = clone(root) as Record<string | number, unknown>;
  let cur: Record<string | number, unknown> = copy;
  for (const key of path.slice(0, -1)) cur = cur[key] as Record<string | number, unknown>;
  const last = path[path.length - 1] as string | number;
  const old = cur[last];
  cur[last] = typeof old === "number" ? old + 1 : typeof old === "boolean" ? !old : typeof old === "string" ? old + "x" : "mutated";
  return copy as T;
}
