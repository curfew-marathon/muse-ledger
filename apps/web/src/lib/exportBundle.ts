import { analyzeBundle, createBundle, keyFileContent, webCryptoProvider, type KeyPair, type LedgerEntry, type Policy, type ProofBundle } from "@muse-ledger/core";

export interface ExportedBundle {
  readonly bundle: ProofBundle;
  readonly json: string;
  readonly keyPair: KeyPair;
  /** The file `muse-ledger keygen` would have written, so the same signer can be reused with the CLI. */
  readonly keyFile: string;
  /** Result of re-checking the bundle right after sealing it, in this browser. */
  readonly recheck: { readonly signatureValid: boolean; readonly chainOk: boolean; readonly policyStatus: string };
}

/** Seal a post-hoc proof bundle with a fresh ephemeral Ed25519 key, using Web Crypto only. */
export async function exportPostHocBundle(entries: readonly LedgerEntry[], policy: Policy, now: () => Date = () => new Date()): Promise<ExportedBundle> {
  const keyPair = await webCryptoProvider.generateKeyPair();
  const bundle = await createBundle({ mode: "post-hoc", entries, policy: policy as never, keyPair, createdAt: now().toISOString() }, webCryptoProvider);
  const json = JSON.stringify(bundle, null, 2) + "\n";
  const check = await analyzeBundle(JSON.parse(json), webCryptoProvider);
  return {
    bundle,
    json,
    keyPair,
    keyFile: keyFileContent(keyPair),
    recheck: { signatureValid: check.verification.signatureValid, chainOk: check.verification.chain?.ok === true, policyStatus: check.policyStatus },
  };
}
