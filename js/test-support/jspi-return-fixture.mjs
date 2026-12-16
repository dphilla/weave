// Minimal Woven-ABI-valid Wasm module (validated by WebAssembly.validate +
// validateModuleAbi) with scalar-returning host imports (i32/i64), a nested
// loop helper, async __weave_init, and a checkpoint/resume unwind path.
import { validateModuleAbi } from "../weave.mjs";

const HEADER = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
const CONTROLS = [
  "__weave_state", "__weave_flag", "__weave_entry", "__weave_ctr",
  "__weave_sp", "__weave_stack_base", "__weave_stack_end", "__weave_rbase",
];
const META_TY = { i32: 0, i64: 1 };
const CORE_TY = { i32: 0x7f, i64: 0x7e };
const ENC = new TextEncoder();

function uleb(v) {
  const out = [];
  do { let b = v & 0x7f; v = Math.floor(v / 128); if (v) b |= 0x80; out.push(b); } while (v);
  return out;
}

function sleb(v) {
  const out = [];
  for (;;) {
    let b = v & 0x7f; v >>= 7;
    const done = (v === 0 && !(b & 0x40)) || (v === -1 && (b & 0x40));
    out.push(done ? b : b | 0x80);
    if (done) return out;
  }
}

const str = (s) => { const b = [...ENC.encode(s)]; return [...uleb(b.length), ...b]; };
const sec = (id, body) => [id, ...uleb(body.length), ...body];
const fnBody = (ops, locals = []) => {
  const decl = locals.length ? [...uleb(locals.length), ...locals.flatMap((t) => [1, CORE_TY[t]])] : [0];
  const b = [...decl, ...ops, 0x0b];
  return [...uleb(b.length), ...b];
};
const i32 = (v) => [0x41, ...sleb(v)];
const setG = (idx, v) => [...i32(v), 0x24, ...uleb(idx)];
const store32 = (off = 0) => [0x36, 0x02, ...uleb(off)];
const load32 = (off = 0) => [0x28, 0x02, ...uleb(off)];
const entryBody = (idx, ops) => fnBody([...setG(2, idx), ...setG(7, 0), ...setG(1, 0), ...ops]);

const ENTRIES = [
  { name: "add", params: [], results: ["i32"] },
  { name: "wide", params: [], results: ["i64"] },
  { name: "loop", params: ["i32"], results: ["i32"] },
  { name: "read", params: [], results: ["i32"] },
  { name: "checkpoint", params: [], results: ["i32"] },
];
const HOST_IMPORTS = [
  { module: "host", name: "value", params: [], results: ["i32"] },
  { module: "host", name: "wide", params: [], results: ["i64"] },
  { module: "host", name: "tick", params: ["i32"], results: ["i32"] },
  { module: "host", name: "load", params: [], results: ["i32"] },
  { module: "host", name: "first", params: [], results: ["i32"] },
  { module: "host", name: "second", params: [], results: ["i32"] },
];

function encodeMeta() {
  const b = [...ENC.encode("WVMT"), 1, 0, 1, 0, 0, 0];
  const u16 = (v) => b.push(v & 0xff, (v >> 8) & 0xff);
  const u32 = (v) => b.push(v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >> 24) & 0xff);
  const mstr = (s) => { const e = [...ENC.encode(s)]; u32(e.length); b.push(...e); };
  const tys = (xs) => { u16(xs.length); for (const x of xs) b.push(META_TY[x]); };
  u16(ENTRIES.length);
  for (const e of ENTRIES) { mstr(e.name); tys(e.params); tys(e.results); }
  u16(1); mstr("memory");
  u16(HOST_IMPORTS.length);
  for (const imp of HOST_IMPORTS) { mstr(imp.module); mstr(imp.name); tys(imp.params); tys(imp.results); }
  u16(CONTROLS.length);
  for (const c of CONTROLS) mstr(c);
  u32(0); u32(16);
  return b;
}

export function jspiReturnWasm() {
  const types = [
    [[], []], [[], ["i32"]], [[], ["i64"]], [["i32"], ["i32"]], [[], ["i32"]], [["i32"], ["i32"]],
  ];
  const imports = [
    ["host", "value", 1], ["host", "wide", 2], ["host", "tick", 3],
    ["host", "load", 1], ["host", "first", 1], ["host", "second", 1], ["weave", "poll", 4],
  ];
  const fnTypes = [0, 0, 3, 1, 2, 5, 1, 1];
  const fnExports = [["__weave_init", 7], ["__weave_resume", 8], ...ENTRIES.map((e, i) => [e.name, 10 + i])];

  const init = fnBody([
    0x10, 3, 0x21, 0, // local0 = host.load()
    0x10, 6, 0x04, 0x40, ...setG(0, 1), ...setG(1, 1), 0x0f, 0x0b, // weave.poll() must return 0 during init
    ...i32(0), 0x20, 0, ...store32(64),
  ], ["i32"]);
  const resume = fnBody([...setG(0, 0), ...setG(1, 0), ...i32(0), ...i32(0), ...load32(64), 0x10, 5, 0x6a, ...store32(0)]);
  const helper = fnBody([
    ...i32(0), 0x21, 1, ...i32(0), 0x21, 2,
    0x02, 0x40, 0x03, 0x40,
      0x20, 1, 0x20, 0, 0x4f, 0x0d, 1,
      0x20, 1, ...i32(1), 0x6a, 0x22, 1,
      0x10, 2, 0x20, 2, 0x6a, 0x21, 2, 0x0c, 0,
    0x0b, 0x0b, 0x20, 2,
  ], ["i32", "i32"]);
  const add = entryBody(0, [...i32(0), 0x10, 0, ...i32(5), 0x6a, ...store32(0), ...i32(0), ...load32(0)]);
  const wide = entryBody(1, [...i32(0), 0x10, 1, 0x42, ...sleb(7), 0x7c, 0x37, 0x03, 0, ...i32(0), 0x29, 0x03, 0]);
  const loop = entryBody(2, [...i32(0), 0x20, 0, 0x10, 9, ...store32(0), ...i32(0), ...load32(0)]);
  const read = entryBody(3, [...i32(0), ...i32(0), ...load32(64), ...store32(0), ...i32(0), ...load32(0)]);
  const checkpoint = entryBody(4, [
    ...i32(0), 0x10, 4, ...store32(64),
    0x10, 6, 0x04, 0x40, ...setG(0, 1), ...setG(1, 1), ...i32(0), 0x0f, 0x0b,
    ...i32(0), ...i32(0), ...load32(64), 0x10, 5, 0x6a, ...store32(0), ...i32(0), ...load32(0),
  ]);

  const bodies = [init, resume, helper, add, wide, loop, read, checkpoint];
  const wasm = Uint8Array.from([
    ...HEADER,
    ...sec(1, [...uleb(types.length), ...types.flatMap(([p, r]) => [0x60, ...uleb(p.length), ...p.map((t) => CORE_TY[t]), ...uleb(r.length), ...r.map((t) => CORE_TY[t])])]),
    ...sec(2, [...uleb(imports.length), ...imports.flatMap(([m, n, t]) => [...str(m), ...str(n), 0, ...uleb(t)])]),
    ...sec(3, [...uleb(fnTypes.length), ...fnTypes.flatMap(uleb)]),
    ...sec(5, [1, 0, 1]),
    ...sec(6, [...uleb(CONTROLS.length), ...CONTROLS.flatMap(() => [0x7f, 1, 0x41, 0, 0x0b])]),
    ...sec(7, [
      ...uleb(fnExports.length + 1 + CONTROLS.length),
      ...fnExports.flatMap(([n, i]) => [...str(n), 0, ...uleb(i)]),
      ...str("memory"), 2, 0,
      ...CONTROLS.flatMap((c, i) => [...str(c), 3, ...uleb(i)]),
    ]),
    ...sec(10, [...uleb(bodies.length), ...bodies.flat()]),
    ...sec(0, [...str("weave.meta"), ...encodeMeta()]),
  ]);
  if (!WebAssembly.validate(wasm)) throw new Error("generated JSPI return-value fixture is invalid WebAssembly");
  validateModuleAbi(wasm);
  return wasm;
}
