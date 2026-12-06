import { parseArgs } from "node:util";
import { writeFileSync } from "node:fs";
import { analyzeLog, createBundle, nodeCryptoProvider, reportToJson, type KeyPair, type Policy } from "@muse-ledger/core/node";
import { EXIT_FAIL, EXIT_OK, UsageError, loadKeyFile, loadLog, loadPolicy, plural, readText, short, type Io } from "../shared.js";

export const VERIFY_HELP = `Usage: muse-ledger verify <log-file> --policy <policy.json> [options]

Evaluate a session log against a least-privilege policy.
The log may be a Muse Code on-disk log (JSONL or JSON array) or canonical ledger JSON.

Options:
  --policy <file>   Policy file (required; there is no implicit permissive policy)
  --out <file>      Write a signed post-hoc proof bundle
  --key <file>      Private key file from "muse-ledger keygen" (needs --out).
                    Without it, an ephemeral key is generated and said so.
  --json            Machine-readable output
  -h, --help        Show this help

Exit codes: 0 policy passed, 1 violations or a broken hash chain, 2 usage or input error
`;

const MAX_LISTED_WARNINGS = 10;

export async function verifyCommand(args: string[], io: Io): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    strict: true,
    options: {
      policy: { type: "string" },
      out: { type: "string" },
      key: { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    io.out(VERIFY_HELP);
    return EXIT_OK;
  }
  if (positionals.length !== 1) throw new UsageError("verify takes exactly one <log-file> argument");
  const logPath = positionals[0] as string;
  if (values.policy === undefined) {
    throw new UsageError("--policy <file> is required. verify never falls back to an empty or permissive policy.");
  }
  if (values.key !== undefined && values.out === undefined) throw new UsageError("--key only applies together with --out");

  const policyPath = values.policy;
  const policy: Policy = loadPolicy(policyPath);

  const loaded = loadLog(readText(logPath, "log file"), logPath);
  const analysis = await analyzeLog(loaded, policy, { log: logPath, policy: policyPath }, nodeCryptoProvider);
  const { entries, chain, result, passed, report } = analysis;

  let bundleInfo: { path: string; keySource: "file" | "ephemeral"; publicKey: string } | undefined;
  let bundleSkipped: string | undefined;
  if (values.out !== undefined) {
    if (!chain.ok) bundleSkipped = "not written: the input hash chain is broken";
    else {
      let keyPair: KeyPair;
      let keySource: "file" | "ephemeral";
      if (values.key !== undefined) {
        keyPair = await loadKeyFile(values.key, io);
        keySource = "file";
      } else {
        keyPair = await nodeCryptoProvider.generateKeyPair();
        keySource = "ephemeral";
      }
      const bundle = await createBundle({ mode: "post-hoc", entries, policy, keyPair }, nodeCryptoProvider);
      try {
        writeFileSync(values.out, JSON.stringify(bundle, null, 2) + "\n");
      } catch (e) {
        throw new UsageError(`cannot write bundle "${values.out}": ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`);
      }
      bundleInfo = { path: values.out, keySource, publicKey: keyPair.publicKey };
    }
  }

  const assurance = report.assurance;

  if (values.json) {
    const extra = { ...(bundleInfo ? { bundle: bundleInfo } : {}), ...(bundleSkipped ? { bundleSkipped } : {}) };
    io.out(Object.keys(extra).length === 0 ? reportToJson(report) : JSON.stringify({ ...report, ...extra }, null, 2) + "\n");
    return passed ? EXIT_OK : EXIT_FAIL;
  }

  const L: string[] = [];
  L.push(`muse-ledger verify`);
  L.push(`  log:     ${logPath} (${loaded.format})`);
  L.push(`  policy:  ${policyPath}`);
  L.push(`  entries: ${entries.length}`);
  if (!chain.ok && chain.failure) {
    L.push(`  chain:   FAILED at entry ${chain.failure.index} (${chain.failure.reason}): ${chain.failure.detail}`);
    L.push(`  policy was not evaluated because the input chain is not trustworthy.`);
  } else if (result) {
    L.push(`  checked calls: ${result.summary.checkedCalls}   blocked calls: ${result.summary.blockedCalls}`);
    if (loaded.warnings.length) {
      L.push(`  adapter warnings: ${loaded.warnings.length}`);
      for (const w of loaded.warnings.slice(0, MAX_LISTED_WARNINGS)) L.push(`    - ${w.code}: ${w.message}`);
      if (loaded.warnings.length > MAX_LISTED_WARNINGS) L.push(`    ... and ${loaded.warnings.length - MAX_LISTED_WARNINGS} more (use --json to see all)`);
    }
    const s = result.summary;
    L.push("");
    L.push(
      result.passed
        ? `Result: PASS (0 violations)`
        : `Result: FAIL (${plural(result.violations.length, "violation")}: critical ${s.critical}, high ${s.high}, medium ${s.medium}, low ${s.low})`,
    );
    for (const v of result.violations) {
      L.push("");
      L.push(`  [${v.severity}] ${v.ruleId}`);
      L.push(`    entry ${v.entryIndex} (${v.eventType})${v.toolName ? `, tool ${v.toolName}` : ""}`);
      L.push(`    ${v.message}`);
    }
  }
  if (bundleInfo) {
    L.push("");
    L.push(`Wrote signed post-hoc bundle: ${bundleInfo.path}`);
    L.push(`  signer public key: ${short(bundleInfo.publicKey)}`);
    if (bundleInfo.keySource === "ephemeral") {
      L.push(`  NOTE: an EPHEMERAL key was generated and discarded. The signature proves the bundle is unchanged since signing,`);
      L.push(`  but the key is not tied to any identity. Use --key <file> from "muse-ledger keygen" for a stable signer.`);
    }
  } else if (bundleSkipped) {
    L.push("");
    L.push(`Bundle ${bundleSkipped}.`);
  }
  L.push("");
  L.push(`Assurance (post-hoc): ${assurance}`);
  io.out(L.join("\n") + "\n");
  return passed ? EXIT_OK : EXIT_FAIL;
}
