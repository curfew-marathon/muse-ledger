import { useEffect, useMemo, useRef, useState } from "react";
import type { LedgerEntry, PolicyViolation } from "@muse-ledger/core";
import type { PolicyInput, ViewModel } from "../lib/analyze";
import { inspectChain, tamperEntry, type ChainRow } from "../lib/inspect";
import { ExportPanel } from "./ExportPanel";
import { PolicyPanel } from "./PolicyPanel";
import { Timeline } from "./Timeline";
import { DISCLAIMER } from "../lib/disclaimer";
import { Violations } from "./Violations";

interface Props {
  readonly vm: ViewModel;
  readonly policy: PolicyInput;
  readonly isSample: boolean;
  readonly onPolicyChange: (p: PolicyInput) => void;
  readonly onResetPolicy: () => void;
  readonly onLoadAnother: () => void;
  readonly onFiles: (files: File[]) => void;
}

type Tab = "timeline" | "violations" | "policy" | "export";
type Tone = "good" | "bad" | "warn" | "neutral";

const FORMATS: Record<string, string> = {
  "on-disk-jsonl": "an on-disk JSONL log",
  "on-disk-json-array": "an on-disk JSON array log",
  "canonical-json": "canonical ledger JSON",
  "canonical-jsonl": "canonical ledger JSONL",
  "proof-bundle": "a signed proof bundle",
};
/** What the badge says. "valid, but entries no longer match" is the CLI's `signature: VALID` beside a failing chain. */
const SIGNATURE_LABEL = { verified: "verified", unsigned: "unsigned", invalid: "invalid", mismatch: "valid, but entries no longer match" } as const;
const short = (hex: string) => (hex.length > 16 ? `${hex.slice(0, 8)}...${hex.slice(-8)}` : hex);
const times = (n: number) => (n === 1 ? "once" : n === 2 ? "twice" : `${n} times`);

function Status({ label, value, tone, testid }: { label: string; value: string; tone: Tone; testid: string }) {
  return (
    <li className={`status ${tone}`} data-testid={testid}>
      <span className="status-mark" aria-hidden="true" />
      <span className="status-label">{label}</span>
      <span className="status-value">{value}</span>
    </li>
  );
}

export function Viewer({ vm, policy, isSample, onPolicyChange, onResetPolicy, onLoadAnother, onFiles }: Props) {
  const [tab, setTab] = useState<Tab>("timeline");
  const [tamper, setTamper] = useState<number | null>(null);
  const [rows, setRows] = useState<ChainRow[]>([]);
  const [focus, setFocus] = useState<{ index: number; nonce: number } | null>(null);
  const picker = useRef<HTMLInputElement>(null);

  // Simulated tampering never touches the loaded data: it works on a copy.
  const entries: LedgerEntry[] = useMemo(() => (tamper === null ? vm.entries : tamperEntry(vm.entries, tamper)), [vm.entries, tamper]);
  useEffect(() => setTamper(null), [vm]);
  useEffect(() => {
    let cancelled = false;
    void inspectChain(entries).then((r) => {
      if (!cancelled) setRows(r);
    });
    return () => {
      cancelled = true;
    };
  }, [entries]);

  const simulated = tamper !== null;
  const firstBad = rows.find((r) => !r.ok);
  const chainOk = simulated ? firstBad === undefined : vm.chain.ok;
  const chainFailIndex = simulated ? firstBad?.index : vm.chain.failure?.index;

  const violations: readonly PolicyViolation[] = vm.result?.violations ?? [];
  const violationsByEntry = useMemo(() => {
    const m = new Map<number, PolicyViolation[]>();
    for (const v of violations) m.set(v.entryIndex, [...(m.get(v.entryIndex) ?? []), v]);
    return m;
  }, [violations]);

  const n = violations.length;
  const policyTone: Tone = vm.policyStatus === "pass" ? "good" : vm.policyStatus === "fail" ? "bad" : "warn";
  const policyValue =
    vm.policyStatus === "pass" ? "passed" : vm.policyStatus === "fail" ? `${n} ${n === 1 ? "violation" : "violations"}` : vm.policyStatus === "error" ? "policy unreadable" : vm.policyStatus === "missing" ? "no policy in bundle" : vm.policyStatus === "invalid" ? "policy invalid" : "not evaluated";
  const sig = vm.signature;

  let headline: string;
  if (!chainOk) headline = chainFailIndex !== undefined ? `The hash chain breaks at entry ${chainFailIndex}.` : "This bundle is not a valid ledger.";
  else if (sig.state === "mismatch" && vm.kind === "bundle") headline = "The entries no longer match what was signed.";
  else if (sig.state === "invalid" && vm.kind === "bundle") headline = "This bundle does not match its signature.";
  else if (vm.policyStatus === "fail") headline = `This session broke the policy ${times(n)}.`;
  else if (vm.policyStatus === "pass") headline = "This session stayed inside the policy.";
  else if (vm.policyStatus === "error") headline = "The policy could not be read.";
  else headline = "This session could not be fully checked.";

  const sigNote =
    sig.state === "verified" && sig.via === "sample-bundle"
      ? `Checked against the pre-signed sample bundle. It is signed with a demo key whose seed is published in the source, so this shows the check works, not who signed it. The bundle's root hash also matches the chain this page rebuilt from the raw log.`
      : sig.state === "verified"
        ? `Signed by key ${short(sig.publicKey)}. A valid signature shows that key's holder vouches for this content. It does not say who that is.`
        : sig.state === "invalid" || sig.state === "mismatch"
          ? sig.detail
          : "Logs carry no signature. Export a signed proof bundle to attest to this snapshot.";

  const jump = (index: number) => {
    setTab("timeline");
    setFocus({ index, nonce: Date.now() });
  };

  const tabs: { id: Tab; label: string }[] = [
    { id: "timeline", label: "Timeline" },
    { id: "violations", label: n > 0 ? `Violations (${n})` : "Violations" },
    { id: "policy", label: "Policy" },
    { id: "export", label: "Export" },
  ];

  return (
    <main className="viewer">
      <header className="top">
        <p className="brand">muse-ledger</p>
        <div className="top-actions">
          <button className="secondary" onClick={() => picker.current?.click()}>Open another file</button>
          <button className="secondary" onClick={onLoadAnother}>Start over</button>
          <input ref={picker} type="file" multiple hidden accept=".json,.jsonl,.txt,application/json" onChange={(e) => { onFiles([...(e.target.files ?? [])]); e.target.value = ""; }} />
        </div>
      </header>

      <section className="verdict" aria-labelledby="verdict-h">
        <h1 id="verdict-h" data-testid="verdict" className={vm.policyStatus === "pass" && chainOk ? "ok" : "alert"}>{headline}</h1>
        <p className="source">
          {vm.sourceName}, {vm.entries.length} {vm.entries.length === 1 ? "entry" : "entries"}, read as {FORMATS[vm.format] ?? vm.format}
        </p>

        <ul className="statuses" aria-label="Integrity checks">
          <Status testid="badge-chain" label="Hash chain" tone={chainOk ? "good" : "bad"} value={chainOk ? "valid" : `broken at entry ${chainFailIndex ?? "?"}${simulated ? " (simulated)" : ""}`} />
          <Status testid="badge-signature" label="Ed25519 signature" tone={sig.state === "verified" ? "good" : sig.state === "invalid" || sig.state === "mismatch" ? "bad" : "neutral"} value={SIGNATURE_LABEL[sig.state]} />
          <Status testid="badge-policy" label="Policy" tone={policyTone} value={policyValue} />
        </ul>
        <p className="sig-note" data-testid="signature-note">{sigNote}</p>

        <div className="assurance" data-testid="assurance-block">
          <p>
            <span className="mode-tag" data-testid="mode-badge">{vm.mode}</span>
            <span data-testid="assurance">{vm.assurance}</span>
          </p>
        </div>

        <dl className="stats" data-testid="stats">
          <div><dt>Entries</dt><dd data-testid="stat-entries">{vm.entries.length}</dd></div>
          <div><dt>Calls checked</dt><dd data-testid="stat-checked">{vm.result?.summary.checkedCalls ?? "n/a"}</dd></div>
          <div><dt>Calls blocked</dt><dd data-testid="stat-blocked">{vm.result?.summary.blockedCalls ?? "n/a"}</dd></div>
          <div><dt>Adapter warnings</dt><dd data-testid="stat-warnings">{vm.warnings.length}</dd></div>
        </dl>

        {vm.warnings.length > 0 && (
          <details className="warnings" data-testid="warnings">
            <summary>{vm.warnings.length} adapter {vm.warnings.length === 1 ? "warning" : "warnings"}: fields or records skipped while normalizing this log</summary>
            <ul>
              {vm.warnings.map((w, i) => (
                <li key={i}><code>{w.code}</code> {w.message}</li>
              ))}
            </ul>
          </details>
        )}
        {vm.structureErrors.length > 0 && (
          <ul className="notice bad" role="alert">{vm.structureErrors.map((e) => <li key={e}>{e}</li>)}</ul>
        )}
      </section>

      <div className="tabs" role="tablist" aria-label="Views">
        {tabs.map((t) => (
          <button key={t.id} role="tab" aria-selected={tab === t.id} data-testid={`tab-${t.id}`} className={tab === t.id ? "tab on" : "tab"} onClick={() => setTab(t.id)}>
            {t.label}
          </button>
        ))}
      </div>

      <section role="tabpanel" className="panel">
        {tab === "timeline" && (
          <Timeline
            entries={entries}
            rows={rows}
            violationsByEntry={violationsByEntry}
            blocked={vm.blocked}
            tamper={tamper}
            onTamper={setTamper}
            focus={focus}
          />
        )}
        {tab === "violations" && <Violations violations={violations} status={vm.policyStatus} onJump={jump} />}
        {tab === "policy" && <PolicyPanel vm={vm} policy={policy} isSample={isSample} onChange={onPolicyChange} onReset={onResetPolicy} />}
        {tab === "export" && <ExportPanel vm={vm} />}
      </section>

      <footer className="foot">
        <p data-testid="privacy">Your logs never leave your browser. Everything on this page ran locally with Web Crypto, and the page's security policy forbids network requests.</p>
        <p className="disclaimer" data-testid="disclaimer">{DISCLAIMER}</p>
      </footer>
    </main>
  );
}
