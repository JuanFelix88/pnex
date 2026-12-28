import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const { outputText } = ts.transpileModule(
  readFileSync(new URL("../src/mobile-keys.ts", import.meta.url), "utf8"),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
);

function fixture({ hasViewport = true, height = 844 } = {}) {
  const buttons = new Map();
  const sent = [];
  const styles = new Map();
  const media = Object.assign(new EventTarget(), { matches: true });
  const viewport = Object.assign(new EventTarget(), { height, width: 390, offsetTop: 0, offsetLeft: 0, scale: 1 });
  const timers = new Map();
  const window = Object.assign(new EventTarget(), {
    visualViewport: hasViewport ? viewport : undefined,
    location: { hash: "" },
    setTimeout(fn) { timers.set(fn, fn); return fn; },
    clearTimeout(id) { timers.delete(id); },
  });
  const settle = () => {
    for (const fn of [...timers.values()]) { timers.delete(fn); fn(); }
  };
  const bar = Object.assign(new EventTarget(), {
    setAttribute() {},
    append(button) { buttons.set(button.textContent, button); },
    querySelectorAll() { return [...buttons.values()].filter((button) => button["aria-pressed"]); },
    remove() { this.attached = false; },
  });
  let hitTarget = null;
  const document = {
    activeElement: null,
    documentElement: {
      clientWidth: 390,
      clientHeight: height,
      dataset: {},
      style: { setProperty: (key, value) => styles.set(key, value), removeProperty: (key) => styles.delete(key) },
    },
    elementFromPoint: () => hitTarget,
    querySelector: () => ({ append() { bar.attached = true; } }),
    createElement: (tag) => tag === "div" ? bar : Object.assign(new EventTarget(), {
      setAttribute(key, value) { this[key] = value; },
      contains(node) { return this === node; },
    }),
  };
  const scope = { exports: {}, window, document, matchMedia: () => media };
  runInNewContext(outputText, scope);
  const terminal = {
    modes: { applicationCursorKeysMode: false },
    textarea: new EventTarget(),
    focus() { assert.fail("An auxiliary key must not refocus the textarea"); },
    input(data) { sent.push(map(data)); },
  };
  const map = scope.exports.setupMobileKeys(terminal);
  const resize = (height, scale = 1, offsetTop = 0) => {
    Object.assign(viewport, { height, scale, offsetTop });
    viewport.dispatchEvent(new Event("resize"));
  };
  const focus = (target = terminal.textarea) => {
    const old = document.activeElement;
    document.activeElement = target;
    if (old !== target) old?.dispatchEvent(new Event("blur"));
    target?.dispatchEvent(new Event("focus"));
  };
  const open = () => { focus(); resize(495); };
  const touch = (key, inside = true) => {
    const button = buttons.get(key);
    const start = new Event("touchstart", { cancelable: true });
    assert.equal(bar.dispatchEvent(start), false, "native tap must be canceled before focus changes");
    hitTarget = inside ? button : null;
    const end = Object.assign(new Event("touchend", { cancelable: true }), {
      changedTouches: [{ clientX: 20, clientY: 20 }], touches: [],
    });
    assert.equal(button.dispatchEvent(end), false, "native click must not send the key again");
  };
  return {
    terminal, sent, buttons, media, bar, styles, document, resize, focus, open, touch,
    viewport, window, settle,
    tap: (key) => buttons.get(key).dispatchEvent(new Event("click")),
  };
}

test("Ctrl and Alt are one-shot, cancellable, and reset on blur", () => {
  const { tap, buttons, terminal, sent, focus, open } = fixture();
  open();
  tap("Ctrl");
  assert.equal(buttons.get("Ctrl")["aria-pressed"], "true");
  terminal.input("C");
  assert.equal(buttons.get("Ctrl")["aria-pressed"], "false");
  terminal.input("c");
  tap("Ctrl");
  tap("Ctrl");
  terminal.input("x");
  tap("Alt");
  terminal.input("b");
  tap("Ctrl");
  focus(null);
  terminal.input("d");
  open();
  tap("Ctrl");
  terminal.input("pasted text");
  assert.deepEqual(sent, ["\x03", "c", "x", "\x1bb", "d", "pasted text"]);
});

test("terminal keys use normal, application and modified cursor sequences", () => {
  const { tap, terminal, sent, media, bar, open } = fixture();
  open();
  for (const key of ["Esc", "Tab", "←", "↑", "↓", "→"]) tap(key);
  terminal.modes.applicationCursorKeysMode = true;
  tap("↑");
  tap("Ctrl");
  tap("←");
  tap("Alt");
  tap("→");
  tap("→");
  assert.deepEqual(sent, ["\x1b", "\t", "\x1b[D", "\x1b[A", "\x1b[B", "\x1b[C",
    "\x1bOA", "\x1b[1;5D", "\x1b[1;3C", "\x1bOC"]);
  media.matches = false;
  media.dispatchEvent(new Event("change"));
  assert.equal(bar.attached, false);
  assert.equal(bar.hidden, true);
});

test("touch sends exactly once without losing focus; dragging off sends nothing", () => {
  const { touch, document, terminal, sent, bar, open } = fixture();
  open();
  touch("↑");
  touch("↑");
  touch("↓", false);
  touch("Ctrl");
  terminal.input("c");
  assert.deepEqual(sent, ["\x1b[A", "\x1b[A", "\x03"]);
  assert.equal(document.activeElement, terminal.textarea);
  assert.equal(bar.hidden, false);
});

test("bar requires the terminal keyboard, not browser chrome or zoom", () => {
  const { bar, tap, sent, resize, focus, styles } = fixture();
  assert.equal(bar.hidden, true);
  resize(495);
  focus(new EventTarget());
  assert.equal(bar.hidden, true, "another input's keyboard must not show the bar");
  tap("↓");
  assert.deepEqual(sent, []);
  focus();
  assert.equal(bar.hidden, false);
  resize(495, 1, 30);
  assert.equal(styles.get("--visible-top"), "30px");
  assert.equal(styles.get("--visible-height"), "495px");
  assert.equal(bar.hidden, false);
  focus(null);
  assert.equal(bar.hidden, true, "blur hides the bar before the keyboard finishes closing");
  focus();
  resize(790);
  assert.equal(bar.hidden, true, "browser chrome changes do not count as a keyboard");
  resize(495, 1.5);
  assert.equal(bar.hidden, true, "pinch zoom does not count as a keyboard");
  resize(495);
  assert.equal(bar.hidden, false);
  resize(844);
  assert.equal(bar.hidden, true, "dismissing the keyboard hides the bar even if focus remains");
});

test("without Visual Viewport the bar stays hidden", () => {
  const { bar, open } = fixture({ hasViewport: false });
  open();
  assert.equal(bar.hidden, true);
});

test("the keyboard can resize both viewports; Done can leave the terminal focused", () => {
  const { bar, document, focus, resize, touch, terminal, sent } = fixture({ height: 700 });
  focus();
  document.documentElement.clientHeight = 416;
  resize(416);
  assert.equal(bar.hidden, false);
  for (const key of ["↑", "↑", "Tab", "Esc", "Alt", "→", "Ctrl"]) touch(key);
  terminal.input("c");
  touch("Ctrl");
  document.documentElement.clientHeight = 700;
  resize(700);
  assert.equal(bar.hidden, true);
  terminal.input("c");
  assert.deepEqual(sent, ["\x1b[A", "\x1b[A", "\t", "\x1b", "\x1b[1;3C", "\x03", "c"]);
});

test("focus can precede activeElement and Safari can settle after the last resize event", () => {
  const { terminal, bar, document, viewport, resize, settle, styles } = fixture();
  terminal.textarea.dispatchEvent(new Event("focus"));
  resize(844);
  viewport.height = 432;
  viewport.offsetTop = 14;
  settle();
  assert.equal(bar.hidden, false);
  assert.equal(styles.get("--visible-height"), "432px");
  assert.equal(styles.get("--visible-top"), "14px");
  document.activeElement = terminal.textarea;
  terminal.textarea.dispatchEvent(new Event("blur"));
  settle();
  assert.equal(bar.hidden, true, "a late resize must not undo Done");
});

test("keyboard detection normalizes zoom and separates portrait and landscape", () => {
  const { bar, document, focus, resize } = fixture();
  focus();
  resize(844 / 1.25, 1.25);
  assert.equal(bar.hidden, true, "zoom alone");
  resize(420 / 1.25, 1.25);
  assert.equal(bar.hidden, false, "keyboard plus zoom");
  Object.assign(document.documentElement, { clientWidth: 844, clientHeight: 350 });
  resize(350);
  assert.equal(bar.hidden, true, "rotation is not keyboard activation");
  document.documentElement.clientHeight = 164;
  resize(164);
  assert.equal(bar.hidden, false);
  Object.assign(document.documentElement, { clientWidth: 390, clientHeight: 424 });
  resize(424);
  assert.equal(bar.hidden, false, "reuse the original portrait reference");
});

test("zoom and horizontal panning keep the keyboard bar in the visible viewport", () => {
  const { bar, media, open, resize, styles, viewport } = fixture();
  open();
  Object.assign(viewport, { width: 195, offsetLeft: 80 });
  resize(495 / 2, 2, 60);
  assert.equal(bar.hidden, false);
  assert.equal(styles.get("--visible-width"), "195px");
  assert.equal(styles.get("--visible-left"), "80px");
  assert.equal(styles.get("--visible-top"), "60px");
  viewport.offsetLeft = 120;
  viewport.dispatchEvent(new Event("scroll"));
  assert.equal(styles.get("--visible-left"), "120px");
  resize(844 / 2, 2);
  assert.equal(bar.hidden, true, "closing the keyboard still hides the bar while zoomed");
  media.matches = false;
  media.dispatchEvent(new Event("change"));
  assert.equal(styles.has("--visible-width"), false);
  assert.equal(styles.has("--visible-left"), false);
});
