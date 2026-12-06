import { parseArgs } from "node:util";
import { analyzeBundle, nodeCryptoProvider, reportToJson } from "@muse-ledger/core/node";
import { EXIT_FAIL, EXIT_OK, UsageError, parseJson, plural, readText, short, type Io } from "../shared.js";

export const CHECK_HELP = `Usage: muse-ledger check-bundle <bundle.json> [--json]

Offline verification of a proof bundle: schema, SHA-256 hash chain, root hash,
Ed25519 signature, and a fresh evaluation of the embedded policy.
Nothing is read from the network.

Exit codes: 0 chain, signature and policy all pass; 1 tampered, bad signature,
structurally invalid bundle, missing policy or policy violations; 2 usage or parse error
`;

export async function checkBundleCommand(args: string[], io: Io): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    strict: true,
    options: { json: { type: "boolean" }, help: { type: "boolean", short: "h" } },
  });
  if (values.help) {
    io.out(CHECK_HELP);
    return EXIT_OK;
  }
  if (positionals.length !== 1) throw new UsageError("check-bundle takes exactly one <bundle.json> argument");
  const path = positionals[0] as string;
  const raw = parseJson(readText(path, "bundle"), "bundle", path);

  const analysis = await analyzeBundle(raw, nodeCryptoProvider);
  const { verification: v, policyStatus, policyDetail, result, ok, report } = analysis;
  const publicKey = report.signature.publicKey;

  if (values.json) {
    io.out(reportToJson(report));
    return ok ? EXIT_OK : EXIT_FAIL;
  }

  const L: string[] = [];
  L.push(`muse-ledger check-bundle`);
  L.push(`  bundle:    ${path}`);
  if (!v.structure.ok) {
    L.push(`  structure: INVALID`);
    for (const e of v.structure.errors) L.push(`    - ${e}`);
  } else {
    L.push(`  mode:      ${v.mode}`);
    L.push(`  entries:   ${v.chain?.entryCount ?? 0}`);
    if (v.chain?.ok) L.push(`  chain:     OK (root ${short(v.chain.rootHash)})`);
    else L.push(`  chain:     FAILED at entry ${v.chain?.failure?.index} (${v.chain?.failure?.reason}): ${v.chain?.failure?.detail}`);
    if (v.chain?.ok) L.push(`  root hash: ${v.rootHashMatches ? "matches the signed root" : "DOES NOT MATCH the signed root (entries added, removed or replaced)"}`);
    L.push(`  signature: ${v.signatureValid ? "VALID" : "INVALID"} (signer ${typeof publicKey === "string" ? short(publicKey) : "unknown"})`);
    if (policyStatus === "pass") L.push(`  policy:    PASS (0 violations, ${plural(result?.summary.checkedCalls ?? 0, "call")} checked)`);
    else if (policyStatus === "fail" && result) {
      const s = result.summary;
      L.push(`  policy:    FAIL (${plural(result.violations.length, "violation")}: critical ${s.critical}, high ${s.high}, medium ${s.medium}, low ${s.low})`);
    } else if (policyStatus === "not-evaluated") L.push(`  policy:    NOT EVALUATED (the chain did not verify)`);
    else L.push(`  policy:    ${policyStatus.toUpperCase()} (${policyDetail})`);
    for (const x of result?.violations ?? []) {
      L.push("");
      L.push(`  [${x.severity}] ${x.ruleId}`);
      L.push(`    entry ${x.entryIndex} (${x.eventType})${x.toolName ? `, tool ${x.toolName}` : ""}`);
      L.push(`    ${x.message}`);
    }
  }
  L.push("");
  L.push(`Result: ${ok ? "PASS" : "FAIL"}`);
  L.push(`Assurance: ${v.assurance}`);
  if (v.signatureValid) {
    L.push(`Note: a valid signature shows the holder of that key vouches for this content. It does not say who the holder is; compare the signer key with one you trust.`);
  }
  io.out(L.join("\n") + "\n");
  return ok ? EXIT_OK : EXIT_FAIL;
}
