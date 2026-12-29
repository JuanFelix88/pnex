import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import xterm from "@xterm/xterm";
import { CommandIndex, createBashHighlighter } from "../src/bash/index.ts";
import { BashEditor, paintRanges, readEdit } from "../src/bash/terminal.ts";

const prompt = "\x1b[8m\uE00042\uE001\x1b[28m\r\n  ";
const theme = { green: "#12ab34", yellow: "#cb9800" };
const write = (term, text) => new Promise(resolve => term.write(text, resolve));

function terminal(t, cols = 80) {
  const term = new xterm.Terminal({ cols, rows: 12, theme, allowProposedApi: true });
  t.after(() => term.dispose());
  return term;
}

test("maps WASM UTF-16 spans across real xterm wraps, combining marks and wide cells", async t => {
  const term = terminal(t, 18);
  const buffer = term.buffer.active;
  const text = 'echo "e\u0301界😀" && git status | grep git';
  await write(term, "no trailing newline" + prompt + text + "\x1b[2A\r\x1b[2C");
  const edit = readEdit(buffer, "42");
  assert.equal(edit.text, text);
  assert.equal(readEdit(buffer, "43"), undefined);
  const grammar = readFileSync(new URL("../node_modules/tree-sitter-bash/tree-sitter-bash.wasm", import.meta.url));
  const bash = await createBashHighlighter(new CommandIndex(["git.exe", "grep.exe"]), grammar);
  t.after(() => bash.dispose());
  const ranges = paintRanges(buffer, edit.rows, bash.highlight(text), theme);
  const extract = color => ranges.filter(r => r.foregroundColor === color)
    .map(r => buffer.getLine(r.y).translateToString(false, r.x, r.x + r.width)).join("");
  assert.equal(extract(theme.green), "echogitgrep");
  assert.equal(extract(theme.yellow), '"e\u0301界😀"');
  assert.ok(ranges.every(r => r.x + r.width <= term.cols));
});

test("reads Bash continuation, redraw and erase, but not unrelated output or the alternate buffer", async t => {
  const term = terminal(t);
  const edit = () => readEdit(term.buffer.active, "42")?.text;
  await write(term, prompt + "ec\r  echo git\x1b[4D");
  assert.equal(edit(), "echo git");
  await write(term, "\x1b[K");
  assert.equal(edit(), "echo");
  await write(term, ' "abc\r\n> git" | grep foo');
  assert.equal(edit(), 'echo "abc\ngit" | grep foo');
  await write(term, "\r\nPassword: ");
  assert.equal(edit(), undefined);
  await write(term, "\x1b[?1049h" + prompt + "git");
  assert.equal(edit(), undefined);
});

test("coalesces writes, rejects obsolete work, refreshes the index and removes decorations on execution", async t => {
  const term = terminal(t);
  const messages = [];
  let frame, worker;
  const next = () => { const run = frame; frame = undefined; run?.(); };
  globalThis.requestAnimationFrame = callback => { frame = callback; return 1; };
  globalThis.Worker = class {
    constructor() { worker = this; }
    postMessage(message) { messages.push(message); }
  };
  t.after(() => { delete globalThis.requestAnimationFrame; delete globalThis.Worker; });
  const editor = new BashEditor(term);
  const files = Promise.withResolvers();
  const reply = () => worker.onmessage({ data: [{ start: 0, end: 3, kind: "available" }] });
  editor.start(null, () => assert.fail("not Bash"));
  editor.prompt("42");
  await write(term, prompt + "gi");
  editor.start(true, () => files.promise);
  next();
  assert.deepEqual(messages, [true, "gi"]);
  await write(term, "t");
  next();
  files.resolve(["git.exe"]);
  await files.promise;
  reply();
  next();
  assert.equal(term.markers.length, 0);
  assert.deepEqual(messages, [true, "gi", ["git.exe"], "git"]);
  reply();
  assert.equal(term.markers.length, 1);
  const marker = term.markers[0];
  await write(term, "\x1b[D");
  next();
  assert.equal(messages.length, 4);
  assert.equal(term.markers[0], marker);
  term.options.theme = { green: "#00ff00" };
  editor.paint();
  assert.ok(marker.isDisposed);
  assert.equal(term.markers.length, 1);
  editor.prompt(null);
  await write(term, "\r\ngit");
  next();
  assert.equal(term.markers.length, 0);
  assert.equal(messages.length, 4);
  editor.stop();
  assert.equal(messages.at(-1), null);
});
