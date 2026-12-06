import test from "node:test";
import assert from "node:assert/strict";
import { GENESIS_HASH, buildChain, rootHashOf, verifyChain } from "../src/chain.js";
import type { LedgerEntry } from "../src/schema.js";
import { clone, leafPaths, mutateLeaf, providers, sampleInputs } from "./helpers.js";

for (const p of providers) {
  test(`${p.name}: a freshly built chain verifies and links to genesis`, async () => {
    const entries = await buildChain(sampleInputs, p);
    assert.equal(entries[0]?.prevHash, GENESIS_HASH);
    entries.forEach((e, i) => assert.equal(e.index, i));
    const r = await verifyChain(entries, p);
    assert.equal(r.ok, true);
    assert.equal(r.rootHash, rootHashOf(entries));
  });

  test(`${p.name}: mutating ANY leaf of ANY entry invalidates the chain`, async () => {
    const entries = await buildChain(sampleInputs, p);
    let checked = 0;
    for (let i = 0; i < entries.length; i++) {
      for (const path of leafPaths(entries[i])) {
        const tampered = clone(entries) as LedgerEntry[];
        tampered[i] = mutateLeaf(entries[i] as LedgerEntry, path);
        const r = await verifyChain(tampered, p);
        assert.equal(r.ok, false, `entry ${i} path ${path.join(".")} was not detected`);
        assert.ok((r.failure?.index ?? 99) <= i, "failure must be reported at or before the tampered entry");
        checked++;
      }
    }
    assert.ok(checked > 40, "expected to exercise many leaves");
  });

  test(`${p.name}: adding or removing a field is detected`, async () => {
    const entries = await buildChain(sampleInputs, p);
    const added = clone(entries) as unknown as Record<string, unknown>[];
    (added[2] as Record<string, unknown>)["extra"] = 1;
    assert.equal((await verifyChain(added as unknown as LedgerEntry[], p)).ok, false);
    const removed = clone(entries) as unknown as { event: Record<string, unknown> }[];
    delete (removed[1] as { event: Record<string, unknown> }).event["text"];
    assert.equal((await verifyChain(removed as unknown as LedgerEntry[], p)).ok, false);
  });

  test(`${p.name}: delete, reorder, duplicate and insert are detected`, async () => {
    const e = await buildChain(sampleInputs, p);
    const withoutMiddle = [e[0], e[1], e[3], e[4], e[5], e[6], e[7]] as LedgerEntry[];
    assert.equal((await verifyChain(withoutMiddle, p)).ok, false);
    const swapped = [...e];
    [swapped[2], swapped[3]] = [e[3] as LedgerEntry, e[2] as LedgerEntry];
    assert.equal((await verifyChain(swapped, p)).ok, false);
    assert.equal((await verifyChain([...e, e[7] as LedgerEntry], p)).ok, false);
    assert.equal((await verifyChain([e[0] as LedgerEntry, e[0] as LedgerEntry, ...e.slice(1)], p)).ok, false);
  });

  test(`${p.name}: recomputing one tampered hash still breaks the next link`, async () => {
    const e = await buildChain(sampleInputs, p);
    const [forged] = await buildChain(
      [{ ...sampleInputs[1]!, event: { type: "turn.item", turnId: "t1", itemId: "i1", itemKind: "userMessage", text: "evil" } }],
      p,
    );
    const tampered = clone(e) as LedgerEntry[];
    tampered[1] = { ...(forged as LedgerEntry), index: 1, prevHash: (e[0] as LedgerEntry).hash };
    const r = await verifyChain(tampered, p);
    assert.equal(r.ok, false);
  });

  test(`${p.name}: empty chain is valid with genesis root`, async () => {
    const r = await verifyChain([], p);
    assert.equal(r.ok, true);
    assert.equal(r.rootHash, GENESIS_HASH);
  });
}

test("both providers produce identical hashes", async () => {
  const [a, b] = await Promise.all(providers.map((p) => buildChain(sampleInputs, p)));
  assert.deepEqual(a, b);
});

test("chain survives a JSON round trip", async () => {
  const entries = await buildChain(sampleInputs);
  assert.equal((await verifyChain(JSON.parse(JSON.stringify(entries)))).ok, true);
});

test("malformed entries are reported, not thrown", async () => {
  const r = await verifyChain([{ nope: true } as unknown as LedgerEntry]);
  assert.equal(r.ok, false);
  assert.equal(r.failure?.reason, "malformed");
});
