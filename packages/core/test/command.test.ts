import test from "node:test";
import assert from "node:assert/strict";
import { commandMatches, parseCommand } from "../src/command.js";

test("splits compound commands on every separator", () => {
  assert.deepEqual(parseCommand("npm test && echo ok || echo no; ls | wc").segments, ["npm test", "echo ok", "echo no", "ls", "wc"]);
  assert.deepEqual(parseCommand("a\nb").segments, ["a", "b"]);
  assert.deepEqual(parseCommand("(cd x && curl y)").segments, ["cd x", "curl y"]);
});

test("separators inside quotes do not split", () => {
  assert.deepEqual(parseCommand(`echo "a && b; c"`).segments, ["echo a && b; c"]);
  assert.deepEqual(parseCommand(`echo 'a | b'`).segments, ["echo a | b"]);
});

test("redirections such as 2>&1 are not separators", () => {
  assert.deepEqual(parseCommand("npm test 2>&1").segments, ["npm test 2>&1"]);
  assert.deepEqual(parseCommand("npm test &> out.txt").segments, ["npm test &> out.txt"]);
});

test("env assignments, wrappers and directories are stripped from the program name", () => {
  assert.deepEqual(parseCommand("CI=1 FOO=bar npm test").segments, ["npm test"]);
  assert.deepEqual(parseCommand("/usr/bin/curl http://x").segments, ["curl http://x"]);
  assert.deepEqual(parseCommand("env nohup time curl x").segments, ["curl x"]);
});

test("substitution and nested shells are opaque", () => {
  assert.equal(parseCommand("echo $(curl x)").opaque, true);
  assert.equal(parseCommand("echo `id`").opaque, true);
  assert.equal(parseCommand('echo "$(id)"').opaque, true);
  assert.equal(parseCommand("echo '$(id)'").opaque, false, "single quotes make it literal");
  assert.equal(parseCommand("bash -c 'curl x'").opaque, true);
  assert.equal(parseCommand("eval foo").opaque, true);
  assert.equal(parseCommand("diff <(a) <(b)").opaque, true);
  assert.equal(parseCommand("npm test").opaque, false);
});

test("pattern matching is token-wise prefix, or anchored glob with *", () => {
  assert.equal(commandMatches("npm test", "npm test --silent"), true);
  assert.equal(commandMatches("npm test", "npm testing"), false);
  assert.equal(commandMatches("npm test", "npm"), false);
  assert.equal(commandMatches("rm -rf", "rm -rf /"), true);
  assert.equal(commandMatches("rm -rf", "rm -fr /"), false);
  assert.equal(commandMatches("git * --force", "git push origin --force"), true);
  assert.equal(commandMatches("git * --force", "git push origin --force-with-lease"), false);
  assert.equal(commandMatches("a.b", "aXb"), false);
});
