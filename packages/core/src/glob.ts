/**
 * Zero-dependency path normalization and glob matching for policy path rules.
 *
 * Glob dialect (workspace-relative, "/" separated):
 *   *      any run of characters except "/" (also matches dotfiles, unlike shells)
 *   **     any run of characters including "/"; "**" + "/" matches zero or more directories
 *   ?      one character except "/"
 *   [abc]  character class (a leading "!" or "^" negates)
 *   {a,b}  alternation (nested allowed, at most 256 expansions)
 */

export interface NormalizedPath {
  /** Workspace-relative, "/" separated, no "." or ".." segments. "." means the workspace root. */
  readonly path: string;
  /** True when the input resolves outside the workspace (leading "..", "~", NUL, or an absolute path outside cwd). */
  readonly escapes: boolean;
}

export function normalizePath(raw: string, cwd?: string): NormalizedPath {
  if (raw.includes("\0")) return { path: raw, escapes: true };
  let p = raw.replace(/\\/g, "/");
  if (p === "~" || p.startsWith("~/")) return { path: p, escapes: true };
  const isAbs = p.startsWith("/") || /^[A-Za-z]:\//.test(p);
  if (isAbs) {
    if (cwd === undefined) return { path: p, escapes: true };
    const root = collapse(cwd.replace(/\\/g, "/"));
    const abs = collapse(p);
    if (abs.escapes || root.escapes) return { path: p, escapes: true };
    const r = root.path.replace(/\/+$/, "");
    if (abs.path === r) return { path: ".", escapes: false };
    if (abs.path.startsWith(r + "/")) p = abs.path.slice(r.length + 1);
    else return { path: abs.path, escapes: true };
  }
  return collapse(p, true);
}

function collapse(p: string, relative = false): NormalizedPath {
  const lead = !relative && p.startsWith("/") ? "/" : "";
  const drive = !relative ? /^[A-Za-z]:\//.exec(p)?.[0] ?? "" : "";
  const body = drive ? p.slice(drive.length) : p;
  const stack: string[] = [];
  let escapes = false;
  for (const seg of body.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (stack.length === 0) escapes = true;
      else stack.pop();
    } else stack.push(seg);
  }
  const joined = stack.join("/");
  return { path: relative ? joined || "." : lead + drive + joined, escapes };
}

function expandBraces(pattern: string, budget = { n: 256 }): string[] {
  const open = pattern.indexOf("{");
  if (open === -1) return [pattern];
  let depth = 0;
  let close = -1;
  const commas: number[] = [];
  for (let i = open; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) {
        close = i;
        break;
      }
    } else if (c === "," && depth === 1) commas.push(i);
  }
  if (close === -1) return [pattern];
  const head = pattern.slice(0, open);
  const tail = pattern.slice(close + 1);
  const bounds = [open, ...commas, close];
  const out: string[] = [];
  for (let i = 0; i < bounds.length - 1; i++) {
    const alt = pattern.slice((bounds[i] as number) + 1, bounds[i + 1] as number);
    for (const e of expandBraces(head + alt + tail, budget)) {
      if (--budget.n < 0) throw new RangeError("glob has too many brace expansions");
      out.push(e);
    }
  }
  return out;
}

const SPECIAL = /[.+^$()|\\{}]/;

function toRegexSource(glob: string): string {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] as string;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        const atStart = i === 0 || glob[i - 1] === "/";
        if (atStart && glob[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else if (c === "[") {
      const end = glob.indexOf("]", i + 2);
      if (end === -1) re += "\\[";
      else {
        let cls = glob.slice(i + 1, end);
        if (cls.startsWith("!")) cls = "^" + cls.slice(1);
        re += "[" + cls.replace(/\\/g, "\\\\") + "]";
        i = end;
      }
    } else re += SPECIAL.test(c) ? "\\" + c : c;
  }
  return re;
}

const cache = new Map<string, RegExp>();

export function globToRegExp(pattern: string, ignoreCase = false): RegExp {
  const key = (ignoreCase ? "i:" : "s:") + pattern;
  const hit = cache.get(key);
  if (hit) return hit;
  const p = pattern.replace(/\\/g, "/").replace(/^(\.\/)+/, "");
  const src = expandBraces(p).map(toRegexSource).join("|");
  const re = new RegExp("^(?:" + src + ")$", ignoreCase ? "is" : "s");
  cache.set(key, re);
  return re;
}

export function matchGlob(pattern: string, path: string, ignoreCase = false): boolean {
  return globToRegExp(pattern, ignoreCase).test(path);
}

export function matchesAny(patterns: readonly string[], path: string, ignoreCase = false): string | undefined {
  return patterns.find((p) => matchGlob(p, path, ignoreCase));
}
