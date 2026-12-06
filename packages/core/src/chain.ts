import { canonicalize } from "./canonical.js";
import { utf8 } from "./bytes.js";
import { sha256Hex, webCryptoProvider, type CryptoProvider } from "./crypto.js";
import { validateEntry, type EntryInput, type LedgerEntry } from "./schema.js";

export const GENESIS_HASH = "0".repeat(64);

export function entryHashPayload(e: Pick<LedgerEntry, "index" | "timestamp" | "event" | "prevHash">): string {
  return canonicalize({ index: e.index, timestamp: e.timestamp, event: e.event, prevHash: e.prevHash });
}

export async function computeEntryHash(
  e: Pick<LedgerEntry, "index" | "timestamp" | "event" | "prevHash">,
  provider: CryptoProvider = webCryptoProvider,
): Promise<string> {
  return sha256Hex(utf8(entryHashPayload(e)), provider);
}

/** Chain one more entry onto `prev` (undefined for the first entry). */
export async function appendEntry(
  prev: LedgerEntry | undefined,
  input: EntryInput,
  provider: CryptoProvider = webCryptoProvider,
): Promise<LedgerEntry> {
  const index = prev ? prev.index + 1 : 0;
  const prevHash = prev ? prev.hash : GENESIS_HASH;
  const body = { index, timestamp: input.timestamp, event: input.event, prevHash };
  return { ...body, hash: await computeEntryHash(body, provider) };
}

export async function buildChain(inputs: readonly EntryInput[], provider: CryptoProvider = webCryptoProvider): Promise<LedgerEntry[]> {
  const out: LedgerEntry[] = [];
  for (const input of inputs) out.push(await appendEntry(out[out.length - 1], input, provider));
  return out;
}

export function rootHashOf(entries: readonly LedgerEntry[]): string {
  const last = entries[entries.length - 1];
  return last ? last.hash : GENESIS_HASH;
}

export type ChainFailureReason = "malformed" | "index" | "prevHash" | "hash";
export interface ChainVerification {
  readonly ok: boolean;
  readonly entryCount: number;
  readonly rootHash: string;
  /** First failure only: later entries are not trustworthy once the chain breaks. */
  readonly failure?: { readonly index: number; readonly reason: ChainFailureReason; readonly detail: string };
}

/** Recompute every hash and link. Detects mutation of any field of any entry. */
export async function verifyChain(
  entries: readonly LedgerEntry[],
  provider: CryptoProvider = webCryptoProvider,
): Promise<ChainVerification> {
  let prevHash = GENESIS_HASH;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i] as LedgerEntry;
    const fail = (reason: ChainFailureReason, detail: string): ChainVerification => ({
      ok: false,
      entryCount: entries.length,
      rootHash: rootHashOf(entries),
      failure: { index: i, reason, detail },
    });
    const problems = validateEntry(e);
    if (problems.length) return fail("malformed", problems.join("; "));
    if (e.index !== i) return fail("index", `expected index ${i}, found ${e.index}`);
    if (e.prevHash !== prevHash) return fail("prevHash", "prevHash does not match the previous entry hash");
    let expected: string;
    try {
      expected = await computeEntryHash(e, provider);
    } catch (err) {
      return fail("malformed", err instanceof Error ? err.message : String(err));
    }
    if (e.hash !== expected) return fail("hash", "entry hash does not match its contents");
    prevHash = e.hash;
  }
  return { ok: true, entryCount: entries.length, rootHash: prevHash };
}
