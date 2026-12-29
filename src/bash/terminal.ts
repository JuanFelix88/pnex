import type { IBuffer, IMarker, ITheme, Terminal } from "@xterm/xterm";
import type { Kind, Span } from "./index";

const colors: Partial<Record<Kind, keyof ITheme>> = {
  available: "green", keyword: "magenta", string: "yellow", variable: "cyan",
  operator: "blue", number: "brightMagenta", comment: "brightBlack",
};

interface Row { y: number; x: number; start: number; end: number }

// PS1 prints a concealed HUD sentinel, CRLF and two spaces. Read the echo,
// including the part AFTER the cursor; never infer the edit from keystrokes.
export function readEdit(buffer: IBuffer, id: string) {
  if (buffer.type !== "normal") return;
  const cursor = buffer.baseY + buffer.cursorY;
  const sentinel = "\uE000" + id + "\uE001";
  let first = cursor;
  while (first > 0 && !buffer.getLine(first - 1)?.translateToString(true).includes(sentinel)) {
    first--;
  }
  if (!first || buffer.getLine(first)?.translateToString(false, 0, 2) !== "  ") return;

  const rows: Row[] = [];
  let text = "";
  for (let y = first; y < buffer.length; y++) {
    const line = buffer.getLine(y)!;
    let x = y === first ? 2 : 0;
    if (y > first && !line.isWrapped) {
      const previous = buffer.getLine(y - 1)!;
      // Readline can redraw a soft wrap using explicit cursor movement.
      const last = previous.getCell(previous.length - 1)!;
      if (last.getWidth() && !last.getChars()) {
        if (y > cursor) break;
        if (line.translateToString(false, 0, 2) === "> ") x = 2; // Bash PS2
        else if (!line.getCell(0)?.isInverse()) return; // bracketed multiline paste
        text += "\n";
      }
    }
    const start = text.length;
    text += line.translateToString(true, x);
    rows.push({ y, x, start, end: text.length });
    if (text.length > 128 * 1024) return;
  }
  return { text, rows };
}

type Edit = NonNullable<ReturnType<typeof readEdit>>;

// Advance in UTF-16 units for the parser and in cell widths for xterm.
// A wide glyph's trailing cell has width zero, combining marks share a cell.
export function paintRanges(buffer: IBuffer, rows: Row[], spans: Span[], theme: ITheme) {
  const ranges: { y: number; x: number; width: number; foregroundColor: string }[] = [];
  const cell = buffer.getNullCell();
  let i = 0;
  for (const row of rows) {
    const line = buffer.getLine(row.y);
    if (!line) continue;
    let offset = row.start;
    for (let x = row.x; offset < row.end && x < line.length; x++) {
      line.getCell(x, cell);
      const width = cell.getWidth();
      if (!width) continue;
      while (i < spans.length && spans[i].end <= offset) i++;
      const span = spans[i];
      if (!span) return ranges;
      const key = span.start <= offset && colors[span.kind];
      const foregroundColor = key && theme[key];
      if (typeof foregroundColor === "string") {
        const last = ranges.at(-1);
        if (last && last.y === row.y && last.x + last.width === x && last.foregroundColor === foregroundColor) {
          last.width += width;
        } else {
          ranges.push({ y: row.y, x, width, foregroundColor });
        }
      }
      offset += cell.getChars().length || 1;
    }
  }
  return ranges;
}

export class BashEditor {
  private worker?: Worker;
  private promptId: string | null = null;
  private frame = 0;
  private edit?: Edit;
  private pending?: string;
  private spans?: Span[];
  private markers: IMarker[] = [];
  private painted: ReturnType<typeof paintRanges> = [];

  private terminal: Terminal;

  constructor(terminal: Terminal) {
    this.terminal = terminal;
    terminal.onWriteParsed(this.schedule);
    terminal.onResize(() => { this.clear(); this.schedule(); });
    terminal.onScroll(() => { if (this.edit) this.schedule(); });
    terminal.buffer.onBufferChange(() => this.prompt(null));
  }

  start(windows: boolean | null, files: () => Promise<string[] | null>) {
    if (windows == null || this.worker) return;
    let worker: Worker;
    try {
      worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
    } catch {
      return; // Worker support is optional; never block the terminal.
    }
    this.worker = worker;
    worker.onerror = () => {
      if (worker === this.worker) this.stop();
      worker.terminate();
    };
    worker.postMessage(windows);
    worker.onmessage = ({ data }: MessageEvent<Span[]>) => {
      if (worker !== this.worker) return;
      const current = this.edit?.text === this.pending;
      this.pending = undefined;
      if (current) this.spans = data;
      if (current && !this.frame) this.paint();
      else this.schedule();
    };
    void files().then(names => {
      if (worker !== this.worker || !names) return;
      worker.postMessage(names);
      this.spans = undefined;
      if (this.pending) this.pending = ""; // invalidate the in-flight builtin-only result
      this.schedule();
    }).catch(() => { /* Builtins still work offline. */ });
    this.schedule();
  }

  prompt(id: string | null) {
    this.promptId = id;
    this.edit = undefined;
    this.spans = undefined;
    this.clear();
    this.schedule();
  }

  stop() {
    this.prompt(null);
    this.worker?.postMessage(null);
    this.worker = undefined;
    this.pending = undefined;
  }

  private schedule = () => {
    if (!this.worker || !this.promptId || this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      if (!this.worker || !this.promptId) return;
      const edit = readEdit(this.terminal.buffer.active, this.promptId);
      if (edit?.text !== this.edit?.text) {
        this.spans = undefined;
        if (edit && edit.text.length > 4096) this.clear();
      }
      this.edit = edit;
      if (!edit?.text) this.clear();
      else if (this.spans) this.paint();
      else if (this.pending === undefined) {
        this.pending = edit.text;
        this.worker.postMessage(edit.text);
      }
    });
  };

  private clear() {
    for (const marker of this.markers) marker.dispose();
    this.markers = [];
    this.painted = [];
  }

  paint() {
    if (!this.spans || !this.edit) return;
    const buffer = this.terminal.buffer.active;
    const bottom = buffer.viewportY + this.terminal.rows;
    const rows = this.edit.rows.filter(row => row.y >= buffer.viewportY && row.y < bottom);
    const ranges = paintRanges(buffer, rows, this.spans, this.terminal.options.theme!);
    // Registering even one decoration causes a full xterm refresh.
    if (ranges.length === this.painted.length && ranges.every((range, i) => {
      const old = this.painted[i];
      return old.y === range.y && old.x === range.x && old.width === range.width
        && old.foregroundColor === range.foregroundColor;
    }) && this.markers.every(marker => !marker.isDisposed)) return;
    this.clear();
    this.painted = ranges;
    let marker: IMarker | undefined;
    for (const { y, ...range } of ranges) {
      if (marker?.line !== y) {
        marker = this.terminal.registerMarker(y - buffer.baseY - buffer.cursorY);
        if (marker) this.markers.push(marker);
      }
      if (marker) this.terminal.registerDecoration({ marker, ...range });
    }
  }
}
