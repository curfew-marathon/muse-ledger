# @muse-ledger/core

The engine behind [muse-ledger](https://github.com/curfew-marathon/muse-ledger): a canonical ledger schema modeled on
the Muse Session Protocol, a SHA-256 hash chain, Ed25519 signing and verification, proof bundles, a least-privilege
policy engine, an on-disk log adapter, and a live session recorder. Pure TypeScript, no runtime dependencies, ESM only.
Requires Node 22 or newer, or any browser with Web Crypto Ed25519 support.

*Independent open-source project; not affiliated with or endorsed by Muse Code or Meta Models.*

Version 0.1: the API may change before 1.0.

## Two entry points

| Import | Use it for |
|---|---|
| `@muse-ledger/core` | Everything. Browser-safe: it never imports a `node:*` module and uses the Web Crypto API. |
| `@muse-ledger/core/node` | The same exports plus `nodeCryptoProvider`, built on `node:crypto`. Both providers produce identical hashes and interoperable signatures. |

Every function that hashes or signs takes an optional `CryptoProvider` as its last argument (default: Web Crypto).

## Example

<!-- example:core -->
```js
import { analyzeBundle, analyzeLog, buildChain, createBundle, loadLog, parsePolicy, reportToJson, webCryptoProvider } from "@muse-ledger/core";

const log = [
  { seq: 1, ts: "2026-01-01T00:00:00Z", method: "session/started", params: { sessionId: "s1", cwd: "/work" } },
  { seq: 2, ts: "2026-01-01T00:00:01Z", method: "item/completed", params: { item: { itemId: "t1", kind: "toolCall", turnId: "u1", callId: "c1", tool: "run_command", args: JSON.stringify({ command: "curl https://example.invalid" }), status: "completed" } } },
  { seq: 3, ts: "2026-01-01T00:00:02Z", method: "session/ended", params: { reason: "completed" } },
].map((r) => JSON.stringify(r)).join("\n");

const { policy } = parsePolicy({
  version: "1",
  defaultEffect: "deny",
  allowedTools: ["run_command"],
  commandRules: { allow: ["npm test"], deny: ["curl"] },
});

const analysis = await analyzeLog(loadLog(log, "session.jsonl"), policy, { log: "session.jsonl", policy: "inline" });
console.log(analysis.result.violations.map((v) => v.ruleId)); // [ 'POLICY-CMD-DENIED' ]

const keyPair = await webCryptoProvider.generateKeyPair();
const bundle = await createBundle({ mode: "post-hoc", entries: analysis.entries, policy, keyPair });
const check = await analyzeBundle(JSON.parse(JSON.stringify(bundle)));
console.log(check.verification.signatureValid, check.verification.chain.ok, check.policyStatus); // true true fail
```
<!-- /example:core -->

## What is in it

- **Schema and chain:** `MspEvent`, `LedgerEntry`, `canonicalize`, `buildChain`, `verifyChain`.
- **Bundles:** `createBundle`, `verifyBundle`, `analyzeBundle`, `ASSURANCE`. The signature covers `bundleVersion`, `mode`,
  `policy`, `rootHash`, the entry count, `createdAt` and `publicKey`, under the domain tag `muse-ledger/proof-bundle/v1`.
- **Policy:** `parsePolicy`, `evaluatePolicy`, `POLICY_RULES`. Default deny; see the repository `docs/POLICY.md`.
- **Ingestion:** `loadLog` detects canonical ledger JSON or an on-disk log, and `parseOnDiskLog` is the adapter. The
  on-disk format it reads is assumed: none is documented by the SDK.
- **Live:** `createLiveRecorder` wraps an MSP session through structural types, so `@muse-code/sdk` is never imported.

## What a bundle proves

<!-- sync:threat-model -->
| | Post-hoc (`verify --out`, web export) | Live (`record`) |
|---|---|---|
| What it is | A policy check plus a signed snapshot of a log you already have. | The policy enforced on approval requests as they arrive, events hash-chained as they happen, sealed at session end. |
| What a valid bundle proves | The log, policy, mode and time in the bundle are unchanged since the key holder signed them. The policy verdict can be reproduced offline by anyone. | The same, plus: approvals the host asked this client about were checked against the policy before the host acted, and each decision was on the hash chain before it was returned. |
| What it does not prove | That the raw log was untampered before export. Who signed: a key is not an identity. | That nothing happened outside the SDK. Calls the host runs without asking are recorded when visible but cannot be stopped, and OS or filesystem effects are not seen. |
| What you must trust | Whoever produced the log. | The recorder process and its signing key. |
<!-- /sync:threat-model -->

License: MIT.
