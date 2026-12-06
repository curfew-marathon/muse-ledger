import { canonicalize, type Json } from "./canonical.js";
import { utf8, fromHex, toHex } from "./bytes.js";
import {
  isPublicKeyHex,
  isSha256Hex,
  isSignatureHex,
  webCryptoProvider,
  type CryptoProvider,
  type KeyPair,
} from "./crypto.js";
import { rootHashOf, verifyChain, type ChainVerification } from "./chain.js";
import type { LedgerEntry } from "./schema.js";

export const BUNDLE_VERSION = 1;
export type BundleMode = "post-hoc" | "live";

/**
 * Portable proof bundle. `policy` is opaque JSON here (Milestone 2 defines the
 * policy language); it is covered by the signature either way.
 */
export interface ProofBundle {
  readonly bundleVersion: number;
  readonly mode: BundleMode;
  readonly policy: Json | null;
  readonly entries: readonly LedgerEntry[];
  readonly rootHash: string;
  readonly createdAt: string;
  /** Ed25519 public key, 32 raw bytes as lowercase hex. */
  readonly publicKey: string;
  /** Ed25519 signature over signingPayload(bundle), lowercase hex. */
  readonly signature: string;
}

/**
 * The exact bytes that are signed. Entries are bound through rootHash and
 * entryCount (the chain commits to every entry), the policy is bound in full.
 * The domain tag stops a signature from being replayed in another context.
 */
export function signingPayload(b: Pick<ProofBundle, "bundleVersion" | "mode" | "policy" | "rootHash" | "createdAt" | "publicKey"> & { entryCount: number }): Uint8Array {
  return utf8(
    "muse-ledger/proof-bundle/v1\n" +
      canonicalize({
        bundleVersion: b.bundleVersion,
        mode: b.mode,
        policy: b.policy,
        rootHash: b.rootHash,
        entryCount: b.entryCount,
        createdAt: b.createdAt,
        publicKey: b.publicKey,
      }),
  );
}

export interface CreateBundleOptions {
  readonly mode: BundleMode;
  readonly entries: readonly LedgerEntry[];
  readonly policy?: Json | null;
  readonly keyPair: KeyPair;
  readonly createdAt?: string;
}

export async function createBundle(opts: CreateBundleOptions, provider: CryptoProvider = webCryptoProvider): Promise<ProofBundle> {
  const chain = await verifyChain(opts.entries, provider);
  if (!chain.ok) throw new Error(`refusing to sign a broken chain: ${chain.failure?.reason} at entry ${chain.failure?.index}`);
  const unsigned = {
    bundleVersion: BUNDLE_VERSION,
    mode: opts.mode,
    policy: opts.policy ?? null,
    rootHash: rootHashOf(opts.entries),
    createdAt: opts.createdAt ?? new Date().toISOString(),
    publicKey: opts.keyPair.publicKey,
  };
  const sig = await provider.sign(opts.keyPair.privateKey, signingPayload({ ...unsigned, entryCount: opts.entries.length }));
  return {
    bundleVersion: unsigned.bundleVersion,
    mode: unsigned.mode,
    policy: unsigned.policy,
    entries: opts.entries,
    rootHash: unsigned.rootHash,
    createdAt: unsigned.createdAt,
    publicKey: unsigned.publicKey,
    signature: toHex(sig),
  };
}

export interface BundleVerification {
  readonly ok: boolean;
  readonly mode?: BundleMode;
  readonly structure: { readonly ok: boolean; readonly errors: readonly string[] };
  readonly chain?: ChainVerification;
  readonly rootHashMatches: boolean;
  readonly signatureValid: boolean;
  /** What a passing verification does and does not establish. */
  readonly assurance: string;
}

export const ASSURANCE: Record<BundleMode, string> = {
  "post-hoc":
    "Post-hoc snapshot: the signer attests to this exact log and policy as exported. It does NOT prove the raw log was untampered before export.",
  live:
    "Live capture: approvals requested through the SDK approval hook were checked against the policy before the host acted, and events were hash-chained as they arrived. It does NOT cover actions outside the SDK boundary (OS or filesystem side effects, other processes, or tools the host ran without asking), and it relies on the recorder process and signing key being trusted.",
};

function checkStructure(b: unknown): string[] {
  const errors: string[] = [];
  if (typeof b !== "object" || b === null || Array.isArray(b)) return ["bundle must be an object"];
  const o = b as Record<string, unknown>;
  if (o["bundleVersion"] !== BUNDLE_VERSION) errors.push(`unsupported bundleVersion ${JSON.stringify(o["bundleVersion"])}`);
  if (o["mode"] !== "post-hoc" && o["mode"] !== "live") errors.push('mode must be "post-hoc" or "live"');
  if (!Array.isArray(o["entries"])) errors.push("entries must be an array");
  if (!isSha256Hex(o["rootHash"])) errors.push("rootHash must be 64 hex chars");
  if (!isPublicKeyHex(o["publicKey"])) errors.push("publicKey must be 64 hex chars");
  if (!isSignatureHex(o["signature"])) errors.push("signature must be 128 hex chars");
  if (typeof o["createdAt"] !== "string") errors.push("createdAt must be a string");
  if (!("policy" in o)) errors.push("policy is required (use null for none)");
  return errors;
}

/** Offline verification: structure, hash chain, root hash binding, Ed25519 signature. Never throws on bad input. */
export async function verifyBundle(input: unknown, provider: CryptoProvider = webCryptoProvider): Promise<BundleVerification> {
  const errors = checkStructure(input);
  const mode = (input as { mode?: BundleMode } | null)?.mode;
  if (errors.length) {
    return {
      ok: false,
      structure: { ok: false, errors },
      rootHashMatches: false,
      signatureValid: false,
      assurance: "Bundle is structurally invalid; nothing was established.",
    };
  }
  const b = input as ProofBundle;
  const chain = await verifyChain(b.entries, provider);
  const rootHashMatches = chain.ok && chain.rootHash === b.rootHash;
  let signatureValid = false;
  try {
    signatureValid = await provider.verify(
      b.publicKey,
      signingPayload({ ...b, entryCount: b.entries.length }),
      fromHex(b.signature),
    );
  } catch {
    signatureValid = false;
  }
  return {
    ok: chain.ok && rootHashMatches && signatureValid,
    mode: b.mode,
    structure: { ok: true, errors: [] },
    chain,
    rootHashMatches,
    signatureValid,
    assurance: ASSURANCE[b.mode],
  };
}
