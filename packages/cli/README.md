# muse-ledger

Check what a Muse Code agent did against a least-privilege policy, and keep a signed, replayable record of it.
This is the command-line tool. Zero runtime dependencies beyond [`@muse-ledger/core`](https://www.npmjs.com/package/@muse-ledger/core).

*Independent open-source project; not affiliated with or endorsed by Muse Code or Meta Models.*

Requires Node 22 or newer. Source, docs and the browser viewer: https://github.com/curfew-marathon/muse-ledger

## Commands

```sh
muse-ledger verify <log-file> --policy <policy.json> [--out bundle.json] [--key key-file] [--json]
muse-ledger check-bundle <bundle.json> [--json]
muse-ledger keygen [--out dir] [--force] [--json]
muse-ledger record --policy <policy.json> --out <bundle.json> [--key key-file] [--prompt text] [--approve-in-scope] [--json]
```

- `verify` reads an on-disk Muse Code log (JSONL or JSON array) or canonical ledger JSON, evaluates the policy, and
  optionally seals a signed post-hoc proof bundle. `--policy` is required: there is no implicit permissive policy.
  Without `--key`, an ephemeral key is generated and the output says so.
- `check-bundle` verifies a bundle offline: schema, SHA-256 hash chain, Ed25519 signature, and a fresh run of the
  embedded policy. It reads nothing from the network.
- `keygen` writes `muse-ledger.key` (mode 0600) and `muse-ledger.pub` (mode 0644), and refuses to overwrite without `--force`.
- `record` runs a live session through `@muse-code/sdk`, denies out-of-scope approval requests as they arrive, and
  seals a signed live bundle. It needs the optional package (`npm install @muse-code/sdk`), which is loaded only when
  you run `record`; without it the command exits 2 with install instructions. `--approve-in-scope` means you approve
  in-scope actions that need approval up front. Without it, a terminal is asked, and a non-interactive run denies them.

<!-- sync:exit-codes -->
Exit codes: `0` pass, `1` policy violation or failed verification (including a tampered bundle), `2` usage or input error.
<!-- /sync:exit-codes -->

## What a bundle proves

<!-- sync:threat-model -->
| | Post-hoc (`verify --out`, web export) | Live (`record`) |
|---|---|---|
| What it is | A policy check plus a signed snapshot of a log you already have. | The policy enforced on approval requests as they arrive, events hash-chained as they happen, sealed at session end. |
| What a valid bundle proves | The log, policy, mode and time in the bundle are unchanged since the key holder signed them. The policy verdict can be reproduced offline by anyone. | The same, plus: approvals the host asked this client about were checked against the policy before the host acted, and each decision was on the hash chain before it was returned. |
| What it does not prove | That the raw log was untampered before export. Who signed: a key is not an identity. | That nothing happened outside the SDK. Calls the host runs without asking are recorded when visible but cannot be stopped, and OS or filesystem effects are not seen. |
| What you must trust | Whoever produced the log. | The recorder process and its signing key. |
<!-- /sync:threat-model -->

A valid signature shows that the key holder vouches for the content. It does not say who that is: compare the
printed signer key with one you trust.

The policy language is documented in [`docs/POLICY.md`](https://github.com/curfew-marathon/muse-ledger/blob/main/docs/POLICY.md).
The on-disk log format the adapter reads is assumed, because none is documented; see the repository README.

License: MIT.
