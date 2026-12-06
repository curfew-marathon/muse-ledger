/**
 * Conservative static analysis of shell command strings for policy checks.
 * This is a lint-grade parser, not a shell. Anything it cannot analyze is
 * reported as "opaque" so the policy engine can refuse it (default deny).
 */

export interface ParsedCommand {
  /** Normalized simple commands: tokens joined by single spaces, wrappers and env assignments removed. */
  readonly segments: readonly string[];
  /** True when substitution or a nested shell makes static analysis unreliable. */
  readonly opaque: boolean;
  readonly opaqueReason?: string;
}

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "fish", "ksh", "eval", "source", "."]);
const WRAPPERS = new Set(["{", "}", "!", "time", "command", "exec", "nohup", "builtin", "env"]);
const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;

function splitSegments(cmd: string): { parts: string[]; opaque: string | undefined } {
  const parts: string[] = [];
  let cur = "";
  let quote: "'" | '"' | undefined;
  let opaque: string | undefined;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i] as string;
    const n = cmd[i + 1];
    if (quote === "'") {
      if (c === "'") quote = undefined;
      cur += c;
      continue;
    }
    if (c === "\\" && n !== undefined) {
      cur += c + n;
      i++;
      continue;
    }
    if (c === "`" || (c === "$" && n === "(")) opaque ??= "command substitution";
    if (quote === '"') {
      if (c === '"') quote = undefined;
      cur += c;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      cur += c;
      continue;
    }
    if ((c === "<" || c === ">") && n === "(") opaque ??= "process substitution";
    // Redirections such as 2>&1 and &>file are not command separators.
    if (c === "&" && (cmd[i - 1] === ">" || cmd[i - 1] === "<" || n === ">")) {
      cur += c;
      continue;
    }
    if (c === ";" || c === "|" || c === "&" || c === "\n" || c === "(" || c === ")") {
      parts.push(cur);
      cur = "";
      continue;
    }
    cur += c;
  }
  parts.push(cur);
  return { parts, opaque };
}

function tokenize(segment: string): string[] {
  return segment
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/^['"]|['"]$/g, ""))
    .filter((t) => t.length > 0);
}

export function parseCommand(cmd: string): ParsedCommand {
  const { parts, opaque: opaqueSub } = splitSegments(cmd);
  let opaque = opaqueSub;
  const segments: string[] = [];
  for (const part of parts) {
    let tokens = tokenize(part);
    while (tokens.length > 0 && (ENV_ASSIGN.test(tokens[0] as string) || WRAPPERS.has(tokens[0] as string))) tokens = tokens.slice(1);
    if (tokens.length === 0) continue;
    const first = (tokens[0] as string).replace(/^.*\//, "") || (tokens[0] as string);
    tokens[0] = first;
    if (SHELLS.has(first) && tokens.slice(1).some((t) => t === "-c" || t.startsWith("-c") || first === "eval")) {
      opaque ??= `nested shell (${first})`;
    }
    segments.push(tokens.join(" "));
  }
  return opaque === undefined ? { segments, opaque: false } : { segments, opaque: true, opaqueReason: opaque };
}

/**
 * Pattern semantics:
 *   no "*"  : token-wise prefix match ("npm test" matches "npm test --silent" but not "npm testing")
 *   with "*": anchored glob where "*" matches any characters
 */
export function commandMatches(pattern: string, segment: string): boolean {
  const pat = pattern.trim().replace(/\s+/g, " ");
  if (pat.includes("*")) {
    const src = pat.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*");
    return new RegExp("^" + src + "$", "s").test(segment);
  }
  const p = pat.split(" ");
  const s = segment.split(" ");
  return p.length <= s.length && p.every((t, i) => t === s[i]);
}

export function firstCommandMatch(patterns: readonly string[], segment: string): string | undefined {
  return patterns.find((p) => commandMatches(p, segment));
}
