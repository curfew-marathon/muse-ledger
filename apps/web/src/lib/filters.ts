import type { LedgerEntry, PolicyViolation, Severity } from "@muse-ledger/core";

export const SEVERITIES: readonly Severity[] = ["critical", "high", "medium", "low"];

export interface ViolationFilter {
  /** Empty means all severities. */
  readonly severities: ReadonlySet<Severity>;
  readonly query: string;
}

export function filterViolations(violations: readonly PolicyViolation[], f: ViolationFilter): PolicyViolation[] {
  const q = f.query.trim().toLowerCase();
  return violations.filter((v) => {
    if (f.severities.size > 0 && !f.severities.has(v.severity)) return false;
    if (q === "") return true;
    return [v.ruleId, v.message, v.toolName ?? "", String(v.entryIndex)].some((s) => s.toLowerCase().includes(q));
  });
}

export interface EntryFilter {
  /** Empty means all event types. */
  readonly types: ReadonlySet<string>;
  /** Only entries with a violation or that belong to a blocked call. */
  readonly onlyFlagged: boolean;
  readonly query: string;
}

export interface FlagIndex {
  readonly violationEntries: ReadonlySet<number>;
  readonly blockedCalls: ReadonlySet<string>;
}

export function callIdOf(e: LedgerEntry): string | undefined {
  const ev = e.event as { callId?: unknown };
  return typeof ev.callId === "string" ? ev.callId : undefined;
}

/** Returns each kept entry with its original index, so row numbers never shift when filtering. */
export function filterEntries(entries: readonly LedgerEntry[], flags: FlagIndex, f: EntryFilter): { entry: LedgerEntry; index: number }[] {
  const q = f.query.trim().toLowerCase();
  const out: { entry: LedgerEntry; index: number }[] = [];
  entries.forEach((entry, index) => {
    if (f.types.size > 0 && !f.types.has(entry.event.type)) return;
    if (f.onlyFlagged) {
      const call = callIdOf(entry);
      if (!flags.violationEntries.has(index) && !(call !== undefined && flags.blockedCalls.has(call))) return;
    }
    if (q !== "" && !(`${index} ${JSON.stringify(entry.event)}`).toLowerCase().includes(q)) return;
    out.push({ entry, index });
  });
  return out;
}
