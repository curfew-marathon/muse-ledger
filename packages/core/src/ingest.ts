/**
 * Log ingestion shared by the CLI and the browser: detect canonical ledger JSON
 * versus an on-disk Muse Code log, and normalize either into entries.
 */
import { parseOnDiskLog, type AdapterWarning } from "./adapters/ondisk.js";
import type { EntryInput, LedgerEntry } from "./schema.js";

/** The input could not be read as a log at all. */
export class IngestError extends Error {}

export type LogFormat = "canonical-json" | "canonical-jsonl" | "on-disk-jsonl" | "on-disk-json-array";

export interface LoadedLog {
  readonly format: LogFormat;
  /** True when entries are already hash-chained ledger entries; false when they still need chaining. */
  readonly canonical: boolean;
  readonly entries: EntryInput[] | LedgerEntry[];
  readonly warnings: AdapterWarning[];
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const looksCanonical = (v: unknown): boolean => isObj(v) && "event" in v && "hash" in v && "prevHash" in v;

/** True for a signed proof bundle (as opposed to a bare ledger). */
export function looksLikeBundle(v: unknown): boolean {
  return isObj(v) && "bundleVersion" in v && "signature" in v && "publicKey" in v && Array.isArray(v["entries"]);
}

/**
 * Detect canonical ledger JSON (array, `{entries}` or a proof bundle, or JSONL of
 * entries) versus an on-disk log (JSONL or JSON array). `label` is only used in messages.
 */
export function loadLog(text: string, label: string): LoadedLog {
  const trimmed = text.replace(/^﻿/, "").trim();
  if (trimmed === "") throw new IngestError(`log "${label}" is empty`);
  let whole: unknown;
  let wholeOk = false;
  try {
    whole = JSON.parse(trimmed);
    wholeOk = true;
  } catch {
    wholeOk = false;
  }
  if (wholeOk) {
    if (Array.isArray(whole) && whole.length > 0 && looksCanonical(whole[0])) {
      return { format: "canonical-json", canonical: true, entries: whole as LedgerEntry[], warnings: [] };
    }
    if (isObj(whole) && Array.isArray(whole["entries"])) {
      return { format: "canonical-json", canonical: true, entries: whole["entries"] as LedgerEntry[], warnings: [] };
    }
  }
  const firstLine = trimmed.split(/\r?\n/, 1)[0] as string;
  if (!wholeOk || !Array.isArray(whole)) {
    try {
      if (looksCanonical(JSON.parse(firstLine))) {
        const entries = trimmed
          .split(/\r?\n/)
          .filter((l) => l.trim() !== "")
          .map((l, i) => {
            try {
              return JSON.parse(l) as LedgerEntry;
            } catch {
              throw new IngestError(`log "${label}" line ${i + 1} is not valid JSON`);
            }
          });
        return { format: "canonical-jsonl", canonical: true, entries, warnings: [] };
      }
    } catch (e) {
      if (e instanceof IngestError) throw e;
    }
  }
  const adapted = parseOnDiskLog(trimmed);
  if (adapted.entries.length === 0) {
    const why = adapted.warnings.slice(0, 3).map((w) => w.message).join(" ");
    throw new IngestError(`no ledger entries could be read from "${label}". ${why}`.trim());
  }
  return {
    format: adapted.format === "jsonl" ? "on-disk-jsonl" : "on-disk-json-array",
    canonical: false,
    entries: adapted.entries,
    warnings: adapted.warnings,
  };
}
