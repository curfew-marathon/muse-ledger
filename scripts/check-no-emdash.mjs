import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const EM = String.fromCharCode(0x2014);
const SKIP = new Set(["node_modules", "dist", ".git"]);
const hits = [];

function walk(dir) {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p);
    else if (st.size < 5_000_000) {
      const text = readFileSync(p, "utf8");
      text.split("\n").forEach((line, i) => {
        if (line.includes(EM)) hits.push(`${p}:${i + 1}`);
      });
    }
  }
}

walk(process.cwd());
if (hits.length) {
  console.error(`Found U+2014 in ${hits.length} place(s):\n${hits.join("\n")}`);
  process.exit(1);
}
console.log("no em dashes found");
