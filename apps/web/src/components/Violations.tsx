import { useMemo, useState } from "react";
import type { PolicyViolation, Severity } from "@muse-ledger/core";
import { SEVERITIES, filterViolations } from "../lib/filters";

interface Props {
  readonly violations: readonly PolicyViolation[];
  readonly status: string;
  readonly onJump: (entryIndex: number) => void;
}

export function Violations({ violations, status, onJump }: Props) {
  const [sev, setSev] = useState<ReadonlySet<Severity>>(new Set());
  const [query, setQuery] = useState("");
  const shown = useMemo(() => filterViolations(violations, { severities: sev, query }), [violations, sev, query]);
  const count = (s: Severity) => violations.filter((v) => v.severity === s).length;

  if (violations.length === 0) {
    return (
      <p className="empty" data-testid="no-violations">
        {status === "pass" ? "No violations. Every checked call stayed inside the policy." : "No violation report: the policy was not evaluated. See the Policy tab."}
      </p>
    );
  }
  return (
    <div>
      <div className="filters">
        <div className="chips" role="group" aria-label="Severity">
          {SEVERITIES.map((s) => (
            <button
              key={s}
              className={sev.has(s) ? "chip on" : "chip"}
              aria-pressed={sev.has(s)}
              data-testid={`sev-${s}`}
              onClick={() => setSev((cur) => { const n = new Set(cur); if (!n.delete(s)) n.add(s); return n; })}
            >
              {s} ({count(s)})
            </button>
          ))}
        </div>
        <input className="search" type="search" placeholder="Search violations" aria-label="Search violations" value={query} onChange={(e) => setQuery(e.target.value)} />
      </div>
      <p className="count" aria-live="polite">Showing {shown.length} of {violations.length}</p>
      {shown.length === 0 && <p className="empty">No violations match these filters.</p>}
      <ul className="violations" data-testid="violations">
        {shown.map((v) => (
          <li key={`${v.ruleId}-${v.entryIndex}`} className={`violation sev-${v.severity}`} data-testid="violation-row">
            <div className="v-head">
              <span className={`tag sev-${v.severity}`}>{v.severity}</span>
              <code className="rule" data-testid="rule-id">{v.ruleId}</code>
              <button className="link" data-testid="jump" onClick={() => onJump(v.entryIndex)}>Show entry {v.entryIndex} in the timeline</button>
            </div>
            <p className="v-meta">
              <span data-testid="entry-index">entry {v.entryIndex}</span>
              {v.toolName ? <span>, tool <code>{v.toolName}</code></span> : null}
            </p>
            <p className="v-msg">{v.message}</p>
          </li>
        ))}
      </ul>
    </div>
  );
}
