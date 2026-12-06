import { useEffect, useRef, useState } from "react";
import { readPolicy, type PolicyInput, type ViewModel } from "../lib/analyze";

interface Props {
  readonly vm: ViewModel;
  readonly policy: PolicyInput;
  readonly isSample: boolean;
  readonly onChange: (p: PolicyInput) => void;
  readonly onReset: () => void;
}

export function PolicyPanel({ vm, policy, isSample, onChange, onReset }: Props) {
  const [draft, setDraft] = useState(policy.text);
  const picker = useRef<HTMLInputElement>(null);
  useEffect(() => setDraft(policy.text), [policy.text]);

  // Apply edits shortly after typing stops, so every keystroke does not re-run the whole analysis.
  useEffect(() => {
    if (vm.kind === "bundle" || draft === policy.text) return;
    const t = setTimeout(() => onChange({ text: draft, label: `${policy.label.replace(/ \(edited\)$/, "")} (edited)` }), 400);
    return () => clearTimeout(t);
  }, [draft, policy, vm.kind, onChange]);

  if (vm.kind === "bundle") {
    return (
      <div>
        <p className="note">This is the policy embedded in the bundle. It is covered by the signature, so it cannot be edited here. To try a different policy, open the session log itself.</p>
        <pre className="payload" data-testid="policy-text">{vm.policy ? JSON.stringify(vm.policy, null, 2) : vm.policyDetail ?? "The bundle has no readable policy."}</pre>
      </div>
    );
  }

  const parsed = readPolicy(draft);
  return (
    <div>
      <p className="note">
        {isSample ? "The sample uses fixtures/default-policy.json. " : ""}Edit the policy and the timeline and violations update. Default deny: anything not allowed here is a violation.
      </p>
      <textarea className="policy-edit" data-testid="policy-editor" spellCheck={false} aria-label="Policy JSON" value={draft} onChange={(e) => setDraft(e.target.value)} rows={18} />
      {parsed.errors.length > 0 ? (
        <ul className="notice bad" role="alert" data-testid="policy-errors">{parsed.errors.map((e) => <li key={e}>{e}</li>)}</ul>
      ) : (
        <p className="ok-line">Policy is valid.</p>
      )}
      <div className="actions">
        <button className="secondary" onClick={() => picker.current?.click()}>Upload a policy file</button>
        <button className="secondary" onClick={onReset}>Reset to the default policy</button>
        <input
          ref={picker}
          type="file"
          accept=".json,application/json"
          hidden
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = "";
            if (f) void f.text().then((text) => onChange({ text, label: f.name }));
          }}
        />
      </div>
    </div>
  );
}
