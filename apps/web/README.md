# muse-ledger web viewer

A static, client-side viewer for Muse Code session logs and signed proof bundles. There is no
backend: `npm run build` produces `apps/web/dist`, which any static host can serve
(Cloudflare Pages and GitHub Pages both work, at no cost). Nothing here deploys it.

## Run it
```sh
npm install
npm run build                                   # builds core and cli first, which the web app needs
npm run dev -w @muse-ledger/web                 # dev server, http://localhost:5173
# or the production build, exactly as it would be hosted:
npm run preview -w @muse-ledger/web -- --open   # http://localhost:4173
```
Click **Load Sample Session (With 2 Policy Violations)**. Drop your own log, a proof bundle, or a
`policy.json` (a log and a policy can be dropped together).

## What it does
- Reads on-disk JSONL, a JSON array, canonical ledger JSON, or a signed proof bundle, using the same
  ingestion code as the CLI (`@muse-ledger/core`).
- Header: hash chain (valid or broken at entry N), Ed25519 signature, policy (passed or N violations), the mode,
  and the exact `ASSURANCE` text for that mode. The signature badge has four states: **verified**, **unsigned**,
  **invalid** (a signed field such as `mode`, `policy`, `createdAt`, the entry count, the root hash or the signer key
  was changed, so the signature does not verify), and **valid, but entries no longer match** (the signature verifies,
  as the CLI's `signature: VALID` says, but entries were changed after signing, so the chain or the signed root hash
  no longer matches). The viewer never says "invalid" where the CLI says `VALID`.
- Timeline: every entry on a rail that is the hash chain. Each entry opens a drawer with the normalized
  payload, `prevHash`, `hash`, and whether its link verified (recomputed here with Web Crypto).
  "Simulate tampering" changes one byte of an in-memory copy to show how a break appears. The loaded file is never modified.
- Violations: filter by severity or text. "Show entry N in the timeline" scrolls to and highlights it.
- Policy: edit and re-evaluate live. A bundle shows its embedded policy read-only, because it is signed.
- Export: **Export Signed Proof Bundle (.json)** seals a `post-hoc` bundle with a fresh ephemeral Ed25519
  key made by Web Crypto in the page. Optionally download that key as a `muse-ledger.key` for the CLI.
  The bundle checks offline with `muse-ledger check-bundle`. "Download verification report" gives the same
  JSON as `muse-ledger verify --json` or `check-bundle --json`, byte for byte.

## Privacy, and how it is enforced
All parsing, policy evaluation, hashing and signature work runs in the page. The production build also ships a
Content-Security-Policy (`default-src 'none'`, `connect-src 'none'`, no inline script or style), so the browser refuses
network requests from the page, including from a bug or a compromised dependency. A test points a recording
server at the page and asserts it receives nothing, with a control proving the probe can see traffic.
The dev server has no CSP (hot reload needs inline scripts); only the production build does.

Logs are untrusted input. Everything from a log is rendered as React text, never as HTML, and a test checks that
markup inside a log shows up as literal text.

## The sample signature is a demo
The sample bundles are pre-signed at build time with a **published** demo key (the seed is in
`scripts/prepare-fixtures.mjs`). A passing check proves the verification works and that the bundle matches the log
the page rebuilt. It says nothing about who signed, since anyone can forge a sample.

## Tests
`npm test -w @muse-ledger/web` builds, then runs:
- unit tests for the analysis, filters, chain inspection and export code (`test/lib.test.ts`, `test/guards.test.ts`),
- parity tests against the real CLI binary: identical `verify --json` and `check-bundle --json` bytes, identical
  violations, entry indexes and root hashes, and a bundle sealed with Web Crypto that passes `check-bundle`
  (`test/parity.test.ts`),
- a real-browser smoke test (`test/e2e.mjs`, playwright-core driving an installed Chrome; set `CHROME_PATH` if it is
  not in a standard place). Without Chrome it is reported as skipped, not passed.
Set `MUSE_LEDGER_SHOTS=<dir>` to write review screenshots.
