import test from "node:test";
import assert from "node:assert/strict";
import { fromHex, toHex, utf8 } from "../src/bytes.js";
import { PKCS8_PREFIX, webCryptoProvider, sha256Hex } from "../src/crypto.js";
import { nodeCryptoProvider } from "../src/node.js";
import { providers } from "./helpers.js";

// RFC 8032 section 7.1, test vector 1 (empty message).
const RFC = {
  seed: "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
  pub: "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a",
  sig: "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b",
};

for (const p of providers) {
  test(`${p.name}: SHA-256 known vector`, async () => {
    assert.equal(await sha256Hex(utf8("abc"), p), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  test(`${p.name}: matches RFC 8032 Ed25519 vector (deterministic signature)`, async () => {
    assert.equal(toHex(await p.sign(RFC.seed, new Uint8Array())), RFC.sig);
    assert.equal(await p.verify(RFC.pub, new Uint8Array(), fromHex(RFC.sig)), true);
  });

  test(`${p.name}: generate, sign, verify; wrong message or key fails`, async () => {
    const kp = await p.generateKeyPair();
    assert.match(kp.publicKey, /^[0-9a-f]{64}$/);
    assert.match(kp.privateKey, /^[0-9a-f]{64}$/);
    const msg = utf8("hello");
    const sig = await p.sign(kp.privateKey, msg);
    assert.equal(sig.length, 64);
    assert.equal(await p.verify(kp.publicKey, msg, sig), true);
    assert.equal(await p.verify(kp.publicKey, utf8("hellp"), sig), false);
    const other = await p.generateKeyPair();
    assert.equal(await p.verify(other.publicKey, msg, sig), false);
    const bad = new Uint8Array(sig);
    bad[0] = (bad[0] as number) ^ 1;
    assert.equal(await p.verify(kp.publicKey, msg, bad), false);
  });

  test(`${p.name}: verify never throws on malformed inputs`, async () => {
    assert.equal(await p.verify("zz", utf8("m"), new Uint8Array(64)), false);
    assert.equal(await p.verify(RFC.pub, utf8("m"), new Uint8Array(10)), false);
    assert.equal(await p.verify("0".repeat(64), utf8("m"), new Uint8Array(64)), false);
  });
}

test("keys and signatures interoperate across providers in both directions", async () => {
  const msg = utf8("cross provider");
  const nodeKp = await nodeCryptoProvider.generateKeyPair();
  const webKp = await webCryptoProvider.generateKeyPair();
  const s1 = await nodeCryptoProvider.sign(nodeKp.privateKey, msg);
  assert.equal(await webCryptoProvider.verify(nodeKp.publicKey, msg, s1), true);
  const s2 = await webCryptoProvider.sign(webKp.privateKey, msg);
  assert.equal(await nodeCryptoProvider.verify(webKp.publicKey, msg, s2), true);
});

test("PKCS8 prefix is the RFC 8410 Ed25519 header (16 bytes)", () => {
  assert.equal(PKCS8_PREFIX.length, 16);
});

test("webcrypto generateKeyPair fails loudly if Web Crypto does not return a key pair", async () => {
  const subtle = globalThis.crypto.subtle as unknown as { generateKey: unknown };
  const original = subtle.generateKey;
  try {
    for (const bogus of [{ type: "private" }, null, {}]) {
      subtle.generateKey = async () => bogus;
      await assert.rejects(() => webCryptoProvider.generateKeyPair(), /did not return an Ed25519 key pair/);
    }
  } finally {
    // restore the real method (it lives on the prototype, so removing our own property is enough)
    delete (subtle as { generateKey?: unknown }).generateKey;
    if (subtle.generateKey !== original) subtle.generateKey = original;
  }
  const kp = await webCryptoProvider.generateKeyPair();
  assert.match(kp.publicKey, /^[0-9a-f]{64}$/, "the real implementation is back");
});
