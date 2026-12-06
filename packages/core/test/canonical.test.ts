import test from "node:test";
import assert from "node:assert/strict";
import { canonicalize } from "../src/canonical.js";

test("sorts keys at every depth and emits no whitespace", () => {
  assert.equal(canonicalize({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: null } }), '{"a":{"c":null,"d":[3,{"y":2,"z":1}]},"b":1}');
});

test("output is independent of key insertion order", () => {
  assert.equal(canonicalize({ a: 1, b: 2 }), canonicalize({ b: 2, a: 1 }));
});

test("stable across a JSON round trip", () => {
  const v = { n: 1.5, s: "héllo \"q\"", arr: [true, false, null], o: { k: -0 } };
  assert.equal(canonicalize(v), canonicalize(JSON.parse(JSON.stringify(v))));
});

test("rejects values that would not survive JSON round trip", () => {
  assert.throws(() => canonicalize({ a: undefined }), TypeError);
  assert.throws(() => canonicalize(NaN), TypeError);
  assert.throws(() => canonicalize(Infinity), TypeError);
  assert.throws(() => canonicalize(new Date()), TypeError);
  assert.throws(() => canonicalize(new Map()), TypeError);
  assert.throws(() => canonicalize(() => 1), TypeError);
  assert.throws(() => canonicalize(10n), TypeError);
});

test("distinguishes structurally different values", () => {
  assert.notEqual(canonicalize({ a: "1" }), canonicalize({ a: 1 }));
  assert.notEqual(canonicalize([1, 2]), canonicalize([2, 1]));
});
