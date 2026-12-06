# Live mode

`muse-ledger record` (and `createLiveRecorder` in `@muse-ledger/core`) wraps an MSP session from
`@muse-code/sdk`. The SDK is an optional peer: core describes the session surface with structural
types and never imports it, and `verify`, `check-bundle` and the web viewer never load it.

## What happens, in order, for each approval request
1. The call is appended to the hash chain (`tool.call`) if it is not already there.
2. `approval.requested` is appended.
3. The request is checked with the same engine as `verify` (`evaluatePolicy`), on both the model's
   arguments and the approval subject the host will actually act on. Unsupported subject kinds
   (network, unix socket, process, computer use) are denied by default.
4. Out of scope: denied. In scope and needs a human (tool listed in `requireApprovalFor`, or the
   subject is a write): the human callback decides, with no callback meaning deny. In scope and
   no human needed: allowed by policy.
5. `approval.resolved` (with a `reason` for denials) is appended, and only then is a choice returned to the host.
6. Streamed items are appended as they arrive. A completed mutating call also yields an inferred `edit`.
7. `finalize()` appends `session.ended`, evaluates the whole chain, and seals a `mode: "live"` bundle.

Only single-use approve choices are ever selected. A session or persistent grant would let later
calls skip the hook, so if a host offers nothing but those, the action is denied.

## What is enforced, and what is not
| | Live mode |
|---|---|
| Approval requests the host sends to this client | Checked against the policy before the host acts. Denials are final. |
| Hash chain | Each event is appended as it arrives, in arrival order, one at a time. |
| Calls the host runs without asking (host allow rules) | Recorded, not stopped. Judged at seal time, so they appear as violations. Host-side `preToolUse` hooks exist in Muse Code, but the SDK has no way to register one, and this tool does not use them. |
| OS or filesystem effects outside the SDK, other processes | Not seen. |
| Content of files or command output | Not recorded. |
| The recorder process and the signing key | Trusted. A compromised recorder can write any chain. |

`check-bundle` re-evaluates the embedded policy over the sealed chain. A call that was denied and
rejected is counted as blocked, not as a violation.

## Inferences the recorder makes (all visible in the chain)
- A denied call with no host result gets a `tool.result` of `rejected` at seal time, with an `output`
  saying the rejection was inferred.
- An `edit` is inferred from a completed mutating call's path arguments; operation is `delete` if the
  tool name says so, otherwise `modify`. MSP attaches a stored patch (`patchRef`) and a line-count summary to
  edit-family tool calls; the recorder does not fetch or parse the patch, so it records no content digests.
