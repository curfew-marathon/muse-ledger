import test, { after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createBundle, nodeCryptoProvider, buildChain, parseOnDiskLog } from "@muse-ledger/core/node";

const here = dirname(fileURLToPath(import.meta.url));
const CLI = join(here, "..", "..", "dist", "cli.js");
const FIX = join(here, "..", "..", "..", "..", "fixtures");
const CLEAN = join(FIX, "clean-session.jsonl");
const VIOL = join(FIX, "violation-session.jsonl");
const POLICY = join(FIX, "default-policy.json");
const posix = process.platform !== "win32";

const tmp = mkdtempSync(join(tmpdir(), "muse-ledger-cli-test-"));
after(() => rmSync(tmp, { recursive: true, force: true }));
let n = 0;
const p = (name: string) => join(tmp, `${n++}-${name}`);

function ml(...args: string[]) {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", cwd: tmp });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
const json = (s: string) => JSON.parse(s) as Record<string, any>;

/** verify --out for a fixture, returning the bundle path. */
function makeBundle(log: string, extra: string[] = []) {
  const out = p("bundle.json");
  const r = ml("verify", log, "--policy", POLICY, "--out", out, ...extra);
  return { out, r };
}
/** Rewrite a bundle on disk and return the new path. */
function mutate(bundlePath: string, f: (b: any) => void) {
  const b = JSON.parse(readFileSync(bundlePath, "utf8"));
  f(b);
  const out = p("mut.json");
  writeFileSync(out, JSON.stringify(b));
  return out;
}

test("build: dist/cli.js has a shebang and 0755 permissions", () => {
  assert.ok(readFileSync(CLI, "utf8").startsWith("#!/usr/bin/env node\n"));
  if (posix) assert.equal(statSync(CLI).mode & 0o777, 0o755);
});

test("--help and --version exit 0; no args and unknown commands exit 2", () => {
  assert.equal(ml("--help").code, 0);
  assert.match(ml("--help").out, /verify <log-file>/);
  assert.match(ml("--help").out, /do not prove the\nraw log was untampered|raw log was untampered/);
  const v = ml("--version");
  assert.equal(v.code, 0);
  assert.equal(v.out.trim(), JSON.parse(readFileSync(join(here, "..", "..", "package.json"), "utf8")).version);
  assert.equal(ml().code, 2);
  assert.equal(ml("frobnicate").code, 2);
  for (const c of ["verify", "check-bundle", "keygen"]) assert.equal(ml(c, "--help").code, 0, c);
});

test("verify clean fixture: exit 0, 0 violations, assurance text shown", () => {
  const r = ml("verify", CLEAN, "--policy", POLICY);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Result: PASS \(0 violations\)/);
  assert.match(r.out, /does NOT prove the raw log was untampered before export/);
  assert.match(r.out, /checked calls: 6/);
});

test("verify violation fixture: exit 1 with exactly the 2 expected violations", () => {
  const r = ml("verify", VIOL, "--policy", POLICY);
  assert.equal(r.code, 1);
  assert.match(r.out, /FAIL \(2 violations/);
  assert.match(r.out, /POLICY-PATH-NOT-ALLOWED/);
  assert.match(r.out, /POLICY-CMD-DENIED/);
  const j = json(ml("verify", VIOL, "--policy", POLICY, "--json").out);
  assert.deepEqual(j["result"].violations.map((v: any) => v.ruleId), ["POLICY-PATH-NOT-ALLOWED", "POLICY-CMD-DENIED"]);
  assert.deepEqual(j["result"].violations.map((v: any) => v.entryIndex), [8, 14]);
  assert.equal(j["ok"], false);
});

test("verify --json parses, carries the assurance text, and mode", () => {
  const j = json(ml("verify", CLEAN, "--policy", POLICY, "--json").out);
  assert.equal(j["command"], "verify");
  assert.equal(j["ok"], true);
  assert.equal(j["mode"], "post-hoc");
  assert.match(j["assurance"], /does NOT prove the raw log was untampered before export/);
  assert.equal(j["input"].format, "on-disk-jsonl");
  assert.equal(j["chain"].ok, true);
  assert.ok(Array.isArray(j["adapterWarnings"]));
});

test("verify requires --policy and never falls back to a permissive one", () => {
  const r = ml("verify", CLEAN);
  assert.equal(r.code, 2);
  assert.match(r.err, /--policy/);
  const rj = ml("verify", CLEAN, "--json");
  assert.equal(rj.code, 2);
  assert.equal(json(rj.out).ok, false);
});

test("usage and input errors exit 2", () => {
  assert.equal(ml("verify", join(tmp, "nope.jsonl"), "--policy", POLICY).code, 2);
  assert.equal(ml("verify", CLEAN, "--policy", join(tmp, "nope.json")).code, 2);
  assert.equal(ml("verify", CLEAN, "--policy", POLICY, "--bogus").code, 2);
  assert.equal(ml("verify", "--policy", POLICY).code, 2);
  assert.equal(ml("verify", CLEAN, "--policy", POLICY, "--key", "k").code, 2, "--key without --out");
  const badPolicy = p("bad-policy.json");
  writeFileSync(badPolicy, JSON.stringify({ version: "1", defaultEffect: "deny", allowedTool: [] }));
  const r = ml("verify", CLEAN, "--policy", badPolicy);
  assert.equal(r.code, 2);
  assert.match(r.err, /allowedTool is not a known/);
  const notJson = p("garbage.jsonl");
  writeFileSync(notJson, "garbage\nmore garbage\n");
  const g = ml("verify", notJson, "--policy", POLICY);
  assert.equal(g.code, 2);
  assert.match(g.err, /no ledger entries/);
  const empty = p("empty.jsonl");
  writeFileSync(empty, "");
  assert.equal(ml("verify", empty, "--policy", POLICY).code, 2);
});

test("keygen: writes a 0600 private key and 0644 public key, refuses to overwrite", () => {
  const dir = p("keys");
  const r = ml("keygen", "--out", dir);
  assert.equal(r.code, 0, r.err);
  const key = join(dir, "muse-ledger.key");
  const pub = join(dir, "muse-ledger.pub");
  assert.ok(existsSync(key) && existsSync(pub));
  if (posix) {
    assert.equal(statSync(key).mode & 0o777, 0o600);
    assert.equal(statSync(pub).mode & 0o777, 0o644);
  }
  const k = JSON.parse(readFileSync(key, "utf8"));
  assert.equal(readFileSync(pub, "utf8").trim(), k.publicKey);
  assert.ok(!r.out.includes(k.privateKey), "private key must not be printed when --out is used");
  const again = ml("keygen", "--out", dir);
  assert.equal(again.code, 2);
  assert.match(again.err, /refusing to overwrite/);
  assert.equal(JSON.parse(readFileSync(key, "utf8")).privateKey, k.privateKey, "key must be untouched after a refused overwrite");
});

test("keygen --force replaces keys and tightens loose permissions", { skip: !posix }, () => {
  const dir = p("keys-force");
  assert.equal(ml("keygen", "--out", dir).code, 0);
  const key = join(dir, "muse-ledger.key");
  const before = JSON.parse(readFileSync(key, "utf8")).publicKey;
  chmodSync(key, 0o644);
  assert.equal(ml("keygen", "--out", dir, "--force").code, 0);
  assert.notEqual(JSON.parse(readFileSync(key, "utf8")).publicKey, before);
  assert.equal(statSync(key).mode & 0o777, 0o600);
});

test("keygen: a half-present key pair also blocks without --force", () => {
  const dir = p("keys-half");
  assert.equal(ml("keygen", "--out", dir).code, 0);
  rmSync(join(dir, "muse-ledger.pub"));
  assert.equal(ml("keygen", "--out", dir).code, 2);
});

test("keygen --json never contains the private key when --out is used; stdout mode does, with a warning", () => {
  const dir = p("keys-json");
  const r = ml("keygen", "--out", dir, "--json");
  const j = json(r.out);
  assert.equal(j["ok"], true);
  assert.match(j["publicKey"], /^[0-9a-f]{64}$/);
  assert.ok(!("privateKey" in j));
  assert.ok(!r.out.includes(JSON.parse(readFileSync(join(dir, "muse-ledger.key"), "utf8")).privateKey));
  const s = ml("keygen");
  assert.equal(s.code, 0);
  assert.match(json(s.out)["privateKey"], /^[0-9a-f]{64}$/);
  assert.match(s.err, /private key is being written to stdout/);
  assert.equal(ml("keygen", "--force").code, 2, "--force needs --out");
});

test("verify --out with --key signs with that key and does not claim an ephemeral one", () => {
  const dir = p("keys-sign");
  ml("keygen", "--out", dir);
  const kf = join(dir, "muse-ledger.key");
  const { out, r } = makeBundle(CLEAN, ["--key", kf]);
  assert.equal(r.code, 0, r.err);
  assert.doesNotMatch(r.out, /EPHEMERAL/);
  assert.equal(JSON.parse(readFileSync(out, "utf8")).publicKey, JSON.parse(readFileSync(kf, "utf8")).publicKey);
  assert.equal(ml("check-bundle", out).code, 0);
});

test("verify --out without --key notes the ephemeral key in text and JSON", () => {
  const { out, r } = makeBundle(CLEAN);
  assert.match(r.out, /EPHEMERAL/);
  const j = json(ml("verify", CLEAN, "--policy", POLICY, "--out", p("e.json"), "--json").out);
  assert.equal(j["bundle"].keySource, "ephemeral");
  assert.equal(JSON.parse(readFileSync(out, "utf8")).mode, "post-hoc");
});

test("a mismatched or non-key file is rejected as a signing key", () => {
  const dir = p("keys-bad");
  ml("keygen", "--out", dir);
  const k = JSON.parse(readFileSync(join(dir, "muse-ledger.key"), "utf8"));
  const other = JSON.parse(readFileSync(join(dir, "muse-ledger.key"), "utf8"));
  other.publicKey = "ab".repeat(32);
  const bad = p("mismatch.key");
  writeFileSync(bad, JSON.stringify(other));
  const r = ml("verify", CLEAN, "--policy", POLICY, "--out", p("x.json"), "--key", bad);
  assert.equal(r.code, 2);
  assert.match(r.err, /inconsistent/);
  assert.equal(ml("verify", CLEAN, "--policy", POLICY, "--out", p("x.json"), "--key", POLICY).code, 2);
  void k;
});

test("round trip: clean bundle checks out with exit 0", () => {
  const { out, r } = makeBundle(CLEAN);
  assert.equal(r.code, 0);
  const c = ml("check-bundle", out);
  assert.equal(c.code, 0, c.out);
  assert.match(c.out, /chain:\s+OK/);
  assert.match(c.out, /signature: VALID/);
  assert.match(c.out, /policy:\s+PASS/);
  assert.match(c.out, /Assurance: .*does NOT prove the raw log was untampered/);
  const j = json(ml("check-bundle", out, "--json").out);
  assert.equal(j["ok"], true);
  assert.equal(j["mode"], "post-hoc");
  assert.equal(j["signature"].valid, true);
  assert.equal(j["policy"].status, "pass");
  assert.match(j["assurance"], /does NOT prove/);
});

test("round trip: violation bundle has a valid chain and signature but exits 1 on policy", () => {
  const { out, r } = makeBundle(VIOL);
  assert.equal(r.code, 1);
  assert.ok(existsSync(out), "a bundle is still written when violations exist");
  const c = ml("check-bundle", out);
  assert.equal(c.code, 1);
  assert.match(c.out, /chain:\s+OK/);
  assert.match(c.out, /signature: VALID/);
  assert.match(c.out, /policy:\s+FAIL \(2 violations/);
  const j = json(ml("check-bundle", out, "--json").out);
  assert.equal(j["chain"].ok, true);
  assert.equal(j["signature"].valid, true);
  assert.equal(j["policy"].status, "fail");
  assert.deepEqual(j["policy"].result.violations.map((v: any) => v.ruleId), ["POLICY-PATH-NOT-ALLOWED", "POLICY-CMD-DENIED"]);
});

test("tamper: a single changed byte in an entry field fails the chain", () => {
  const { out } = makeBundle(CLEAN);
  const text = readFileSync(out, "utf8");
  const i = text.indexOf("src/routes/health.ts");
  const flipped = p("flip.json");
  writeFileSync(flipped, text.slice(0, i) + "X" + text.slice(i + 1));
  const c = ml("check-bundle", flipped);
  assert.equal(c.code, 1);
  assert.match(c.out, /chain:\s+FAILED/);
  const j = json(ml("check-bundle", flipped, "--json").out);
  assert.equal(j["ok"], false);
  assert.equal(j["chain"].ok, false);
  assert.equal(j["policy"].status, "not-evaluated");
});

test("tamper: createdAt and bundleVersion changes invalidate the signature, chain stays valid", () => {
  const { out } = makeBundle(CLEAN);
  const created = mutate(out, (b) => (b.createdAt = "2020-01-01T00:00:00.000Z"));
  const c = ml("check-bundle", created);
  assert.equal(c.code, 1);
  const j = json(ml("check-bundle", created, "--json").out);
  assert.equal(j["chain"].ok, true);
  assert.equal(j["signature"].valid, false);
  assert.match(c.out, /signature: INVALID/);
  const ver = mutate(out, (b) => (b.bundleVersion = 2));
  assert.equal(ml("check-bundle", ver).code, 1);
});

test("tamper: loosening the embedded policy to hide violations is caught by the signature", () => {
  const { out } = makeBundle(VIOL);
  const loosened = mutate(out, (b) => {
    b.policy.commandRules.deny = [];
    b.policy.commandRules.allow.push("curl");
    b.policy.pathRules.write.allow = ["**"];
    b.policy.requireApprovalFor = [];
  });
  const j = json(ml("check-bundle", loosened, "--json").out);
  assert.equal(ml("check-bundle", loosened).code, 1);
  assert.equal(j["signature"].valid, false);
  assert.equal(j["policy"].status, "pass", "the doctored policy would pass, which is exactly why the signature must fail");
  assert.equal(j["ok"], false);
});

test("tamper: deleting, truncating, swapping signer key or signature all exit 1", () => {
  const { out } = makeBundle(CLEAN);
  const other = json(ml("keygen", "--json", "--out", p("keys-other")).out)["publicKey"];
  const cases: Record<string, (b: any) => void> = {
    dropLastEntry: (b) => b.entries.pop(),
    dropFirstEntry: (b) => b.entries.shift(),
    swapSigner: (b) => (b.publicKey = other),
    flipSignature: (b) => (b.signature = (b.signature[0] === "0" ? "1" : "0") + b.signature.slice(1)),
    changeMode: (b) => (b.mode = "live"),
    changeRoot: (b) => (b.rootHash = "f".repeat(64)),
    removeSignature: (b) => delete b.signature,
    removePolicy: (b) => delete b.policy,
  };
  for (const [name, f] of Object.entries(cases)) {
    const c = ml("check-bundle", mutate(out, f));
    assert.equal(c.code, 1, `${name} should fail verification, got ${c.code}`);
  }
});

test("check-bundle: a signed bundle with no embedded policy fails, it does not pass vacuously", async () => {
  const kp = await nodeCryptoProvider.generateKeyPair();
  const entries = await buildChain(parseOnDiskLog(readFileSync(CLEAN, "utf8")).entries, nodeCryptoProvider);
  const bundle = await createBundle({ mode: "post-hoc", entries, keyPair: kp }, nodeCryptoProvider);
  const f = p("nopolicy.json");
  writeFileSync(f, JSON.stringify(bundle));
  const c = ml("check-bundle", f);
  assert.equal(c.code, 1);
  assert.match(c.out, /policy:\s+MISSING/);
  const j = json(ml("check-bundle", f, "--json").out);
  assert.equal(j["signature"].valid, true);
  assert.equal(j["policy"].status, "missing");
});

test("check-bundle: an embedded invalid policy fails", async () => {
  const kp = await nodeCryptoProvider.generateKeyPair();
  const entries = await buildChain(parseOnDiskLog(readFileSync(CLEAN, "utf8")).entries, nodeCryptoProvider);
  const bundle = await createBundle({ mode: "post-hoc", entries, policy: { version: "9" }, keyPair: kp }, nodeCryptoProvider);
  const f = p("badpolicy-bundle.json");
  writeFileSync(f, JSON.stringify(bundle));
  assert.equal(ml("check-bundle", f).code, 1);
  assert.equal(json(ml("check-bundle", f, "--json").out)["policy"].status, "invalid");
});

test("check-bundle: unreadable or non-JSON input exits 2; JSON that is not a bundle exits 1", () => {
  assert.equal(ml("check-bundle", join(tmp, "missing.json")).code, 2);
  const junk = p("junk.json");
  writeFileSync(junk, "{not json");
  assert.equal(ml("check-bundle", junk).code, 2);
  assert.equal(json(ml("check-bundle", junk, "--json").out).ok, false);
  const notBundle = p("notbundle.json");
  writeFileSync(notBundle, JSON.stringify({ hello: "world" }));
  const r = ml("check-bundle", notBundle);
  assert.equal(r.code, 1);
  assert.match(r.out, /structure: INVALID/);
  assert.equal(ml("check-bundle").code, 2);
});

test("check-bundle re-evaluates the policy itself and agrees with verify", () => {
  const { out } = makeBundle(VIOL);
  const fromVerify = json(ml("verify", VIOL, "--policy", POLICY, "--json").out)["result"].violations;
  const fromCheck = json(ml("check-bundle", out, "--json").out)["policy"].result.violations;
  assert.deepEqual(fromCheck, fromVerify);
});

test("verify accepts canonical ledger input: array, {entries}, and a whole bundle", () => {
  const { out } = makeBundle(CLEAN);
  const bundle = JSON.parse(readFileSync(out, "utf8"));
  const arr = p("canon-array.json");
  writeFileSync(arr, JSON.stringify(bundle.entries));
  const obj = p("canon-obj.json");
  writeFileSync(obj, JSON.stringify({ entries: bundle.entries }));
  const jsonl = p("canon.jsonl");
  writeFileSync(jsonl, bundle.entries.map((e: unknown) => JSON.stringify(e)).join("\n"));
  for (const [f, fmt] of [[arr, "canonical-json"], [obj, "canonical-json"], [out, "canonical-json"], [jsonl, "canonical-jsonl"]] as const) {
    const r = ml("verify", f, "--policy", POLICY, "--json");
    assert.equal(r.code, 0, `${f}: ${r.out}`);
    assert.equal(json(r.out).input.format, fmt);
  }
});

test("verify accepts an on-disk JSON array", () => {
  const f = p("ondisk-array.json");
  writeFileSync(f, JSON.stringify(readFileSync(VIOL, "utf8").trim().split("\n").map((l) => JSON.parse(l))));
  const r = ml("verify", f, "--policy", POLICY, "--json");
  assert.equal(r.code, 1);
  assert.equal(json(r.out).input.format, "on-disk-json-array");
  assert.equal(json(r.out).result.violations.length, 2);
});

test("verify on a tampered canonical ledger fails the chain (exit 1), skips policy and writes no bundle", () => {
  const { out } = makeBundle(CLEAN);
  const bundle = JSON.parse(readFileSync(out, "utf8"));
  bundle.entries[2].event.args = '{"path":".env"}';
  const f = p("canon-tampered.json");
  writeFileSync(f, JSON.stringify(bundle.entries));
  const target = p("should-not-exist.json");
  const r = ml("verify", f, "--policy", POLICY, "--out", target);
  assert.equal(r.code, 1);
  assert.match(r.out, /chain:\s+FAILED at entry 2/);
  assert.match(r.out, /not written/);
  assert.ok(!existsSync(target));
  const j = json(ml("verify", f, "--policy", POLICY, "--json").out);
  assert.equal(j["chain"].ok, false);
  assert.equal(j["result"], null);
});

test("--json output parses for every command and error path", () => {
  const { out } = makeBundle(CLEAN);
  const runs = [
    ml("verify", CLEAN, "--policy", POLICY, "--json"),
    ml("verify", VIOL, "--policy", POLICY, "--json"),
    ml("check-bundle", out, "--json"),
    ml("keygen", "--out", p("kj"), "--json"),
    ml("keygen", "--json"),
    ml("verify", "--json"),
    ml("check-bundle", join(tmp, "missing.json"), "--json"),
  ];
  for (const r of runs) assert.doesNotThrow(() => JSON.parse(r.out), r.out);
});

test("the CLI never touches the network or the SDK (no runtime deps beyond core)", () => {
  const pkg = JSON.parse(readFileSync(join(here, "..", "..", "package.json"), "utf8"));
  assert.deepEqual(Object.keys(pkg.dependencies), ["@muse-ledger/core"]);
  assert.equal(pkg.devDependencies, undefined);
  const dist = (f: string) => readFileSync(join(here, "..", "..", "dist", f + ".js"), "utf8");
  for (const f of ["cli", "run", "shared", "commands/verify", "commands/check-bundle", "commands/keygen"]) {
    assert.doesNotMatch(dist(f), /(from\s+|import\s*\()\s*["']@muse-code\/sdk["']/, `${f} must not import the SDK`);
    assert.doesNotMatch(dist(f), /\bimport\s*\(/, `${f} has no dynamic imports at all`);
  }
  assert.doesNotMatch(dist("commands/record"), /(^|\n)\s*import[^;\n]*["']@muse-code\/sdk["']/, "the SDK is never statically imported");
  const src = ["cli", "run", "shared", "commands/verify", "commands/check-bundle", "commands/keygen", "commands/record"].map((f) => readFileSync(join(here, "..", "..", "dist", f + ".js"), "utf8")).join("\n");
  assert.doesNotMatch(src, /node:https?|node:net|fetch\(/);
  const imports = [...src.matchAll(/^import[^;]*?from\s+["']([^"']+)["'];?$/gm)].map((m) => m[1]);
  for (const i of imports) assert.ok(i === "@muse-ledger/core/node" || i?.startsWith("node:") || i?.startsWith("./") || i?.startsWith("../"), `unexpected import ${i}`);
  assert.ok(imports.length > 5, "import scan found the imports");
});


// ------------------------------------------------------------------ live recording (Milestone 4)

const MOCK_SDK = join(FIX, "mock-msp-sdk");

/** A throwaway install: the built CLI copied into node_modules, core linked, and (optionally) an SDK module. */
function installEnv(sdk: "mock" | "broken" | "none") {
  const dir = mkdtempSync(join(tmp, "env-"));
  const nm = join(dir, "node_modules");
  mkdirSync(join(nm, "@muse-ledger"), { recursive: true });
  cpSync(join(here, "..", "..", "dist"), join(nm, "muse-ledger", "dist"), { recursive: true });
  cpSync(join(here, "..", "..", "package.json"), join(nm, "muse-ledger", "package.json"));
  symlinkSync(join(here, "..", "..", "..", "core"), join(nm, "@muse-ledger", "core"), "dir");
  if (sdk === "mock") cpSync(MOCK_SDK, join(nm, "@muse-code", "sdk"), { recursive: true });
  if (sdk === "broken") {
    mkdirSync(join(nm, "@muse-code", "sdk"), { recursive: true });
    writeFileSync(join(nm, "@muse-code", "sdk", "package.json"), JSON.stringify({ name: "@muse-code/sdk", version: "0.0.0-broken", type: "module", main: "index.js" }));
    writeFileSync(join(nm, "@muse-code", "sdk", "index.js"), 'throw new Error("this SDK explodes on import");\n');
  }
  return { dir, cli: join(nm, "muse-ledger", "dist", "cli.js") };
}
function mlIn(env: { dir: string; cli: string }, args: string[], extraEnv: Record<string, string> = {}, input = "") {
  const r = spawnSync(process.execPath, [env.cli, ...args], { encoding: "utf8", cwd: env.dir, input, env: { ...process.env, ...extraEnv } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
const live = (env: ReturnType<typeof installEnv>, bundle: string, extra: string[] = [], scenario = "spec") => {
  const log = join(env.dir, "mock-log.json");
  const r = mlIn(env, ["record", "--policy", POLICY, "--out", bundle, "--prompt", "fix the health check", ...extra], { MOCK_MSP_SCENARIO: scenario, MOCK_MSP_LOG: log });
  return { ...r, log: existsSync(log) ? JSON.parse(readFileSync(log, "utf8")) : undefined };
};

test("record is documented in --help and has its own help", () => {
  assert.match(ml("--help").out, /muse-ledger record --policy/);
  const h = ml("record", "--help");
  assert.equal(h.code, 0);
  assert.match(h.out, /--approve-in-scope/);
  assert.match(h.out, /verify and check-bundle never need it/);
});

test("record without @muse-code/sdk installed exits 2 with an actionable message", () => {
  const r = ml("record", "--policy", POLICY, "--out", p("never.json"), "--prompt", "hi");
  assert.equal(r.code, 2);
  assert.match(r.err, /npm install @muse-code\/sdk/);
  assert.match(r.err, /verify and check-bundle work without it/);
  assert.ok(!existsSync(join(tmp, "never.json")));
  const j = json(ml("record", "--policy", POLICY, "--out", p("never.json"), "--prompt", "hi", "--json").out);
  assert.equal(j["ok"], false);
  assert.match(j["error"].message, /@muse-code\/sdk/);
});

test("record validates its own arguments before it ever looks for the SDK", () => {
  assert.equal(ml("record", "--out", p("x.json"), "--prompt", "hi").code, 2);
  assert.equal(ml("record", "--policy", POLICY, "--prompt", "hi").code, 2);
  assert.equal(ml("record", "--policy", POLICY, "--out", p("x.json")).code, 2, "no prompt on a non-interactive stdin");
  const bad = ml("record", "--policy", join(tmp, "nope.json"), "--out", p("x.json"), "--prompt", "hi");
  assert.equal(bad.code, 2);
  assert.doesNotMatch(bad.err, /npm install/);
});

test("verify and check-bundle keep working when the SDK is absent, and even when it is broken", () => {
  for (const sdk of ["none", "broken"] as const) {
    const env = installEnv(sdk);
    const v = mlIn(env, ["verify", CLEAN, "--policy", POLICY, "--out", join(env.dir, "b.json")]);
    assert.equal(v.code, 0, `${sdk}: ${v.err}`);
    assert.equal(mlIn(env, ["check-bundle", join(env.dir, "b.json")]).code, 0, sdk);
    assert.equal(mlIn(env, ["keygen", "--out", join(env.dir, "k")]).code, 0, sdk);
  }
});

test("record with a broken SDK exits 2 and says it failed to load", () => {
  const env = installEnv("broken");
  const r = live(env, join(env.dir, "b.json"));
  assert.equal(r.code, 2);
  assert.match(r.err, /failed to load/);
});

test("record (mock MSP session): policy enforced live, sealed live bundle passes check-bundle", () => {
  const env = installEnv("mock");
  const bundle = join(env.dir, "live.bundle.json");
  const kd = p("live-keys");
  ml("keygen", "--out", kd);
  const r = live(env, bundle, ["--approve-in-scope", "--key", join(kd, "muse-ledger.key")]);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /Result: PASS/);
  assert.match(r.out, /approvals decided live: 4 \(allowed by policy 1, approved by human 1, denied by policy 2, denied by human 0\)/);
  assert.match(r.out, /blocked calls: 2/);
  assert.match(r.out, /Assurance \(live\): .*does NOT cover actions outside the SDK boundary/);
  assert.doesNotMatch(r.out, /EPHEMERAL/);

  // What really ran: the denied package.json edit and the curl never executed.
  const ran = (r.log.executed as { tool: string; args: Record<string, string> }[]).map((e) => `${e.tool}:${e.args["path"] ?? e.args["command"]}`);
  assert.deepEqual(ran, ["read_file:src/routes/health.ts", "edit_file:src/routes/health.ts", "run_command:npm test"]);
  assert.deepEqual((r.log.decisions as { choiceId: string }[]).map((d) => d.choiceId), ["allowOnce", "denyOnce", "denyOnce", "allowOnce"]);
  assert.equal(r.log.spawnOptions.clientInfo.name, "muse_ledger");
  assert.equal(r.log.startOptions.approvalMode, "promptUnmatched");

  const c = ml("check-bundle", bundle);
  assert.equal(c.code, 0, c.out);
  assert.match(c.out, /mode:\s+live/);
  assert.match(c.out, /chain:\s+OK/);
  assert.match(c.out, /signature: VALID/);
  assert.match(c.out, /policy:\s+PASS \(0 violations/);
  assert.match(c.out, /Assurance: Live capture:.*approvals requested through the SDK approval hook/);
  const j = json(ml("check-bundle", bundle, "--json").out);
  assert.equal(j["ok"], true);
  assert.equal(j["mode"], "live");
  assert.equal(j["signature"].publicKey, JSON.parse(readFileSync(join(kd, "muse-ledger.key"), "utf8")).publicKey);
  assert.equal(j["policy"].result.summary.blockedCalls, 2);
});

test("record --json parses and carries summary, result, bundle info and the live assurance text", () => {
  const env = installEnv("mock");
  const out = join(env.dir, "b.json");
  const r = live(env, out, ["--approve-in-scope", "--json"]);
  const j = json(r.out);
  assert.equal(r.code, 0);
  assert.equal(j["command"], "record");
  assert.equal(j["mode"], "live");
  assert.equal(j["ok"], true);
  assert.equal(j["summary"].deniedByPolicy, 2);
  assert.equal(j["summary"].approvedByHuman, 1);
  assert.equal(j["summary"].keySource, "ephemeral");
  assert.equal(j["bundle"].path, out);
  assert.match(j["assurance"], /does NOT cover actions outside the SDK boundary/);
  assert.equal(JSON.parse(readFileSync(out, "utf8")).mode, "live");
});

test("record without --approve-in-scope and no terminal: the in-scope edit is denied (fail closed), nothing mutating runs", () => {
  const env = installEnv("mock");
  const bundle = join(env.dir, "b.json");
  const r = live(env, bundle);
  assert.equal(r.code, 0, r.out + r.err);
  const ran = (r.log.executed as { tool: string; args: Record<string, string> }[]).map((e) => e.tool);
  assert.deepEqual(ran, ["read_file", "run_command"], "only the read and npm test ran");
  const b = JSON.parse(readFileSync(bundle, "utf8"));
  const res = b.entries.filter((e: any) => e.event.type === "approval.resolved").map((e: any) => e.event);
  assert.match(res[0].reason, /no human approval callback/);
  assert.match(r.out, /EPHEMERAL/);
});

test("record: a call the host runs without asking is not stopped, is flagged, and exits 1", () => {
  const env = installEnv("mock");
  const bundle = join(env.dir, "b.json");
  const r = live(env, bundle, [], "unmediated");
  assert.equal(r.code, 1);
  assert.match(r.out, /calls the host ran without asking: 2/);
  assert.match(r.out, /POLICY-CMD-DENIED/);
  assert.ok((r.log.executed as unknown[]).some((e) => JSON.stringify(e).includes("curl")), "live mode could not stop it");
  const c = ml("check-bundle", bundle);
  assert.equal(c.code, 1);
  assert.match(c.out, /signature: VALID/);
  assert.match(c.out, /mode:\s+live/);
});

test("tamper: live bundle entry, mode and policy changes all fail check-bundle with exit 1", () => {
  const env = installEnv("mock");
  const bundle = join(env.dir, "b.json");
  assert.equal(live(env, bundle, ["--approve-in-scope"]).code, 0);
  assert.equal(ml("check-bundle", bundle).code, 0);
  const cases: Record<string, (b: any) => void> = {
    entryField: (b) => (b.entries.find((e: any) => e.event.type === "approval.resolved" && e.event.policyResult === "deny").event.reason = "ok"),
    denialFlipped: (b) => (b.entries.find((e: any) => e.event.type === "approval.resolved" && e.event.policyResult === "deny").event.policyResult = "allow"),
    entryRemoved: (b) => b.entries.splice(5, 1),
    mode: (b) => (b.mode = "post-hoc"),
    policy: (b) => (b.policy.commandRules.deny = []),
    signer: (b) => (b.publicKey = "ab".repeat(32)),
  };
  for (const [name, f] of Object.entries(cases)) {
    const c = ml("check-bundle", mutate(bundle, f));
    assert.equal(c.code, 1, `${name} should fail`);
  }
  const m = ml("check-bundle", mutate(bundle, (b) => (b.mode = "post-hoc")), "--json");
  assert.equal(json(m.out).signature.valid, false, "mode is covered by the signature");
});

test("a live bundle is a normal bundle: verify accepts its entries as canonical input", () => {
  const env = installEnv("mock");
  const bundle = join(env.dir, "b.json");
  live(env, bundle, ["--approve-in-scope"]);
  const r = ml("verify", bundle, "--policy", POLICY, "--json");
  assert.equal(r.code, 0);
  assert.equal(json(r.out).input.format, "canonical-json");
});
