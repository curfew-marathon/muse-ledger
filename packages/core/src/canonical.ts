/**
 * Deterministic JSON canonicalization (sorted keys, no whitespace, JCS-style
 * number and string forms via JSON.stringify). Throws on values that would
 * serialize differently before and after a JSON round trip.
 */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export function canonicalize(value: unknown): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "string":
      return JSON.stringify(value);
    case "number":
      if (!Number.isFinite(value)) throw new TypeError("canonicalize: non-finite number");
      return JSON.stringify(value);
    case "object": {
      if (Array.isArray(value)) return "[" + value.map((v) => canonicalize(v)).join(",") + "]";
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) {
        throw new TypeError("canonicalize: only plain objects are supported");
      }
      const obj = value as Record<string, unknown>;
      const keys = Object.keys(obj).sort();
      const parts: string[] = [];
      for (const k of keys) {
        if (obj[k] === undefined) throw new TypeError(`canonicalize: undefined value at key "${k}"`);
        parts.push(JSON.stringify(k) + ":" + canonicalize(obj[k]));
      }
      return "{" + parts.join(",") + "}";
    }
    default:
      throw new TypeError(`canonicalize: unsupported type ${typeof value}`);
  }
}
