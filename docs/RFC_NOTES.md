# RFC notes: gaps found while building the on-disk adapter

Working notes for `docs/RFC_MUSE_EXPORT.md` (Milestone 6). Written against
`@muse-code/sdk` 1.4.25. Each item is a friction point an external auditor hits.

## 0. The biggest gap: no documented on-disk or export format
The SDK documents the live wire protocol (MSP). It does not document a stable
on-disk log or an export command. `packages/core/src/adapters/ondisk.ts`
therefore assumes a format ("muse-ondisk-v0": one MSP notification per record in
a `{seq, ts, method, params}` envelope). The fixtures in `fixtures/` are
synthetic and written in that assumed format. **Validate the adapter against a
real Muse Code log before relying on it.** A published schema, or a
`muse export`, would remove this assumption entirely.

## 1. File edits: a patch reference, but no typed per-file mutation record
Edit-family `toolCall` items carry `patchRef` (a stored structured patch, `kind: "tool_patch"`, fetched with
`item/readOutput`) and `patchSummary` (`files`, `added`, `removed` line counts). That is good. What an auditor
still lacks is a typed, per-file record on the event stream: path, operation (create, modify, delete) and
before and after content digests. The live stream gives only counts, and the patch document's schema is not
described in the type definitions. The adapter assumes a `file/edited` record; the live recorder infers an `edit`
from the call's path arguments and does not fetch the patch. Proposal: a documented per-file mutation event or a
documented patch schema, with digests.

## 2. Tool output only behind `outputRef`
Items carry `outputRef` (fetched with `item/readOutput`), not inline output, so an offline log cannot show what a
command printed or what a read returned. `OutputRef.digest` exists but is optional ("when recorded"). The canonical
schema has an optional `output` that the adapter leaves empty. Proposal: make the digest present for every stored
output in an export, so an auditor can pin outputs without storing them.

## 3. Tool name field is `tool`, approvals say `toolName`
The same concept has two names (`Item.tool`, `ApprovalRequestParams.toolName`).
Likewise the join key is `Item.callId` on items but `toolCallId` on approvals.
Small, but every adapter has to learn it.

## 4. `approval/resolved` has no provider call id
Resolutions carry `approvalId`, `itemId` (the gated `toolCall` item) and `turnId`, but not the provider call id
that `approval/requested` calls `toolCallId` and the item calls `callId`. Joining a resolution to a call goes through
the item or through the earlier request. If neither record is present (a truncated log) the resolution is an orphan.

## 5. `policyResult` and `decision` overlap
`decision` is an open string (`approved`, `approvedForSession`, `timedOut`,
`abort`, ...); `policyResult` is `allow` or `deny`. The adapter prefers
`policyResult` and derives it from `decision` only when absent (and warns).
Whether `abort` and `timedOut` mean deny should be stated.

## 6. Shell approvals describe stages, not the executed command
`subject.stages[].argv` and `subject.command` can differ from the `args` of the
`toolCall` item. For policy checks the adapter uses the tool call args and
treats the approval subject as a binding the evaluator compares against.
Guidance on which one is authoritative would help.

## 7. Timestamps are optional and uneven
Items carry an optional `recordedAt` ("absent on ephemeral-opened items until first durable re-emission").
`approval/resolved` has an optional `decidedAt`. `approval/requested` has no timestamp field in the types we read.
An export needs one required timestamp per record. The adapter prefers an envelope `ts`, then `item.recordedAt` or
`decidedAt`, and otherwise reuses the previous timestamp and warns.

## 8. Ordering and loss detection
`viewCursor` is opaque and "strictly increasing", which is good, but an auditor
cannot tell a gap from a normal skip. The adapter uses an envelope `seq` and
reports gaps and reordering. Proposal: a documented per-record sequence number
and an explicit end-of-log marker, so truncation is detectable.

## 9. Open enums
Item kinds, statuses, decisions and subject kinds are open sets. Good for
evolution, but an audit tool must decide per value whether unknown means
allowed. The adapter keeps unknown kinds as strings, maps unknown tool statuses
to `failed` with a warning, and the policy engine denies unknown tools by
default.

## 10. Recovery and internal records
`damagedRange`, `earlierHistory`, `compaction` and recovery observations appear
as items. For audit purposes a `damagedRange` is a statement that evidence is
missing, so it should be easy to distinguish from ordinary transcript items.
The adapter keeps such items as kind-only `turn.item` events (text dropped) so
the gap stays visible in the ledger.

## 11. Live recording: calls the host never asks about
`session.onApproval()` only fires for actions the host decides to ask about. Actions allowed by a host-side rule
run with no callback, so a client library cannot enforce policy on them. They do appear as `toolCall` items, so
muse-ledger records them and judges them when the bundle is sealed, but it cannot stop them. The wire types do
list hook events such as `preToolUse` and `permissionRequest`, with `hook/list` to read installed handlers and
`hookRun` items for their outcomes, but we found no SDK method to register a hook, and we have not evaluated whether
hooks are an intended mechanism for third-party auditing. Question: is there a supported way for a client to
observe or mediate every tool call before it runs? If hooks are the answer, documenting that would close this gap.

## 12. Approval mode semantics
`session/start` accepts `approvalMode` (`allowAll`, `promptUnmatched`, `onRequest`, `denyUnmatched`).
The one-line descriptions do not say which actions each mode still decides without asking.
muse-ledger `record` uses `promptUnmatched` on the assumption that it asks about everything not
covered by a host allow rule. Please document exactly what each mode mediates.

## 13. Typing: DeepReadonly breaks open string unions
`FoldedItem = DeepReadonly<Item>` turns open unions such as `ItemKind` (`... | (string & {})`)
into an object type, so `item.kind` is no longer assignable to `string`. Consumers have to
accept `unknown`. A DeepReadonly that preserves primitives would fix it.

## 14. Edits in live mode are inferred
With no per-file mutation event (item 1), the live recorder infers an `edit` from a completed mutating tool call
and its path arguments. It cannot record content digests or the real operation (create, modify or delete), only a
guess from the tool name. It does not use `patchRef`; fetching and parsing the patch would give real paths, but the
patch schema is not documented in the types.
