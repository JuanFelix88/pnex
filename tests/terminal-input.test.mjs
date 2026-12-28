import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { createContext, runInContext } from "node:vm";
import ts from "typescript";

// Substitute Vite's production flag before loading the frontend script in the VM.
const source = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8").replaceAll("import.meta.env.DEV", "false");
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
});

// Register the real xterm handlers against a stubbed IPC bridge and minimal DOM.
function fixture({ heated = false, startupCommand } = {}) {
  const order = [];
  const writes = [];
  const events = new Map();
  const osc = new Map();
  const clonedWindows = [];
  const error = { hidden: true };
  const classes = () => {
    const values = new Set();
    return {
      add(...names) { names.forEach((name) => values.add(name)); },
      remove(...names) { names.forEach((name) => values.delete(name)); },
      contains(name) { return values.has(name); },
    };
  };
  const container = { clientWidth: 800, clientHeight: 600, classList: classes() };
  const loadingScreen = { hidden: true, classList: classes(), addEventListener() {}, remove() { this.removed = true; } };
  let output;
  let finishWrite;
  const fits = [];
  const timers = new Map();
  let now = 0;
  let nextTimer = 0;
  let resize;
  const hud = { status: "ready", element: {
    dataset: {}, querySelector() {},
    querySelectorAll() { order.push("hud"); return []; },
  } };
  let sessionId = 0;
  const terminal = {
    cols: 80, rows: 24,
    element: { querySelector() { return { append() {} }; } },
    parser: { registerOscHandler(id, callback) { osc.set(id, callback); } },
    onTitleChange() {}, onResize() {}, onRender() {}, onScroll() {}, attachCustomKeyEventHandler() {}, focus() {},
    input(data) { this.data(data); },
    write(_data, callback) { finishWrite = callback; },
    onData(handler) { this.data = handler; },
    onBinary(handler) { this.binary = handler; },
  };
  const appWindow = {
    async onCloseRequested() {},
    setTitle() { order.push("title"); },
  };
  const scope = createContext({
    exports: {}, TextEncoder, terminal, hud,
    Element: class {},
    inputShadow: { show() { order.push("shadow"); }, currentRevision() { return 0; }, clearIfRevision() {} },
    liquidCursor: { pulseTyping() { order.push("cursor"); } },
    terminalMotion: { pulseTyping() { order.push("motion"); } },
    fitAddon: { fit() { fits.push([now, container.clientWidth, container.clientHeight]); } },
    ResizeObserver: class { constructor(callback) { resize = callback; } observe() {} },
    performance: { now: () => now },
    window: Object.assign(new EventTarget(), {
      setTimeout(callback, delay) { const id = ++nextTimer; timers.set(id, { callback, at: now + delay }); return id; },
      clearTimeout(id) { timers.delete(id); },
    }),
    document: {
      documentElement: { dataset: {} },
      createElement() { return { setAttribute() {} }; },
      querySelector(selector) {
        if (selector === "#terminal-error") return error;
        if (selector === "#terminal-container") return container;
        if (selector === "#loading-screen") return loadingScreen;
        return { classList: classes(), addEventListener() {} };
      },
    },
    require(name) {
      switch (name) {
        case "@tauri-apps/api/core": return {
          isTauri: () => true,
          Channel: class {},
          invoke(command, bytes) {
            if (command === "get_config") return new Promise(() => {}); // Pause unrelated app bootstrap.
            if (command === "start_terminal") {
              output = bytes.output;
              return Promise.resolve({ sessionId: ++sessionId, outputMode: "channel", heated, startupCommand });
            }
            if (command === "new_window") {
              clonedWindows.push(JSON.parse(JSON.stringify(bytes)));
              return Promise.resolve();
            }
            assert.equal(command, "write_terminal");
            assert.equal(Object.prototype.toString.call(bytes), "[object ArrayBuffer]");
            order.push("write");
            return new Promise((resolve, reject) => {
              writes.push({ bytes: [...new Uint8Array(bytes)], resolve, reject });
            });
          },
        };
        case "@tauri-apps/api/window": return { getCurrentWindow: () => appWindow };
        case "@tauri-apps/api/event": return { async listen(event, handler) { events.set(event, handler); } };
        case "./terminal-output": return { async prepareSharedTerminalOutput() {} };
        default: return {};
      }
    },
  });
  runInContext(outputText, scope);
  runInContext("setupTerminal(terminal, fitAddon, liquidCursor, inputShadow, terminalMotion)", scope);
  return {
    terminal, order, writes, error, hud,
    container, fits, resize: () => resize(),
    loadingScreen,
    clonedWindows,
    shellContext: (payload) => osc.get(7777)(payload),
    altDrag: () => runInContext(
      "onTitlebarMouseDown({ buttons: 1, altKey: true, screenX: 120, screenY: 40, preventDefault() {} })",
      scope,
    ),
    receivePrompt() {
      output.onmessage(new ArrayBuffer(1));
      runInContext('currentCwd = "/workspace"', scope); // The OSC handler runs during xterm.write.
    },
    finishWrite: () => finishWrite(),
    advance(ms) {
      const target = now + ms;
      while (true) {
        const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
        if (!next || next[1].at > target) break;
        now = next[1].at;
        timers.delete(next[0]);
        next[1].callback();
      }
      now = target;
    },
    connect: () => runInContext("connectTerminal(terminal, inputShadow)", scope),
    enableHud: () => runInContext("activeHud = hud; acceptingShellCommand = true", scope),
    exit: () => events.get("terminal:exit")({ payload: { sessionId } }),
    payloads: () => writes.map(({ bytes }) => bytes),
  };
}

test("idle input invokes IPC before typing effects, title and HUD, and does so again after draining", async () => {
  const f = fixture();
  await f.connect();
  f.enableHud();
  f.terminal.data("é\r");
  assert.deepEqual(f.order, ["write", "cursor", "shadow", "motion", "title", "hud"]);
  assert.deepEqual(f.payloads(), [[0xc3, 0xa9, 13]]);
  assert.equal(f.hud.element.dataset.status, "running");

  f.writes[0].resolve();
  await setImmediate();
  f.order.length = 0;
  f.terminal.data("x");
  assert.deepEqual(f.order, ["write", "cursor", "shadow", "motion"]);
  f.writes[1].resolve();
});

test("text and binary share a FIFO while effects stay responsive and errors do not stall writes", async () => {
  const f = fixture();
  await f.connect();
  f.terminal.data("A");
  f.terminal.binary("\x00\xff");
  f.terminal.data("B");
  assert.deepEqual(f.order, ["write", "cursor", "shadow", "motion", "cursor", "shadow", "motion"]);
  assert.deepEqual(f.payloads(), [[65]]);

  f.writes[0].reject(new Error("write failed"));
  await setImmediate();
  assert.equal(f.error.textContent, "Could not send data to the terminal: Error: write failed");
  assert.equal(f.error.hidden, false);
  assert.deepEqual(f.payloads(), [[65], [0, 255]]);

  f.writes[1].resolve();
  await setImmediate();
  assert.deepEqual(f.payloads(), [[65], [0, 255], [66]]);
  f.writes[2].resolve();
});

test("a new session discards queued old input without overtaking an in-flight write", async () => {
  const f = fixture();
  await f.connect();
  f.terminal.data("A");
  f.terminal.data("stale");
  f.exit();
  f.terminal.data("inactive");
  await f.connect();
  f.terminal.data("N");
  assert.deepEqual(f.payloads(), [[65]]);

  f.writes[0].resolve();
  await setImmediate();
  assert.deepEqual(f.payloads(), [[65], [78]]);
  f.writes[1].resolve();
});

test("resize fits immediately, throttles continuous events and applies the final size", () => {
  const f = fixture();
  f.fits.length = 0; // setup performs an initial fit independently of resize events.
  f.resize();
  assert.deepEqual(f.fits, [[0, 800, 600]]);
  f.advance(50);
  f.container.clientWidth = 850;
  f.resize();
  f.advance(50);
  f.container.clientWidth = 900;
  f.resize();
  f.advance(49);
  assert.equal(f.fits.length, 1);
  f.advance(1);
  assert.deepEqual(f.fits[1], [150, 900, 600]);
  f.advance(20);
  f.container.clientWidth = 950;
  f.resize();
  f.advance(130);
  assert.deepEqual(f.fits[2], [300, 950, 600]);
  f.advance(150);
  f.container.clientWidth = 1000;
  f.resize();
  assert.deepEqual(f.fits[3], [450, 1000, 600]);
});

test("a heated terminal never shows the loading screen and reveals on the xterm write callback", async () => {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  assert.match(html, /<div id="loading-screen"[^>]*\shidden(?:\s|>)/);
  const f = fixture({ heated: true });
  await f.connect();
  assert.equal(f.loadingScreen.hidden, true);
  assert.equal(f.container.classList.contains("terminal-revealed"), false);
  f.receivePrompt();
  assert.equal(f.container.classList.contains("terminal-revealed"), false);
  assert.equal(f.loadingScreen.hidden, true);
  f.finishWrite();
  assert.equal(f.container.classList.contains("terminal-revealed"), true);
  assert.equal(f.container.classList.contains("terminal-reveal-instant"), true);
  assert.equal(f.loadingScreen.removed, true);
});

test("a terminal that does not emit a Pnex prompt still reveals on fallback", async () => {
  const f = fixture();
  await f.connect();
  assert.equal(f.loadingScreen.hidden, false);
  f.advance(2_999);
  assert.equal(f.container.classList.contains("terminal-revealed"), false);
  f.advance(1);
  assert.equal(f.container.classList.contains("terminal-revealed"), true);
  assert.equal(f.loadingScreen.classList.contains("loading-screen-dismissed"), true);
});

test("Alt+drag inherits only the running shell command, not TUI input or the last finished command", async () => {
  const f = fixture();
  await f.connect();
  f.shellContext("exec=enabled");
  f.shellContext("cwd=/workspace");
  f.terminal.data("\x1b[200~pi --continue\x1b[201~");
  f.terminal.data("\r");
  f.altDrag();
  assert.equal(f.clonedWindows.at(-1).inheritedCommand, undefined);

  f.shellContext("exec=start");
  f.terminal.data("/inside-the-tui\r");
  f.altDrag();
  assert.deepEqual(f.clonedWindows.at(-1), {
    inheritedDirectory: "/workspace",
    inheritedCommand: "pi --continue",
    dragPosition: { x: 120, y: 40 },
  });

  f.shellContext("cwd=/workspace");
  f.altDrag();
  assert.equal(f.clonedWindows.at(-1).inheritedCommand, undefined);
});

test("Alt+drag does not guess at commands supplied by history or Bash continuation", async () => {
  const f = fixture();
  await f.connect();
  f.shellContext("exec=enabled");
  f.shellContext("cwd=/workspace");
  f.terminal.data("pi");
  f.terminal.data("\x1b[A\r");
  f.shellContext("exec=start");
  f.altDrag();
  assert.equal(f.clonedWindows.at(-1).inheritedCommand, undefined);

  f.shellContext("cwd=/workspace");
  f.terminal.data("!!\r");
  f.shellContext("exec=start");
  f.altDrag();
  assert.equal(f.clonedWindows.at(-1).inheritedCommand, undefined);

  f.shellContext("cwd=/workspace");
  f.terminal.data('printf "%s\r');
  f.terminal.data('completed"\r');
  f.shellContext("exec=start");
  f.altDrag();
  assert.equal(f.clonedWindows.at(-1).inheritedCommand, undefined);
});

test("a clone starts its inherited command exactly once after the prompt, warm or cold", async () => {
  for (const heated of [false, true]) {
    const f = fixture({ heated, startupCommand: "pi --continue" });
    await f.connect();
    assert.deepEqual(f.payloads(), []);
    f.shellContext("cwd=/workspace");
    f.shellContext("cwd=/workspace");
    assert.deepEqual(f.payloads(), [[...Buffer.from("pi --continue\r")]]);
  }
});
