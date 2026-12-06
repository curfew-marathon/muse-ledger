/**
 * node:crypto provider. Import from "@muse-ledger/core/node". Never imported by
 * the browser bundle or by the core entry point.
 */
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign as nodeSign,
  verify as nodeVerify,
} from "node:crypto";
import { concat, fromHex, toHex } from "./bytes.js";
import { PKCS8_PREFIX, SPKI_PREFIX, isPublicKeyHex, type CryptoProvider } from "./crypto.js";

export const nodeCryptoProvider: CryptoProvider = {
  name: "node:crypto",
  async sha256(data) {
    return new Uint8Array(createHash("sha256").update(data).digest());
  },
  async generateKeyPair() {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const pub = publicKey.export({ format: "der", type: "spki" });
    const priv = privateKey.export({ format: "der", type: "pkcs8" });
    return {
      publicKey: toHex(new Uint8Array(pub.subarray(SPKI_PREFIX.length))),
      privateKey: toHex(new Uint8Array(priv.subarray(PKCS8_PREFIX.length))),
    };
  },
  async sign(privateKeyHex, message) {
    const key = createPrivateKey({
      key: Buffer.from(concat(PKCS8_PREFIX, fromHex(privateKeyHex))),
      format: "der",
      type: "pkcs8",
    });
    return new Uint8Array(nodeSign(null, message, key));
  },
  async verify(publicKeyHex, message, signature) {
    if (!isPublicKeyHex(publicKeyHex) || signature.length !== 64) return false;
    try {
      const key = createPublicKey({
        key: Buffer.from(concat(SPKI_PREFIX, fromHex(publicKeyHex))),
        format: "der",
        type: "spki",
      });
      return nodeVerify(null, message, key, signature);
    } catch {
      return false;
    }
  },
};

export * from "./index.js";
