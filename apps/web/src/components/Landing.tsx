import { useRef } from "react";
import { DISCLAIMER } from "../lib/disclaimer";

interface Props {
  readonly busy: boolean;
  readonly message: { kind: "error" | "info"; text: string } | null;
  readonly onSample: (key: "violation" | "clean") => void;
  readonly onFiles: (files: File[]) => void;
}

function Spine() {
  // A picture of the idea: each action is a link in a chain, and one link is out of bounds.
  return (
    <svg className="spine-art" viewBox="0 0 220 300" role="img" aria-label="A chain of four recorded actions, the third one flagged as breaking the policy">
      <line x1="40" y1="20" x2="40" y2="280" className="art-rail" />
      {[50, 120, 190, 255].map((y, i) => (
        <g key={y}>
          <circle cx="40" cy={y} r={i === 2 ? 11 : 9} className={i === 2 ? "art-node art-bad" : "art-node"} />
          <rect x="70" y={y - 8} width={[110, 90, 130, 70][i]} height="6" rx="3" className={i === 2 ? "art-line art-bad-line" : "art-line"} />
          <rect x="70" y={y + 4} width={[60, 80, 50, 90][i]} height="5" rx="2.5" className="art-line faint" />
        </g>
      ))}
    </svg>
  );
}

export function Landing({ busy, message, onSample, onFiles }: Props) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <main className="landing">
      <div className="landing-copy">
        <p className="brand">muse-ledger</p>
        <h1>See what your coding agent did, and whether it was allowed to.</h1>
        <p className="lede">
          Open a Muse Code session log or a signed proof bundle. You get the full timeline, every policy violation, and a check that the hash chain and signature hold up.
        </p>
        <div className="actions">
          <button className="primary" data-testid="load-violation-sample" disabled={busy} onClick={() => onSample("violation")}>
            Load Sample Session (With 2 Policy Violations)
          </button>
          <button className="secondary" data-testid="load-clean-sample" disabled={busy} onClick={() => onSample("clean")}>
            Load Clean Sample Session
          </button>
        </div>
        <button className="dropzone" data-testid="dropzone" onClick={() => input.current?.click()}>
          <strong>Drop a session log or proof bundle here, or choose a file.</strong>
          <span>On-disk JSONL, JSON array, ledger JSON or a signed bundle. Add a policy.json to use your own policy.</span>
        </button>
        <input
          ref={input}
          type="file"
          multiple
          accept=".json,.jsonl,.txt,application/json"
          hidden
          data-testid="file-input"
          onChange={(e) => {
            onFiles([...(e.target.files ?? [])]);
            e.target.value = "";
          }}
        />
        {message && (
          <p className={message.kind === "error" ? "notice bad" : "notice"} role="alert" data-testid="message">
            {message.text}
          </p>
        )}
        <p className="privacy" data-testid="privacy">
          Your logs never leave your browser. Parsing, policy checks, hashing and signature checks all run on this page with the Web Crypto API, and the page is built so it cannot make network requests.
        </p>
        <p className="disclaimer" data-testid="disclaimer">{DISCLAIMER}</p>
      </div>
      <Spine />
    </main>
  );
}
