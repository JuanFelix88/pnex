import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const { outputText } = ts.transpileModule(
  readFileSync(new URL("../src/web-transport.ts", import.meta.url), "utf8"),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
);
const sessionId = "a1".repeat(16);
const storageKey = "pnex-web-session";

function setup(initialSession) {
  const sockets = [];
  const storage = new Map(initialSession ? [[storageKey, initialSession]] : []);
  const timers = new Map();
  const states = [];
  const output = [];
  const drawCallbacks = [];
  const window = Object.assign(new EventTarget(), {
    setInterval() { return Symbol(); },
    clearInterval() {},
    setTimeout(fn) { const id = Symbol(); timers.set(id, fn); return id; },
    clearTimeout(id) { timers.delete(id); },
  });
  class Socket {
    static OPEN = 1;
    static CLOSING = 2;
    readyState = 0;
    bufferedAmount = 0;
    sent = [];
    constructor(url) { this.url = String(url); sockets.push(this); }
    send(data) { this.sent.push(typeof data === "string" ? JSON.parse(data) : [...data]); }
    close(code = 1000, reason = "") { this.readyState = 3; this.onclose?.({ code, reason }); }
    open() { this.readyState = 1; this.onopen(); }
    message(data) { this.onmessage({ data }); }
    ready(id, offset) { this.message(JSON.stringify({ type: "ready", sessionId: id, offset })); }
  }
  const context = { exports: {}, URL, ArrayBuffer, Uint8Array, WebSocket: Socket, window,
    document: new EventTarget(), location: { href: "http://localhost:8092/", protocol: "http:" },
    fetch: async () => ({ status: 200 }),
    sessionStorage: { getItem: (key) => storage.get(key), setItem: (key, value) => storage.set(key, value), removeItem: (key) => storage.delete(key) },
  };
  runInNewContext(outputText, context);
  const transport = new context.exports.WebTransport({
    size: () => ({ cols: 80, rows: 24 }), output: (data) => output.push([...data]), outputGap: () => output.push("gap"),
    afterOutput: (callback) => drawCallbacks.push(callback), state: (value) => states.push(value.kind),
  });
  const tick = () => { for (const [id, fn] of [...timers]) { timers.delete(id); fn(); } };
  transport.connect();
  return { transport, sockets, storage, output, drawCallbacks, states, tick, window };
}

test("reconnects by ID and output offset without replaying input", () => {
  const { transport, sockets, storage, output, drawCallbacks, states, tick } = setup();
  const [first] = sockets;
  first.open();
  assert.deepEqual(first.sent, [{ cols: 80, rows: 24, offset: 0 }]);
  first.ready(sessionId, 0);
  first.message(Uint8Array.of(10, 20).buffer);
  first.message("synced");
  assert.equal(storage.get(storageKey), sessionId);
  assert.equal(transport.connected, false);
  drawCallbacks.shift()();
  transport.write(Uint8Array.of(30));
  assert.deepEqual(first.sent.at(-1), [30]);
  first.close(1006);
  transport.write(Uint8Array.of(40));
  tick();
  const second = sockets[1];
  second.open();
  assert.equal(second.url, "ws://localhost:8092/_pnex/terminal");
  assert.deepEqual(second.sent, [{ cols: 80, rows: 24, sessionId, offset: 2 }]);
  second.ready(sessionId, 2);
  second.message(Uint8Array.of(50).buffer);
  second.message("synced");
  drawCallbacks.shift()();
  assert.deepEqual(output, [[10, 20], [50]]);
  assert.deepEqual(states, ["connected", "reconnecting", "connected"]);
});

test("reload starts from the retained output and expiration requires an explicit start", () => {
  const { transport, sockets, storage, output, states, tick } = setup(sessionId);
  const [first] = sockets;
  first.open();
  assert.deepEqual(first.sent, [{ cols: 80, rows: 24, sessionId, offset: 0 }]);
  first.ready(sessionId, 1024);
  first.message(Uint8Array.of(10).buffer);
  assert.deepEqual(output, ["gap", [10]]);
  first.close(4404);
  tick();
  assert.equal(sockets.length, 1);
  assert.equal(states.at(-1), "ended");
  assert.equal(storage.get(storageKey), sessionId);
  transport.startNew();
  sockets[1].open();
  assert.equal(storage.has(storageKey), false);
  assert.deepEqual(sockets[1].sent, [{ cols: 80, rows: 24, offset: 0 }]);
});

test("pagehide detaches and a restored page reconnects without reusing the stale socket", () => {
  const { sockets, window, transport, tick } = setup(sessionId);
  const [first] = sockets;
  first.open();
  first.ready(sessionId, 0);
  first.message(Uint8Array.of(10).buffer);
  window.dispatchEvent(new Event("pagehide"));
  tick();
  assert.equal(first.readyState, 3);
  assert.equal(transport.connected, false);
  assert.equal(sockets.length, 1);
  window.dispatchEvent(new Event("pageshow"));
  const second = sockets[1];
  first.message(Uint8Array.of(20).buffer);
  second.open();
  assert.deepEqual(second.sent, [{ cols: 80, rows: 24, sessionId, offset: 1 }]);
});
