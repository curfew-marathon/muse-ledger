// Rules for .github/dependabot.yml. The repo has no YAML dependency, so this reads the small block-style subset the file
// uses (maps, lists, scalars, comments) into an object and checks the object. Reading structure, not text, means a
// comment, a reordered key or an `exclude-patterns` entry cannot fool the checks. Tested in scripts/dependabot-rules.test.mjs.

const scalar = (v) => {
  const s = v.trim();
  return /^"(.*)"$/.test(s) || /^'(.*)'$/.test(s) ? s.slice(1, -1) : s;
};

/** Parse block-style YAML made of maps, lists and scalars. Comments and blank lines are ignored. */
export function parseYamlSubset(text) {
  const lines = text
    .split("\n")
    .map((raw) => ({ indent: raw.length - raw.trimStart().length, text: raw.trim() }))
    .filter((l) => l.text !== "" && !l.text.startsWith("#"));
  let i = 0;

  const block = (indent) => (lines[i].text.startsWith("- ") ? list(indent) : map(indent));

  function map(indent) {
    const out = {};
    while (i < lines.length && lines[i].indent === indent && !lines[i].text.startsWith("- ")) {
      const m = /^([^:]+):(?:\s+(.*))?$/.exec(lines[i].text);
      if (!m) throw new Error(`cannot read "${lines[i].text}"`);
      const [, key, value] = m;
      i++;
      if (value === undefined || value === "") out[key] = i < lines.length && lines[i].indent > indent ? block(lines[i].indent) : null;
      else out[key] = scalar(value);
    }
    return out;
  }

  function list(indent) {
    const out = [];
    while (i < lines.length && lines[i].indent === indent && lines[i].text.startsWith("- ")) {
      const rest = lines[i].text.slice(2);
      if (/^[^:"']+:(\s|$)/.test(rest)) {
        // "- key: value" opens a map whose later keys sit two columns in.
        lines[i] = { indent: indent + 2, text: rest };
        out.push(map(indent + 2));
      } else {
        out.push(scalar(rest));
        i++;
      }
    }
    return out;
  }

  if (lines.length === 0) return {};
  return block(lines[0].indent);
}

const asList = (v) => (Array.isArray(v) ? v : []);
const REACT = ["react", "react-dom", "@types/react", "@types/react-dom"];

/** Does an `update-types` filter still let major updates through? (No filter means every type.) */
const includesMajor = (group) => group["update-types"] === undefined || group["update-types"] === null || asList(group["update-types"]).includes("major");

function stackGroupProblems(name, group, required, why) {
  if (!group) return [`the npm "${name}" group is missing: ${why}`];
  const out = [];
  const patterns = asList(group.patterns);
  const excluded = asList(group["exclude-patterns"]);
  for (const pkg of required) {
    if (!patterns.includes(pkg)) out.push(`the npm "${name}" group must list ${pkg} under patterns: ${why}`);
    if (excluded.includes(pkg)) out.push(`the npm "${name}" group excludes ${pkg} (exclude-patterns always wins): ${why}`);
  }
  if (!includesMajor(group)) out.push(`the npm "${name}" group filters out major updates with update-types, but major versions are exactly what must move together`);
  return out;
}

export function dependabotProblems(text) {
  let doc;
  try {
    doc = parseYamlSubset(text);
  } catch (e) {
    return [`dependabot.yml could not be read: ${e.message}`];
  }
  const updates = asList(doc.updates);
  const npm = updates.find((u) => u["package-ecosystem"] === "npm");
  if (!npm) return ["there is no npm entry in dependabot.yml"];
  const out = [];
  const groups = npm.groups ?? {};

  out.push(...stackGroupProblems("react", groups.react, REACT, "react and react-dom arrive as separate, individually broken PRs"));
  out.push(...stackGroupProblems("vite", groups.vite, ["vite", "@vitejs/*"], "@vitejs/plugin-react needs the vite it was built for"));

  const order = Object.keys(groups);
  const catchAll = order.indexOf("dev-dependencies");
  for (const g of ["react", "vite"]) {
    if (order.indexOf(g) >= 0 && catchAll >= 0 && order.indexOf(g) > catchAll) out.push(`the "${g}" group must be defined before "dev-dependencies" (a package joins the first group that matches)`);
  }

  const security = groups.security;
  if (!security || security["applies-to"] !== "security-updates") out.push('the npm entry needs a "security" group with applies-to: security-updates');
  else {
    if (!asList(security.patterns).includes("*")) out.push('the "security" group must match every package (patterns: "*"), or some security fixes stay as separate PRs');
    if (asList(security["exclude-patterns"]).length > 0) out.push('the "security" group must not exclude packages');
  }

  // Policy: every dependency stays on the latest major and minor. Nothing may be held back with an ignore rule.
  for (const rule of asList(npm.ignore)) {
    const types = asList(rule["update-types"]);
    const holdsBack = types.length === 0 || types.some((t) => /semver-(major|minor)$/.test(t));
    if (holdsBack) out.push(`the ignore rule for ${rule["dependency-name"] ?? "?"} holds back major or minor updates, but every dependency must stay on the latest major and minor`);
  }

  if (!updates.some((u) => u["package-ecosystem"] === "github-actions")) out.push("there is no github-actions entry in dependabot.yml");
  return out;
}
