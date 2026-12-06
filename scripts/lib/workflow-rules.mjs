// Text-level rules for .github/workflows/*.yml. The repo has no YAML parser and needs none: workflows are small and
// regular, so these rules read job blocks by indentation. Used by scripts/check-docs.mjs and tested in
// scripts/workflow-rules.test.mjs.

/** The body of a top-level job (`  name:` under `jobs:`), or undefined. */
export function jobBlock(text, job) {
  const jobs = text.match(/^jobs:\n([\s\S]*)$/m)?.[1];
  if (jobs === undefined) return undefined;
  const lines = jobs.split("\n");
  const start = lines.findIndex((l) => l === `  ${job}:`);
  if (start < 0) return undefined;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^  \S/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines.slice(start + 1, end).join("\n");
}

/** Everything before `jobs:`: the workflow-level settings. */
export function topLevel(text) {
  return text.split(/^jobs:\n/m)[0];
}

const hasPerm = (block, perm) => new RegExp(`^\\s+${perm}: write$`, "m").test(block ?? "");
export const cancelInProgress = (text) => text.match(/cancel-in-progress:\s*(\S+)/)?.[1];

/** Rules every workflow must satisfy. */
export function genericProblems(file, text) {
  const out = [];
  if (!/^permissions:\n\s+contents: read\n/m.test(text)) out.push(`${file} must declare top-level least-privilege permissions (contents: read)`);
  if (!/^concurrency:\n/m.test(text)) out.push(`${file} must declare a concurrency group`);
  if (/pull_request_target/.test(text)) out.push(`${file} uses pull_request_target`);
  if (/permissions:\s*write-all|contents: write/.test(text)) out.push(`${file} grants broad write permissions`);
  for (const m of text.matchAll(/uses:\s*([^\s#]+)/g)) {
    if (!/@v\d+\.\d+\.\d+$|@[0-9a-f]{40}$/.test(m[1])) out.push(`${file} uses ${m[1]}, which is not pinned to a full version tag or commit SHA`);
  }
  if (/actions\/checkout@/.test(text) && !/persist-credentials: false/.test(text)) out.push(`${file} checks out without persist-credentials: false`);
  return out;
}

/** Rules for the Pages deployment, checked per job so permissions cannot sit on the wrong one. */
export function pagesProblems(file, text) {
  const out = [];
  if (cancelInProgress(text) !== "false") out.push(`${file} must NOT cancel an in-flight deployment (cancel-in-progress: false)`);
  const build = jobBlock(text, "build");
  const deploy = jobBlock(text, "deploy");
  if (build === undefined || deploy === undefined) return [...out, `${file} must have a build job and a deploy job`];
  if (!/^\s{4}permissions:\n/m.test(deploy) || !hasPerm(deploy, "pages") || !hasPerm(deploy, "id-token")) {
    out.push(`${file}: the deploy job must declare its own permissions with pages: write and id-token: write`);
  }
  for (const perm of ["pages", "id-token"]) {
    if (hasPerm(build, perm)) out.push(`${file}: the build job must not have ${perm}: write (only the deploy job publishes)`);
    if (hasPerm(topLevel(text), perm)) out.push(`${file}: ${perm}: write must not be granted at the workflow level`);
  }
  if (!/^\s+needs: build$/m.test(deploy)) out.push(`${file}: the deploy job must depend on the build job (needs: build)`);
  if (/actions\/checkout@/.test(deploy)) out.push(`${file}: the deploy job must not check out code`);
  return out;
}

/** No other workflow may be able to publish to Pages or mint an OIDC token. */
export function publishingProblems(file, text) {
  return /pages: write|id-token: write/.test(text) ? [`${file} grants pages or id-token write, which only pages.yml may`] : [];
}
