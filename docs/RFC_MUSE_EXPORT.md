# Proposal: a stable, documented session log-export schema (or `muse export`) for third-party auditors

*Draft issue for `meta-models/muse-code-sdk`. Not posted. Based on `@muse-code/sdk` 1.4.25 (its README and published
type declarations). We have not seen Muse Code's source, so everything below is "what we could and could not find from
outside". Corrections welcome.*

## Summary

We built an audit tool, muse-ledger, that checks Muse Code sessions against a least-privilege policy and produces
signed, replayable records. The live protocol (MSP) is well documented. The part we could not find is a documented,
versioned way to get a finished session out of Muse Code as a file. This proposes a small export contract so tools
like ours can depend on something stable instead of guessing.

muse-ledger: `<link, once the repository is public>`. It is unreleased.

## What we hit

1. **No documented on-disk log or export.** Neither the SDK README nor the type declarations describe a log file
   format or an export command. We therefore wrote our adapter against an assumed format (one MSP notification per
   record in a small envelope), and our test logs are synthetic. If a stable format already exists, a pointer to it
   would resolve most of this issue.
2. **Edits have no typed per-file record.** Edit-family `toolCall` items carry `patchRef` (a stored structured patch,
   fetched with `item/readOutput`) and `patchSummary` (`files`, `added`, `removed` counts). That is useful. An auditor
   still cannot read, from the event stream, which file changed, how (create, modify, delete), or its before and after
   digests. The patch document's schema is not described in the types, so we do not parse it. In live mode we infer
   an edit from the call's path arguments, which is a guess.
3. **Timestamps are optional and uneven.** `Item.recordedAt` is optional ("absent on ephemeral-opened items until
   first durable re-emission"), `approval/resolved` has an optional `decidedAt`, and `approval/requested` has no
   timestamp field in what we read. An export needs a time on every record.
4. **Output pinning is optional.** `OutputRef.digest` exists "when recorded". For audit, a digest on every stored
   output (and patch) would let a verifier pin results without storing them.
5. **`approval/resolved` does not name the provider call.** It carries `approvalId`, `itemId` and `turnId`; the
   request calls it `toolCallId` and the item calls it `callId`. Joining goes through the item or the earlier request,
   so a truncated log leaves orphans.
6. **`approvalMode` is a closed enum without a description of what each value mediates.** `allowAll`,
   `promptUnmatched`, `onRequest`, `denyUnmatched`. We use `promptUnmatched` on the assumption that it asks about
   everything not covered by a host allow rule. We do not know that.
7. **Calls the host allows without asking.** `session.onApproval()` only fires for actions the host asks about.
   The wire types do list hook events (`preToolUse`, `permissionRequest`) with `hook/list` and `hookRun` items, but we
   found no SDK method to register a hook and have not evaluated whether hooks are meant for third-party auditing.
   Question: is there a supported way for a client to observe every tool call before it runs?
8. **Typing friction.** `FoldedItem = DeepReadonly<Item>` turns open string unions such as `ItemKind`
   (`... | (string & {})`) into an object type, so `item.kind` and `item.status` are not assignable to `string`
   under strict TypeScript. We had to accept `unknown`. A `DeepReadonly` that leaves primitives alone would fix it.
9. **Evidence gaps are items, not a flag.** `damagedRange`, `earlierHistory` and `compaction` appear as items among
   ordinary ones. For an audit, "evidence is missing here" should be easy to tell apart from transcript content.

## Proposal

A command and a file contract. Either `muse export <sessionId> --format jsonl --out session.jsonl`, or an SDK call
that returns the same records. The names matter less than the contract.

**One JSON object per line, UTF-8, `\n` separated.** Line 1 is a header, the last line is a trailer.

```jsonl
{"msp-export":1,"sessionId":"sess_01","museVersion":"1.4.25","exportedAt":"2026-03-10T10:00:00Z"}
{"seq":1,"recordedAt":"2026-03-10T09:30:00.000Z","method":"session/started","params":{"sessionId":"sess_01","workspaceRoot":"/work/app"}}
{"seq":2,"recordedAt":"2026-03-10T09:30:07.250Z","method":"item/started","params":{"item":{"itemId":"item_3","kind":"toolCall","callId":"call_3","tool":"edit_file","args":"{\"path\":\"src/a.ts\"}","approvalId":"appr_3"}}}
{"seq":3,"recordedAt":"2026-03-10T09:30:07.300Z","method":"approval/requested","params":{"approvalId":"appr_3","toolCallId":"call_3","toolName":"edit_file","subject":{"kind":"fileAccess","access":"write","path":"src/a.ts"}}}
{"seq":4,"recordedAt":"2026-03-10T09:30:21.900Z","method":"approval/resolved","params":{"approvalId":"appr_3","toolCallId":"call_3","decision":"approved","policyResult":"allow","resolvedBy":"user"}}
{"seq":5,"recordedAt":"2026-03-10T09:30:22.100Z","method":"file/mutated","params":{"callId":"call_3","path":"src/a.ts","op":"modify","beforeDigest":"sha256:...","afterDigest":"sha256:..."}}
{"seq":6,"recordedAt":"2026-03-10T09:30:22.150Z","method":"item/completed","params":{"item":{"itemId":"item_3","kind":"toolCall","callId":"call_3","status":"completed","outputRef":{"id":"out_3","digest":"sha256:..."}}}}
{"msp-export-end":true,"records":6,"lastSeq":6}
```
*Illustrative, not real output. `file/mutated` is the new part.*

**Requirements, each of which an auditor needs:**

- **Existing MSP shapes, verbatim.** `params` are the MSP notification params, so SDK users already know them.
  `args` stay the model's verbatim JSON string.
- **`seq` is strictly increasing with no gaps, and `recordedAt` (RFC 3339) is required on every record.** The trailer
  gives the record count, so truncation and loss are detectable.
- **Approver provenance is required.** `approval/resolved` carries `resolvedBy` (`user`, `policy`, `llmJudge`,
  which MSP already defines), `policyResult`, `decidedAt`, and the call id. Whether a human or an automated judge
  allowed an action is the central audit question.
- **A typed `file/mutated` record** (or a documented patch schema) with path, operation and before and after digests.
- **A digest on every stored output and patch** (`outputRef.digest`, `patchRef.digest`), so the export need not embed them.
- **Evidence gaps marked explicitly**, for example a `gap` record with the range, instead of an ordinary item.
- **Versioning:** `msp-export` is a major version. Within a major, changes are additive: new fields, new open-enum
  values. Consumers must ignore unknown fields. Which fields are stable is stated in a schema (JSON Schema would do).

**Non-goals:** a signing scheme, a policy language, or anything about how to judge a session. Those stay in tools.

## What we can contribute

- A JSON Schema for the above and a small conformance test, using our adapter as the reference reader.
- Text for the SDK docs describing `approvalMode`, once the intended semantics are confirmed.
- The `DeepReadonly` fix, if you want it as a PR.

## Questions

1. Is there an existing on-disk format meant to be stable? If so, where is it documented?
2. Are hooks (`preToolUse`) a supported way for a third party to observe or mediate every tool call?
3. What does each `approvalMode` value still decide without asking?
4. Is a per-file mutation record acceptable to add to MSP, or should the patch document be the contract?
