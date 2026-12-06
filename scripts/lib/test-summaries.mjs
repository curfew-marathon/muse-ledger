// Reads `node --test` output. Node prints TAP ("# tests 164") when stdout is not a terminal on Node 22 and the spec
// format ("ℹ tests 164") on Node 24 and later, so both are accepted.

/** The test suites `npm test` runs, in the order it runs them: one `node --test` summary each. */
export const SUITES = ["core", "cli", "web", "scripts"];

export function summaries(out) {
  return [...out.matchAll(/(?:ℹ|#) tests (\d+)\n(?:ℹ|#) suites \d+\n(?:ℹ|#) pass (\d+)\n(?:ℹ|#) fail (\d+)\n(?:ℹ|#) cancelled \d+\n(?:ℹ|#) skipped (\d+)/g)].map((m) => ({
    tests: +m[1],
    pass: +m[2],
    fail: +m[3],
    skipped: +m[4],
  }));
}

/** Map the summaries of one `npm test` run onto SUITES, or explain why that is not possible. */
export function bySuite(out) {
  const sums = summaries(out);
  if (sums.length !== SUITES.length) return { error: `expected ${SUITES.length} test summaries (${SUITES.join(", ")}), found ${sums.length}` };
  return Object.fromEntries(SUITES.map((name, i) => [name, sums[i]]));
}

export const passedLine = (out, name) => out.split("\n").some((l) => (/^\s*✔ /.test(l) || /^\s*ok \d+ - /.test(l)) && l.includes(name));
