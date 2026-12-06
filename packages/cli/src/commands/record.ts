import { parseArgs } from "node:util";
import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import {
  ASSURANCE,
  createLiveRecorder,
  nodeCryptoProvider,
  type HumanApprovalContext,
  type KeyPair,
  type LiveResult,
  type LiveRecorder,
  type MspSessionLike,
  type MspTurnLike,
} from "@muse-ledger/core/node";
import { EXIT_FAIL, EXIT_OK, EXIT_USAGE, UsageError, loadKeyFile, loadPolicy, plural, short, version, type Io } from "../shared.js";

export const RECORD_HELP = `Usage: muse-ledger record --policy <policy.json> --out <bundle.json> [options]

Record a live Muse Code session through @muse-code/sdk, enforce the policy on every
approval request as it arrives, and seal a signed "live" proof bundle.

Requires the optional package @muse-code/sdk ("npm install @muse-code/sdk").
verify and check-bundle never need it.

Options:
  --policy <file>       Policy file (required)
  --out <file>          Where to write the signed live bundle (required)
  --key <file>          Private key file from "muse-ledger keygen" (default: ephemeral key, said so in the output)
  --prompt <text>       The task for the session (default: read from stdin when piped)
  --approve-in-scope    You are the approver: in-scope actions that need approval are granted without asking.
                        Without it, an interactive terminal is asked each time, and a non-interactive
                        run denies them (fail closed). Out-of-scope actions are always denied.
  --json                Machine-readable output
  -h, --help            Show this help

What is enforced live: approval requests are checked against the policy before a decision is
returned, and each decision is hash-chained before the host acts on it. What is not: anything
the host does without asking, and effects outside the SDK boundary. Those are recorded when
visible and judged when the bundle is sealed.

Exit codes: 0 no unblocked violations, 1 violations (for example a call the host ran without asking), 2 usage or input error
`;

interface SdkClient {
  startSession(options?: object): Promise<MspSessionLike & { sessionId?: string; sendUserTurn(o: object): Promise<MspTurnLike> }>;
  close(): Promise<void>;
}
interface SdkModule {
  MuseClient: { spawn(options: object): Promise<SdkClient> };
}

const SDK = "@muse-code/sdk";

export const SDK_MISSING_MESSAGE = `live recording needs the optional package ${SDK}, which is not installed.
  Install it next to muse-ledger:   npm install ${SDK}
  (verify and check-bundle work without it.)`;

async function loadSdk(): Promise<SdkModule> {
  try {
    // A variable specifier keeps this a runtime-only import: nothing loads the SDK unless record runs.
    const mod = (await import(SDK)) as Partial<SdkModule>;
    if (!mod.MuseClient || typeof mod.MuseClient.spawn !== "function") {
      throw new UsageError(`${SDK} was found but does not export MuseClient.spawn; install a compatible version (>=1.4.25)`);
    }
    return mod as SdkModule;
  } catch (e) {
    if (e instanceof UsageError) throw e;
    const err = e as NodeJS.ErrnoException;
    if (err.code === "ERR_MODULE_NOT_FOUND" && err.message.includes(`'${SDK}'`)) throw new UsageError(SDK_MISSING_MESSAGE);
    throw new UsageError(`${SDK} is installed but failed to load: ${err.message}`);
  }
}

function describe(ctx: HumanApprovalContext): string {
  const s = ctx.subject;
  const what = s.command ?? s.path ?? s.host ?? ctx.rawArgs.slice(0, 120);
  return `${ctx.toolName} (${s.kind}${s.access ? `, ${s.access}` : ""}): ${what}`;
}

/** Ask on the terminal, one question at a time. */
function terminalApprover(): (ctx: HumanApprovalContext) => Promise<boolean> {
  let chain: Promise<unknown> = Promise.resolve();
  return (ctx) => {
    const run = chain.then(async () => {
      const rl = createInterface({ input: process.stdin, output: process.stderr });
      try {
        const answer = await rl.question(`muse-ledger: allow ${describe(ctx)}? [y/N] `);
        return /^y(es)?$/i.test(answer.trim());
      } finally {
        rl.close();
      }
    });
    chain = run.catch(() => undefined);
    return run;
  };
}

export async function recordCommand(args: string[], io: Io): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    strict: true,
    options: {
      policy: { type: "string" },
      out: { type: "string" },
      key: { type: "string" },
      prompt: { type: "string" },
      "approve-in-scope": { type: "boolean" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    io.out(RECORD_HELP);
    return EXIT_OK;
  }
  if (positionals.length > 0) throw new UsageError("record takes no positional arguments");
  if (values.policy === undefined) throw new UsageError("--policy <file> is required");
  if (values.out === undefined) throw new UsageError("--out <file> is required");
  const policy = loadPolicy(values.policy);
  const keyPair: KeyPair | undefined = values.key !== undefined ? await loadKeyFile(values.key, io) : undefined;

  let prompt = values.prompt;
  if (prompt === undefined && !process.stdin.isTTY) prompt = readFileSync(0, "utf8");
  if (prompt === undefined || prompt.trim() === "") throw new UsageError("a prompt is required: pass --prompt <text> or pipe it on stdin");

  const sdk = await loadSdk();

  const approver = values["approve-in-scope"]
    ? async () => true
    : process.stdin.isTTY
      ? terminalApprover()
      : undefined; // no human reachable: fail closed

  const client = await sdk.MuseClient.spawn({ args: ["serve"], clientInfo: { name: "muse_ledger", version: version() } });
  let recorder: LiveRecorder | undefined;
  let sessionId = "unknown";
  let sessionError: string | undefined;
  let result: LiveResult | undefined;
  try {
    // promptUnmatched asks about everything not covered by a host allow rule, which maximizes what the hook can see.
    const session = await client.startSession({ workspaceRoot: io.cwd, approvalMode: "promptUnmatched" });
    sessionId = session.sessionId ?? "unknown";
    recorder = createLiveRecorder({
      policy,
      cryptoProvider: nodeCryptoProvider,
      ...(keyPair ? { keyPair } : {}),
      ...(approver ? { onHumanApproval: approver } : {}),
      sessionId,
      cwd: io.cwd,
    });
    recorder.attach(session);
    const turn = await session.sendUserTurn({ input: [{ type: "text", text: prompt }] });
    await recorder.recordTurn(turn);
    await turn.completed;
  } catch (e) {
    sessionError = e instanceof Error ? e.message : String(e);
  } finally {
    try {
      await client.close();
    } catch {
      /* closing a dead client must not hide the original error */
    }
  }
  if (!recorder) throw new UsageError(`could not start a live session: ${sessionError ?? "unknown error"}`);
  result = await recorder.finalize(sessionError ? "error" : "completed");

  try {
    writeFileSync(values.out, JSON.stringify(result.bundle, null, 2) + "\n");
  } catch (e) {
    throw new UsageError(`cannot write bundle "${values.out}": ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`);
  }

  const { evaluation, summary, bundle } = result;
  const ok = sessionError === undefined && evaluation.passed;
  const code = sessionError !== undefined ? EXIT_USAGE : evaluation.passed ? EXIT_OK : EXIT_FAIL;
  const assurance = ASSURANCE.live;

  if (values.json) {
    io.out(
      JSON.stringify(
        {
          command: "record",
          ok,
          mode: "live",
          session: { id: sessionId, ...(sessionError ? { error: sessionError } : {}) },
          summary,
          result: evaluation,
          bundle: { path: values.out, publicKey: bundle.publicKey, keySource: summary.keySource, rootHash: bundle.rootHash },
          assurance,
        },
        null,
        2,
      ) + "\n",
    );
    return code;
  }

  const L: string[] = [];
  L.push(`muse-ledger record`);
  L.push(`  session: ${sessionId}`);
  L.push(`  policy:  ${values.policy}`);
  L.push(`  entries: ${summary.entries}`);
  L.push(
    `  approvals decided live: ${summary.approvalsMediated} (allowed by policy ${summary.allowedByPolicy}, approved by human ${summary.approvedByHuman}, denied by policy ${summary.deniedByPolicy}, denied by human ${summary.deniedByHuman})`,
  );
  L.push(`  blocked calls: ${evaluation.summary.blockedCalls}   checked calls: ${evaluation.summary.checkedCalls}`);
  if (summary.unmediatedCalls > 0) {
    L.push(`  calls the host ran without asking: ${summary.unmediatedCalls} (recorded, but not enforceable live)`);
  }
  if (summary.inferredRejections > 0) L.push(`  rejections inferred at seal time: ${summary.inferredRejections}`);
  for (const w of summary.warnings) L.push(`  warning: ${w}`);
  if (sessionError) L.push(`  SESSION ERROR: ${sessionError} (a partial bundle was still sealed)`);
  L.push("");
  const s = evaluation.summary;
  L.push(
    evaluation.passed
      ? `Result: PASS (0 unblocked violations)`
      : `Result: FAIL (${plural(evaluation.violations.length, "violation")}: critical ${s.critical}, high ${s.high}, medium ${s.medium}, low ${s.low})`,
  );
  for (const v of evaluation.violations) {
    L.push("");
    L.push(`  [${v.severity}] ${v.ruleId}`);
    L.push(`    entry ${v.entryIndex} (${v.eventType})${v.toolName ? `, tool ${v.toolName}` : ""}`);
    L.push(`    ${v.message}`);
  }
  L.push("");
  L.push(`Wrote signed live bundle: ${values.out}`);
  L.push(`  signer public key: ${short(bundle.publicKey)}`);
  if (summary.keySource === "ephemeral") {
    L.push(`  NOTE: an EPHEMERAL key was generated and discarded. Use --key <file> from "muse-ledger keygen" for a stable signer.`);
  }
  L.push("");
  L.push(`Assurance (live): ${assurance}`);
  io.out(L.join("\n") + "\n");
  return code;
}
