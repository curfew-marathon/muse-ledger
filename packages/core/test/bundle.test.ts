import test from "node:test";
import assert from "node:assert/strict";
import { createBundle, verifyBundle, ASSURANCE, signingPayload, type ProofBundle } from "../src/bundle.js";
import { buildChain } from "../src/chain.js";
import { webCryptoProvider } from "../src/crypto.js";
import { nodeCryptoProvider } from "../src/node.js";
import type { LedgerEntry } from "../src/schema.js";
import { clone, mutateLeaf, providers, sampleInputs } from "./helpers.js";

const policy = { policyVersion: 1, allowTools: ["write_file"] };

async function make(p = webCryptoProvider, mode: "post-hoc" | "live" = "post-hoc") {
  const keyPair = await p.generateKeyPair();
  const entries = await buildChain(sampleInputs, p);
  const bundle = await createBundle({ mode, entries, policy, keyPair, createdAt: "2026-01-02T00:00:00.000Z" }, p);
  return { bundle, keyPair, entries };
}

for (const signer of providers) {
  for (const verifier of providers) {
    test(`signed by ${signer.name}, verified by ${verifier.name}`, async () => {
      const { bundle } = await make(signer);
      const r = await verifyBundle(JSON.parse(JSON.stringify(bundle)), verifier);
      assert.equal(r.ok, true);
      assert.equal(r.signatureValid, true);
      assert.equal(r.rootHashMatches, true);
    });
  }
}

test("bundle has exactly the documented top-level fields", async () => {
  const { bundle } = await make();
  assert.deepEqual(Object.keys(bundle).sort(), ["bundleVersion", "createdAt", "entries", "mode", "policy", "publicKey", "rootHash", "signature"]);
});

test("tampering with any signed top-level field fails verification", async () => {
  const { bundle } = await make();
  const other = await webCryptoProvider.generateKeyPair();
  const variants: Record<string, (b: ProofBundle) => unknown> = {
    mode: (b) => ({ ...b, mode: "live" }),
    policy: (b) => ({ ...b, policy: { ...(b.policy as object), allowTools: ["*"] } }),
    policyRemoved: (b) => ({ ...b, policy: null }),
    createdAt: (b) => ({ ...b, createdAt: "2030-01-01T00:00:00.000Z" }),
    publicKey: (b) => ({ ...b, publicKey: other.publicKey }),
    rootHash: (b) => ({ ...b, rootHash: "f".repeat(64) }),
    signature: (b) => ({ ...b, signature: (b.signature[0] === "0" ? "1" : "0") + b.signature.slice(1) }),
  };
  for (const [name, f] of Object.entries(variants)) {
    const r = await verifyBundle(f(bundle));
    assert.equal(r.ok, false, `${name} tamper not detected`);
  }
});

test("tampering with any entry leaf fails verification", async () => {
  const { bundle } = await make();
  for (let i = 0; i < bundle.entries.length; i++) {
    const t = clone(bundle) as unknown as { entries: LedgerEntry[] };
    t.entries[i] = mutateLeaf(bundle.entries[i] as LedgerEntry, ["event", "type"]);
    assert.equal((await verifyBundle(t)).ok, false);
    const t2 = clone(bundle) as unknown as { entries: LedgerEntry[] };
    t2.entries[i] = mutateLeaf(bundle.entries[i] as LedgerEntry, ["timestamp"]);
    assert.equal((await verifyBundle(t2)).ok, false);
  }
});

test("truncating or extending a validly chained log is caught by the signed root", async () => {
  const { bundle, keyPair } = await make();
  const truncated = { ...bundle, entries: bundle.entries.slice(0, -2) };
  const r1 = await verifyBundle(truncated);
  assert.equal(r1.chain?.ok, true, "a prefix is a valid chain on its own");
  assert.equal(r1.rootHashMatches, false);
  assert.equal(r1.ok, false);

  const extended = await buildChain([...sampleInputs, { timestamp: "2026-01-01T10:00:09.000Z", event: { type: "session.ended", reason: "later" } }]);
  const r2 = await verifyBundle({ ...bundle, entries: extended });
  assert.equal(r2.chain?.ok, true);
  assert.equal(r2.ok, false);
  void keyPair;
});

test("rewriting the whole log and rootHash without the private key fails", async () => {
  const { bundle } = await make();
  const forgedEntries = await buildChain(sampleInputs.map((i, n) => (n === 1 ? { ...i, event: { type: "turn.item" as const, turnId: "t1", itemId: "i1", itemKind: "userMessage", text: "other" } } : i)));
  const r = await verifyBundle({ ...bundle, entries: forgedEntries, rootHash: forgedEntries[forgedEntries.length - 1]!.hash });
  assert.equal(r.chain?.ok, true);
  assert.equal(r.rootHashMatches, true);
  assert.equal(r.signatureValid, false);
  assert.equal(r.ok, false);
});

test("refuses to sign a broken chain", async () => {
  const keyPair = await webCryptoProvider.generateKeyPair();
  const entries = clone(await buildChain(sampleInputs)) as LedgerEntry[];
  entries[3] = mutateLeaf(entries[3] as LedgerEntry, ["timestamp"]);
  await assert.rejects(() => createBundle({ mode: "post-hoc", entries, keyPair }), /broken chain/);
});

test("malformed bundles never throw and are reported", async () => {
  for (const bad of [null, 5, "x", [], {}, { bundleVersion: 2 }, { bundleVersion: 1, mode: "live", entries: "no" }]) {
    const r = await verifyBundle(bad);
    assert.equal(r.ok, false);
    assert.equal(r.structure.ok, false);
  }
  const { bundle } = await make();
  const r = await verifyBundle({ ...bundle, entries: [null] });
  assert.equal(r.ok, false);
  const r2 = await verifyBundle({ ...bundle, signature: "zz" });
  assert.equal(r2.ok, false);
});

test("modes carry distinct, honest assurance text", async () => {
  const post = await verifyBundle((await make(webCryptoProvider, "post-hoc")).bundle);
  const live = await verifyBundle((await make(webCryptoProvider, "live")).bundle);
  assert.equal(post.assurance, ASSURANCE["post-hoc"]);
  assert.equal(live.assurance, ASSURANCE.live);
  assert.match(post.assurance, /does NOT prove the raw log was untampered before export/);
  assert.notEqual(post.assurance, live.assurance);
});

test("signing payload is domain separated and covers entry count", async () => {
  const { bundle } = await make();
  const a = new TextDecoder().decode(signingPayload({ ...bundle, entryCount: 8 }));
  assert.ok(a.startsWith("muse-ledger/proof-bundle/v1\n"));
  assert.ok(a.includes('"entryCount":8'));
});

test("the node provider and web provider sign identical bytes identically (Ed25519 is deterministic)", async () => {
  const kp = await nodeCryptoProvider.generateKeyPair();
  const entries = await buildChain(sampleInputs);
  const o = { mode: "post-hoc" as const, entries, policy, keyPair: kp, createdAt: "2026-01-02T00:00:00.000Z" };
  assert.deepEqual(await createBundle(o, nodeCryptoProvider), await createBundle(o, webCryptoProvider));
});

test("bundleVersion and createdAt are bound by the signature itself", async () => {
  const { bundle } = await make();
  const base = { ...bundle, entryCount: bundle.entries.length };
  const sig = Uint8Array.from(Buffer.from(bundle.signature, "hex"));
  // Control: the untouched payload verifies against the signature.
  assert.equal(await webCryptoProvider.verify(bundle.publicKey, signingPayload(base), sig), true);
  // A different version or a backdated timestamp changes the signed bytes, so the same signature fails.
  assert.equal(await webCryptoProvider.verify(bundle.publicKey, signingPayload({ ...base, bundleVersion: 2 }), sig), false);
  assert.equal(await webCryptoProvider.verify(bundle.publicKey, signingPayload({ ...base, createdAt: "2020-01-01T00:00:00.000Z" }), sig), false);
  // End to end: a backdated bundle is rejected on the signature, not on structure or chain.
  const r = await verifyBundle({ ...bundle, createdAt: "2020-01-01T00:00:00.000Z" });
  assert.equal(r.structure.ok, true);
  assert.equal(r.chain?.ok, true);
  assert.equal(r.signatureValid, false);
});
