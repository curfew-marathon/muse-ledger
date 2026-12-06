/** Key file format shared by `muse-ledger keygen` and the web viewer. */
import { isPrivateKeyHex, isPublicKeyHex, webCryptoProvider, type CryptoProvider, type KeyPair } from "./crypto.js";
import { utf8 } from "./bytes.js";

export const KEY_FORMAT = "muse-ledger-ed25519";

export function keyFileContent(kp: KeyPair): string {
  return JSON.stringify({ format: KEY_FORMAT, version: 1, publicKey: kp.publicKey, privateKey: kp.privateKey }, null, 2) + "\n";
}

/** Validate a parsed key file and prove the two halves belong together. Throws Error with a plain message. */
export async function parseKeyFile(value: unknown, provider: CryptoProvider = webCryptoProvider): Promise<KeyPair> {
  const o = typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  if (!o || o["format"] !== KEY_FORMAT || !isPublicKeyHex(o["publicKey"]) || !isPrivateKeyHex(o["privateKey"])) {
    throw new Error(`not a muse-ledger key file (expected format "${KEY_FORMAT}")`);
  }
  const kp: KeyPair = { publicKey: o["publicKey"] as string, privateKey: o["privateKey"] as string };
  const probe = utf8("muse-ledger key check");
  const sig = await provider.sign(kp.privateKey, probe);
  if (!(await provider.verify(kp.publicKey, probe, sig))) {
    throw new Error("key file is inconsistent: the public key does not match the private key");
  }
  return kp;
}
