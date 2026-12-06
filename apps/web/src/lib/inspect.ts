import { GENESIS_HASH, computeEntryHash, webCryptoProvider, type CryptoProvider, type LedgerEntry } from "@muse-ledger/core";

export interface ChainRow {
  readonly index: number;
  readonly indexOk: boolean;
  /** prevHash equals the previous entry's stored hash (or the genesis hash for entry 0). */
  readonly linkOk: boolean;
  /** The stored hash equals SHA-256 of this entry's contents, recomputed here. */
  readonly hashOk: boolean;
  readonly ok: boolean;
}

/** Per-entry integrity, recomputed locally. Unlike verifyChain it reports every entry, not just the first failure. */
export async function inspectChain(entries: readonly LedgerEntry[], provider: CryptoProvider = webCryptoProvider): Promise<ChainRow[]> {
  const rows: ChainRow[] = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i] as LedgerEntry;
    let hashOk = false;
    try {
      hashOk = (await computeEntryHash(e, provider)) === e.hash;
    } catch {
      hashOk = false;
    }
    const indexOk = e.index === i;
    const linkOk = e.prevHash === (i === 0 ? GENESIS_HASH : (entries[i - 1] as LedgerEntry).hash);
    rows.push({ index: i, indexOk, linkOk, hashOk, ok: indexOk && linkOk && hashOk });
  }
  return rows;
}

/**
 * A copy of the entries with one byte of one entry changed, to demonstrate detection.
 * It never touches the loaded file: callers keep the original.
 */
export function tamperEntry(entries: readonly LedgerEntry[], index: number): LedgerEntry[] {
  const copy = JSON.parse(JSON.stringify(entries)) as LedgerEntry[];
  const target = copy[index];
  if (!target) return copy;
  const ev = target.event as unknown as Record<string, unknown>;
  const key = Object.keys(ev).find((k) => k !== "type" && typeof ev[k] === "string");
  if (key) ev[key] = (ev[key] as string) + "x";
  else (target as { timestamp: string }).timestamp += "x";
  return copy;
}
