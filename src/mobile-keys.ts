import type { Terminal } from "@xterm/xterm";

// This web-only module loads before the login field can open the keyboard.
// Use layout width, not the visible aspect ratio: the keyboard can flip it.
const page = document.documentElement;
const heights = new Map([[page.clientWidth, page.clientHeight]]);
const keys = [
  ["Esc", "\x1b"], ["Tab", "\t"], ["Ctrl", ""], ["Alt", ""],
  ["←", "D"], ["↑", "A"], ["↓", "B"], ["→", "C"],
] as const;

function modifiedInput(data: string, ctrl: boolean, alt: boolean): string {
  const arrow = /^\x1b(?:\[|O)([ABCD])$/.exec(data);
  if (arrow) return `\x1b[1;${1 + (ctrl ? 4 : 0) + (alt ? 2 : 0)}${arrow[1]}`;
  if (data.length !== 1) return data; // Never rewrite a paste or terminal reply.
  if (ctrl) {
    if (/^[a-z@-_\x20]$/i.test(data)) data = String.fromCharCode(data.charCodeAt(0) & 31);
    else if (data === "?") data = "\x7f";
  }
  return alt ? "\x1b" + data : data;
}

export function setupMobileKeys(terminal: Terminal): (input: string) => string {
  const mobile = matchMedia("(pointer: coarse), (max-width: 640px)");
  const viewport = window.visualViewport;
  const textarea = terminal.textarea;
  const root = page.style;
  const bar = document.createElement("div");
  bar.id = "mobile-keys";
  bar.hidden = true;
  bar.setAttribute("role", "group");
  bar.setAttribute("aria-label", "Terminal keys");
  const modifiers = new Set<string>();
  const reset = (): void => {
    modifiers.clear();
    for (const button of bar.querySelectorAll("[aria-pressed]")) button.setAttribute("aria-pressed", "false");
  };

  const preventFocusChange = (event: Event): void => event.preventDefault();
  bar.addEventListener("pointerdown", preventFocusChange);
  bar.addEventListener("mousedown", preventFocusChange);
  // Safari can still move focus on a tap. Cancel its native touch activation
  // and handle the tap directly, without refocusing the xterm textarea.
  bar.addEventListener("touchstart", preventFocusChange, { passive: false });
  for (const [label, value] of keys) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "menu-trigger";
    button.textContent = label;
    if (!value) button.setAttribute("aria-pressed", "false");
    const sendKey = (): void => {
      if (bar.hidden) return;
      if (!value) {
        if (!modifiers.delete(label)) modifiers.add(label);
        button.setAttribute("aria-pressed", String(modifiers.has(label)));
      } else if (value === "\x1b" || value === "\t") {
        terminal.input(value);
      } else {
        terminal.input((terminal.modes.applicationCursorKeysMode ? "\x1bO" : "\x1b[") + value);
      }
    };
    button.addEventListener("click", sendKey);
    button.addEventListener("touchend", (event) => {
      event.preventDefault();
      const touch = event.changedTouches[0];
      if (touch && event.changedTouches.length === 1 && !event.touches.length &&
          button.contains(document.elementFromPoint(touch.clientX, touch.clientY))) sendKey();
    }, { passive: false });
    bar.append(button);
  }

  let focused = !!textarea && document.activeElement === textarea;
  let settleTimer: number | undefined;
  const hideBar = (): void => {
    bar.hidden = true;
    reset();
  };
  const syncViewport = (): void => {
    if (!mobile.matches || !viewport || !viewport.height) return;
    const { height, width, offsetTop, offsetLeft, scale } = viewport;
    root.setProperty("--visible-height", height + "px");
    root.setProperty("--visible-top", offsetTop + "px");
    // Keep the bar inside the visible slice without reflowing the terminal.
    root.setProperty("--visible-width", width + "px");
    root.setProperty("--visible-left", Math.max(0, offsetLeft) + "px");

    // Zoom reduces height in CSS pixels without taking up keyboard space.
    // Some browsers resize the layout too, so retain the expanded measurement.
    const visible = height * scale;
    const reference = Math.max(heights.get(page.clientWidth) ?? 0, page.clientHeight, visible);
    heights.set(page.clientWidth, reference);
    if (focused && reference - visible >= 120) bar.hidden = false;
    else if (!bar.hidden) hideBar();

    if (window.location.hash === "#teclado") {
      page.dataset.keyboard = `F${+focused} L${page.clientHeight} V${Math.round(height)} R${Math.round(reference)} Z${scale.toFixed(2)} B${+!bar.hidden}`;
    } else if (page.dataset.keyboard) {
      delete page.dataset.keyboard;
    }
  };
  // WebKit can report the previous geometry during focus/resize. Re-read after
  // the transition even if it doesn't send another resize (WebKit 265578).
  const refresh = (): void => {
    syncViewport();
    window.clearTimeout(settleTimer);
    settleTimer = window.setTimeout(syncViewport, 400);
  };
  const blur = (): void => {
    focused = false;
    hideBar();
    refresh();
  };
  const update = (): void => {
    if (mobile.matches) {
      document.querySelector("#app")!.append(bar);
      refresh();
    } else {
      hideBar();
      delete page.dataset.keyboard;
      bar.remove();
      root.removeProperty("--visible-height");
      root.removeProperty("--visible-top");
      root.removeProperty("--visible-width");
      root.removeProperty("--visible-left");
    }
  };
  mobile.addEventListener("change", update);
  viewport?.addEventListener("resize", refresh);
  viewport?.addEventListener("scroll", refresh);
  textarea?.addEventListener("focus", () => {
    focused = true;
    refresh();
  });
  textarea?.addEventListener("blur", blur);
  terminal.element?.addEventListener("touchend", refresh, { passive: true });
  window.addEventListener("resize", refresh);
  window.addEventListener("hashchange", refresh);
  window.addEventListener("focus", () => {
    focused = !!textarea && document.activeElement === textarea;
    refresh();
  });
  window.addEventListener("blur", blur);
  update();

  return (input) => {
    if (!modifiers.size) return input;
    const data = modifiedInput(input, modifiers.has("Ctrl"), modifiers.has("Alt"));
    reset();
    return data;
  };
}
