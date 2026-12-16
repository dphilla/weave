import assert from "node:assert/strict";
import test from "node:test";

import { SourceMigration, WeaveInstance, acceptMigration } from "./weave.mjs";
import { lifecycleWasm } from "./test-support/lifecycle-fixture.mjs";
import { jspiReturnWasm } from "./test-support/jspi-return-fixture.mjs";

const TICK = [{ module: "host", name: "tick" }];
const INITIALIZED = [{ module: "host", name: "initialized" }];
const RETURN_IMPORTS = ["value", "wide", "tick", "load", "first", "second"].map((name) => ({ module: "host", name }));

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const turn = () => new Promise((r) => setImmediate(r));

function services({ initialized, tick, snapshot, restore } = {}) {
  return new Map([["jspi.host.v1", {
    imports: { host: { initialized: initialized ?? (() => {}), tick: tick ?? (() => {}) } },
    snapshot: snapshot ?? (() => new Uint8Array()),
    restore: restore ?? (() => {}),
  }]]);
}

const makeInstance = ({ imports, opts, snapshot, restore } = {}) =>
  new WeaveInstance(lifecycleWasm(), services({ ...imports, snapshot, restore }), opts);

async function readyInstance(options = {}) {
  const inst = makeInstance(options);
  await inst.instantiate();
  const r = inst.init();
  if (options.opts?.suspendingImports?.length) await r;
  return inst;
}

function makeReturnInstance(imports, opts = {}) {
  const host = Object.fromEntries(RETURN_IMPORTS.map(({ name }) => [name, imports[name] ?? (() => Promise.resolve(0))]));
  return new WeaveInstance(
    jspiReturnWasm(),
    new Map([["jspi.return.v1", { imports: { host }, snapshot: () => new Uint8Array(), restore: () => {} }]]),
    { ...opts, suspendingImports: RETURN_IMPORTS },
  );
}

async function readyReturnInstance(imports, opts = {}) {
  const inst = makeReturnInstance(imports, opts);
  await inst.instantiate();
  await inst.init();
  return inst;
}

class MemoryPipe {
  constructor() { this.buf = new Uint8Array(); this.readers = []; this.err = null; }
  readExact(n) {
    if (this.err) return Promise.reject(this.err);
    return new Promise((resolve, reject) => { this.readers.push({ n, resolve, reject }); this.pump(); });
  }
  receive(bytes) {
    if (this.err) return;
    const next = new Uint8Array(this.buf.length + bytes.length);
    next.set(this.buf); next.set(bytes, this.buf.length);
    this.buf = next;
    this.pump();
  }
  pump() {
    while (this.readers.length && this.buf.length >= this.readers[0].n) {
      const { n, resolve } = this.readers.shift();
      resolve(this.buf.slice(0, n));
      this.buf = this.buf.slice(n);
    }
  }
  async write(bytes) { if (this.err) throw this.err; this.peer.receive(bytes.slice()); }
  close() {
    this.err ??= new Error("test stream closed");
    for (const r of this.readers.splice(0)) r.reject(this.err);
  }
}

function memoryPair(t) {
  const a = new MemoryPipe(), b = new MemoryPipe();
  a.peer = b; b.peer = a;
  t.after(() => { a.close(); b.close(); });
  return [a, b];
}

test("absent and empty selections preserve synchronous init and Promise rejection", async () => {
  for (const opts of [{}, { suspendingImports: [] }]) {
    const inst = makeInstance({ imports: { tick: () => Promise.resolve() }, opts });
    await inst.instantiate();
    assert.equal(inst.init(), undefined);
    await assert.rejects(inst.drive("run", [1]), /host import host\.tick must be synchronous/);
    assert.equal(inst.lifecycle, "failed");
  }
});

test("synchronous mode retains service snapshots during initialization and entry imports", async () => {
  for (const opts of [{}, { suspendingImports: [] }]) {
    let initBlobs, entryBlobs;
    const inst = makeInstance({
      imports: { initialized() { initBlobs = inst.serviceBlobs(); }, tick() { entryBlobs = inst.serviceBlobs(); } },
      opts,
      snapshot: () => Uint8Array.of(7),
    });
    await inst.instantiate();
    assert.equal(inst.init(), undefined);
    assert.deepEqual(initBlobs, [["jspi.host.v1", Uint8Array.of(7)]]);
    assert.deepEqual(await inst.drive("run", [1]), { status: "done", results: [1] });
    assert.deepEqual(entryBlobs, [["jspi.host.v1", Uint8Array.of(7)]]);
  }
});

test("suspending import descriptors reject malformed entries and duplicate/reserved selections", () => {
  for (const opts of [
    { suspendingImports: {} },
    { suspendingImports: [null] },
    { suspendingImports: ["host.tick"] },
    { suspendingImports: [{ module: "", name: "tick" }] },
    { suspendingImports: [{ module: "host", name: "" }] },
    { suspendingImports: [{ module: "host", name: "tick", extra: true }] },
    { suspendingImports: [{ module: "host" }] },
    { suspendingImports: [{ module: "host", name: "tick" }, { module: "host", name: "tick" }] },
    { suspendingImports: [{ module: "weave", name: "poll" }] },
    { suspendingImports: [Object.create({ module: "host", name: "tick" })] },
  ]) {
    assert.throws(() => makeInstance({ opts }), TypeError, JSON.stringify(opts));
  }
});

test("selection is copied and frozen and accepts null-prototype descriptors", async () => {
  const descriptor = { module: "host", name: "tick" };
  const selected = [descriptor];
  const inst = makeInstance({ imports: { tick: () => Promise.resolve() }, opts: { suspendingImports: selected } });
  selected.length = 0;
  descriptor.name = "missing";
  assert.throws(() => { inst.suspendingImports = []; }, TypeError);
  assert.equal(Object.isFrozen(inst.suspendingImports), true);
  assert.equal(Object.isFrozen(inst.suspendingImports[0]), true);
  await inst.instantiate();
  await inst.init();
  assert.deepEqual(await inst.drive("run", [1]), { status: "done", results: [1] });

  const nullProto = Object.assign(Object.create(null), { module: "host", name: "tick" });
  const inst2 = await readyInstance({ imports: { tick: () => Promise.resolve() }, opts: { suspendingImports: [nullProto] } });
  assert.deepEqual(await inst2.drive("run", [1]), { status: "done", results: [1] });
});

test("selected names must be declared function imports supplied by JavaScript functions", async () => {
  const missing = makeInstance({ opts: { suspendingImports: [{ module: "host", name: "missing" }] } });
  await assert.rejects(missing.instantiate(), /host\.missing is not a declared function import/);
  assert.equal(missing.lifecycle, "created");

  const nonFn = makeInstance({ imports: { tick: 1 }, opts: { suspendingImports: TICK } });
  await assert.rejects(nonFn.instantiate(), /host\.tick must be supplied as a JavaScript function/);
  assert.equal(nonFn.lifecycle, "created");

  for (const [module, name] of [["__proto__", "constructor"], ["constructor", "toString"], ["toString", "__proto__"]]) {
    const edge = makeInstance({ opts: { suspendingImports: [{ module, name }] } });
    await assert.rejects(edge.instantiate(), /is not a declared function import/);
    assert.equal(edge.lifecycle, "created");
  }
});

test("JSPI feature detection names missing APIs and leaves sync mode unaffected", async () => {
  for (const [api, expected] of [["Suspending", /WebAssembly\.Suspending/], ["promising", /WebAssembly\.promising/]]) {
    const desc = Object.getOwnPropertyDescriptor(WebAssembly, api);
    try {
      Object.defineProperty(WebAssembly, api, { ...desc, value: undefined });
      const inst = makeInstance({ opts: { suspendingImports: TICK } });
      await assert.rejects(inst.instantiate(), (e) => e instanceof TypeError && expected.test(e.message) && /unsupported runtime/.test(e.message));
      assert.equal(inst.lifecycle, "created");
    } finally {
      Object.defineProperty(WebAssembly, api, desc);
    }
  }
  const sDesc = Object.getOwnPropertyDescriptor(WebAssembly, "Suspending");
  const pDesc = Object.getOwnPropertyDescriptor(WebAssembly, "promising");
  try {
    Object.defineProperty(WebAssembly, "Suspending", { ...sDesc, value: undefined });
    Object.defineProperty(WebAssembly, "promising", { ...pDesc, value: undefined });
    for (const opts of [{}, { suspendingImports: [] }]) {
      const inst = makeInstance({ opts });
      await inst.instantiate();
      assert.equal(inst.init(), undefined);
    }
  } finally {
    Object.defineProperty(WebAssembly, "Suspending", sDesc);
    Object.defineProperty(WebAssembly, "promising", pDesc);
  }
});

test("JSPI wrapper construction errors identify the affected import or export", async (t) => {
  const sErr = new Error("suspender failed");
  t.mock.method(WebAssembly, "Suspending", function () { throw sErr; });
  await assert.rejects(makeInstance({ opts: { suspendingImports: TICK } }).instantiate(), (e) => /host import host\.tick/.test(e.message) && e.cause === sErr);

  t.mock.restoreAll();
  const pErr = new Error("promising failed");
  t.mock.method(WebAssembly, "promising", function () { throw pErr; });
  await assert.rejects(makeInstance({ opts: { suspendingImports: TICK } }).instantiate(), (e) => /export __weave_init/.test(e.message) && e.cause === pErr);
});

test("selected imports suspend repeatedly inside a woven loop and retain synchronous peers", async () => {
  const events = [];
  const inst = makeInstance({
    imports: {
      tick(v) { events.push(`start:${v}`); return Promise.resolve().then(() => events.push(`done:${v}`)); },
      initialized() { events.push("init"); },
    },
    opts: { suspendingImports: TICK, yieldMs: 60_000 },
  });
  await inst.instantiate();
  const initP = inst.init();
  assert.ok(initP instanceof Promise);
  await initP;
  assert.deepEqual(await inst.drive("run", [4]), { status: "done", results: [10] });
  assert.deepEqual(events, ["init", "start:1", "done:1", "start:2", "done:2", "start:3", "done:3", "start:4", "done:4"]);
});

test("non-selected imports keep rejecting Promise results in JSPI mode", async () => {
  const inst = makeInstance({ imports: { initialized: () => Promise.resolve(), tick() {} }, opts: { suspendingImports: TICK } });
  await inst.instantiate();
  await assert.rejects(inst.init(), /host import host\.initialized must be synchronous/);
  assert.equal(inst.lifecycle, "failed");
});

for (const [label, fn] of [
  ["asynchronous rejection", (err) => () => Promise.reject(err)],
  ["synchronous throw", (err) => () => { throw err; }],
]) {
  test(`selected import ${label} fails the guest and propagates the original error`, async () => {
    const err = new Error(`expected ${label}`);
    const inst = await readyInstance({ imports: { tick: fn(err) }, opts: { suspendingImports: TICK } });
    await assert.rejects(inst.drive("run", [1]), (actual) => actual === err);
    assert.equal(inst.lifecycle, "failed");
    await assert.rejects(inst.drive(null, null), /failed/);
  });
}

test("pending invocation owns lifecycle and excludes reentrant operations", async () => {
  const gate = deferred();
  let snapshots = 0;
  const inst = await readyInstance({
    imports: { tick: () => gate.promise },
    opts: { suspendingImports: TICK },
    snapshot() { snapshots++; return new Uint8Array(); },
  });
  const driving = inst.drive("run", [2]);
  void driving.catch(() => {});
  assert.equal(inst.lifecycle, "running");
  await assert.rejects(inst.drive("run", [1]), /running/);
  await turn();
  assert.equal(inst.lifecycle, "running");
  await assert.rejects(inst.init(), /running/);
  assert.throws(() => inst.checkpoint(), /running/);
  assert.throws(() => inst.restore({}), /running/);
  assert.throws(() => inst.serviceBlobs(), /running/);
  await assert.rejects(inst.instantiate(), /running/);
  assert.throws(() => new SourceMigration({}, inst, "jspi-test"), /running/);
  assert.equal(snapshots, 0);
  gate.resolve();
  assert.deepEqual(await driving, { status: "done", results: [3] });
});

test("abort waits for selected import settlement, unwinds, and resumes without repeating I/O", async () => {
  const gate = deferred();
  const events = [];
  const ac = new AbortController();
  const inst = await readyInstance({
    imports: { tick(v) { events.push(v); return v === 1 ? gate.promise : Promise.resolve(); } },
    opts: { suspendingImports: TICK, yieldMs: 60_000 },
  });
  const driving = inst.drive("run", [3], undefined, { signal: ac.signal });
  void driving.catch(() => {});
  await turn();
  ac.abort();
  await turn();
  assert.equal(inst.lifecycle, "running");
  await assert.rejects(inst.drive(null, null), /running/);
  assert.throws(() => inst.checkpoint(), /running/);
  gate.resolve();
  await assert.rejects(driving, { name: "AbortError", code: "WEAVE_ABORTED" });
  assert.equal(inst.lifecycle, "paused");
  assert.deepEqual(events, [1]);
  assert.deepEqual(await inst.drive(null, null), { status: "done", results: [6] });
  assert.deepEqual(events, [1, 2, 3]);
});

test("abort followed by selected-import rejection fails instead of publishing a continuation", async () => {
  const gate = deferred();
  const err = new Error("late import failure");
  const ac = new AbortController();
  const inst = await readyInstance({ imports: { tick: () => gate.promise }, opts: { suspendingImports: TICK } });
  const driving = inst.drive("run", [1], undefined, { signal: ac.signal });
  void driving.catch(() => {});
  await turn();
  ac.abort();
  gate.reject(err);
  await assert.rejects(driving, (actual) => actual === err);
  assert.equal(inst.lifecycle, "failed");
});

test("abort does not release ownership for a never-settling selected import", async () => {
  const gate = deferred();
  const ac = new AbortController();
  const inst = await readyInstance({ imports: { tick: () => gate.promise }, opts: { suspendingImports: TICK } });
  const driving = inst.drive("run", [1], undefined, { signal: ac.signal });
  void driving.catch(() => {});
  await turn();
  ac.abort();
  await turn();
  await turn();
  assert.equal(inst.lifecycle, "running");
  await assert.rejects(inst.drive(null, null), /running/);
  gate.resolve();
  await assert.rejects(driving, { name: "AbortError" });
  assert.equal(inst.lifecycle, "paused");
});

test("async initialization owns lifecycle until its selected import settles", async () => {
  const gate = deferred();
  const inst = makeInstance({ imports: { initialized: () => gate.promise }, opts: { suspendingImports: INITIALIZED } });
  await inst.instantiate();
  const initP = inst.init();
  assert.ok(initP instanceof Promise);
  assert.equal(inst.lifecycle, "initializing");
  await assert.rejects(inst.init(), /initializing/);
  await assert.rejects(inst.drive("run", [1]), /initializing/);
  assert.throws(() => inst.checkpoint(), /initializing/);
  assert.throws(() => inst.restore({}), /initializing/);
  assert.throws(() => inst.serviceBlobs(), /initializing/);
  await assert.rejects(inst.instantiate(), /initializing/);
  assert.throws(() => new SourceMigration({}, inst, "jspi-test"), /initializing/);
  gate.resolve();
  await initP;
  assert.equal(inst.lifecycle, "ready");
  assert.deepEqual(await inst.drive("run", [1]), { status: "done", results: [1] });
});

test("async initialization suppresses polls even if pollMode changes while suspended", async () => {
  const gate = deferred();
  const inst = makeInstance({ imports: { initialized: () => gate.promise }, opts: { suspendingImports: INITIALIZED, yieldMs: 0 } });
  await inst.instantiate();
  const initP = inst.init();
  assert.equal(inst.lifecycle, "initializing");
  inst.pollMode = "unwind";
  gate.resolve();
  await initP;
  assert.equal(inst.lifecycle, "ready");
  inst.pollMode = "run";
  assert.deepEqual(await inst.drive("run", [2]), { status: "done", results: [3] });
});

test("rejected async initialization is terminal", async () => {
  const err = new Error("init failed");
  const inst = makeInstance({ imports: { initialized: () => Promise.reject(err) }, opts: { suspendingImports: INITIALIZED } });
  await inst.instantiate();
  await assert.rejects(inst.init(), (actual) => actual === err);
  assert.equal(inst.lifecycle, "failed");
  await assert.rejects(inst.init(), /failed/);
});

test("service snapshots stay synchronous and a failed snapshot preserves the held continuation", async () => {
  const bg = deferred();
  let mode = "async";
  const inst = await readyInstance({
    imports: { tick: () => Promise.resolve() },
    opts: { suspendingImports: TICK },
    snapshot() {
      if (mode === "async") return bg.promise;
      if (mode === "pending") throw new Error("background operation still pending");
      return new Uint8Array();
    },
  });
  inst.pollMode = { afterPolls: 3 };
  assert.deepEqual(await inst.drive("run", [4], () => "hold"), { status: "held" });
  assert.throws(() => inst.checkpoint(), /host service jspi\.host\.v1 snapshot must be synchronous/);
  assert.equal(inst.lifecycle, "paused");
  bg.resolve();
  mode = "pending";
  assert.throws(() => inst.checkpoint(), /background operation still pending/);
  assert.equal(inst.lifecycle, "paused");
  mode = "settled";
  assert.equal(inst.checkpoint().services.length, 1);
  assert.deepEqual(await inst.drive(null, null), { status: "done", results: [10] });
});

test("restore rejects asynchronous service restoration", async () => {
  const src = await readyInstance({ imports: { tick: () => Promise.resolve() }, opts: { suspendingImports: TICK } });
  src.pollMode = { afterPolls: 3 };
  await src.drive("run", [3], () => "hold");
  const dst = makeInstance({ opts: { suspendingImports: TICK }, restore: () => Promise.resolve() });
  await dst.instantiate();
  assert.throws(() => dst.restore(src.checkpoint()), /host service jspi\.host\.v1 restore must be synchronous/);
  assert.equal(dst.lifecycle, "failed");
});

test("checkpoint restore resumes through promising __weave_resume and suspends again", async () => {
  const events = [];
  const src = await readyInstance({
    imports: { tick(v) { events.push(v); return Promise.resolve(); } },
    opts: { suspendingImports: TICK, yieldMs: 60_000 },
  });
  src.pollMode = { afterPolls: 3 };
  assert.deepEqual(await src.drive("run", [6], () => "hold"), { status: "held" });
  const dst = makeInstance({
    imports: { tick(v) { events.push(v); return Promise.resolve(); } },
    opts: { suspendingImports: TICK, yieldMs: 60_000 },
  });
  await dst.instantiate();
  dst.restore(src.checkpoint());
  assert.deepEqual(await dst.drive(null, null), { status: "done", results: [21] });
  assert.deepEqual(events, [1, 2, 3, 4, 5, 6]);
});

test("async scalar import results flow through Wasm i32 and i64 arithmetic", async () => {
  const inst = await readyReturnInstance({ value: () => Promise.resolve(37), wide: () => Promise.resolve(9007199254740993n) });
  assert.equal("promisingExports" in inst, false);
  assert.deepEqual(await inst.drive("add", []), { status: "done", results: [42] });
  assert.deepEqual(await inst.drive("wide", []), { status: "done", results: [9007199254741000n] });

  const plain = await readyReturnInstance({ value: () => 37 });
  assert.deepEqual(await plain.drive("add", []), { status: "done", results: [42] });
});

test("nested helper suspends repeatedly and accumulates async import results", async () => {
  const values = [];
  const inst = await readyReturnInstance({ tick(v) { values.push(v); return Promise.resolve(v * 3); } });
  assert.deepEqual(await inst.drive("loop", [4]), { status: "done", results: [30] });
  assert.deepEqual(values, [1, 2, 3, 4]);
});

test("async initialization stores its scalar result for a later entry", async () => {
  const inst = makeReturnInstance({ load: () => Promise.resolve(0x1234) });
  await inst.instantiate();
  const initP = inst.init();
  assert.ok(initP instanceof Promise);
  await initP;
  assert.deepEqual(await inst.drive("read", []), { status: "done", results: [0x1234] });
});

test("completed async result can unwind, checkpoint, restore, and call another async import", async () => {
  const events = [];
  const src = await readyReturnInstance({
    first() { events.push("first"); return Promise.resolve(17); },
    second() { events.push("source-second"); return Promise.resolve(25); },
  });
  src.pollMode = { afterPolls: 0 };
  assert.deepEqual(await src.drive("checkpoint", [], () => "hold"), { status: "held" });
  assert.deepEqual(events, ["first"]);
  const snap = src.checkpoint();
  assert.equal(snap.globals.find(([n]) => n === "__weave_flag")[1], 1);

  const dst = makeReturnInstance({
    first() { events.push("target-first"); return Promise.resolve(-1); },
    second() { events.push("target-second"); return Promise.resolve(25); },
  });
  await dst.instantiate();
  dst.restore(snap);
  assert.deepEqual(await dst.drive(null, null), { status: "done", results: [42] });
  assert.deepEqual(events, ["first", "target-second"]);
});

test("migration precopy and finish reject while a resumed JSPI import is pending without releasing the driver", async (t) => {
  const gate = deferred();
  let pending = false;
  const inst = await readyInstance({
    imports: { tick: () => pending ? gate.promise : Promise.resolve() },
    opts: { suspendingImports: TICK, yieldMs: 60_000 },
  });
  inst.pollMode = { afterPolls: 3 };
  assert.deepEqual(await inst.drive("run", [6], () => "hold"), { status: "held" });

  const [source, target] = memoryPair(t);
  const acceptance = acceptMigration(target, () => services(), {
    suspendingImports: TICK, targetReadTimeoutMs: 1_000, targetSessionTimeoutMs: 3_000,
  });
  void acceptance.catch(() => {});

  const migration = new SourceMigration(source, inst, "jspi-test", {
    budgetBytes: 1_000, maxRounds: 1, readTimeoutMs: 1_000, commitTimeoutMs: 1_000,
  });
  await migration.handshake();

  let writesAfter = 0;
  const origWrite = source.write.bind(source);
  source.write = async (bytes) => { writesAfter++; return origWrite(bytes); };

  pending = true;
  const driving = inst.drive(null, null);
  void driving.catch(() => {});
  assert.equal(inst.lifecycle, "running");
  await assert.rejects(migration.precopyStep(), /running/);
  await assert.rejects(migration.finish(), /running/);
  assert.equal(writesAfter, 0);
  assert.equal(inst.lifecycle, "running");
  await assert.rejects(inst.drive(null, null), /running/);
  gate.resolve();
  assert.deepEqual(await driving, { status: "done", results: [21] });
  await migration.abort();
  target.close();
  await assert.rejects(acceptance);
});

test("source migration transfers a completed async call and target suspends after COMMIT", async (t) => {
  const events = [];
  const src = await readyInstance({
    imports: { tick(v) { events.push(v); return Promise.resolve(); } },
    opts: { suspendingImports: TICK, yieldMs: 60_000 },
  });
  src.pollMode = { afterPolls: 3 };
  assert.deepEqual(await src.drive("run", [5], () => "hold"), { status: "held" });

  const [source, target] = memoryPair(t);
  const acceptance = acceptMigration(target, () => services({
    tick(v) { events.push(v); return Promise.resolve(); },
  }), { suspendingImports: TICK, targetReadTimeoutMs: 1_000, targetSessionTimeoutMs: 3_000, commitAckWriteTimeoutMs: 100 });
  void acceptance.catch(() => {});

  const migration = new SourceMigration(source, src, "jspi-source", {
    budgetBytes: 1 << 20, dirtyPageThreshold: 1_000, maxRounds: 1, readTimeoutMs: 1_000, commitTimeoutMs: 1_000,
  });
  await migration.handshake();
  assert.equal(await migration.precopyStep(), true);
  assert.equal((await migration.finish()).commitConfirmed, true);
  const { inst: dst } = await acceptance;
  assert.deepEqual(await dst.drive(null, null), { status: "done", results: [15] });
  assert.deepEqual(events, [1, 2, 3, 4, 5]);
  assert.equal(src.lifecycle, "retired");
});
