import { parseArgs } from "node:util";
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { nodeCryptoProvider } from "@muse-ledger/core/node";
import { EXIT_OK, UsageError, keyFileContent, short, type Io } from "../shared.js";

export const KEYGEN_HELP = `Usage: muse-ledger keygen [--out <dir>] [--force] [--json]

Generate an Ed25519 signing keypair.
  --out <dir>   Write muse-ledger.key (private, mode 0600) and muse-ledger.pub (mode 0644).
                Existing files are never overwritten unless --force is given.
  --force       Replace existing key files
  --json        Machine-readable output (never includes the private key when --out is used)

Without --out the key file JSON, INCLUDING THE PRIVATE KEY, is written to stdout.
`;

export const KEY_FILE = "muse-ledger.key";
export const PUB_FILE = "muse-ledger.pub";

function writeNew(path: string, data: string, mode: number, force: boolean): void {
  if (force) rmSync(path, { force: true });
  writeFileSync(path, data, { mode, flag: "wx" });
  chmodSync(path, mode); // umask can only remove bits, but be explicit
}

export async function keygenCommand(args: string[], io: Io): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    strict: true,
    options: { out: { type: "string" }, force: { type: "boolean" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" } },
  });
  if (values.help) {
    io.out(KEYGEN_HELP);
    return EXIT_OK;
  }
  if (positionals.length > 0) throw new UsageError("keygen takes no positional arguments");
  if (values.force && values.out === undefined) throw new UsageError("--force only applies together with --out");

  const kp = await nodeCryptoProvider.generateKeyPair();
  if (values.out === undefined) {
    io.err("warning: the private key is being written to stdout. Redirect it to a file and chmod 600 it.\n");
    io.out(keyFileContent(kp));
    return EXIT_OK;
  }

  const dir = resolve(io.cwd, values.out);
  const keyPath = join(dir, KEY_FILE);
  const pubPath = join(dir, PUB_FILE);
  if (!values.force) {
    const present = [keyPath, pubPath].filter((p) => existsSync(p));
    if (present.length) throw new UsageError(`refusing to overwrite ${present.join(" and ")}; pass --force to replace`);
  }
  mkdirSync(dir, { recursive: true });
  try {
    writeNew(keyPath, keyFileContent(kp), 0o600, values.force === true);
    writeNew(pubPath, kp.publicKey + "\n", 0o644, values.force === true);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new UsageError(`refusing to overwrite an existing key file in ${dir}`);
    throw new UsageError(`cannot write key files in ${dir}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`);
  }

  if (values.json) {
    io.out(JSON.stringify({ command: "keygen", ok: true, publicKey: kp.publicKey, privateKeyPath: keyPath, publicKeyPath: pubPath }, null, 2) + "\n");
  } else {
    io.out(
      [
        `Generated an Ed25519 keypair.`,
        `  private key: ${keyPath} (mode 0600, keep it secret)`,
        `  public key:  ${pubPath} (mode 0644)`,
        `  public key (hex): ${kp.publicKey}`,
        `  fingerprint: ${short(kp.publicKey)}`,
        `Sign with: muse-ledger verify <log> --policy <policy.json> --out bundle.json --key ${keyPath}`,
        "",
      ].join("\n"),
    );
  }
  return EXIT_OK;
}
