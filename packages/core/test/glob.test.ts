import test from "node:test";
import assert from "node:assert/strict";
import { matchGlob, normalizePath } from "../src/glob.js";

test("normalizePath resolves dot segments and flags escapes", () => {
  assert.deepEqual(normalizePath("src/../package.json"), { path: "package.json", escapes: false });
  assert.deepEqual(normalizePath("./src//a/./b.ts"), { path: "src/a/b.ts", escapes: false });
  assert.deepEqual(normalizePath("src\\..\\.env"), { path: ".env", escapes: false });
  assert.deepEqual(normalizePath("."), { path: ".", escapes: false });
  assert.equal(normalizePath("../x").escapes, true);
  assert.equal(normalizePath("src/../../x").escapes, true);
  assert.equal(normalizePath("~/.ssh/id_rsa").escapes, true);
  assert.equal(normalizePath("a\0b").escapes, true);
});

test("absolute paths are made relative to cwd, or escape", () => {
  assert.deepEqual(normalizePath("/w/app/src/a.ts", "/w/app"), { path: "src/a.ts", escapes: false });
  assert.deepEqual(normalizePath("/w/app/src/../.env", "/w/app/"), { path: ".env", escapes: false });
  assert.equal(normalizePath("/w/app", "/w/app").path, ".");
  assert.equal(normalizePath("/w/application/x", "/w/app").escapes, true, "prefix of a sibling directory is not inside cwd");
  assert.equal(normalizePath("/etc/passwd", "/w/app").escapes, true);
  assert.equal(normalizePath("/w/app/../secret", "/w/app").escapes, true);
  assert.equal(normalizePath("/w/app/a").escapes, true, "absolute without a known cwd is never trusted");
  assert.equal(normalizePath("C:\\w\\app\\src\\a.ts", "C:/w/app").path, "src/a.ts");
});

test("glob: star, double star, question mark", () => {
  assert.equal(matchGlob("src/*.ts", "src/a.ts"), true);
  assert.equal(matchGlob("src/*.ts", "src/x/a.ts"), false);
  assert.equal(matchGlob("src/**", "src/a/b/c.ts"), true);
  assert.equal(matchGlob("src/**", "src"), false);
  assert.equal(matchGlob("**/*.ts", "a.ts"), true, "**/ matches zero directories");
  assert.equal(matchGlob("**/*.ts", "a/b/c.ts"), true);
  assert.equal(matchGlob("**/.env", ".env"), true);
  assert.equal(matchGlob("**/.env", "a/b/.env"), true);
  assert.equal(matchGlob("a?c", "abc"), true);
  assert.equal(matchGlob("a?c", "a/c"), false);
  assert.equal(matchGlob("**", "anything/at/all"), true);
});

test("glob: star matches dotfiles, unlike a shell", () => {
  assert.equal(matchGlob("*", ".env"), true);
  assert.equal(matchGlob("src/**", "src/.hidden/x"), true);
});

test("glob: braces, classes and regex metacharacters are handled literally", () => {
  assert.equal(matchGlob("src/**/*.{ts,tsx}", "src/a/b.tsx"), true);
  assert.equal(matchGlob("src/**/*.{ts,tsx}", "src/a/b.js"), false);
  assert.equal(matchGlob("{a,b{c,d}}/x", "bd/x"), true);
  assert.equal(matchGlob("file[0-9].txt", "file7.txt"), true);
  assert.equal(matchGlob("file[!0-9].txt", "file7.txt"), false);
  assert.equal(matchGlob("a.b", "aXb"), false, "dot is literal");
  assert.equal(matchGlob("(x)+", "(x)+"), true);
  assert.equal(matchGlob("./src/**", "src/a"), true, "leading ./ in a pattern is ignored");
});

test("glob: case sensitivity is opt-in", () => {
  assert.equal(matchGlob("**/.env", ".ENV"), false);
  assert.equal(matchGlob("**/.env", ".ENV", true), true);
});

test("glob: runaway brace expansion is rejected", () => {
  assert.throws(() => matchGlob("{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}x", "x"), RangeError);
});
