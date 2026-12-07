# muse-ledger

Replayable audit and approval ledger for Muse Code (`@muse-code/sdk`, Muse Session Protocol).

## Hard guardrails
- Pure TypeScript monorepo. Node >= 22, npm workspaces: `packages/core`, `packages/cli`, `apps/web`. No Rust, no Python, no SQLite.
- Zero-dependency crypto: `node:crypto` in Node, Web Crypto in the browser, for SHA-256 hash chains and Ed25519. One verification engine in `packages/core` runs unchanged in CLI and browser. The core entry point must never import `node:*`; the Node provider lives behind `@muse-ledger/core/node`.
- Honest threat model. Never claim post-hoc hashing proves a raw log was untampered before export. Keep two modes clearly separate:
  1. Post-hoc: policy verification plus a signed snapshot attestation (proves the bundle was not changed after signing, nothing about the log before export).
  2. Live wrapper: real-time policy enforcement plus hash chaining through `@muse-code/sdk` (`session.onApproval()`).
- Zero em dashes (U+2014) anywhere: code, UI copy, comments, tests, docs. `npm run lint:emdash` enforces it.
- Never run `npm publish` or create public GitHub repos or issues without explicit go-ahead from the user.
- `@muse-code/sdk` is an optional peer dependency only; `muse-ledger verify` and `apps/web` must never pull it in.

## Process
- Work milestone by milestone (see the original brief). Stop for review after each milestone when asked.
- Canonical schema stays separate from log adapters. Adapters normalize into the schema, never the reverse.
- Tests use `node --test` on compiled output. Every bug found in review gets a regression test that fails without the fix.

## Commands
- `npm run build` : tsc build of all workspaces
- `npm test` : build then run all tests
- `npm run lint:emdash` : fail on any U+2014
- `npm run smoke:pack` : pack core and cli, install into a fresh /tmp dir, run the binary
- `npm run smoke:registry` : install muse-ledger from the npm registry into a throwaway dir, run the same checks, and compare the installed files with this checkout's build (run it right after publishing)
- `npm run web:dev` / `npm run web:preview` : open the static viewer locally (apps/web)
- The web app imports only `@muse-ledger/core` (never `/node`, never the SDK). Its tests include a real-browser smoke test that needs Chrome (`CHROME_PATH`).
