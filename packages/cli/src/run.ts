import { checkBundleCommand } from "./commands/check-bundle.js";
import { keygenCommand } from "./commands/keygen.js";
import { recordCommand } from "./commands/record.js";
import { verifyCommand } from "./commands/verify.js";
import { EXIT_OK, EXIT_USAGE, UsageError, version, type Io } from "./shared.js";

export const HELP = `muse-ledger: audit and approval ledger for Muse Code sessions

Usage:
  muse-ledger verify <log-file> --policy <policy.json> [--out bundle.json] [--key file] [--json]
  muse-ledger check-bundle <bundle.json> [--json]
  muse-ledger keygen [--out dir] [--force] [--json]
  muse-ledger record --policy <policy.json> --out <bundle.json> [--key file] [--prompt text] [--approve-in-scope] [--json]
                     (live mode; needs the optional package @muse-code/sdk)
  muse-ledger --help | --version

Run "muse-ledger <command> --help" for command options.

Exit codes: 0 success, 1 policy violation or failed verification, 2 usage or input error.

Post-hoc bundles (verify) attest to a snapshot of the log and policy. They do not prove the
raw log was untampered before export. Live bundles (record) enforce the policy on approvals
as they arrive and chain events as they happen, but cannot see actions outside the SDK.
`;

/** Run the CLI. Returns the exit code; writes only through `io`. */
export async function run(argv: string[], io: Io): Promise<number> {
  const wantsJson = argv.includes("--json");
  try {
    const [cmd, ...rest] = argv;
    if (cmd === undefined) {
      io.err(HELP);
      return EXIT_USAGE;
    }
    if (cmd === "--help" || cmd === "-h" || cmd === "help") {
      io.out(HELP);
      return EXIT_OK;
    }
    if (cmd === "--version" || cmd === "-v") {
      io.out(version() + "\n");
      return EXIT_OK;
    }
    switch (cmd) {
      case "verify":
        return await verifyCommand(rest, io);
      case "check-bundle":
        return await checkBundleCommand(rest, io);
      case "keygen":
        return await keygenCommand(rest, io);
      case "record":
        return await recordCommand(rest, io);
      default:
        throw new UsageError(`unknown command "${cmd}"`);
    }
  } catch (e) {
    const isArgError = e instanceof TypeError && (e as NodeJS.ErrnoException).code?.startsWith("ERR_PARSE_ARGS");
    if (!(e instanceof UsageError) && !isArgError) throw e;
    const message = (e as Error).message;
    if (wantsJson) io.out(JSON.stringify({ ok: false, error: { message } }, null, 2) + "\n");
    else io.err(`muse-ledger: ${message}\nRun "muse-ledger --help" for usage.\n`);
    return EXIT_USAGE;
  }
}
