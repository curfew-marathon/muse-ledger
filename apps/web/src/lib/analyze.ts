import {
  ASSURANCE,
  analyzeBundle,
  analyzeLog,
  blockedCallIds,
  buildChain,
  IngestError,
  loadLog,
  parsePolicy,
  reportToJson,
  verifyChain,
  webCryptoProvider,
  type AdapterWarning,
  type BundleMode,
  type LedgerEntry,
  type Policy,
  type PolicyEvaluationResult,
  type PolicyStatus,
} from "@muse-ledger/core";

export class InputError extends Error {}

export interface PolicyInput {
  readonly text: string;
  readonly label: string;
}

export type SignatureState =
  | { readonly state: "unsigned" }
  | { readonly state: "verified"; readonly publicKey: string; readonly via: "uploaded-bundle" | "sample-bundle" }
  /**
   * The Ed25519 signature itself verifies (the CLI prints `signature: VALID`), but the entries no longer match the
   * root hash it signed, so the content was changed after signing. Kept separate from "invalid" so the viewer never
   * contradicts the CLI about whether the signature verifies.
   */
  | { readonly state: "mismatch"; readonly publicKey: string; readonly detail: string }
  /** The signature does not verify: the signed fields (mode, policy, root hash, time, key) were changed, or it is malformed. */
  | { readonly state: "invalid"; readonly publicKey: string | null; readonly detail: string };

export interface ViewModel {
  readonly kind: "log" | "bundle";
  readonly sourceName: string;
  readonly format: string;
  readonly mode: BundleMode;
  /** The exact ASSURANCE text from @muse-ledger/core for `mode`. */
  readonly assurance: string;
  readonly entries: LedgerEntry[];
  readonly chain: { readonly ok: boolean; readonly rootHash: string; readonly failure?: { index: number; reason: string; detail: string } };
  readonly signature: SignatureState;
  readonly policyStatus: PolicyStatus | "error";
  readonly policyDetail: string | undefined;
  readonly result: PolicyEvaluationResult | undefined;
  /** The policy that was evaluated (the embedded one for bundles). Undefined when it could not be parsed. */
  readonly policy: Policy | undefined;
  readonly blocked: ReadonlySet<string>;
  readonly warnings: readonly AdapterWarning[];
  /** Structural problems of a bundle upload. */
  readonly structureErrors: readonly string[];
  /** Same bytes as `muse-ledger verify --json` / `check-bundle --json`. Empty when no report could be built. */
  readonly reportJson: string;
  readonly reportFileName: string;
}

export interface SampleBundle {
  readonly name: string;
  readonly text: string;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function tryParse(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text.replace(/^﻿/, "")) };
  } catch {
    return { ok: false };
  }
}

/** Parse policy text into a policy or a list of human-readable problems. */
export function readPolicy(text: string): { policy?: Policy; errors: string[] } {
  const parsed = tryParse(text);
  if (!parsed.ok) return { errors: ["the policy is not valid JSON"] };
  const r = parsePolicy(parsed.value);
  return r.policy ? { policy: r.policy, errors: [] } : { errors: r.errors };
}

/**
 * Everything the viewer shows, computed locally with the isomorphic core and Web Crypto.
 * A signed bundle is checked as a bundle (and judged by its embedded policy). Anything else
 * is read as a log and judged by `policy`. A `sample` bundle, when given, is verified as well
 * and cross-checked against the chain rebuilt from the raw log.
 */
export async function analyzeSource(input: { name: string; text: string }, policy: PolicyInput, sample?: SampleBundle): Promise<ViewModel> {
  const parsed = tryParse(input.text);
  if (parsed.ok && isObj(parsed.value) && ("bundleVersion" in parsed.value || ("signature" in parsed.value && "publicKey" in parsed.value))) {
    return bundleViewModel(input.name, parsed.value);
  }

  let loaded;
  try {
    loaded = loadLog(input.text, input.name);
  } catch (e) {
    if (e instanceof IngestError) throw new InputError(e.message);
    throw e;
  }
  const { policy: p, errors } = readPolicy(policy.text);

  let entries: LedgerEntry[];
  let chain: ViewModel["chain"];
  let result: PolicyEvaluationResult | undefined;
  let reportJson = "";
  if (p) {
    const a = await analyzeLog(loaded, p, { log: input.name, policy: policy.label }, webCryptoProvider);
    entries = a.entries;
    chain = { ok: a.chain.ok, rootHash: a.chain.rootHash, ...(a.chain.failure ? { failure: a.chain.failure } : {}) };
    result = a.result;
    reportJson = reportToJson(a.report);
  } else {
    entries = loaded.canonical ? (loaded.entries as LedgerEntry[]) : await buildChain(loaded.entries, webCryptoProvider);
    const c = await verifyChain(entries, webCryptoProvider);
    chain = { ok: c.ok, rootHash: c.rootHash, ...(c.failure ? { failure: c.failure } : {}) };
  }

  let signature: SignatureState = { state: "unsigned" };
  if (sample) {
    const b = await analyzeBundle(JSON.parse(sample.text), webCryptoProvider);
    const publicKey = b.report.signature.publicKey;
    if (b.verification.signatureValid && publicKey && b.verification.rootHashMatches && b.verification.chain?.rootHash === chain.rootHash) {
      signature = { state: "verified", publicKey, via: "sample-bundle" };
    } else if (b.verification.signatureValid && publicKey) {
      signature = { state: "mismatch", publicKey, detail: "The sample bundle is validly signed, but it is not a bundle of the log this page rebuilt." };
    } else {
      signature = { state: "invalid", publicKey, detail: "The sample bundle's signature does not verify." };
    }
  }

  return {
    kind: "log",
    sourceName: input.name,
    format: loaded.format,
    mode: "post-hoc",
    assurance: ASSURANCE["post-hoc"],
    entries,
    chain,
    signature,
    policyStatus: p ? (result ? (result.passed ? "pass" : "fail") : "not-evaluated") : "error",
    policyDetail: p ? undefined : errors.join("; "),
    result,
    policy: p,
    blocked: blockedCallIds(entries),
    warnings: loaded.warnings,
    structureErrors: [],
    reportJson,
    reportFileName: "muse-ledger-report.json",
  };
}

async function bundleViewModel(name: string, raw: Record<string, unknown>): Promise<ViewModel> {
  const a = await analyzeBundle(raw, webCryptoProvider);
  const v = a.verification;
  const mode: BundleMode = raw["mode"] === "live" ? "live" : "post-hoc";
  const entries = Array.isArray(raw["entries"]) ? (raw["entries"] as LedgerEntry[]) : [];
  const publicKey = a.report.signature.publicKey;
  const chain = v.chain
    ? { ok: v.chain.ok, rootHash: v.chain.rootHash, ...(v.chain.failure ? { failure: v.chain.failure } : {}) }
    : { ok: false, rootHash: "", failure: { index: 0, reason: "malformed", detail: "the bundle is structurally invalid" } };
  let signature: SignatureState;
  if (v.signatureValid && v.rootHashMatches) {
    signature = { state: "verified", publicKey: publicKey ?? "", via: "uploaded-bundle" };
  } else if (v.signatureValid) {
    // Same fact the CLI reports as `signature: VALID` next to a failing chain or root hash.
    signature = {
      state: "mismatch",
      publicKey: publicKey ?? "",
      detail: chain.failure
        ? `The signature itself verifies, but entry ${chain.failure.index} no longer matches what was signed. The entries were changed after signing.`
        : "The signature itself verifies, but the entries no longer match the root hash it signed. Entries were added, removed or replaced after signing.",
    };
  } else {
    signature = {
      state: "invalid",
      publicKey,
      detail: !v.structure.ok ? "The bundle is structurally invalid." : "The signature does not verify against the signed fields (mode, policy, root hash, time and signer key). One of them was changed, or the signature is not from this key.",
    };
  }
  return {
    kind: "bundle",
    sourceName: name,
    format: "proof-bundle",
    mode,
    assurance: v.structure.ok ? v.assurance : "Bundle is structurally invalid; nothing was established.",
    entries,
    chain,
    signature,
    policyStatus: a.policyStatus,
    policyDetail: a.policyDetail,
    result: a.result,
    policy: a.policy,
    blocked: blockedCallIds(entries.filter((e) => isObj(e) && isObj(e.event))),
    warnings: [],
    structureErrors: v.structure.errors,
    reportJson: reportToJson(a.report),
    reportFileName: "muse-ledger-bundle-check.json",
  };
}
