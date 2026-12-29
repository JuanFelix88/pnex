import type { TerminalSize } from "./main";

const terminalPath = "/_pnex/terminal";
export const accessPath = `${terminalPath}/access`;
const sessionKey = "pnex-web-session";
const handshakeTimeout = 15_000;
const heartbeatTimeout = 45_000;
const sessionIdPattern = /^[0-9a-f]{32}$/;

type ConnectionState =
  | { kind: "connected"; bashWindows: boolean | null }
  | { kind: "reconnecting" | "ended" | "auth-required"; message: string };

interface TerminalView {
  size(): TerminalSize;
  output(bytes: Uint8Array): void;
  outputGap(): void;
  afterOutput(callback: () => void): void;
  state(state: ConnectionState): void;
}

type Control =
  | { type: "ready"; sessionId: string; offset: number; bashWindows: boolean | null }
  | { type: "gap"; offset: number };

function parseControl(text: string): Control | undefined {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return; }
  if (!value || typeof value !== "object" || !("type" in value) || !("offset" in value)) return;
  const { type, offset } = value;
  if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) return;
  if (type === "gap") return { type, offset };
  if (type === "ready" && "sessionId" in value && typeof value.sessionId === "string" && sessionIdPattern.test(value.sessionId)) {
    const bashWindows = "bashWindows" in value && typeof value.bashWindows === "boolean" ? value.bashWindows : null;
    return { type, offset, sessionId: value.sessionId, bashWindows };
  }
}

function dimensions({ cols, rows }: TerminalSize): TerminalSize {
  return { cols: Math.min(500, cols), rows: Math.min(300, rows) };
}

function savedSession(): string | undefined {
  try {
    const id = sessionStorage.getItem(sessionKey);
    if (id && sessionIdPattern.test(id)) return id;
  } catch {
    // Private storage can be disabled. Reconnection still works within this page.
  }
}

export class WebTransport {
  private socket?: WebSocket;
  private sessionId = savedSession();
  private offset = 0;
  private ready = false;
  private stopped = false;
  private suspended = false;
  private attempt = 0;
  private lastMessage = 0;
  private retry?: number;
  private watchdog?: number;

  constructor(private readonly view: TerminalView) {}

  get connected(): boolean {
    return this.ready && this.socket?.readyState === WebSocket.OPEN;
  }

  connect(): void {
    window.addEventListener("online", this.wake);
    window.addEventListener("offline", () => {
      if (this.stopped || this.suspended) return;
      this.disconnect();
      this.reconnect();
    });
    window.addEventListener("pagehide", () => {
      this.suspended = true;
      this.disconnect();
    });
    window.addEventListener("pageshow", () => {
      const returning = this.suspended;
      this.suspended = false;
      if (returning && !this.stopped) this.reconnect();
      this.wake();
    });
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") this.wake();
    });
    this.open();
  }

  startNew(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.attempt = 0;
    this.offset = 0;
    this.remember(undefined);
    this.view.state({ kind: "reconnecting", message: "Opening terminal…" });
    this.open();
  }

  private remember(id: string | undefined): void {
    this.sessionId = id;
    try {
      if (id) sessionStorage.setItem(sessionKey, id);
      else sessionStorage.removeItem(sessionKey);
    } catch {
      // Keep the ID in memory if storage is unavailable.
    }
  }

  private readonly wake = (): void => {
    if (this.suspended || this.stopped) return;
    if (!this.socket) this.open();
    else if (Date.now() - this.lastMessage >= heartbeatTimeout) {
      this.disconnect();
      this.reconnect();
      this.open();
    }
  };

  private open(): void {
    this.clearRetry();
    if (this.socket || this.suspended || this.stopped) return;
    const url = new URL(terminalPath, location.href);
    url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(url);
    this.socket = socket;
    this.lastMessage = Date.now();
    socket.binaryType = "arraybuffer";
    const requestedId = this.sessionId;
    let identified = false;
    let bashWindows: boolean | null = null;
    let synced = false;
    let opened = false;
    this.watchdog = window.setInterval(() => {
      if (this.socket !== socket || Date.now() - this.lastMessage < (identified ? heartbeatTimeout : handshakeTimeout)) return;
      this.disconnect();
      this.reconnect();
    }, 1_000);
    socket.onopen = () => {
      if (this.socket !== socket) return;
      opened = true;
      socket.send(JSON.stringify({ ...dimensions(this.view.size()), sessionId: requestedId, offset: this.offset }));
    };
    socket.onmessage = ({ data }: MessageEvent<unknown>) => {
      if (this.socket !== socket) return;
      this.lastMessage = Date.now();
      if (data instanceof ArrayBuffer && identified) {
        this.view.output(new Uint8Array(data));
        this.offset += data.byteLength;
      } else if (typeof data === "string" && data !== "heartbeat") {
        if (data === "synced" && identified && !synced) {
          synced = true;
          this.view.afterOutput(() => {
            if (this.socket !== socket || socket.readyState !== WebSocket.OPEN) return;
            this.ready = true;
            this.attempt = 0;
            this.resize(this.view.size());
            this.view.state({ kind: "connected", bashWindows });
          });
          return;
        }
        const control = parseControl(data);
        if (!control || control.offset < this.offset || (control.type === "ready"
          ? identified || (requestedId !== undefined && requestedId !== control.sessionId)
          : !identified)) {
          this.stop("Invalid response from the terminal server.");
          return;
        }
        if (control.type === "ready") {
          identified = true;
          bashWindows = control.bashWindows;
          this.remember(control.sessionId);
        }
        if (control.offset > this.offset) this.view.outputGap();
        this.offset = control.offset;
      }
    };
    socket.onclose = ({ code, reason }) => {
      if (this.socket !== socket) return;
      this.disconnect();
      if (code === 4404) {
        this.stop("Terminal session is no longer available. Open a new terminal to continue.");
      } else if (code === 4400) {
        this.stop("Terminal exited. Open a new terminal to continue.");
      } else if (code === 4429 || code === 1011 || code === 1008) {
        this.stop(reason || "Could not open the terminal.");
      } else {
        this.reconnect(code === 4409 ? "Terminal is still connected. Retrying…" : undefined);
        if (!opened) void this.checkAccess();
      }
    };
  }

  private async checkAccess(): Promise<void> {
    try {
      const response = await fetch(accessPath, { cache: "no-store" });
      if (response.status === 401 && !this.socket && !this.stopped && !this.suspended) {
        this.stop("Access expired. Reload this tab to sign in.", "auth-required");
      }
    } catch {
      // Still offline; the socket will retry when the server comes back.
    }
  }

  private stop(message: string, kind: "ended" | "auth-required" = "ended"): void {
    this.disconnect();
    this.stopped = true;
    // Keep the old ID on the tab until the user explicitly opens a new terminal.
    this.view.state({ kind, message });
  }

  private reconnect(message = "Terminal disconnected. Reconnecting…"): void {
    if (this.stopped || this.suspended) return;
    this.view.state({ kind: "reconnecting", message });
    this.clearRetry();
    this.retry = window.setTimeout(() => this.open(), Math.min(500 * 2 ** this.attempt++, 5_000));
  }

  private clearRetry(): void {
    window.clearTimeout(this.retry);
    this.retry = undefined;
  }

  private disconnect(): void {
    this.clearRetry();
    window.clearInterval(this.watchdog);
    const socket = this.socket;
    this.socket = undefined;
    this.ready = false;
    if (socket && socket.readyState < WebSocket.CLOSING) socket.close(1000);
  }

  resize(size: TerminalSize): void {
    if (this.connected) this.socket?.send(JSON.stringify(dimensions(size)));
  }

  write(bytes: Uint8Array): void {
    const socket = this.socket;
    if (!socket || !this.connected) return;
    if (socket.bufferedAmount + bytes.length > 256 * 1024) {
      socket.close(4000, "Terminal input was too large.");
      return;
    }
    for (let offset = 0; offset < bytes.length; offset += 32 * 1024) {
      socket.send(bytes.subarray(offset, offset + 32 * 1024));
    }
  }
}
