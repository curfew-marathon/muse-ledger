// Checks that run against an INSTALLED muse-ledger, however it got there (packed tarballs or the npm registry).
// Shared by scripts/smoke-pack.mjs and scripts/smoke-registry.mjs so the two cannot drift apart.
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

/**
 * @param {{ proj: string, root: string, check: (name: string, ok: boolean, detail?: string) => void }} ctx
 *   proj: a directory where muse-ledger is installed; root: this repository (for fixtures).
 */
export function runInstalledChecks({ proj, root, check }) {
  const sh = (cmd, args, opts = {}) => {
    const r = spawnSync(cmd, args, { encoding: "utf8", ...opts });
    if (r.error) throw r.error;
    return r;
  };
  const installed = JSON.parse(readFileSync(join(proj, "node_modules/muse-ledger/package.json"), "utf8"));
  check("installed cli depends only on @muse-ledger/core", JSON.stringify(Object.keys(installed.dependencies)) === '["@muse-ledger/core"]');
  const binPath = join(proj, "node_modules/.bin/muse-ledger");
  check("installed bin link exists and the target is executable", existsSync(binPath) && (statSync(binPath).mode & 0o111) !== 0);

  const fx = (f) => join(root, "fixtures", f);
  const run = (args) => sh(binPath, args, { cwd: proj });
  const policy = fx("default-policy.json");

  const v = run(["--version"]);
  check("--version runs via the installed bin", v.status === 0 && v.stdout.trim() === installed.version, v.stderr);
  const clean = run(["verify", fx("clean-session.jsonl"), "--policy", policy, "--out", "clean.bundle.json"]);
  check("verify clean fixture exits 0", clean.status === 0, clean.stdout + clean.stderr);
  const viol = run(["verify", fx("violation-session.jsonl"), "--policy", policy, "--out", "viol.bundle.json", "--json"]);
  const vj = JSON.parse(viol.stdout);
  check("verify violation fixture exits 1 with 2 violations", viol.status === 1 && vj.result.violations.length === 2, viol.stdout);
  const c1 = run(["check-bundle", "clean.bundle.json"]);
  check("check-bundle on clean bundle exits 0", c1.status === 0, c1.stdout);
  const c2 = run(["check-bundle", "viol.bundle.json"]);
  check("check-bundle on violation bundle exits 1 (valid chain + signature, failed policy)", c2.status === 1 && /chain:\s+OK/.test(c2.stdout) && /signature: VALID/.test(c2.stdout), c2.stdout);
  const b = JSON.parse(readFileSync(join(proj, "clean.bundle.json"), "utf8"));
  b.createdAt = "2020-01-01T00:00:00.000Z";
  writeFileSync(join(proj, "tampered.bundle.json"), JSON.stringify(b));
  const c3 = run(["check-bundle", "tampered.bundle.json"]);
  check("check-bundle on tampered bundle exits 1", c3.status === 1 && /signature: INVALID/.test(c3.stdout), c3.stdout);
  const k = run(["keygen", "--out", "keys"]);
  check("keygen exits 0", k.status === 0, k.stderr);
  const mode = statSync(join(proj, "keys/muse-ledger.key")).mode & 0o777;
  check("private key is mode 0600", mode === 0o600, mode.toString(8));
  const k2 = run(["keygen", "--out", "keys"]);
  check("keygen refuses overwrite (exit 2)", k2.status === 2, k2.stderr);
  const signed = run(["verify", fx("clean-session.jsonl"), "--policy", policy, "--out", "signed.bundle.json", "--key", "keys/muse-ledger.key"]);
  const c4 = run(["check-bundle", "signed.bundle.json"]);
  check("bundle signed with the generated key verifies", signed.status === 0 && c4.status === 0, signed.stderr + c4.stdout);
  check("verify without --policy exits 2", run(["verify", fx("clean-session.jsonl")]).status === 2);

  // Live mode: the SDK is an optional peer, so a plain install must not contain it and record must fail cleanly.
  check("installing the cli did not pull in @muse-code/sdk", !existsSync(join(proj, "node_modules/@muse-code")));
  check("the SDK is declared as an optional peer", installed.peerDependencies?.["@muse-code/sdk"] !== undefined && installed.peerDependenciesMeta?.["@muse-code/sdk"]?.optional === true);
  const rec = run(["record", "--policy", policy, "--out", "live.bundle.json", "--prompt", "hello"]);
  check("record without the SDK exits 2 with install guidance", rec.status === 2 && /npm install @muse-code\/sdk/.test(rec.stderr) && /verify and check-bundle work without it/.test(rec.stderr), rec.stderr);
  check("record wrote no bundle when the SDK is missing", !existsSync(join(proj, "live.bundle.json")));
  check("verify and check-bundle still work after that", run(["check-bundle", "clean.bundle.json"]).status === 0);
  return { installed };
}
