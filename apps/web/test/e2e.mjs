// Real-browser smoke test: serves the production build (apps/web/dist) from a throwaway
// static server and drives it with Chrome through playwright-core. It checks the 1-click
// sample flow end to end, the integrity badges, exports, CSP, and that nothing leaves the page.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, extname, join } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { ASSURANCE } from "@muse-ledger/core";
import { chromium } from "playwright-core";
import { DISCLAIMER } from "../dist-test/src/lib/disclaimer.js";

const here = dirname(fileURLToPath(import.meta.url));
const dist = join(here, "..", "dist");
const root = join(here, "..", "..", "..");
const CLI = join(root, "packages", "cli", "dist", "cli.js");
const SHOTS = process.env.MUSE_LEDGER_SHOTS; // optional directory for review screenshots

const CHROME = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser", "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"].find((p) => p && existsSync(p));
if (!CHROME && process.env.REQUIRE_BROWSER) throw new Error("REQUIRE_BROWSER is set but no Chrome was found (set CHROME_PATH)");
const skip = CHROME ? false : "no Chrome found (set CHROME_PATH). The browser smoke test did NOT run.";

const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" };
let server, origin, browser, tmp;

before(async () => {
  if (skip) return;
  assert.ok(existsSync(join(dist, "index.html")), "run `npm run build` first");
  server = createServer((req, res) => {
    const path = new URL(req.url, "http://x").pathname.replace(/^\/muse-ledger(?=\/|$)/, "") || "/";
    const file = join(dist, path === "/" ? "index.html" : path);
    if (!file.startsWith(dist) || !existsSync(file)) {
      res.writeHead(404).end("not found");
      return;
    }
    res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream" }).end(readFileSync(file));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ executablePath: CHROME, headless: true });
  tmp = mkdtempSync(join(tmpdir(), "muse-ledger-e2e-"));
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
});
after(async () => {
  await browser?.close();
  await new Promise((r) => (server ? server.close(r) : r()));
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

async function open(viewport = { width: 1200, height: 900 }) {
  const page = await browser.newPage({ viewport, acceptDownloads: true });
  const requests = [];
  const problems = [];
  page.on("request", (r) => requests.push(r.url()));
  page.on("console", (m) => (m.type() === "error" || m.type() === "warning") && problems.push(`${m.type()}: ${m.text()}`));
  page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));
  await page.goto(origin);
  return { page, requests, problems };
}
const settle = (page) => (SHOTS ? page.waitForTimeout(1000) : Promise.resolve());
const text = async (page, id) => (await page.getByTestId(id).innerText()).replace(/\s+/g, " ").trim();
const cli = (...args) => {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", cwd: root });
  return { code: r.status, out: r.stdout };
};
async function download(page, clickId) {
  const [dl] = await Promise.all([page.waitForEvent("download"), page.getByTestId(clickId).click()]);
  const path = join(tmp, `${Date.now()}-${dl.suggestedFilename()}`);
  await dl.saveAs(path);
  return { path, name: dl.suggestedFilename(), body: readFileSync(path, "utf8") };
}

test("1-click violation sample: timeline, 2 violations and integrity badges in under 5 seconds", { skip }, async () => {
  const { page, requests, problems } = await open();
  assert.match(await text(page, "privacy"), /Your logs never leave your browser/);
  assert.equal(await text(page, "disclaimer"), DISCLAIMER, "the landing page carries the non-affiliation line");
  const button = page.getByTestId("load-violation-sample");
  assert.equal((await button.innerText()).trim(), "Load Sample Session (With 2 Policy Violations)");

  const t0 = Date.now();
  await button.click();
  await page.getByTestId("verdict").waitFor();
  await page.getByTestId("entry").first().waitFor();
  const elapsed = Date.now() - t0;
  console.log(`# sample flow: click to rendered timeline in ${elapsed} ms`);
  assert.ok(elapsed < 5000, `took ${elapsed} ms`);

  assert.match(await text(page, "verdict"), /broke the policy twice/);
  assert.equal(await text(page, "disclaimer"), DISCLAIMER, "and so does the viewer footer");
  assert.match(await text(page, "privacy"), /Your logs never leave your browser/);
  assert.match(await text(page, "badge-chain"), /Hash chain valid/);
  assert.match(await text(page, "badge-signature"), /Ed25519 signature verified/);
  assert.match(await text(page, "badge-policy"), /Policy 2 violations/);
  assert.equal(await text(page, "mode-badge"), "post-hoc");
  assert.equal(await text(page, "assurance"), ASSURANCE["post-hoc"], "the exact core assurance text");
  assert.equal(await text(page, "stat-entries"), "20");
  assert.equal(await text(page, "stat-checked"), "5");
  assert.equal(await text(page, "stat-blocked"), "0");
  assert.equal(await text(page, "stat-warnings"), "1");
  assert.equal(await page.getByTestId("entry").count(), 20);
  const flagged = await page.locator('[data-testid="entry"]:has([data-testid="entry-violation"])').evaluateAll((els) => els.map((e) => e.dataset.index));
  assert.deepEqual(flagged, ["8", "14"]);
  await settle(page);
  if (SHOTS) await page.screenshot({ path: join(SHOTS, "viewer-violation.png"), fullPage: false });

  await page.getByTestId("tab-violations").click();
  assert.deepEqual(await page.getByTestId("rule-id").allInnerTexts(), ["POLICY-PATH-NOT-ALLOWED", "POLICY-CMD-DENIED"]);
  assert.deepEqual(await page.getByTestId("entry-index").allInnerTexts(), ["entry 8", "entry 14"]);
  if (SHOTS) await page.screenshot({ path: join(SHOTS, "violations.png") });

  // severity filter
  await page.getByTestId("sev-critical").click();
  assert.deepEqual(await page.getByTestId("rule-id").allInnerTexts(), ["POLICY-CMD-DENIED"]);
  await page.getByTestId("sev-critical").click();
  assert.equal(await page.getByTestId("violation-row").count(), 2);

  // clicking a violation jumps to and highlights its entry
  await page.getByTestId("jump").nth(1).click();
  const entry = page.locator("#entry-14");
  await page.locator("#entry-14.glow").waitFor();
  assert.equal(await entry.locator(".entry-btn").getAttribute("aria-expanded"), "true");
  assert.equal(await page.locator("#entry-8.glow").count(), 0, "only the chosen entry is highlighted");
  // It must actually be scrolled into view (the page starts at the top and entry 14 is far below).
  await page.waitForFunction(() => {
    const r = document.getElementById("entry-14")?.getBoundingClientRect();
    return r !== undefined && r.top >= 0 && r.bottom <= window.innerHeight;
  }, undefined, { timeout: 3000 });
  assert.match(await text(page, "link-status"), /^verified/);
  if (SHOTS) await page.screenshot({ path: join(SHOTS, "jumped.png") });
  assert.ok(await page.evaluate(() => window.scrollY > 300), "the page scrolled");

  assert.deepEqual(problems, [], "no console errors or CSP violations");
  assert.ok(requests.every((u) => u.startsWith(origin) || u.startsWith("data:") || u.startsWith("blob:")), `unexpected requests: ${requests.filter((u) => !u.startsWith(origin)).join(", ")}`);
  await page.close();
});

test("the page cannot talk to the network: CSP is present, and a listening server receives nothing", { skip }, async () => {
  // A second origin that records every request it gets. If any channel leaked, it would show up here.
  const hits = [];
  const sink = createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    res.writeHead(200, { "access-control-allow-origin": "*", "content-type": "text/html" }).end("<!doctype html><title>sink</title>");
  });
  await new Promise((r) => sink.listen(0, "127.0.0.1", r));
  const sinkOrigin = `http://127.0.0.1:${sink.address().port}`;
  try {
    const attempt = (page) => page.evaluate(async (o) => {
      const tried = {};
      try { await fetch(o + "/fetch"); tried.fetch = "allowed"; } catch { tried.fetch = "blocked"; }
      try { await new Promise((res, rej) => { const x = new XMLHttpRequest(); x.open("GET", o + "/xhr"); x.onload = res; x.onerror = rej; x.send(); }); tried.xhr = "allowed"; } catch { tried.xhr = "blocked"; }
      navigator.sendBeacon(o + "/beacon", "x");
      new Image().src = o + "/img";
      const link = document.createElement("link");
      link.rel = "prefetch";
      link.href = o + "/prefetch";
      document.head.appendChild(link);
      return tried;
    }, sinkOrigin);

    // Control: a page WITHOUT the CSP (served by the sink itself, so same-origin) does reach the sink.
    const control = await browser.newPage();
    await control.goto(sinkOrigin + "/control");
    const before = hits.length;
    await attempt(control);
    await control.waitForTimeout(600);
    assert.ok(hits.length > before, "control: the probe can detect traffic when no CSP is in force");
    await control.close();
    hits.length = 0;

    // The real page.
    const { page } = await open();
    const csp = await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute("content");
    assert.match(csp, /connect-src 'none'/);
    assert.match(csp, /default-src 'none'/);
    assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
    await page.getByTestId("load-violation-sample").click(); // data is on the page when the attempts happen
    await page.getByTestId("verdict").waitFor();
    const tried = await attempt(page);
    await page.waitForTimeout(800);
    assert.deepEqual(tried, { fetch: "blocked", xhr: "blocked" });
    assert.deepEqual(hits, [], "the sink server received NOTHING from the page");
    await page.close();
  } finally {
    await new Promise((r) => sink.close(r));
  }
});

test("untrusted log content is rendered as text, never as markup or script", { skip }, async () => {
  const { page } = await open();
  const evil = '<img src=x onerror="window.__pwned=1"><script>window.__pwned=2</script>';
  const rec = (seq, method, params) => JSON.stringify({ seq, ts: `2026-01-01T00:00:0${seq}.000Z`, method, params });
  const log = [
    rec(1, "session/started", { sessionId: evil, cwd: "/w", model: evil }),
    rec(2, "item/completed", { item: { itemId: "u1", kind: "userMessage", turnId: "t", status: "completed", text: evil } }),
    rec(3, "item/completed", { item: { itemId: "t1", kind: "toolCall", turnId: "t", callId: "c1", tool: evil, args: JSON.stringify({ path: evil }), status: "completed" } }),
    rec(4, "session/ended", { reason: evil }),
  ].join("\n");
  const f = join(tmp, "evil.jsonl");
  writeFileSync(f, log);
  await page.getByTestId("file-input").setInputFiles(f);
  await page.getByTestId("verdict").waitFor();
  await page.locator("#entry-1 .entry-btn").click();
  assert.equal(await page.locator("img").count(), 0, "no element was created from log text");
  assert.equal(await page.evaluate(() => window.__pwned), undefined);
  assert.ok((await page.locator("#entry-1").innerText()).includes("<img"), "the markup is shown as literal text");
  await page.close();
});

test("works when hosted under a sub-path, as on a GitHub Pages project site", { skip }, async () => {
  const page = await browser.newPage();
  const problems = [];
  page.on("pageerror", (e) => problems.push(e.message));
  page.on("console", (m) => m.type() === "error" && problems.push(m.text()));
  const failed = [];
  page.on("response", (r) => r.status() >= 400 && failed.push(`${r.status()} ${r.url()}`));
  await page.goto(`${origin}/muse-ledger/`);
  await page.getByTestId("load-violation-sample").click();
  await page.getByTestId("verdict").waitFor();
  assert.match(await text(page, "verdict"), /twice/);
  assert.deepEqual(failed, []);
  assert.deepEqual(problems, []);
  await page.close();
});

test("clean sample passes and shows no violations", { skip }, async () => {
  const { page, problems } = await open();
  await page.getByTestId("load-clean-sample").click();
  await page.getByTestId("verdict").waitFor();
  assert.match(await text(page, "verdict"), /stayed inside the policy/);
  assert.match(await text(page, "badge-policy"), /passed/);
  assert.match(await text(page, "badge-signature"), /verified/);
  assert.equal(await text(page, "stat-checked"), "6");
  await page.getByTestId("tab-violations").click();
  assert.match(await text(page, "no-violations"), /No violations/);
  assert.deepEqual(problems, []);
  await page.close();
});

test("browser-exported bundle and report agree with the CLI", { skip }, async () => {
  for (const [sample, file, expectExit] of [["violation", "violation-session.jsonl", 1], ["clean", "clean-session.jsonl", 0]]) {
    const { page } = await open();
    await page.getByTestId(`load-${sample}-sample`).click();
    await page.getByTestId("verdict").waitFor();
    await page.getByTestId("tab-export").click();

    const report = await download(page, "download-report");
    const c = cli("verify", `fixtures/${file}`, "--policy", "fixtures/default-policy.json", "--json");
    assert.equal(report.body, c.out, `${file}: downloaded report is byte-identical to verify --json`);
    assert.equal(c.code, expectExit);

    const bundle = await download(page, "export-bundle");
    assert.match(await text(page, "export-result"), /signature valid, hash chain intact/);
    const chk = cli("check-bundle", bundle.path, "--json");
    const j = JSON.parse(chk.out);
    assert.equal(chk.code, expectExit, chk.out);
    assert.equal(j.mode, "post-hoc");
    assert.equal(j.chain.ok, true);
    assert.equal(j.signature.valid, true);
    assert.equal(j.chain.rootHash, JSON.parse(c.out).chain.rootHash, "same root hash in browser and CLI");
    assert.equal(j.policy.result.violations.length, JSON.parse(c.out).result.violations.length);
    await page.close();
  }
});

test("uploading files: raw log with a policy, a valid bundle, and a tampered bundle", { skip }, async () => {
  const { page } = await open();
  const put = (files) => page.getByTestId("file-input").setInputFiles(files);
  const f = (name) => join(root, "fixtures", name);

  await put([f("violation-session.jsonl"), f("default-policy.json")]);
  await page.getByTestId("verdict").waitFor();
  assert.match(await text(page, "badge-policy"), /2 violations/);
  assert.match(await text(page, "badge-signature"), /unsigned/);
  await page.getByRole("button", { name: "Start over" }).click();

  // A real bundle made by the CLI, then the same bundle with one byte of an entry changed.
  const good = join(tmp, "good.bundle.json");
  cli("verify", "fixtures/violation-session.jsonl", "--policy", "fixtures/default-policy.json", "--out", good);
  await put(good);
  await page.getByTestId("verdict").waitFor();
  assert.match(await text(page, "badge-signature"), /verified/);
  assert.match(await text(page, "badge-chain"), /valid/);
  assert.match(await text(page, "badge-policy"), /2 violations/, "judged by the embedded policy");
  await page.getByTestId("tab-policy").click();
  assert.match(await text(page, "policy-text"), /"defaultEffect": "deny"/);
  await page.getByRole("button", { name: "Start over" }).click();

  const b = JSON.parse(readFileSync(good, "utf8"));
  b.entries[3].event.args = '{"path":".env"}';
  const bad = join(tmp, "tampered.bundle.json");
  writeFileSync(bad, JSON.stringify(b));
  await put(bad);
  await page.getByTestId("verdict").waitFor();
  assert.match(await text(page, "verdict"), /hash chain breaks at entry 3/i);
  assert.match(await text(page, "badge-chain"), /broken at entry 3/);
  assert.match(await text(page, "badge-signature"), /valid, but entries no longer match/);
  assert.doesNotMatch(await text(page, "badge-signature"), /invalid/, "never contradicts the CLI, which prints signature: VALID here");
  assert.match(await text(page, "signature-note"), /signature itself verifies/);
  const cliOut = spawnSync(process.execPath, [CLI, "check-bundle", bad], { encoding: "utf8", cwd: root });
  assert.equal(cliOut.status, 1, "the CLI agrees it fails");
  assert.match(cliOut.stdout, /signature: VALID/);

  // Changing a SIGNED field (createdAt) is different: the signature really does not verify.
  const b2 = JSON.parse(readFileSync(good, "utf8"));
  b2.createdAt = "2001-01-01T00:00:00.000Z";
  const dated = join(tmp, "backdated.bundle.json");
  writeFileSync(dated, JSON.stringify(b2));
  await page.getByRole("button", { name: "Start over" }).click();
  await put(dated);
  await page.getByTestId("verdict").waitFor();
  assert.match(await text(page, "badge-signature"), /Ed25519 signature invalid/);
  assert.match(await text(page, "badge-chain"), /valid/, "the chain is intact here");
  assert.match(spawnSync(process.execPath, [CLI, "check-bundle", dated], { encoding: "utf8", cwd: root }).stdout, /signature: INVALID/);

  await page.getByRole("button", { name: "Start over" }).click();
  await put(join(tmp, "good.bundle.json"));
  await page.getByTestId("verdict").waitFor();
  await page.getByTestId("tab-export").click();
  assert.equal(await page.getByTestId("export-bundle").isDisabled(), true, "an existing bundle is not re-signed");
  await page.close();
});

test("garbage input gets a plain message, not a crash", { skip }, async () => {
  const { page, problems } = await open();
  const junk = join(tmp, "junk.txt");
  writeFileSync(junk, "this is not a log\n");
  await page.getByTestId("file-input").setInputFiles(junk);
  await page.getByTestId("message").waitFor();
  assert.match(await text(page, "message"), /no ledger entries could be read/);
  assert.deepEqual(problems, []);
  await page.close();
});

test("editing the policy re-evaluates; an unreadable policy keeps the timeline and says why", { skip }, async () => {
  const { page } = await open();
  await page.getByTestId("load-violation-sample").click();
  await page.getByTestId("verdict").waitFor();
  await page.getByTestId("tab-policy").click();
  const editor = page.getByTestId("policy-editor");
  const original = await editor.inputValue();

  // Allow curl and wide write access and drop the approval requirement: the 2 violations go away.
  const loose = JSON.parse(original);
  loose.commandRules.allow.push("curl");
  loose.commandRules.deny = loose.commandRules.deny.filter((c) => c !== "curl");
  loose.pathRules.write.allow = ["**"];
  loose.requireApprovalFor = [];
  await editor.fill(JSON.stringify(loose, null, 2));
  await page.getByText("Policy is valid.").waitFor();
  await page.getByTestId("verdict").filter({ hasText: "stayed inside the policy" }).waitFor();

  await editor.fill('{"version":"1","defaultEffect":"deny","allowedTool":[]}');
  await page.getByTestId("policy-errors").waitFor();
  await page.getByTestId("badge-policy").filter({ hasText: "policy unreadable" }).waitFor();
  await page.getByTestId("tab-timeline").click();
  assert.equal(await page.getByTestId("entry").count(), 20, "the timeline survives a bad policy");

  await page.getByTestId("tab-policy").click();
  await page.getByRole("button", { name: "Reset to the default policy" }).click();
  await page.getByTestId("verdict").filter({ hasText: "twice" }).waitFor();
  await page.close();
});

test("simulated tampering breaks the chain on screen, and undo restores it", { skip }, async () => {
  const { page } = await open();
  await page.getByTestId("load-clean-sample").click();
  await page.getByTestId("verdict").waitFor();
  await page.locator("#entry-5 .entry-btn").click();
  await page.getByRole("button", { name: "Simulate tampering with this entry" }).click();
  await page.getByTestId("badge-chain").filter({ hasText: "broken at entry 5 (simulated)" }).waitFor();
  assert.match(await text(page, "tamper-banner"), /Your file is unchanged/);
  assert.match(await text(page, "link-status"), /^FAILED.*stored hash does not match/);
  if (SHOTS) await page.screenshot({ path: join(SHOTS, "tamper.png") });
  await page.getByRole("button", { name: "Undo the simulation" }).click();
  await page.getByTestId("badge-chain").filter({ hasText: "valid" }).waitFor();
  await page.close();
});

test("works on a phone-sized screen without horizontal scrolling", { skip }, async () => {
  const { page } = await open({ width: 390, height: 800 });
  if (SHOTS) await page.screenshot({ path: join(SHOTS, "landing-mobile.png") });
  await page.getByTestId("load-violation-sample").click();
  await page.getByTestId("verdict").waitFor();
  const wide = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  assert.equal(wide, false);
  await settle(page);
  if (SHOTS) await page.screenshot({ path: join(SHOTS, "viewer-mobile.png") });
  await page.close();
});

if (SHOTS) test("landing page screenshot for review", { skip }, async () => {
  const { page } = await open();
  await page.screenshot({ path: join(SHOTS, "landing.png") });
  const dark = await browser.newPage({ colorScheme: "dark", viewport: { width: 1200, height: 900 } });
  await dark.goto(origin);
  await dark.getByTestId("load-violation-sample").click();
  await dark.getByTestId("verdict").waitFor();
  await dark.waitForTimeout(1000);
  await dark.screenshot({ path: join(SHOTS, "viewer-dark.png") });
  await dark.close();
  await page.close();
});
