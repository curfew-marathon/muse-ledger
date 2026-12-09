/**
 * Publish-time manifest rules. `npm publish` normalizes package.json before it uploads, and it drops a `bin` entry whose
 * path it considers invalid, with only a warning. A leading "./" is enough to trigger that (npm 11), so a CLI could be
 * published without its command even though `npm pack` and a tarball install both work. Keep bin paths in the form
 * `npm pkg fix` writes.
 */
export function binPaths(pkg) {
  if (typeof pkg.bin === "string") return [["(bin)", pkg.bin]];
  if (pkg.bin && typeof pkg.bin === "object") return Object.entries(pkg.bin);
  return [];
}

export function manifestProblems(name, pkg) {
  const problems = [];
  for (const [command, path] of binPaths(pkg)) {
    if (typeof path !== "string" || path === "") {
      problems.push(`${name}: bin "${command}" is not a path`);
    } else if (path.startsWith("./") || path.startsWith("/") || path.includes("\\")) {
      const fixed = path.replaceAll("\\", "/").replace(/^\.?\//, "");
      problems.push(`${name}: bin "${command}" is "${path}"; npm publish drops it, use "${fixed}"`);
    }
  }
  return problems;
}
