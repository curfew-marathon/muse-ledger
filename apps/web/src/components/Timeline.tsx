import { useEffect, useMemo, useState } from "react";
import type { LedgerEntry, PolicyViolation } from "@muse-ledger/core";
import { describeEvent, EVENT_TYPES } from "../lib/describe";
import { filterEntries } from "../lib/filters";
import type { ChainRow } from "../lib/inspect";

interface Props {
  readonly entries: LedgerEntry[];
  readonly rows: readonly ChainRow[];
  readonly violationsByEntry: ReadonlyMap<number, readonly PolicyViolation[]>;
  readonly blocked: ReadonlySet<string>;
  readonly tamper: number | null;
  readonly onTamper: (index: number | null) => void;
  readonly focus: { index: number; nonce: number } | null;
}

const clock = (ts: string) => (ts.length >= 19 ? ts.slice(11, 19) : ts);

export function Timeline({ entries, rows, violationsByEntry, blocked, tamper, onTamper, focus }: Props) {
  const [types, setTypes] = useState<ReadonlySet<string>>(new Set());
  const [onlyFlagged, setOnlyFlagged] = useState(false);
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState<ReadonlySet<number>>(new Set());
  const [glow, setGlow] = useState<number | null>(null);

  useEffect(() => {
    if (!focus) return;
    setTypes(new Set());
    setOnlyFlagged(false);
    setQuery("");
    setOpen((o) => new Set(o).add(focus.index));
    setGlow(focus.index);
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const scroll = setTimeout(() => document.getElementById(`entry-${focus.index}`)?.scrollIntoView({ block: "center", behavior: reduce ? "auto" : "smooth" }), 60);
    const off = setTimeout(() => setGlow(null), 2600);
    return () => {
      clearTimeout(scroll);
      clearTimeout(off);
    };
  }, [focus]);

  const flags = useMemo(() => ({ violationEntries: new Set(violationsByEntry.keys()), blockedCalls: blocked }), [violationsByEntry, blocked]);
  const shown = useMemo(() => filterEntries(entries, flags, { types, onlyFlagged, query }), [entries, flags, types, onlyFlagged, query]);

  const toggleType = (t: string) =>
    setTypes((cur) => {
      const next = new Set(cur);
      if (!next.delete(t)) next.add(t);
      return next;
    });
  const toggleOpen = (i: number) =>
    setOpen((cur) => {
      const next = new Set(cur);
      if (!next.delete(i)) next.add(i);
      return next;
    });

  const present = EVENT_TYPES.filter((t) => entries.some((e) => e.event.type === t));

  return (
    <div>
      {tamper !== null && (
        <p className="notice bad" role="status" data-testid="tamper-banner">
          Simulation: one byte of entry {tamper} was changed in memory to show how tampering is caught. Your file is unchanged.{" "}
          <button className="link" onClick={() => onTamper(null)}>Undo the simulation</button>
        </p>
      )}
      <div className="filters">
        <div className="chips" role="group" aria-label="Event types">
          {present.map((t) => (
            <button key={t} className={types.has(t) ? "chip on" : "chip"} aria-pressed={types.has(t)} onClick={() => toggleType(t)}>{t}</button>
          ))}
        </div>
        <label className="check"><input type="checkbox" checked={onlyFlagged} onChange={(e) => setOnlyFlagged(e.target.checked)} /> Only violations and blocked calls</label>
        <input className="search" type="search" placeholder="Search entries" aria-label="Search entries" value={query} onChange={(e) => setQuery(e.target.value)} />
      </div>
      <p className="count" aria-live="polite">Showing {shown.length} of {entries.length} entries</p>
      {shown.length === 0 && <p className="empty">No entries match these filters.</p>}
      <ol className="rail" data-testid="timeline">
        {shown.map(({ entry, index }) => {
          const d = describeEvent(entry);
          const vs = violationsByEntry.get(index) ?? [];
          const callId = (entry.event as { callId?: string }).callId;
          const isBlocked = callId !== undefined && blocked.has(callId);
          const row = rows[index];
          const broken = row !== undefined && !row.ok;
          const isOpen = open.has(index);
          const cls = ["node", `g-${d.group}`, vs.length ? "flagged" : "", isBlocked ? "blocked" : "", broken ? "broken" : "", glow === index ? "glow" : "", row && !row.linkOk ? "gap" : ""].filter(Boolean).join(" ");
          return (
            <li key={index} id={`entry-${index}`} className={cls} data-testid="entry" data-index={index}>
              <button className="entry-btn" aria-expanded={isOpen} onClick={() => toggleOpen(index)}>
                <span className="idx">{index}</span>
                <span className="when">{clock(entry.timestamp)}</span>
                <span className="what">
                  <span className="title">{d.title}</span>
                  <span className="detail">{d.detail}</span>
                </span>
                <span className="marks">
                  {d.approval === "granted" && <span className="tag good">approved</span>}
                  {d.approval === "denied" && <span className="tag neutral">denied</span>}
                  {isBlocked && <span className="tag neutral" data-testid="blocked-tag">blocked</span>}
                  {vs.map((v) => (
                    <span key={v.ruleId} className={`tag sev-${v.severity}`} data-testid="entry-violation">{v.severity}: {v.ruleId}</span>
                  ))}
                  {broken && <span className="tag sev-critical">hash mismatch</span>}
                </span>
              </button>
              {isOpen && (
                <div className="drawer" data-testid="drawer">
                  <dl className="kv">
                    <dt>Recorded at</dt><dd>{entry.timestamp}</dd>
                    <dt>Link to previous entry</dt>
                    <dd data-testid="link-status">
                      {row ? (row.ok ? "verified: prevHash matches the previous entry and this entry's hash recomputes here" : `FAILED: ${[!row.indexOk && "index out of order", !row.linkOk && "prevHash does not match the previous entry", !row.hashOk && "stored hash does not match this entry's contents"].filter(Boolean).join("; ")}`) : "checking"}
                    </dd>
                    <dt>prevHash</dt><dd className="hash">{entry.prevHash}</dd>
                    <dt>hash</dt><dd className="hash">{entry.hash}</dd>
                  </dl>
                  {vs.map((v) => (
                    <p key={v.ruleId} className="why"><strong>{v.ruleId}.</strong> {v.message}</p>
                  ))}
                  <pre className="payload" aria-label={`Normalized event for entry ${index}`}>{JSON.stringify(entry.event, null, 2)}</pre>
                  {tamper === null && <button className="link" onClick={() => onTamper(index)}>Simulate tampering with this entry</button>}
                </div>
              )}
            </li>
          );
        })}
      </ol>
    </div>
  );
}
