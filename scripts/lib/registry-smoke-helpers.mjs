// Pure helpers for scripts/smoke-registry.mjs, split out so they can be tested.
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The repository root, given the URL of a script in scripts/. Decodes the URL, so paths with spaces work. */
export function repoRootFromScriptUrl(scriptUrl) {
  return resolve(dirname(fileURLToPath(scriptUrl)), "..");
}

/** An https://... or http://... tarball URL. npm fetches it directly; it is not a file on disk and not a registry name. */
export const isUrlSpec = (spec) => /^https?:\/\//.test(spec);

/** Does this npm spec point at a file or directory on disk (as opposed to the registry)? */
export const isLocalSpec = (spec) => !isUrlSpec(spec) && /^(\.{1,2}[\\/]|[\\/]|[A-Za-z]:[\\/]|file:)|\.t(ar\.)?gz$/.test(spec);

/** Make local specs absolute against `cwd` so they still work when npm runs somewhere else. Registry specs are untouched. */
export function absolutizeSpec(spec, cwd) {
  if (!isLocalSpec(spec) || spec.startsWith("file:")) return spec;
  return isAbsolute(spec) ? spec : resolve(cwd, spec);
}

/** "muse-ledger@0.1.0" -> "muse-ledger", "@muse-ledger/core@0.1.0" -> "@muse-ledger/core", a tarball path -> undefined. */
export function specPackageName(spec) {
  if (isLocalSpec(spec) || isUrlSpec(spec)) return undefined;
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

/**
 * The registry lookups to make AFTER installing: one per registry spec, by the exact installed version, so a range such
 * as "^0.1.0" is resolved to the release npm really picked and `npm view` returns a single manifest. Local and URL specs
 * are skipped per spec, so mixing them with registry specs still checks every registry package.
 */
export function registryTargets(specs, installedVersionOf) {
  return specs.flatMap((spec) => {
    const name = specPackageName(spec);
    if (name === undefined) return [];
    const version = installedVersionOf(name);
    return version === undefined ? [] : [{ spec, name, version, exact: `${name}@${version}` }];
  });
}

/** Findings for one registry manifest (the object `npm view <name>@<version> --json` prints). Pure, so it can be tested. */
export function manifestFindings(name, manifest) {
  const m = Array.isArray(manifest) ? manifest[manifest.length - 1] : manifest;
  const out = [];
  const add = (label, ok, detail = "") => out.push({ label, ok, detail });
  add(`${name}: tarball is served from registry.npmjs.org`, (() => { try { return new URL(m.dist.tarball).hostname === "registry.npmjs.org"; } catch { return false; } })(), m?.dist?.tarball);
  add(`${name}: no file: or wildcard dependencies`, !Object.values(m?.dependencies ?? {}).some((r) => /^file:|^\*$|^latest$/.test(r)));
  if (name === "muse-ledger") {
    add("muse-ledger manifest: bin, engines and a real dependency range", m?.bin?.["muse-ledger"] !== undefined && m?.engines?.node === ">=22" && /^\^\d+\.\d+\.\d+$/.test(m?.dependencies?.["@muse-ledger/core"] ?? ""), JSON.stringify({ bin: m?.bin, engines: m?.engines, dependencies: m?.dependencies }));
  } else if (name === "@muse-ledger/core") {
    add("@muse-ledger/core manifest: no runtime dependencies and both entry points", Object.keys(m?.dependencies ?? {}).length === 0 && m?.exports?.["."] !== undefined && m?.exports?.["./node"] !== undefined, JSON.stringify({ dependencies: m?.dependencies, exports: Object.keys(m?.exports ?? {}) }));
  }
  return out;
}
