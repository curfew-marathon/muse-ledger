import { useCallback, useEffect, useState } from "react";
import { Landing } from "./components/Landing";
import { Viewer } from "./components/Viewer";
import { SAMPLES } from "./generated/samples";
import { analyzeSource, InputError, type PolicyInput, type SampleBundle, type ViewModel } from "./lib/analyze";

interface Source {
  readonly name: string;
  readonly text: string;
  readonly sampleBundle?: SampleBundle;
}

const DEFAULT_POLICY: PolicyInput = { text: SAMPLES.policy.text, label: SAMPLES.policy.name };

function looksLikePolicy(text: string): boolean {
  try {
    const v: unknown = JSON.parse(text);
    return typeof v === "object" && v !== null && !Array.isArray(v) && "defaultEffect" in v && "version" in v && !("entries" in v) && !("event" in v);
  } catch {
    return false;
  }
}

export function App() {
  const [source, setSource] = useState<Source | null>(null);
  const [policy, setPolicy] = useState<PolicyInput>(DEFAULT_POLICY);
  const [vm, setVm] = useState<ViewModel | null>(null);
  const [message, setMessage] = useState<{ kind: "error" | "info"; text: string } | null>(null);
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    if (!source) {
      setVm(null);
      return;
    }
    let cancelled = false;
    analyzeSource(source, policy, source.sampleBundle).then(
      (v) => {
        if (cancelled) return;
        setVm(v);
        setMessage(null);
      },
      (e: unknown) => {
        if (cancelled) return;
        setVm(null);
        setSource(null);
        setMessage({ kind: "error", text: e instanceof InputError ? e.message : `This file could not be read: ${(e as Error).message}` });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [source, policy]);

  const loadSample = useCallback((key: "violation" | "clean") => {
    const s = SAMPLES[key];
    setPolicy(DEFAULT_POLICY);
    setSource({ name: s.logName, text: s.log, sampleBundle: { name: s.bundleName, text: s.bundle } });
  }, []);

  const ingest = useCallback(
    async (files: File[]) => {
      if (files.length === 0) return;
      const read = await Promise.all(files.map(async (f) => ({ name: f.name, text: await f.text() })));
      const policies = read.filter((f) => looksLikePolicy(f.text));
      const data = read.filter((f) => !looksLikePolicy(f.text));
      if (data.length > 1) {
        setMessage({ kind: "error", text: "Drop one log or proof bundle at a time (a policy file can come with it)." });
        return;
      }
      const newPolicy = policies[0];
      if (newPolicy) setPolicy({ text: newPolicy.text, label: newPolicy.name });
      const first = data[0];
      if (first) setSource({ name: first.name, text: first.text });
      else if (newPolicy) setMessage({ kind: "info", text: `Policy ${newPolicy.name} loaded. Now drop a session log or proof bundle.` });
    },
    [],
  );

  const reset = useCallback(() => {
    setSource(null);
    setVm(null);
    setMessage(null);
    setPolicy(DEFAULT_POLICY);
  }, []);

  return (
    <div
      className={dragging ? "app dragging" : "app"}
      onDragOver={(e) => {
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDragging(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        void ingest([...e.dataTransfer.files]);
      }}
    >
      {vm && source ? (
        <Viewer
          vm={vm}
          policy={policy}
          isSample={source.sampleBundle !== undefined}
          onPolicyChange={setPolicy}
          onResetPolicy={() => setPolicy(DEFAULT_POLICY)}
          onLoadAnother={reset}
          onFiles={(f) => void ingest(f)}
        />
      ) : (
        <Landing busy={source !== null} message={message} onSample={loadSample} onFiles={(f) => void ingest(f)} />
      )}
      {dragging && <div className="drop-overlay" aria-hidden="true">Drop to inspect locally</div>}
    </div>
  );
}
