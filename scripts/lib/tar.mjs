// Minimal tar reader for npm tarballs (gzip + ustar). No dependencies.
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";

/** Regular files in a .tgz: [{ name (without the leading "package/"), mode, size, data }]. */
export function tarFiles(tgz) {
  const buf = gunzipSync(readFileSync(tgz));
  const out = [];
  for (let off = 0; off + 512 <= buf.length; ) {
    const name = buf.toString("utf8", off, off + 100).replace(/\0.*$/s, "");
    if (!name) break;
    const size = parseInt(buf.toString("utf8", off + 124, off + 136).replace(/\0.*$/s, "").trim() || "0", 8);
    const type = String.fromCharCode(buf[off + 156] || 48);
    if (type === "0") {
      out.push({
        name: name.replace(/^package\//, ""),
        mode: parseInt(buf.toString("utf8", off + 100, off + 108).replace(/\0.*$/s, "").trim(), 8) & 0o777,
        size,
        data: buf.subarray(off + 512, off + 512 + size),
      });
    }
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}
