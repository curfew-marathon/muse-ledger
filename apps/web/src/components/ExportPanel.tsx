import { useState } from "react";
import type { ViewModel } from "../lib/analyze";
import { exportPostHocBundle, type ExportedBundle } from "../lib/exportBundle";
import { downloadText } from "./download";

export function ExportPanel({ vm }: { vm: ViewModel }) {
  const [withKey, setWithKey] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<ExportedBundle | null>(null);
  const [error, setError] = useState<string | null>(null);

  const blockedReason =
    vm.kind === "bundle"
      ? "This is already a signed bundle. Exporting again would replace its signature, so it is not offered."
      : !vm.chain.ok
        ? "The hash chain is broken, so there is nothing trustworthy to sign."
        : !vm.policy
          ? "Fix the policy first: a bundle carries the policy it was judged against."
          : null;

  const seal = async () => {
    if (!vm.policy) return;
    setBusy(true);
    setError(null);
    try {
      const out = await exportPostHocBundle(vm.entries, vm.policy);
      setDone(out);
      downloadText("muse-ledger-bundle.json", out.json);
      if (withKey) downloadText("muse-ledger.key", out.keyFile);
    } catch (e) {
      setError(`The bundle could not be sealed: ${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="export">
      <h2>Proof bundle</h2>
      <p>
        A post-hoc proof bundle packages this log, the policy it was judged against and a signature over both. Bundles exported here are signed with an ephemeral Ed25519 keypair generated in your browser. They verify offline with{" "}
        <code>muse-ledger check-bundle bundle.json</code>.
      </p>
      <p className="note">{vm.mode === "post-hoc" ? vm.assurance : "Post-hoc bundles attest to a snapshot only. They do not prove the raw log was untampered before export."}</p>
      <label className="check">
        <input type="checkbox" checked={withKey} onChange={(e) => setWithKey(e.target.checked)} disabled={blockedReason !== null} /> Also download the private key (muse-ledger.key), so you can sign again with the same signer. Otherwise it is discarded.
      </label>
      <div className="actions">
        <button className="primary" data-testid="export-bundle" disabled={busy || blockedReason !== null} onClick={() => void seal()}>
          Export Signed Proof Bundle (.json)
        </button>
        <button className="secondary" data-testid="download-report" disabled={vm.reportJson === ""} onClick={() => downloadText(vm.reportFileName, vm.reportJson)}>
          Download verification report (.json)
        </button>
      </div>
      {blockedReason && <p className="note" data-testid="export-blocked">{blockedReason}</p>}
      {error && <p className="notice bad" role="alert">{error}</p>}
      {done && (
        <p className="notice" role="status" data-testid="export-result">
          Sealed and downloaded. Signer key {done.keyPair.publicKey.slice(0, 8)}...{done.keyPair.publicKey.slice(-8)}. Re-checked here: signature {done.recheck.signatureValid ? "valid" : "INVALID"}, hash chain {done.recheck.chainOk ? "intact" : "BROKEN"}, policy {done.recheck.policyStatus}.
        </p>
      )}
      <p className="note">The verification report is the same JSON that <code>muse-ledger {vm.kind === "bundle" ? "check-bundle" : "verify"} --json</code> prints for this input.</p>
    </div>
  );
}
