// Text-level rules for .github/dependabot.yml (no YAML parser in this repo). Tested in scripts/dependabot-rules.test.mjs.

/** The body of a named group under the npm entry, or undefined. */
export function groupBlock(text, name) {
  const npm = text.split(/^  - package-ecosystem: /m).find((b) => b.startsWith("npm"));
  if (!npm) return undefined;
  const lines = npm.split("\n");
  const start = lines.findIndex((l) => l === `      ${name}:`);
  if (start < 0) return undefined;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^      \S/.test(lines[i]) || /^    \S/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines.slice(start + 1, end).join("\n");
}

const groupOrder = (text) => [...(text.split(/^  - package-ecosystem: /m).find((b) => b.startsWith("npm")) ?? "").matchAll(/^      ([a-z-]+):$/gm)].map((m) => m[1]);
const patterns = (block) => [...(block ?? "").matchAll(/^\s+- "([^"]+)"$/gm)].map((m) => m[1]);

export function dependabotProblems(text) {
  const out = [];
  const react = groupBlock(text, "react");
  for (const pkg of ["react", "react-dom", "@types/react", "@types/react-dom"]) {
    if (!patterns(react).includes(pkg)) out.push(`the npm "react" group must contain ${pkg}, or react and react-dom arrive as separate, individually broken PRs`);
  }
  const vite = groupBlock(text, "vite");
  for (const pkg of ["vite", "@vitejs/*"]) {
    if (!patterns(vite).includes(pkg)) out.push(`the npm "vite" group must contain ${pkg}, because @vitejs/plugin-react needs the matching vite`);
  }
  const order = groupOrder(text);
  const catchAll = order.indexOf("dev-dependencies");
  for (const g of ["react", "vite"]) {
    if (order.indexOf(g) < 0 || (catchAll >= 0 && order.indexOf(g) > catchAll)) out.push(`the "${g}" group must be defined before "dev-dependencies" (a package joins the first group that matches)`);
  }
  const security = groupBlock(text, "security");
  if (!security || !/applies-to: security-updates/.test(security)) out.push('the npm entry needs a "security" group with applies-to: security-updates');
  if (!/dependency-name: "@types\/node"/.test(text)) out.push("@types/node major updates must stay ignored (it tracks engines.node)");
  if (!/package-ecosystem: github-actions/.test(text)) out.push("the github-actions ecosystem is missing");
  return out;
}
