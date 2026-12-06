// Runs after tsc: the bin must start with a shebang and be executable (0755).
import { chmodSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const bin = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "cli.js");
if (!readFileSync(bin, "utf8").startsWith("#!/usr/bin/env node\n")) {
  console.error("dist/cli.js must start with #!/usr/bin/env node");
  process.exit(1);
}
chmodSync(bin, 0o755);
const mode = statSync(bin).mode & 0o777;
if (mode !== 0o755) {
  console.error(`dist/cli.js mode is ${mode.toString(8)}, expected 755`);
  process.exit(1);
}
