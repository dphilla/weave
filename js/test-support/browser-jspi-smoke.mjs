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

function isExecutable(p) {
  try { fs.accessSync(p, fs.constants.X_OK); return fs.statSync(p).isFile(); } catch { return false; }
}

function findChrome(explicit) {
  if (explicit) return isExecutable(explicit) ? explicit : null;
  const candidates = process.platform === "darwin"
    ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium"]
    : ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
  for (const c of candidates) if (isExecutable(c)) return c;
  for (const name of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"]) {
    for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
      const full = path.join(dir, name);
      if (isExecutable(full)) return full;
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
    this.opened = new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve, { once: true });
      this.ws.addEventListener("error", () => reject(new Error("CDP WebSocket failed to open")), { once: true });
    });
    this.ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id) {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) entry.reject(new Error(`CDP ${entry.method}: ${msg.error.message}`));
        else entry.resolve(msg.result);
      } else if (msg.method === "Runtime.exceptionThrown") {
        this.exceptions.push(msg.params.exceptionDetails.text);
      }
    });
    this.ws.addEventListener("close", () => {
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer);
        reject(new Error("CDP WebSocket closed"));
      }
      this.pending.clear();
    });
  }

  async send(method, params = {}) {
    await this.opened;
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timed out`));
      }, TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer, method });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression, awaitPromise = false) {
    const res = await this.send("Runtime.evaluate", { expression, awaitPromise, returnByValue: true });
    if (res.exceptionDetails) {
      throw new Error(`browser error: ${res.exceptionDetails.exception?.description ?? res.exceptionDetails.text}`);
    }
    return res.result.value;
  }

  close() { try { this.ws.close(); } catch { /* already closed */ } }
}

const routes = new Map([
  ["/", [path.join(HERE, "browser-jspi.html"), "text/html; charset=utf-8"]],
  ["/weave.mjs", [path.join(ROOT, "js/weave.mjs"), "text/javascript; charset=utf-8"]],
  ["/jspi-return-fixture.mjs", [path.join(HERE, "jspi-return-fixture.mjs"), "text/javascript; charset=utf-8"]],
]);

let server, chrome, cdp, profile, cleanupPromise;

async function cleanup() {
  if (cleanupPromise) return cleanupPromise;
  cleanupPromise = (async () => {
    cdp?.close();
    if (chrome && chrome.exitCode === null && chrome.signalCode === null) {
      const exited = new Promise((r) => chrome.once("exit", r));
      const kill = (sig) => {
        try { process.platform !== "win32" && chrome.pid ? process.kill(-chrome.pid, sig) : chrome.kill(sig); } catch {}
      };
      kill("SIGTERM");
      if (!(await Promise.race([exited.then(() => true), delay(2_000).then(() => false)]))) kill("SIGKILL");
    }
    if (server?.listening) await new Promise((r) => server.close(r));
    if (profile) await fs.promises.rm(profile, { recursive: true, force: true }).catch(() => {});
  })();
  return cleanupPromise;
}

async function waitUntil(fn, label) {
  const deadline = Date.now() + TIMEOUT_MS;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await delay(40);
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function main() {
  if (typeof WebSocket !== "function") throw new Error("Node 22+ with built-in WebSocket is required");
  const chromePath = findChrome(process.env.CHROME_BIN);
  if (!chromePath) throw new Error("Chrome/Chromium is required; set CHROME_BIN to its executable");

  server = http.createServer((req, res) => {
    const hit = routes.get(new URL(req.url, "http://127.0.0.1").pathname);
    if (!hit) { res.writeHead(404); res.end("not found"); return; }
    res.writeHead(200, { "content-type": hit[1], "cache-control": "no-store" });
    res.end(fs.readFileSync(hit[0]));
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const pageUrl = `http://127.0.0.1:${server.address().port}/`;
  profile = await fs.promises.mkdtemp(path.join(os.tmpdir(), "weave-jspi-chrome-"));

  let chromeOutput = "";
  chrome = spawn(chromePath, [
    "--headless=new",
    "--remote-debugging-port=0",
    `--user-data-dir=${profile}`,
    "--remote-allow-origins=*",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-dev-shm-usage",
    pageUrl,
  ], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" });
  let spawnError = null;
  chrome.on("error", (err) => { spawnError = err; });
  for (const s of [chrome.stdout, chrome.stderr]) {
    s.setEncoding("utf8");
    s.on("data", (chunk) => { chromeOutput = `${chromeOutput}${chunk}`.slice(-12_000); });
  }

  const devtoolsPort = await waitUntil(() => {
    if (spawnError) throw spawnError;
    if (chrome.exitCode !== null) throw new Error(`Chrome exited with ${chrome.exitCode}\n${chromeOutput}`);
    try {
      const p = Number(fs.readFileSync(path.join(profile, "DevToolsActivePort"), "utf8").trim().split(/\r?\n/)[0]);
      return Number.isSafeInteger(p) && p > 0 ? p : null;
    } catch { return null; }
  }, "Chrome DevTools port");

  const page = await waitUntil(async () => {
    try {
      const res = await fetch(`http://127.0.0.1:${devtoolsPort}/json/list`, { signal: AbortSignal.timeout(2_000) });
      if (!res.ok) return null;
      return (await res.json()).find((p) => p.type === "page" && p.url.startsWith(pageUrl)) ?? null;
    } catch { return null; }
  }, "JSPI smoke page");

  cdp = new Cdp(page.webSocketDebuggerUrl);
  await cdp.opened;
  await cdp.send("Runtime.enable");
  await waitUntil(async () => {
    if (cdp.exceptions.length > 0) throw new Error(`browser exceptions:\n${cdp.exceptions.join("\n")}`);
    return await cdp.eval("Boolean(window.__weaveJspiSmoke)");
  }, "JSPI page startup");

  const result = await cdp.eval("window.__weaveJspiSmoke", true);
  if (cdp.exceptions.length > 0) throw new Error(`browser exceptions:\n${cdp.exceptions.join("\n")}`);
  if (!Array.isArray(result?.checks) || result.checks.length !== 5) {
    throw new Error(`unexpected browser result: ${JSON.stringify(result)}`);
  }
  for (const check of result.checks) process.stdout.write(`ok: ${check}\n`);
  process.stdout.write("PASS: real headless Chrome completed the Weave JSPI smoke test\n");
}

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.once(sig, () => void cleanup().finally(() => process.exit(128 + (sig === "SIGINT" ? 2 : 15))));
}

main().catch((err) => {
  process.stderr.write(`FAIL: ${err.stack ?? err}\n`);
  process.exitCode = 1;
}).finally(cleanup);
