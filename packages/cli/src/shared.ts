import { readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  IngestError,
  loadLog as coreLoadLog,
  nodeCryptoProvider,
  parseKeyFile,
  parsePolicy,
  type KeyPair,
  type LoadedLog,
  type Policy,
} from "@muse-ledger/core/node";

export interface Io {
  out(text: string): void;
  err(text: string): void;
  readonly cwd: string;
}

/** Bad flags, missing files, unparseable input. Exit code 2. */
export class UsageError extends Error {}

export const EXIT_OK = 0;
export const EXIT_FAIL = 1;
export const EXIT_USAGE = 2;

export function version(): string {
  const pkg = join(dirname(fileURLToPath(import.meta.url)), "..", "package.json");
  return (JSON.parse(readFileSync(pkg, "utf8")) as { version: string }).version;
}

export function readText(path: string, what: string): string {
  try {
    if (!statSync(path).isFile()) throw new UsageError(`${what} "${path}" is not a file`);
    return readFileSync(path, "utf8");
  } catch (e) {
    if (e instanceof UsageError) throw e;
    throw new UsageError(`cannot read ${what} "${path}": ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`);
  }
}

export function parseJson(text: string, what: string, path: string): unknown {
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new UsageError(`${what} "${path}" is not valid JSON: ${(e as Error).message}`);
  }
}

/** Read and strictly parse a policy file. Throws UsageError with every problem listed. */
export function loadPolicy(path: string): Policy {
  const parsed = parsePolicy(parseJson(readText(path, "policy file"), "policy file", path));
  if (!parsed.policy) throw new UsageError(`invalid policy "${path}":\n  - ${parsed.errors.join("\n  - ")}`);
  return parsed.policy;
}

// ------------------------------------------------------------------ log input

export type { LoadedLog, LogFormat } from "@muse-ledger/core/node";

/** Core ingestion (shared with the web viewer), with failures reported as usage errors. */
export function loadLog(text: string, path: string): LoadedLog {
  try {
    return coreLoadLog(text, path);
  } catch (e) {
    if (e instanceof IngestError) throw new UsageError(e.message);
    throw e;
  }
}

// ------------------------------------------------------------------ key files

export { KEY_FORMAT, keyFileContent } from "@muse-ledger/core/node";

/** Load a key file written by `keygen` and prove the two halves belong together. */
export async function loadKeyFile(path: string, io: Io): Promise<KeyPair> {
  const o = parseJson(readText(path, "key file"), "key file", path);
  let kp: KeyPair;
  try {
    kp = await parseKeyFile(o, nodeCryptoProvider);
  } catch (e) {
    throw new UsageError(`"${path}": ${(e as Error).message}`);
  }
  if (process.platform !== "win32" && (statSync(path).mode & 0o077) !== 0) {
    io.err(`warning: key file "${path}" is readable by other users; run chmod 600 on it\n`);
  }
  return kp;
}

export function short(hex: string): string {
  return hex.length > 16 ? `${hex.slice(0, 8)}...${hex.slice(-8)}` : hex;
}

export function plural(n: number, one: string, many = one + "s"): string {
  return `${n} ${n === 1 ? one : many}`;
}
