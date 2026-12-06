/**
 * Isomorphic crypto. The engine only talks to a CryptoProvider. This file has
 * the Web Crypto provider (works in browsers and Node >= 22 through
 * globalThis.crypto). The node:crypto provider lives in node.ts so this entry
 * point never imports a Node built-in.
 *
 * Key formats (identical for both providers, so keys and signatures are
 * interchangeable):
 *   publicKey  : 32-byte raw Ed25519 key, lowercase hex (64 chars)
 *   privateKey : 32-byte Ed25519 seed, lowercase hex (64 chars)
 *   signature  : 64-byte Ed25519 signature, lowercase hex (128 chars)
 */
import type { webcrypto } from "node:crypto"; // type-only: erased at compile time, no runtime import
import { concat, fromHex, toHex } from "./bytes.js";

export interface KeyPair {
  readonly publicKey: string;
  readonly privateKey: string;
}

export interface CryptoProvider {
  readonly name: string;
  sha256(data: Uint8Array): Promise<Uint8Array>;
  generateKeyPair(): Promise<KeyPair>;
  sign(privateKeyHex: string, message: Uint8Array): Promise<Uint8Array>;
  verify(publicKeyHex: string, message: Uint8Array, signature: Uint8Array): Promise<boolean>;
}

/** DER prefixes for Ed25519 (RFC 8410), followed by the 32 raw key bytes. */
export const PKCS8_PREFIX = fromHex("302e020100300506032b657004220420");
export const SPKI_PREFIX = fromHex("302a300506032b6570032100");

const HEX64 = /^[0-9a-f]{64}$/;
const HEX128 = /^[0-9a-f]{128}$/;
export const isPublicKeyHex = (s: unknown): s is string => typeof s === "string" && HEX64.test(s);
export const isPrivateKeyHex = isPublicKeyHex;
export const isSignatureHex = (s: unknown): s is string => typeof s === "string" && HEX128.test(s);
export const isSha256Hex = isPublicKeyHex;

function subtle(): webcrypto.SubtleCrypto {
  const c = (globalThis as { crypto?: webcrypto.Crypto }).crypto;
  if (!c?.subtle) throw new Error("Web Crypto (crypto.subtle) is not available in this runtime");
  return c.subtle;
}

/** Copy into a fresh ArrayBuffer-backed view so BufferSource typing is satisfied everywhere. */
const buf = (u: Uint8Array): Uint8Array<ArrayBuffer> => new Uint8Array(u);

export const webCryptoProvider: CryptoProvider = {
  name: "webcrypto",
  async sha256(data) {
    return new Uint8Array(await subtle().digest("SHA-256", buf(data)));
  },
  async generateKeyPair() {
    // Ed25519 yields a key pair. Some versions of the Node typings describe this overload as a single CryptoKey, so
    // read it as unknown and check what actually came back instead of trusting a cast.
    const generated: unknown = await subtle().generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
    const kp = generated as Partial<webcrypto.CryptoKeyPair> | null;
    if (!kp?.publicKey || !kp.privateKey) throw new Error("Web Crypto did not return an Ed25519 key pair");
    const pub = new Uint8Array(await subtle().exportKey("raw", kp.publicKey));
    const pkcs8 = new Uint8Array(await subtle().exportKey("pkcs8", kp.privateKey));
    return { publicKey: toHex(pub), privateKey: toHex(pkcs8.slice(PKCS8_PREFIX.length)) };
  },
  async sign(privateKeyHex, message) {
    const key = await subtle().importKey(
      "pkcs8",
      buf(concat(PKCS8_PREFIX, fromHex(privateKeyHex))),
      { name: "Ed25519" },
      false,
      ["sign"],
    );
    return new Uint8Array(await subtle().sign({ name: "Ed25519" }, key, buf(message)));
  },
  async verify(publicKeyHex, message, signature) {
    if (!isPublicKeyHex(publicKeyHex) || signature.length !== 64) return false;
    try {
      const key = await subtle().importKey("raw", buf(fromHex(publicKeyHex)), { name: "Ed25519" }, false, ["verify"]);
      return await subtle().verify({ name: "Ed25519" }, key, buf(signature), buf(message));
    } catch {
      return false;
    }
  },
};

export async function sha256Hex(data: Uint8Array, provider: CryptoProvider = webCryptoProvider): Promise<string> {
  return toHex(await provider.sha256(data));
}
