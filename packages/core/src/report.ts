/**
 * Verification reports shared by the CLI (`verify --json`, `check-bundle --json`)
 * and the browser viewer. Both call these functions, so for the same input and
 * labels they produce the same JSON, byte for byte.
 */
import { ASSURANCE, verifyBundle, type BundleMode, type BundleVerification } from "./bundle.js";
import { buildChain, verifyChain, type ChainVerification } from "./chain.js";
import { webCryptoProvider, type CryptoProvider } from "./crypto.js";
import type { LoadedLog } from "./ingest.js";
import { evaluatePolicy, parsePolicy, type Policy, type PolicyEvaluationResult } from "./policy.js";
import type { LedgerEntry } from "./schema.js";

export interface VerifyReport {
  readonly command: "verify";
  readonly ok: boolean;
  readonly input: { readonly path: string; readonly format: string; readonly entries: number };
  readonly policyPath: string;
  readonly chain: { readonly ok: boolean; readonly rootHash: string; readonly failure?: NonNullable<ChainVerification["failure"]> };
  readonly adapterWarnings: LoadedLog["warnings"];
  readonly result: PolicyEvaluationResult | null;
  readonly mode: "post-hoc";
  readonly assurance: string;
}

export interface VerifyAnalysis {
  /** Hash-chained entries (chained here when the input was an on-disk log). */
  readonly entries: LedgerEntry[];
  readonly chain: ChainVerification;
  /** Undefined when the input chain is broken (policy is not evaluated on an untrustworthy log). */
  readonly result: PolicyEvaluationResult | undefined;
  readonly passed: boolean;
  readonly report: VerifyReport;
}

export async function analyzeLog(
  loaded: LoadedLog,
  policy: Policy,
  labels: { log: string; policy: string },
  provider: CryptoProvider = webCryptoProvider,
): Promise<VerifyAnalysis> {
  const entries: LedgerEntry[] = loaded.canonical ? (loaded.entries as LedgerEntry[]) : await buildChain(loaded.entries, provider);
  const chain = await verifyChain(entries, provider);
  const result = chain.ok ? evaluatePolicy(entries, policy) : undefined;
  const passed = chain.ok && result !== undefined && result.passed;
  const report: VerifyReport = {
    command: "verify",
    ok: passed,
    input: { path: labels.log, format: loaded.format, entries: entries.length },
    policyPath: labels.policy,
    chain: { ok: chain.ok, rootHash: chain.rootHash, ...(chain.failure ? { failure: chain.failure } : {}) },
    adapterWarnings: loaded.warnings,
    result: result ?? null,
    mode: "post-hoc",
    assurance: ASSURANCE["post-hoc"],
  };
  return { entries, chain, result, passed, report };
}

export type PolicyStatus = "pass" | "fail" | "missing" | "invalid" | "not-evaluated";

export interface BundleReport {
  readonly command: "check-bundle";
  readonly ok: boolean;
  readonly mode: BundleMode | null;
  readonly structure: BundleVerification["structure"];
  readonly chain: ChainVerification | null;
  readonly rootHashMatches: boolean;
  readonly signature: { readonly valid: boolean; readonly publicKey: string | null };
  readonly policy: { readonly status: PolicyStatus; readonly detail?: string; readonly result: PolicyEvaluationResult | null };
  readonly assurance: string;
}

export interface BundleAnalysis {
  readonly verification: BundleVerification;
  readonly policyStatus: PolicyStatus;
  readonly policyDetail: string | undefined;
  readonly result: PolicyEvaluationResult | undefined;
  /** The embedded policy, when it parsed. */
  readonly policy: Policy | undefined;
  readonly ok: boolean;
  readonly report: BundleReport;
}

/** Offline bundle check: schema, chain, root hash, signature, and a fresh evaluation of the embedded policy. */
export async function analyzeBundle(raw: unknown, provider: CryptoProvider = webCryptoProvider): Promise<BundleAnalysis> {
  const v = await verifyBundle(raw, provider);
  let policyStatus: PolicyStatus = "not-evaluated";
  let policyDetail: string | undefined;
  let result: PolicyEvaluationResult | undefined;
  let policy: Policy | undefined;
  if (v.structure.ok && v.chain?.ok) {
    const b = raw as { policy: unknown; entries: LedgerEntry[] };
    if (b.policy === null) {
      policyStatus = "missing";
      policyDetail = "the bundle embeds no policy, so there is nothing to evaluate it against";
    } else {
      const parsed = parsePolicy(b.policy);
      if (!parsed.policy) {
        policyStatus = "invalid";
        policyDetail = parsed.errors.join("; ");
      } else {
        policy = parsed.policy;
        result = evaluatePolicy(b.entries, policy);
        policyStatus = result.passed ? "pass" : "fail";
      }
    }
  }
  const ok = v.ok && policyStatus === "pass";
  const publicKey = (raw as { publicKey?: unknown } | null)?.publicKey;
  const report: BundleReport = {
    command: "check-bundle",
    ok,
    mode: v.mode ?? null,
    structure: v.structure,
    chain: v.chain ?? null,
    rootHashMatches: v.rootHashMatches,
    signature: { valid: v.signatureValid, publicKey: typeof publicKey === "string" ? publicKey : null },
    policy: { status: policyStatus, ...(policyDetail ? { detail: policyDetail } : {}), result: result ?? null },
    assurance: v.assurance,
  };
  return { verification: v, policyStatus, policyDetail, result, policy, ok, report };
}

/** The exact bytes `--json` prints and the viewer downloads. */
export function reportToJson(report: VerifyReport | BundleReport): string {
  return JSON.stringify(report, null, 2) + "\n";
}
