// Pure helpers for scripts/smoke-registry.mjs, split out so they can be tested.
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The repository root, given the URL of a script in scripts/. Decodes the URL, so paths with spaces work. */
export function repoRootFromScriptUrl(scriptUrl) {
  return resolve(dirname(fileURLToPath(scriptUrl)), "..");
}

/** Does this npm spec point at a file or directory on disk (as opposed to the registry)? */
export const isLocalSpec = (spec) => /^(\.{1,2}[\\/]|[\\/]|[A-Za-z]:[\\/]|file:)|\.t(ar\.)?gz$/.test(spec);

/** Make local specs absolute against `cwd` so they still work when npm runs somewhere else. Registry specs are untouched. */
export function absolutizeSpec(spec, cwd) {
  if (!isLocalSpec(spec) || spec.startsWith("file:")) return spec;
  return isAbsolute(spec) ? spec : resolve(cwd, spec);
}

/** "muse-ledger@0.1.0" -> "muse-ledger", "@muse-ledger/core@0.1.0" -> "@muse-ledger/core", a tarball path -> undefined. */
export function specPackageName(spec) {
  if (isLocalSpec(spec)) return undefined;
  const at = spec.lastIndexOf("@");
  return at > 0 ? spec.slice(0, at) : spec;
}

/**
 * Every INSTALLED package name in an `npm ls --all --json` tree, nested and scoped ones included. A dependency that is
 * declared but not installed (an optional peer such as @muse-code/sdk) shows up as an empty `{}` node with no version,
 * and is not counted.
 */
export function packageNamesFromNpmLs(tree) {
  const names = new Set();
  const walk = (deps) => {
    for (const [name, node] of Object.entries(deps ?? {})) {
      if (typeof node?.version !== "string") continue;
      names.add(name);
      walk(node.dependencies);
    }
  };
  walk(tree?.dependencies);
  return names;
}
