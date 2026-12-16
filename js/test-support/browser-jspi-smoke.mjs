#!/usr/bin/env node
// Runs the browser-clean js/weave.mjs JSPI checks in real headless Chrome via CDP.
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const TIMEOUT_MS = 30_000;
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

const HTML = `<!doctype html>
<meta charset="utf-8">
<title>Weave JSPI Browser Smoke</title>
<pre id="result">Running...</pre>
<script type="module">
  import { WeaveInstance } from "/weave.mjs";
  import { jspiReturnWasm } from "/jspi-return-fixture.mjs";
  const assert = (ok, msg) => { if (!ok) throw new Error(msg); };
  const later = (v) => new Promise((r) => setTimeout(() => r(v), 8));
  const NAMES = ["value", "wide", "tick", "load", "first", "second"];
  const make = (fns) => new WeaveInstance(
    jspiReturnWasm(),
    new Map([["jspi.browser.v1", {
      imports: { host: Object.fromEntries(NAMES.map((n) => [n, fns[n] ?? (() => later(0))])) },
      snapshot: () => new Uint8Array(),
      restore: () => {},
    }]]),
    { suspendingImports: NAMES.map((name) => ({ module: "host", name })) },
  );

  async function run() {
    assert(typeof WebAssembly.Suspending === "function" && typeof WebAssembly.promising === "function", "JSPI unavailable");

    const scalar = make({ value: () => later(40), wide: () => later(9007199254740993n) });
    await scalar.instantiate();
    await scalar.init();
    assert((await scalar.drive("add", [])).results[0] === 45, "i32 mismatch");
    assert((await scalar.drive("wide", [])).results[0] === 9007199254741000n, "i64 mismatch");

    const ticks = [];
    const loop = make({ tick(v) { ticks.push(v); return later(v * 2); } });
    await loop.instantiate();
    await loop.init();
    assert((await loop.drive("loop", [3])).results[0] === 12 && ticks.join(",") === "1,2,3", "nested loop mismatch");

    const init = make({ load: () => later(0x1234) });
    await init.instantiate();
    await init.init();
    assert((await init.drive("read", [])).results[0] === 0x1234, "async init mismatch");

    const calls = [];
    const src = make({ first() { calls.push("first"); return later(17); } });
    await src.instantiate();
    await src.init();
    src.pollMode = { afterPolls: 0 };
    assert((await src.drive("checkpoint", [], () => "hold")).status === "held", "expected held");
    const snap = src.checkpoint();

    const dst = make({
      first() { calls.push("unexpected-first"); return later(-1); },
      second() { calls.push("second"); return later(25); },
    });
    await dst.instantiate();
    dst.restore(snap);
    const done = await dst.drive(null, null);
    assert(done.status === "done" && done.results[0] === 42 && calls.join(",") === "first,second", "restore mismatch");

    return [
      "JSPI feature detection: passed",
      "async i32/i64 return and Wasm arithmetic: passed",
      "nested repeated suspensions: passed",
      "async initialization result: passed",
      "checkpoint, restore, resume, and second async result: passed",
    ];
  }

  window.__weaveJspiSmoke = run().then((checks) => {
    document.querySelector("#result").textContent = checks.join("\\n");
    return { checks };
  }).catch((err) => {
    document.querySelector("#result").textContent = "FAIL: " + (err.stack ?? err);
    throw err;
  });
</script>`;

function isExec(p) {
  try { fs.accessSync(p, fs.constants.X_OK); return fs.statSync(p).isFile(); } catch { return false; }
}

function findChrome(explicit) {
  if (explicit) return isExec(explicit) ? explicit : null;
  const fixed = process.platform === "darwin"
    ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium"]
    : ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
  for (const c of fixed) if (isExec(c)) return c;
  for (const name of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"]) {
    for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
      const full = path.join(dir, name);
      if (isExec(full)) return full;
    }
  }
  return null;
}

class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.nextId = 1;
    this.pending = new Map();
    this.exceptions = [];
    this.opened = new Promise((res, rej) => {
      this.ws.addEventListener("open", res, { once: true });
      this.ws.addEventListener("error", () => rej(new Error("CDP WebSocket failed to open")), { once: true });
    });
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id) {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new Error(`CDP ${p.method}: ${msg.error.message}`));
        else p.resolve(msg.result);
      } else if (msg.method === "Runtime.exceptionThrown") {
        this.exceptions.push(msg.params.exceptionDetails.text);
      }
    });
    this.ws.addEventListener("close", () => {
      for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error("CDP WebSocket closed")); }
      this.pending.clear();
    });
  }
  async send(method, params = {}) {
    await this.opened;
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP ${method} timed out`)); }, TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer, method });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression, awaitPromise = false) {
    const res = await this.send("Runtime.evaluate", { expression, awaitPromise, returnByValue: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text);
    return res.result.value;
  }
  close() { try { this.ws.close(); } catch {} }
}

let server, chrome, cdp, profile, cleaning;
async function cleanup() {
  if (cleaning) return cleaning;
  cleaning = (async () => {
    cdp?.close();
    if (chrome && chrome.exitCode === null && chrome.signalCode === null) {
      const exited = new Promise((r) => chrome.once("exit", r));
      const kill = (sig) => { try { process.platform !== "win32" && chrome.pid ? process.kill(-chrome.pid, sig) : chrome.kill(sig); } catch {} };
      kill("SIGTERM");
      if (!(await Promise.race([exited.then(() => true), delay(2_000).then(() => false)]))) kill("SIGKILL");
    }
    if (server?.listening) await new Promise((r) => server.close(r));
    if (profile) await fs.promises.rm(profile, { recursive: true, force: true }).catch(() => {});
  })();
  return cleaning;
}

async function waitUntil(fn, label) {
  const end = Date.now() + TIMEOUT_MS;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await delay(40);
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function main() {
  if (typeof WebSocket !== "function") throw new Error("Node 22+ with built-in WebSocket is required");
  const chromePath = findChrome(process.env.CHROME_BIN);
  if (!chromePath) throw new Error("Chrome/Chromium is required; set CHROME_BIN to its executable");

  server = http.createServer((req, res) => {
    const p = new URL(req.url, "http://127.0.0.1").pathname;
    const hit = p === "/" ? [HTML, "text/html; charset=utf-8"]
      : p === "/weave.mjs" ? [fs.readFileSync(path.join(ROOT, "js/weave.mjs")), "text/javascript; charset=utf-8"]
      : p === "/jspi-return-fixture.mjs" ? [fs.readFileSync(path.join(HERE, "jspi-return-fixture.mjs")), "text/javascript; charset=utf-8"]
      : null;
    if (!hit) { res.writeHead(404); res.end("not found"); return; }
    res.writeHead(200, { "content-type": hit[1], "cache-control": "no-store" });
    res.end(hit[0]);
  });
  await new Promise((res, rej) => { server.once("error", rej); server.listen(0, "127.0.0.1", res); });
  const pageUrl = `http://127.0.0.1:${server.address().port}/`;
  profile = await fs.promises.mkdtemp(path.join(os.tmpdir(), "weave-jspi-chrome-"));

  let log = "";
  chrome = spawn(chromePath, [
    "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`,
    "--remote-allow-origins=*", "--no-first-run", "--no-default-browser-check",
    "--disable-background-timer-throttling", "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding", "--disable-dev-shm-usage", pageUrl,
  ], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" });
  let spawnErr = null;
  chrome.on("error", (e) => { spawnErr = e; });
  for (const s of [chrome.stdout, chrome.stderr]) { s.setEncoding("utf8"); s.on("data", (c) => { log = `${log}${c}`.slice(-12_000); }); }

  const port = await waitUntil(() => {
    if (spawnErr) throw spawnErr;
    if (chrome.exitCode !== null) throw new Error(`Chrome exited with ${chrome.exitCode}\n${log}`);
    try { const n = Number(fs.readFileSync(path.join(profile, "DevToolsActivePort"), "utf8").trim().split(/\r?\n/)[0]); return n > 0 ? n : null; } catch { return null; }
  }, "Chrome DevTools port");

  const page = await waitUntil(async () => {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2_000) });
      return r.ok ? (await r.json()).find((p) => p.type === "page" && p.url.startsWith(pageUrl)) : null;
    } catch { return null; }
  }, "JSPI smoke page");

  cdp = new Cdp(page.webSocketDebuggerUrl);
  await cdp.opened;
  await cdp.send("Runtime.enable");
  await waitUntil(async () => {
    if (cdp.exceptions.length) throw new Error(`browser exceptions:\n${cdp.exceptions.join("\n")}`);
    return await cdp.eval("Boolean(window.__weaveJspiSmoke)");
  }, "JSPI page startup");

  const result = await cdp.eval("window.__weaveJspiSmoke", true);
  if (cdp.exceptions.length) throw new Error(`browser exceptions:\n${cdp.exceptions.join("\n")}`);
  if (!Array.isArray(result?.checks) || result.checks.length !== 5) throw new Error(`unexpected result: ${JSON.stringify(result)}`);
  for (const c of result.checks) process.stdout.write(`ok: ${c}\n`);
  process.stdout.write("PASS: real headless Chrome completed the Weave JSPI smoke test\n");
}

for (const sig of ["SIGINT", "SIGTERM"]) process.once(sig, () => void cleanup().finally(() => process.exit(128 + (sig === "SIGINT" ? 2 : 15))));
main().catch((e) => { process.stderr.write(`FAIL: ${e.stack ?? e}\n`); process.exitCode = 1; }).finally(cleanup);
