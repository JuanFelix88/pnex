import { Channel, invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { currentMonitor, getCurrentWindow, PhysicalPosition, PhysicalSize, ProgressBarStatus } from "@tauri-apps/api/window";
import { openUrl } from "@tauri-apps/plugin-opener";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { BashEditor } from "./bash/terminal";
import { InputShadow } from "./input-shadow";
import { KeyboardFeedback, configuredKeyboardFeedbackSettings, type KeyboardFeedbackSettings } from "./keyboard-feedback";
import {
  DEFAULT_LIQUID_CURSOR_SETTINGS,
  LiquidCursor,
  type CursorAnimation,
  type LiquidCursorSettings,
} from "./liquid-cursor";
import { notify as sendSystemNotification } from "./notifications";
import { prepareSharedTerminalOutput, type SharedTerminalOutput } from "./terminal-output";
import { TerminalMotion, configuredTerminalMotionSettings, createHudMotionGlow, type TerminalMotionSettings } from "./terminal-motion";
import { themeAppearance, type ThemeAppearance } from "./theme-appearance";
import { builtinThemes, configuredTheme, type TerminalTheme } from "./themes";
import "./styles.css";

export interface AppConfig {
  shell?: string;
  startDirectory?: string;
  fontSize: number;
  fontFamily: string;
  fontWeight: number;
  fontWeightBold: number;
  theme: unknown;
  uiThemeName?: string;
  cursorAnimation?: CursorAnimation;
  liquidCursor?: Partial<LiquidCursorSettings>;
  headerLoading?: Partial<HeaderLoadingSettings>;
  terminalMotion?: Partial<TerminalMotionSettings>;
  keyboardFeedback?: Partial<KeyboardFeedbackSettings>;
  terminalTexture?: Partial<TerminalTextureSettings>;
  terminalHeating?: boolean;
}

interface LiquidCursorConfigChanged {
  sourceWindow: string;
  cursorAnimation: CursorAnimation;
  liquidCursor: LiquidCursorSettings;
}

const HEADER_LOADING_COLORS = ["blue", "cyan", "yellow", "green", "red", "white"] as const;

interface HeaderLoadingSettings {
  color: typeof HEADER_LOADING_COLORS[number];
  maskOpacity: number;
}

interface HeaderLoadingConfigChanged {
  sourceWindow: string;
  headerLoading: HeaderLoadingSettings;
}

interface TerminalMotionConfigChanged {
  sourceWindow: string;
  terminalMotion: TerminalMotionSettings;
}

interface KeyboardFeedbackConfigChanged {
  sourceWindow: string;
  keyboardFeedback: KeyboardFeedbackSettings;
}

interface TerminalTextureSettings {
  enabled: boolean;
  intensity: number;
}

interface TerminalTextureConfigChanged {
  sourceWindow: string;
  terminalTexture: TerminalTextureSettings;
}

export interface TerminalSize {
  cols: number;
  rows: number;
}

interface TerminalStarted {
  sessionId: number;
  startupCommand?: string;
  outputMode: "channel" | "shared";
  heated: boolean;
  bashWindows: boolean | null;
}

interface TerminalExit {
  sessionId: number;
}

interface TerminalError {
  sessionId: number;
  message: string;
}

interface GitContext {
  branch: string;
  user: string;
}

type MenuAction =
  | "new-window"
  | "new-window-here"
  | "new-window-here-command"
  | "reset-session"
  | "close-app"
  | "open-config"
  | "toggle-terminal-heating"
  | "copy"
  | "paste"
  | "select-all"
  | "center-window"
  | "restore-window"
  | "set-theme"
  | "set-ui-theme"
  | "open-liquid-cursor"
  | "open-header-loading"
  | "open-terminal-motion"
  | "open-terminal-texture"
  | "open-keyboard-feedback"
  | "toggle-devtools"
  | "about";

interface MenuItem {
  label?: string;
  action?: MenuAction;
  hint?: string;
  separator?: true;
  disabled?: boolean;
  heading?: true;
  theme?: TerminalTheme;
  uiThemeName?: string;
  checked?: boolean;
  opensView?: true;
}

const PROMPT_HUD_SENTINEL_PATTERN = /\uE000(\d+)\uE001/;
const PROMPT_HUD_SENTINELS_PATTERN = /\uE000\d+\uE001/g;
const MAX_PROMPT_HUDS = 2_000;

let appWindow: ReturnType<typeof getCurrentWindow>;
let web: typeof import("./web") | undefined;
let bashEditor: BashEditor | undefined;

function startBashEditor(windows: boolean | null) {
  bashEditor?.start(windows, async () => {
    if (!web) return invoke<string[] | null>("bash_command_names");
    const response = await fetch("/_pnex/terminal/commands", { method: "POST" });
    return response.ok ? response.json() : null;
  });
}

let transport: TerminalTransport = {
  get connected() { return activeSessionId !== null; },
  write: writeDesktopInput,
  resize: (size) => invoke<void>("resize_terminal", { size }),
};

interface TerminalTransport {
  readonly connected: boolean;
  write(bytes: Uint8Array): void;
  resize(size: TerminalSize): void | Promise<void>;
}
let previousPlacement: { position: PhysicalPosition; size: PhysicalSize; maximized: boolean } | null = null;
let changingPlacement = false;
const terminalElement = requiredElement("#terminal");
const terminalContainer = requiredElement("#terminal-container");
const errorElement = requiredElement("#terminal-error");
const menuPopup = requiredElement("#menu-popup");
const titlebarTitle = requiredElement("#titlebar-title");
const loadingScreen = requiredElement("#loading-screen");

let activeSessionId: number | null = null;
let currentCwd = "";
let pendingExitCode = 0;
let inputBuffer = "";
let lastCommand = "";
let acceptingShellCommand = false;
let shellConfirmsExecution = false;
let pendingCloneCommand: string | null = null;
let runningCloneCommand: string | null = null;
let replayableCommandInput = true;
let pendingStartupCommand: string | null = null;
let shellTitle: string | null = null;
let shellName = "bash";
let currentWindowTitle = "pnex";
let oscProgressRunning = false;
let titleProgressRunning = false;
let terminalRunning = false;
let terminalRunningStateVersion = 0;
let lastTitleProgressFrame: string | null = null;
let lastTitleProgressFrameAt = 0;
let titleProgressTimer: number | null = null;
let isWindowFocused = true;
let inEscapeSequence = false;
let activeHud: PromptHud | null = null;
let focusedHud: PromptHud | null = null;
let selectionShimmerId = 0;
let terminalRevealed = false;
let firstPromptRendered = false;
let activeSessionHeated = false;
let terminalRevealTimer: number | null = null;
let terminalHeating = false;
let liquidCursorSaveQueue = Promise.resolve();
let headerLoadingSaveQueue = Promise.resolve();
let terminalMotionSaveQueue = Promise.resolve();
let keyboardFeedbackSaveQueue = Promise.resolve();
let terminalTextureSaveQueue = Promise.resolve();
let closingAfterCursorSave = false;
let terminalConnectionVersion = 0;
let resetSessionPromise: Promise<void> | null = null;
let activeSharedTerminalOutput: SharedTerminalOutput | null = null;
const promptHuds: PromptHud[] = [];
const promptHudsById = new Map<string, PromptHud>();

interface PromptHud {
  promptId: string;
  cwd: string;
  gitBranch: string;
  gitUser: string;
  exitCode: number;
  status: "ready" | "running" | "success" | "error";
  commandStartedAt: Date | null;
  commandEndedAt: Date | null;
  element: HTMLElement;
  disposed: boolean;
  hasAppeared: boolean;
}

function requiredElement<T extends HTMLElement = HTMLElement>(selector: string): T {
  const element = document.querySelector<T>(selector);
  if (!element) {
    throw new Error(`Required element not found: ${selector}`);
  }
  return element;
}

function showLoadingScreen(): void {
  terminalRevealed = false;
  firstPromptRendered = false;
  activeSessionHeated = false;
  terminalContainer.classList.remove("terminal-revealed", "terminal-reveal-instant");
  loadingScreen.classList.remove("loading-screen-dismissed");
  loadingScreen.hidden = false;
  document.body.append(loadingScreen);
}

function dismissLoadingScreen(): void {
  loadingScreen.classList.add("loading-screen-dismissed");
  loadingScreen.addEventListener("transitionend", () => {
    if (loadingScreen.classList.contains("loading-screen-dismissed")) loadingScreen.remove();
  }, { once: true });
}

function revealTerminal(immediately = false): void {
  if (terminalRevealed) return;
  terminalRevealed = true;
  if (terminalRevealTimer !== null) {
    window.clearTimeout(terminalRevealTimer);
    terminalRevealTimer = null;
  }

  if (immediately) terminalContainer.classList.add("terminal-reveal-instant");
  if (immediately || loadingScreen.hidden) loadingScreen.remove();
  else dismissLoadingScreen();
  terminalContainer.classList.add("terminal-revealed");
}

function revealFirstPrompt(): void {
  if (firstPromptRendered && activeSessionId !== null) revealTerminal(activeSessionHeated);
}

function warmCurrentDirectory(terminal: Terminal): void {
  if (!terminalHeating || !isWindowFocused || activeSessionId === null || !currentCwd) return;
  void invoke("warm_terminal", { directory: currentCwd, size: currentSize(terminal) })
    .catch((error: unknown) => console.warn("Could not warm the terminal.", error));
}

function setupLoadingScreenDragging(): void {
  const loadingScreen = document.querySelector<HTMLElement>("#loading-screen");
  if (!loadingScreen) return;

  loadingScreen.addEventListener("mousedown", (event) => {
    if (event.button !== 0) return;

    void appWindow.startDragging().catch((error: unknown) => {
      showError(`Could not move the window: ${String(error)}`);
    });
  });
}

function showError(message: string): void {
  errorElement.textContent = message;
  errorElement.hidden = false;
}

function clearError(): void {
  errorElement.hidden = true;
  errorElement.textContent = "";
}

function applyUiTheme(name?: string): void {
  // ponytail: one built-in HUD is enough until a second design exists.
  document.documentElement.dataset.uiTheme = name === "Default Theme" ? name : "Default Theme";
}

function configuredShellName(shell: string): string {
  const configured = shell.trim();
  const executable = configured.match(/^"([^"]+)"/)?.[1] ?? configured.split(/\s+/, 1)[0];
  return executable?.split(/[\\/]/).pop()?.replace(/\.exe$/i, "")
    || (navigator.userAgent.includes("Windows") ? "powershell" : "bash");
}

function updateTerminalRunningState(): void {
  const running = oscProgressRunning || titleProgressRunning;
  document.documentElement.dataset.terminalRunning = String(running);
  if (running === terminalRunning) return;

  terminalRunning = running;
  if (web) return;
  const stateVersion = ++terminalRunningStateVersion;
  void appWindow.setProgressBar({
    status: running ? ProgressBarStatus.Indeterminate : ProgressBarStatus.None,
  }).catch((error: unknown) => {
    console.warn("Could not update taskbar progress.", error);
  });
  if (running) return;

  queueMicrotask(() => {
    if (terminalRunning || stateVersion !== terminalRunningStateVersion || isWindowFocused) return;

    const title = currentWindowTitle;
    void sendSystemNotification({
      title,
      body: "Terminal processing has stopped.",
      activateWindowOnClick: true,
    }).catch((error: unknown) => {
      console.warn("Could not show terminal completion notification.", error);
    });
  });
}

function clearTitleProgress(): void {
  if (titleProgressTimer !== null) window.clearTimeout(titleProgressTimer);
  titleProgressTimer = null;
  titleProgressRunning = false;
  lastTitleProgressFrame = null;
  lastTitleProgressFrameAt = 0;
  updateTerminalRunningState();
}

function trackAgentTitleProgress(title: string): void {
  // Codex emits successive braille frames in its OSC 0 title every 100 ms while pending.
  const frame = title.match(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/u)?.[0] ?? null;
  if (frame === null) {
    clearTitleProgress();
    return;
  }

  const now = performance.now();
  if (lastTitleProgressFrame !== null
    && frame !== lastTitleProgressFrame
    && now - lastTitleProgressFrameAt <= 500) {
    titleProgressRunning = true;
    updateTerminalRunningState();
  }
  lastTitleProgressFrame = frame;
  lastTitleProgressFrameAt = now;

  if (titleProgressTimer !== null) window.clearTimeout(titleProgressTimer);
  titleProgressTimer = window.setTimeout(clearTitleProgress, 500);
}

function animateTitlebarTitle(): void {
  titlebarTitle.classList.remove("titlebar-title-enter");
  void titlebarTitle.offsetWidth;
  titlebarTitle.classList.add("titlebar-title-enter");
}

function setWindowTitle(title: string): void {
  const changed = titlebarTitle.textContent !== title;
  currentWindowTitle = title;
  titlebarTitle.textContent = title;
  if (!changed) return;

  animateTitlebarTitle();
  if (web) document.title = title;
  else void appWindow.setTitle(title);
}

function updateWindowTitle(isRunning = false, command = lastCommand): void {
  if (shellTitle !== null) {
    setWindowTitle(shellTitle);
    return;
  }

  const normalized = currentCwd.replace(/\\/g, "/").replace(/\/$/, "");
  const folder = normalized.slice(normalized.lastIndexOf("/") + 1) || "~";
  const idleTitle = `${shellName} - ${folder}`;
  const title = isRunning && command
    ? `● ${command} [${folder}] — pnex`
    : isRunning ? `● ${idleTitle}` : idleTitle;
  setWindowTitle(title);
}

async function setupWindowFocus(onFocused: () => void): Promise<void> {
  await appWindow.onFocusChanged(({ payload: focused }) => {
    isWindowFocused = focused;
    if (focused) onFocused();
  });
  isWindowFocused = await appWindow.isFocused();
  if (isWindowFocused) onFocused();
}

function createTerminal(config: AppConfig): {
  terminal: Terminal;
  fitAddon: FitAddon;
  liquidCursor: LiquidCursor;
  inputShadow: InputShadow;
} {
  const theme = configuredTheme(config.theme);
  const appearance = themeAppearance(theme);
  const cursorAnimation = configuredCursorAnimation(config.cursorAnimation);
  const liquidCursorSettings = configuredLiquidCursorSettings(config.liquidCursor);
  config.cursorAnimation = cursorAnimation;
  config.liquidCursor = liquidCursorSettings;
  applyTheme(theme, appearance);
  document.documentElement.style.setProperty("--terminal-font-family", config.fontFamily);
  document.documentElement.style.setProperty("--terminal-font-size", `${config.fontSize}px`);
  document.documentElement.style.setProperty("--terminal-font-weight", String(config.fontWeight));
  const terminal = new Terminal({
    allowProposedApi: true,
    // The opaque window needs no background transparency; xterm's transparent
    // WebGL atlas thins glyphs even on solid light backgrounds (xterm.js #4212).
    allowTransparency: false,
    cursorBlink: cursorAnimation === "disabled",
    cursorInactiveStyle: cursorAnimation === "disabled" ? "outline" : "none",
    cursorStyle: "block",
    fontFamily: config.fontFamily,
    fontSize: config.fontSize,
    fontWeight: config.fontWeight,
    fontWeightBold: config.fontWeightBold,
    scrollback: 2_000,
    minimumContrastRatio: appearance.minimumContrastRatio,
    theme: toXtermTheme(theme, cursorAnimation, appearance),
  });
  const fitAddon = new FitAddon();

  terminal.loadAddon(fitAddon);
  terminal.loadAddon(new WebLinksAddon((_event, uri) => {
    if (web) {
      window.open(uri, "_blank", "noopener,noreferrer");
      return;
    }
    void openUrl(uri).catch((error: unknown) => {
      console.error(`Could not open terminal link: ${uri}`, error);
    });
  }));
  terminal.open(terminalElement);
  const liquidCursor = new LiquidCursor(
    terminal,
    cursorAnimation,
    appearance.liquidCursor,
    appearance.liquidPulse,
    liquidCursorSettings,
  );
  const inputShadow = new InputShadow(terminal, liquidCursorSettings);
  setupSelectionShimmer(terminal);
  loadWebglRenderer(terminal);
  return { terminal, fitAddon, liquidCursor, inputShadow };
}

function setupSelectionShimmer(terminal: Terminal): void {
  const terminalHost = terminal.element;
  const screen = terminalHost?.querySelector<HTMLElement>(".xterm-screen");
  if (!terminalHost || !screen) return;

  const id = `selection-shimmer-${selectionShimmerId++}`;
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.classList.add("selection-shimmer");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("hidden", "");
  svg.innerHTML = `
    <defs>
      <linearGradient id="${id}-gradient">
        <stop offset="0" stop-opacity="0" />
        <stop class="selection-shimmer-highlight" offset="50%" stop-opacity="0.55" />
        <stop offset="100%" stop-opacity="0" />
      </linearGradient>
      <clipPath id="${id}-clip" clipPathUnits="userSpaceOnUse">
        <path shape-rendering="crispEdges" />
      </clipPath>
    </defs>
    <g clip-path="url(#${id}-clip)">
      <rect class="selection-shimmer-sweep" x="-70%" width="70%" height="100%" fill="url(#${id}-gradient)" />
      <rect class="selection-shimmer-sweep selection-shimmer-sweep-offset" x="-70%" width="70%" height="100%" fill="url(#${id}-gradient)" />
    </g>
  `;
  const path = svg.querySelector("clipPath path");
  if (!path) return;

  const tooltip = document.createElement("div");
  const tooltipLabel = document.createElement("span");
  tooltip.className = "selection-copy-tooltip";
  tooltipLabel.textContent = "ctrl+intert";
  tooltip.append(tooltipLabel);
  tooltip.setAttribute("aria-hidden", "true");
  tooltip.hidden = true;
  screen.append(svg, tooltip);

  let frame = 0;
  let copied = false;
  let copiedTimer = 0;
  let columnSelection = false;
  let controlPressed = false;
  const render = (): void => {
    frame = 0;
    const range = terminal.getSelectionPosition();
    const width = screen.clientWidth;
    const height = screen.clientHeight;
    if ((!controlPressed && !copied) || !range || !width || !height) {
      svg.setAttribute("hidden", "");
      tooltip.hidden = true;
      return;
    }

    const viewportY = terminal.buffer.active.viewportY;
    const firstRow = Math.max(range.start.y, viewportY);
    const lastRow = Math.min(range.end.y, viewportY + terminal.rows - 1);
    const cellWidth = width / terminal.cols;
    const cellHeight = height / terminal.rows;
    const columnStart = Math.min(range.start.x, range.end.x);
    const columnEnd = Math.max(range.start.x, range.end.x);
    const segments: string[] = [];
    let anchorX = 0;
    let anchorY = 0;

    for (let row = firstRow; row <= lastRow; row++) {
      const start = Math.max(0, columnSelection ? columnStart : row === range.start.y ? range.start.x : 0);
      const end = Math.min(terminal.cols, columnSelection ? columnEnd : row === range.end.y ? range.end.x : terminal.cols);
      if (end <= start) continue;

      const x = start * cellWidth;
      const y = (row - viewportY) * cellHeight;
      const segmentWidth = (end - start) * cellWidth;
      if (segments.length === 0) {
        anchorX = x;
        anchorY = y;
      }
      segments.push(`M${x} ${y}h${segmentWidth}v${cellHeight}h-${segmentWidth}Z`);
    }

    const visible = segments.length > 0;
    svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
    path.setAttribute("d", segments.join(""));
    svg.toggleAttribute("hidden", !visible);
    tooltip.hidden = !visible;
    if (!visible) return;

    const tooltipWidth = tooltip.offsetWidth;
    const tooltipHeight = tooltip.offsetHeight;
    const gap = 4;
    const top = anchorY >= tooltipHeight + gap
      ? anchorY - tooltipHeight - gap
      : Math.min(height - tooltipHeight, anchorY + cellHeight + gap);
    tooltip.style.left = `${Math.max(0, Math.min(anchorX, width - tooltipWidth))}px`;
    tooltip.style.top = `${Math.max(0, top)}px`;
  };
  const scheduleRender = (): void => {
    if (!frame) frame = requestAnimationFrame(render);
  };

  const setControlPressed = (pressed: boolean): void => {
    if (controlPressed === pressed) return;
    controlPressed = pressed;
    scheduleRender();
  };

  terminalHost.addEventListener("pnex:copied", () => {
    copied = true;
    tooltipLabel.textContent = "copied!";
    tooltip.classList.remove("selection-copy-tooltip-copied");
    void tooltip.offsetWidth;
    tooltip.classList.add("selection-copy-tooltip-copied");
    scheduleRender();
    window.clearTimeout(copiedTimer);
    copiedTimer = window.setTimeout(() => {
      copied = false;
      tooltipLabel.textContent = "ctrl+intert";
      tooltip.classList.remove("selection-copy-tooltip-copied");
      scheduleRender();
    }, 1_000);
  });

  screen.addEventListener("mousedown", (event) => {
    columnSelection = event.altKey && event.detail === 1;
    setControlPressed(event.ctrlKey);
  }, { capture: true });
  terminal.textarea?.addEventListener("keydown", () => {
    columnSelection = false;
  });
  window.addEventListener("keydown", (event) => {
    if (event.key === "Control") setControlPressed(true);
  });
  window.addEventListener("keyup", (event) => {
    if (event.key === "Control") setControlPressed(false);
  });
  window.addEventListener("blur", () => setControlPressed(false));
  terminal.onSelectionChange(scheduleRender);
  terminal.onScroll(scheduleRender);
  terminal.onResize(scheduleRender);
}

function loadWebglRenderer(terminal: Terminal): void {
  let webglAddon: WebglAddon | undefined;
  try {
    webglAddon = new WebglAddon();
    webglAddon.onContextLoss(() => webglAddon?.dispose());
    terminal.loadAddon(webglAddon);
  } catch (error: unknown) {
    webglAddon?.dispose();
    console.warn("WebGL renderer unavailable; using the xterm DOM renderer.", error);
  }
}


function configuredCursorAnimation(value?: CursorAnimation): CursorAnimation {
  return value === "disabled" ? "disabled" : "liquid";
}

function configuredLiquidCursorSettings(
  value?: Partial<LiquidCursorSettings>,
): LiquidCursorSettings {
  const clamp = (
    candidate: unknown,
    fallback: number,
    maximum: number,
    minimum = 0,
  ): number => {
    if (typeof candidate !== "number" || !Number.isFinite(candidate)) return fallback;
    return Math.min(Math.max(Math.round(candidate), minimum), maximum);
  };

  return {
    animationLength: clamp(
      value?.animationLength,
      DEFAULT_LIQUID_CURSOR_SETTINGS.animationLength,
      500,
    ),
    shortAnimationLength: clamp(
      value?.shortAnimationLength,
      DEFAULT_LIQUID_CURSOR_SETTINGS.shortAnimationLength,
      200,
    ),
    instantShortMoves: typeof value?.instantShortMoves === "boolean"
      ? value.instantShortMoves
      : DEFAULT_LIQUID_CURSOR_SETTINGS.instantShortMoves,
    instantShortMoveDistance: clamp(
      value?.instantShortMoveDistance,
      DEFAULT_LIQUID_CURSOR_SETTINGS.instantShortMoveDistance,
      5,
      1,
    ),
    instantShortMoveDelay: clamp(
      value?.instantShortMoveDelay,
      DEFAULT_LIQUID_CURSOR_SETTINGS.instantShortMoveDelay,
      100,
    ),
    trailSize: clamp(value?.trailSize, DEFAULT_LIQUID_CURSOR_SETTINGS.trailSize, 100),
    typingOverlay: typeof value?.typingOverlay === "boolean"
      ? value.typingOverlay
      : DEFAULT_LIQUID_CURSOR_SETTINGS.typingOverlay,
    inputShadow: typeof value?.inputShadow === "boolean"
      ? value.inputShadow
      : DEFAULT_LIQUID_CURSOR_SETTINGS.inputShadow,
    inputShadowOpacity: clamp(
      value?.inputShadowOpacity,
      DEFAULT_LIQUID_CURSOR_SETTINGS.inputShadowOpacity,
      100,
      10,
    ),
  };
}

function toXtermTheme(theme: TerminalTheme, cursorAnimation: CursorAnimation, appearance: ThemeAppearance) {
  const liquid = cursorAnimation === "liquid";
  const light = theme.mode === "light";
  return {
    background: theme.background,
    foreground: theme.foreground,
    cursor: liquid ? "rgba(0, 0, 0, 0)" : appearance.uiColors.cursor,
    cursorAccent: liquid ? "rgba(0, 0, 0, 0)" : light ? theme.background : theme.cursorAccent,
    selectionBackground: theme.selection,
    scrollbarSliderBackground: light ? appearance.uiColors.border : undefined,
    scrollbarSliderHoverBackground: light ? appearance.uiColors.muted : undefined,
    scrollbarSliderActiveBackground: light ? appearance.uiColors.foreground : undefined,
    black: theme.black,
    red: theme.red,
    green: theme.green,
    yellow: theme.yellow,
    blue: theme.blue,
    magenta: theme.magenta,
    cyan: theme.cyan,
    white: theme.white,
    brightBlack: theme.brightBlack,
    brightRed: theme.brightRed,
    brightGreen: theme.brightGreen,
    brightYellow: theme.brightYellow,
    brightBlue: theme.brightBlue,
    brightMagenta: theme.brightMagenta,
    brightCyan: theme.brightCyan,
    brightWhite: theme.brightWhite,
  };
}

function applyTheme(theme: TerminalTheme, appearance: ThemeAppearance): void {
  const root = document.documentElement;
  root.dataset.terminalMode = theme.mode;
  root.style.setProperty("--terminal-background", theme.background);
  root.style.setProperty("--terminal-menu", theme.background);
  root.style.setProperty("--terminal-selection", theme.selection);
  root.style.setProperty("--terminal-white", theme.white);
  for (const [name, color] of Object.entries(appearance.uiColors)) {
    root.style.setProperty(`--terminal-${name}`, color);
  }
}

function currentSize(terminal: Terminal): TerminalSize {
  return {
    cols: Math.max(terminal.cols, 2),
    rows: Math.max(terminal.rows, 2),
  };
}

const terminalInputEncoder = new TextEncoder();
let terminalInputQueue: Promise<void> | null = null;

function sendTerminalInput(data: string | Uint8Array): void {
  transport.write(typeof data === "string" ? terminalInputEncoder.encode(data) : data);
}

function writeDesktopInput(bytes: Uint8Array): void {
  const sessionId = activeSessionId;
  if (sessionId === null) return;
  const write = async (): Promise<void> => {
    if (activeSessionId !== sessionId) return;

    try {
      await invoke("write_terminal", bytes.buffer as ArrayBuffer);
    } catch (error: unknown) {
      showError(`Could not send data to the terminal: ${String(error)}`);
    }
  };

  // Start IPC on this stack when idle; only wait when an earlier write is pending.
  const pending = terminalInputQueue ? terminalInputQueue.then(write) : write();
  terminalInputQueue = pending;
  void pending.then(() => {
    if (terminalInputQueue === pending) terminalInputQueue = null;
  });
}

function binaryStringToBytes(data: string): Uint8Array {
  return Uint8Array.from(data, (character) => character.charCodeAt(0));
}

function writeTerminalOutput(
  terminal: Terminal,
  inputShadow: InputShadow,
  data: Uint8Array,
  connectionVersion: number,
  onProcessed?: () => void,
): void {
  const shadowRevision = inputShadow.currentRevision();
  terminal.write(data, () => {
    inputShadow.clearIfRevision(shadowRevision);
    onProcessed?.();
    if (connectionVersion === terminalConnectionVersion && !terminalRevealed && currentCwd) {
      firstPromptRendered = true;
      revealFirstPrompt();
    }
  });
}

async function connectTerminal(terminal: Terminal, inputShadow: InputShadow): Promise<void> {
  const connectionVersion = ++terminalConnectionVersion;
  // Fallback for shells that do not emit the Pnex prompt or take longer to start.
  terminalRevealTimer = window.setTimeout(() => revealTerminal(), 3_000);
  const output = new Channel<ArrayBuffer>();
  output.onmessage = (data) => {
    if (connectionVersion === terminalConnectionVersion) {
      writeTerminalOutput(terminal, inputShadow, new Uint8Array(data), connectionVersion);
    }
  };

  const sharedOutput = await prepareSharedTerminalOutput(
    (data, onProcessed) => {
      if (connectionVersion === terminalConnectionVersion) {
        writeTerminalOutput(terminal, inputShadow, data, connectionVersion, onProcessed);
      } else {
        onProcessed();
      }
    },
    showError,
  );
  let started: TerminalStarted;
  try {
    started = await invoke<TerminalStarted>("start_terminal", {
      size: currentSize(terminal),
      output,
      outputTransportToken: sharedOutput?.token,
    });
  } catch (error: unknown) {
    sharedOutput?.dispose();
    throw error;
  }
  if (started.outputMode === "shared") {
    activeSharedTerminalOutput = sharedOutput;
  } else {
    sharedOutput?.dispose();
  }
  activeSessionId = started.sessionId;
  activeSessionHeated = started.heated;
  startBashEditor(started.bashWindows);
  revealFirstPrompt();
  if (!started.heated && !terminalRevealed) loadingScreen.hidden = false;
  warmCurrentDirectory(terminal);
  pendingStartupCommand = started.startupCommand ?? null;
  runPendingStartupCommand(terminal);
  terminal.focus();
}

async function setupTerminalSessionEvents(): Promise<void> {
  await Promise.all([
    listen<TerminalExit>("terminal:exit", ({ payload }) => {
      if (payload.sessionId === activeSessionId) {
        const sharedOutput = activeSharedTerminalOutput;
        activeSharedTerminalOutput = null;
        sharedOutput?.closeAfterDrain();
        activeSessionId = null;
        bashEditor?.stop();
        acceptingShellCommand = false;
        clearTrackedCommand();
        oscProgressRunning = false;
        clearTitleProgress();
        revealTerminal();
        showError("The terminal session has ended.");
      }
    }),
    listen<TerminalError>("terminal:error", ({ payload }) => {
      if (payload.sessionId === activeSessionId) {
        oscProgressRunning = false;
        clearTitleProgress();
        revealTerminal();
        showError(`Terminal error: ${payload.message}`);
      }
    }),
  ]);
}

async function resetTerminalSession(terminal: Terminal, inputShadow: InputShadow): Promise<void> {
  if (resetSessionPromise) return resetSessionPromise;

  resetSessionPromise = (async () => {
    showLoadingScreen();
    terminalConnectionVersion += 1;
    activeSharedTerminalOutput?.dispose();
    activeSharedTerminalOutput = null;
    activeSessionId = null;
    acceptingShellCommand = false;
    pendingStartupCommand = null;
    currentCwd = "";
    shellConfirmsExecution = false;
    clearTrackedCommand();
    lastCommand = "";
    shellTitle = null;
    pendingExitCode = 0;
    activeHud = null;
    focusedHud = null;
    for (const hud of [...promptHuds]) disposePromptHud(hud);
    oscProgressRunning = false;
    clearTitleProgress();
    await invoke("stop_terminal");
    bashEditor?.stop();
    terminal.reset();
    clearError();
    updateWindowTitle();
    await connectTerminal(terminal, inputShadow);
  })().catch((error: unknown) => {
    revealTerminal();
    throw error;
  }).finally(() => {
    resetSessionPromise = null;
  });
  return resetSessionPromise;
}

function runPendingStartupCommand(terminal: Terminal): void {
  if (!acceptingShellCommand || activeSessionId === null || !pendingStartupCommand) return;
  const command = pendingStartupCommand;
  pendingStartupCommand = null;
  terminal.input(`${command}\r`);
}

function setupTerminal(
  terminal: Terminal,
  fitAddon: FitAddon,
  liquidCursor: LiquidCursor,
  inputShadow: InputShadow,
  terminalMotion: TerminalMotion,
  mapInput?: (data: string) => string,
): void {
  let queuedPtyResize: TerminalSize | null = null;
  let ptyResizeInFlight = false;
  let resizeTimer: number | null = null;
  let lastResizeAt = -Infinity;

  const flushPtyResize = async (): Promise<void> => {
    if (ptyResizeInFlight) return;
    ptyResizeInFlight = true;

    try {
      while (queuedPtyResize && transport.connected) {
        const size = queuedPtyResize;
        queuedPtyResize = null;
        try {
          await transport.resize(size);
        } catch (error: unknown) {
          showError(`Could not resize the terminal: ${String(error)}`);
        }
      }
    } finally {
      ptyResizeInFlight = false;
      if (queuedPtyResize && transport.connected) void flushPtyResize();
    }
  };

  setupPromptHud(terminal);
  terminal.onTitleChange((title) => {
    shellTitle = title.trim() || null;
    trackAgentTitleProgress(title);
    updateWindowTitle();
  });
  terminal.parser.registerOscHandler(9, (payload) => {
    const [command, state] = payload.split(";", 3);
    if (command !== "4") return false;

    // Pi emits state 3 on agent_start and state 0 on agent_end.
    oscProgressRunning = state === "1" || state === "3";
    updateTerminalRunningState();
    return true;
  });
  terminal.parser.registerOscHandler(52, async (payload) => {
    if (web) return true;
    const separator = payload.indexOf(";");
    if (separator < 0 || payload.slice(separator + 1) === "?") return true;

    try {
      const encoded = payload.slice(separator + 1);
      const bytes = Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0));
      await navigator.clipboard.writeText(new TextDecoder().decode(bytes));
      terminal.element?.dispatchEvent(new Event("pnex:copied"));
    } catch (error: unknown) {
      console.warn("Could not process OSC 52 clipboard data.", error);
    }
    return true;
  });
  terminal.onData((input) => {
    const data = mapInput ? mapInput(input) : input;
    sendTerminalInput(data);
    liquidCursor.pulseTyping();
    inputShadow.show(data);
    terminalMotion.pulseTyping(data, activeHud?.element.querySelector<HTMLElement>(".prompt-hud-glow") ?? null);
    // Input before Bash confirms execution can be a continuation of the line.
    if (!acceptingShellCommand) pendingCloneCommand = null;
    const submittedCommand = acceptingShellCommand ? trackCommand(data) : null;

    if (submittedCommand !== null) {
      acceptingShellCommand = false;
      const replay = commandForClone(submittedCommand);
      if (shellConfirmsExecution) pendingCloneCommand = replay;
      else runningCloneCommand = replay;
      updateWindowTitle(true, submittedCommand.trim());

      if (activeHud) {
        activeHud.status = "running";
        activeHud.commandStartedAt ??= new Date();
        updatePromptHudState(activeHud);
      }
    }
  });
  terminal.onBinary((data) => sendTerminalInput(binaryStringToBytes(data)));
  setupShortcuts(terminal);

  terminal.onResize(({ cols, rows }) => {
    if (!transport.connected) return;

    // Keep ConPTY resize requests ordered and discard intermediate dimensions.
    queuedPtyResize = { cols, rows };
    void flushPtyResize();
  });

  const fitTerminal = (): void => {
    resizeTimer = null;
    if (terminalContainer.clientWidth > 0 && terminalContainer.clientHeight > 0) {
      lastResizeAt = performance.now();
      fitAddon.fit();
    }
  };

  const resizeObserver = new ResizeObserver(() => {
    const remaining = 150 - (performance.now() - lastResizeAt);
    if (remaining <= 0) {
      if (resizeTimer !== null) window.clearTimeout(resizeTimer);
      fitTerminal();
    } else if (resizeTimer === null) {
      resizeTimer = window.setTimeout(fitTerminal, remaining);
    }
  });

  resizeObserver.observe(terminalContainer);
  fitAddon.fit();
}

function setupPromptHud(terminal: Terminal): void {
  const screen = terminal.element?.querySelector<HTMLElement>(".xterm-screen");
  if (!screen) return;

  const layer = document.createElement("div");
  layer.className = "prompt-hud-layer";
  layer.setAttribute("aria-hidden", "true");
  screen.append(layer);

  let pendingPromptId: string | null = null;
  const syncHudLayer = (): void => {
    const visiblePromptIds = new Set<string>();
    const buffer = terminal.buffer.active;
    const screenHeight = screen.getBoundingClientRect().height;

    if (buffer.type === "normal" && screenHeight > 0 && terminal.rows > 0) {
      const cellHeight = screenHeight / terminal.rows;
      for (let viewportRow = 0; viewportRow < terminal.rows; viewportRow += 1) {
        const line = buffer.getLine(buffer.viewportY + viewportRow);
        const match = line?.translateToString(true).match(PROMPT_HUD_SENTINEL_PATTERN);
        const promptId = match?.[1];
        if (!promptId) continue;

        const hud = promptHudsById.get(promptId);
        if (!hud || hud.disposed) continue;

        visiblePromptIds.add(promptId);
        hud.element.style.transform = `translateY(${viewportRow * cellHeight}px)`;
        if (hud.element.parentElement !== layer) layer.append(hud.element);
        if (!hud.hasAppeared) {
          hud.hasAppeared = true;
          hud.element.firstElementChild?.animate([
            { opacity: 0, transform: "translateX(-3px)" },
            { opacity: 1, transform: "translateX(0)" },
          ], { duration: 130, easing: "ease-in-out" });
        }
      }
    }

    for (const hud of promptHuds) {
      if (!visiblePromptIds.has(hud.promptId)) hud.element.remove();
    }
  };

  terminal.onRender(syncHudLayer);
  terminal.onScroll(syncHudLayer);
  terminal.onResize(syncHudLayer);

  terminal.parser.registerOscHandler(7777, (payload) => {
    const separator = payload.indexOf("=");
    if (separator < 0) return true;

    const key = payload.slice(0, separator);
    const value = payload.slice(separator + 1);
    if (key === "anchor") {
      pendingPromptId = /^\d+$/.test(value) ? value : null;
    } else if (key === "exit") {
      const exitCode = Number.parseInt(value, 10);
      pendingExitCode = Number.isFinite(exitCode) ? exitCode : 1;
    } else if (key === "exec") {
      if (value === "enabled") shellConfirmsExecution = true;
      if (value === "start") bashEditor?.prompt(null);
      if (value === "start" && pendingCloneCommand !== null) {
        runningCloneCommand = pendingCloneCommand;
        pendingCloneCommand = null;
      }
    } else if (key === "cwd") {
      const promptId = pendingPromptId;
      pendingPromptId = null;
      bashEditor?.prompt(promptId);

      // A repeated PS1 redraw leaves the same sentinel in the xterm buffer.
      if (promptId !== null && activeHud?.promptId === promptId) return true;

      finalizePromptHud();
      oscProgressRunning = false;
      clearTitleProgress();
      const directoryChanged = currentCwd !== value;
      currentCwd = value;
      activeHud = promptId === null ? null : createPromptHud(value, promptId);
      clearTrackedCommand();
      acceptingShellCommand = true;
      updateWindowTitle();
      runPendingStartupCommand(terminal);
      if (directoryChanged) warmCurrentDirectory(terminal);
    }
    return true;
  });
}

function createPromptHud(cwd: string, promptId: string): PromptHud {
  const existing = promptHudsById.get(promptId);
  if (existing && !existing.disposed) return existing;

  const hud: PromptHud = {
    promptId,
    cwd,
    gitBranch: "",
    gitUser: "",
    exitCode: 0,
    status: "ready",
    commandStartedAt: null,
    commandEndedAt: null,
    element: document.createElement("div"),
    disposed: false,
    hasAppeared: false,
  };
  hud.element.className = "prompt-hud-frame";
  promptHuds.push(hud);
  promptHudsById.set(promptId, hud);
  while (promptHuds.length > MAX_PROMPT_HUDS) {
    const oldestHud = promptHuds[0];
    if (!oldestHud) break;
    disposePromptHud(oldestHud);
  }
  renderPromptHud(hud);
  if (!web) void loadGitContext(hud);
  return hud;
}

async function loadGitContext(hud: PromptHud): Promise<void> {
  try {
    const context = await invoke<GitContext>("get_git_context", { cwd: hud.cwd });
    if (hud.disposed) return;
    hud.gitBranch = context.branch;
    hud.gitUser = context.user;
    renderPromptHud(hud);
  } catch {
    // Git metadata is optional; never delay or break the prompt for it.
  }
}

function finalizePromptHud(): void {
  if (!activeHud || activeHud.disposed) return;

  activeHud.exitCode = pendingExitCode;
  activeHud.status = pendingExitCode === 0 ? "success" : "error";
  activeHud.commandEndedAt = new Date();
  renderPromptHud(activeHud);
  activeHud = null;
}

function disposePromptHud(hud: PromptHud): void {
  if (hud.disposed) return;
  hud.disposed = true;
  hud.element.remove();
  if (promptHudsById.get(hud.promptId) === hud) promptHudsById.delete(hud.promptId);
  const index = promptHuds.indexOf(hud);
  if (index >= 0) promptHuds.splice(index, 1);
  if (activeHud === hud) activeHud = null;
  if (focusedHud === hud) focusedHud = null;
}

function updatePromptHudState(hud: PromptHud): void {
  hud.element.dataset.status = hud.status;
  hud.element.dataset.focused = String(focusedHud === hud);
  hud.element.querySelectorAll<HTMLElement>(".prompt-hud").forEach((content) => {
    content.dataset.status = hud.status;
  });
}

function renderPromptHud(hud: PromptHud): void {
  if (hud.disposed) return;

  updatePromptHudState(hud);
  const content = document.createElement("div");
  content.className = "prompt-hud";
  content.dataset.status = hud.status;

  const separator = document.createElement("hr");
  separator.className = "prompt-hud-separator";
  content.append(separator);

  const status = document.createElement("span");
  status.className = "prompt-hud-status";
  status.textContent = "•";
  content.append(status);

  const directory = document.createElement("div");
  directory.className = "prompt-hud-cwd";
  const normalizedCwd = hud.cwd.replace(/\\/g, "/");
  const www = normalizedCwd.match(/^(?:[a-z]:|\/c)\/www\/?(.*)$/i)
    ?? normalizedCwd.match(/^\/var\/www\/?(.*)$/i);
  const home = normalizedCwd.match(/^(?:[a-z]:|\/c)\/users\/[^/]+\/?(.*)$/i);
  if (www || home) {
    const icon = createHudIcon(www ? "earth" : "home");
    icon.append(document.createTextNode("/"));
    directory.append(icon, document.createTextNode((www ?? home)?.[1] ?? ""));
  } else {
    directory.textContent = hud.cwd;
  }
  content.append(directory);

  if (hud.gitBranch) {
    const git = document.createElement("div");
    git.className = "prompt-hud-git";
    git.append(document.createTextNode("("), createHudIcon("branch"), document.createTextNode(`${hud.gitBranch})`));
    content.append(git);
  }

  if (hud.gitUser) {
    const gitUser = document.createElement("div");
    gitUser.className = "prompt-hud-git-user";
    gitUser.textContent = `[${hud.gitUser}]`;
    content.append(gitUser);
  }

  const commandTime = formatCommandTime(hud);
  if (commandTime) {
    const time = document.createElement("div");
    time.className = "prompt-hud-time";
    time.textContent = commandTime;
    content.append(time);
  }

  // Keep the entry wrapper stable across Git/status updates so its first entrance is not replayed.
  const entry = hud.element.firstElementChild ?? document.createElement("div");
  entry.className = "prompt-hud-entry";
  entry.replaceChildren(content, createHudMotionGlow(content));
  if (!entry.parentElement) hud.element.append(entry);
}

function createHudIcon(name: "branch" | "earth" | "home"): HTMLElement {
  const icon = document.createElement("span");
  icon.className = `prompt-hud-icon prompt-hud-icon-${name}`;
  icon.innerHTML = name === "earth"
    ? "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 24 24\"><path fill=\"currentColor\" d=\"M 12 2 C 10.806 2 9.5241875 3.7110625 8.7421875 6.4140625 C 8.6581875 6.7050625 8.8854531 7 9.1894531 7 L 14.810547 7 C 15.113547 7 15.339859 6.7050625 15.255859 6.4140625 C 14.474859 3.7110625 13.194 2 12 2 z M 7.0605469 3.4160156 C 6.9676406 3.4045938 6.8683906 3.4229687 6.7753906 3.4804688 C 5.6123906 4.1974688 4.6082187 5.1476719 3.8242188 6.2636719 C 3.6062188 6.5736719 3.8143594 7 4.1933594 7 L 6.1503906 7 C 6.3623906 7 6.54475 6.8495781 6.59375 6.6425781 C 6.81875 5.6965781 7.1005469 4.8277812 7.4355469 4.0507812 C 7.5660469 3.7500312 7.3392656 3.4502812 7.0605469 3.4160156 z M 16.939453 3.4160156 C 16.660688 3.4503281 16.43275 3.7512344 16.5625 4.0527344 C 16.8975 4.8287344 17.18225 5.6985312 17.40625 6.6445312 C 17.45625 6.8505312 17.637609 7 17.849609 7 L 19.806641 7 C 20.185641 7 20.393781 6.5736719 20.175781 6.2636719 C 19.391781 5.1476719 18.387609 4.1984688 17.224609 3.4804688 C 17.131609 3.4229687 17.032375 3.4045781 16.939453 3.4160156 z M 2.8125 9 C 2.6055 9 2.4173281 9.1369375 2.3613281 9.3359375 C 2.1263281 10.184937 2 11.077 2 12 C 2 12.923 2.1263281 13.815063 2.3613281 14.664062 C 2.4163281 14.863063 2.6055 15 2.8125 15 L 5.6738281 15 C 5.9458281 15 6.1539531 14.769047 6.1269531 14.498047 C 6.0469531 13.696047 6 12.864 6 12 C 6 11.136 6.0469531 10.303953 6.1269531 9.5019531 C 6.1539531 9.2309531 5.9458281 9 5.6738281 9 L 2.8125 9 z M 8.6113281 9 C 8.3773281 9 8.1783906 9.1703438 8.1503906 9.4023438 C 8.0543906 10.225344 8 11.094 8 12 C 8 12.906 8.0543906 13.774656 8.1503906 14.597656 C 8.1783906 14.829656 8.3773281 15 8.6113281 15 L 15.388672 15 C 15.622672 15 15.822609 14.829656 15.849609 14.597656 C 15.946609 13.774656 16 12.906 16 12 C 16 11.094 15.945609 10.225344 15.849609 9.4023438 C 15.821609 9.1703437 15.622672 9 15.388672 9 L 8.6113281 9 z M 18.326172 9 C 18.054172 9 17.846047 9.2309531 17.873047 9.5019531 C 17.953047 10.303953 18 11.136 18 12 C 18 12.864 17.953047 13.696047 17.873047 14.498047 C 17.846047 14.769047 18.054172 15 18.326172 15 L 21.1875 15 C 21.3945 15 21.582672 14.863063 21.638672 14.664062 C 21.873672 13.815063 22 12.923 22 12 C 22 11.077 21.873672 10.184937 21.638672 9.3359375 C 21.583672 9.1369375 21.3945 9 21.1875 9 L 18.326172 9 z M 4.1933594 17 C 3.8143594 17 3.6062187 17.426328 3.8242188 17.736328 C 4.6082187 18.852328 5.6123906 19.801531 6.7753906 20.519531 C 7.1473906 20.749531 7.6105 20.349266 7.4375 19.947266 C 7.1025 19.171266 6.81775 18.301469 6.59375 17.355469 C 6.54375 17.149469 6.3623906 17 6.1503906 17 L 4.1933594 17 z M 9.1894531 17 C 8.8864531 17 8.6601406 17.294937 8.7441406 17.585938 C 9.5251406 20.288937 10.806 22 12 22 C 13.194 22 14.475812 20.288937 15.257812 17.585938 C 15.341812 17.294937 15.114547 17 14.810547 17 L 9.1894531 17 z M 17.849609 17.001953 C 17.637609 17.000953 17.45525 17.150422 17.40625 17.357422 C 17.18125 18.303422 16.899453 19.172219 16.564453 19.949219 C 16.391453 20.351219 16.851609 20.750484 17.224609 20.521484 C 18.387609 19.804484 19.391781 18.854281 20.175781 17.738281 C 20.393781 17.428281 20.185641 17.001953 19.806641 17.001953 L 17.849609 17.001953 z\"/></svg>"
    : name === "branch"
      ? '<svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M13 12.3V7.1l-8-1V3.7a2 2 0 1 0-2 0v8.6a2 2 0 1 0 2 0V8.1l6 .8v3.4a2 2 0 1 0 2 0Z"/></svg>'
      : '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="m12 3 9 8h-3v9h-5v-6h-2v6H6v-9H3z"/></svg>';
  return icon;
}

function formatCommandTime(hud: PromptHud): string | null {
  if (!hud.commandStartedAt || !hud.commandEndedAt) return null;
  const elapsed = hud.commandEndedAt.valueOf() - hud.commandStartedAt.valueOf();
  const seconds = Math.floor(elapsed / 1_000);
  const minutes = Math.floor(seconds / 60);
  return minutes > 0 ? `${minutes}m and ${seconds % 60}s` : `(${seconds}s and ${elapsed % 1_000}ms)`;
}

function clearTrackedCommand(): void {
  inputBuffer = "";
  inEscapeSequence = false;
  pendingCloneCommand = null;
  runningCloneCommand = null;
  replayableCommandInput = true;
}

function commandForClone(command: string): string | null {
  if (!replayableCommandInput || !command.trim() || terminalInputEncoder.encode(command).byteLength > 32_768) {
    return null;
  }
  // Bash history expansion would use a different history in the new session.
  if ((shellConfirmsExecution || shellName.toLowerCase() === "bash")
    && (command.includes("!") || command.trimStart().startsWith("^"))) return null;
  return command;
}

function trackCommand(data: string): string | null {
  const pasteStart = "\x1b[200~";
  const pasteEnd = "\x1b[201~";
  if (data.startsWith(pasteStart) && data.endsWith(pasteEnd)) {
    data = data.slice(pasteStart.length, -pasteEnd.length);
    if (/[\x00-\x1f\x7f-\x9f]/u.test(data)) {
      replayableCommandInput = false;
      return null;
    }
  }

  let offset = 0;
  for (const character of data) {
    offset += character.length;
    if (inEscapeSequence) {
      if (character === "\x7f") {
        inputBuffer = inputBuffer.trimEnd().replace(/\S+$/, "");
        inEscapeSequence = false;
      } else if (character >= "A" && character <= "z") {
        inEscapeSequence = false;
      }
      continue;
    }
    if (character === "\x1b") {
      // Readline history and cursor editing can change the line unseen by xterm.
      replayableCommandInput = false;
      inEscapeSequence = true;
    } else if (character === "\r" || character === "\n") {
      if (offset !== data.length) replayableCommandInput = false;
      const command = inputBuffer;
      if (command.trim()) lastCommand = command.trim();
      inputBuffer = "";
      return command;
    } else if (character === "\x03" || character === "\x15") {
      inputBuffer = "";
    } else if (character === "\x7f" || character === "\b") {
      inputBuffer = inputBuffer.replace(/.$/u, "");
    } else if (character >= " " || character === "\t") {
      inputBuffer += character;
      if (character === "\t" || /[\x80-\x9f]/u.test(character)) replayableCommandInput = false;
    } else {
      replayableCommandInput = false;
    }
  }
  return null;
}

function focusPreviousPromptHud(terminal: Terminal): boolean {
  const buffer = terminal.buffer.active;
  if (buffer.type !== "normal") return false;

  let target: { hud: PromptHud; line: number } | null = null;
  for (let lineIndex = 0; lineIndex < buffer.viewportY; lineIndex += 1) {
    const line = buffer.getLine(lineIndex);
    const promptId = line?.translateToString(true).match(PROMPT_HUD_SENTINEL_PATTERN)?.[1];
    if (!promptId) continue;

    const hud = promptHudsById.get(promptId);
    if (hud && !hud.disposed && (!target || lineIndex > target.line)) {
      target = { hud, line: lineIndex };
    }
  }
  if (!target) return false;

  if (focusedHud) focusedHud.element.dataset.focused = "false";
  focusedHud = target.hud;
  target.hud.element.dataset.focused = "true";
  terminal.scrollToLine(Math.max(target.line - 2, 0));
  terminal.focus();
  return true;
}

async function copyTerminal(terminal: Terminal): Promise<void> {
  if (terminal.hasSelection()) {
    const text = terminal.getSelection().replace(PROMPT_HUD_SENTINELS_PATTERN, "");
    await navigator.clipboard.writeText(text);
    terminal.element?.dispatchEvent(new Event("pnex:copied"));
  }
}

async function pasteTerminal(): Promise<void> {
  sendTerminalInput(await navigator.clipboard.readText());
}

function setupShortcuts(terminal: Terminal): void {
  terminal.attachCustomKeyEventHandler((event) => {
    if (event.type !== "keydown") return true;

    if (event.key === "ArrowUp" && event.altKey && !event.ctrlKey && !event.shiftKey && !event.metaKey) {
      if (focusPreviousPromptHud(terminal)) {
        event.preventDefault();
        return false;
      }
      return true;
    }

    if (event.altKey && !event.ctrlKey && !event.shiftKey && !event.metaKey) {
      const sequence = event.key === "PageUp"
        ? "\x1b[5;3~"
        : event.key === "PageDown"
          ? "\x1b[6;3~"
          : undefined;

      if (sequence) {
        event.preventDefault();
        terminal.input(sequence);
        return false;
      }
    }

    if (event.key === "Enter" && event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
      event.preventDefault();
      sendTerminalInput("\n");
      return false;
    }

    if (event.key === "Backspace" && event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey) {
      event.preventDefault();
      terminal.input("\x1b\x7f");
      return false;
    }

    if (!event.ctrlKey || event.metaKey || event.altKey) return true;

    if (web && !navigator.clipboard) return true;
    switch (event.key.toLowerCase()) {
      case "v":
        event.preventDefault();
        void pasteTerminal().catch((error: unknown) => {
          showError(`Could not paste: ${String(error)}`);
        });
        return false;
      case "a":
        event.preventDefault();
        terminal.selectAll();
        return false;
      case "c":
        if (!terminal.hasSelection()) return true;
        event.preventDefault();
        void copyTerminal(terminal).catch((error: unknown) => {
          showError(`Could not copy: ${String(error)}`);
        });
        return false;
      case "insert":
        event.preventDefault();
        if (terminal.hasSelection()) {
          void copyTerminal(terminal).catch((error: unknown) => {
            showError(`Could not copy: ${String(error)}`);
          });
        }
        return false;
      default:
        return true;
    }
  });

  if (!web && import.meta.env.DEV) {
    window.addEventListener(
      "keydown",
      (event) => {
        if (event.key !== "F12") return;
        event.preventDefault();
        void invoke("toggle_devtools").catch((error: unknown) => {
          showError(`Could not open Developer Tools: ${String(error)}`);
        });
      },
      true,
    );
  }
}

function closeMenu(): void {
  menuPopup.hidden = true;
  menuPopup.replaceChildren();
  document.querySelectorAll("#titlebar-menu .menu-trigger").forEach((trigger) => {
    trigger.setAttribute("aria-expanded", "false");
  });
}

function menuItems(menuName: string, config: AppConfig): MenuItem[] {
  switch (menuName) {
    case "file":
      return [
        { label: "New Window", action: "new-window" },
        { label: "New Window Here", action: "new-window-here", disabled: !currentCwd },
        {
          label: "New Window Here Command",
          action: "new-window-here-command",
          disabled: !currentCwd || !lastCommand,
        },
        { separator: true },
        { label: "Reset Session", action: "reset-session" },
        { separator: true },
        { label: "Close App", action: "close-app" },
      ];
    case "theme":
    case "options": {
      const selectedTheme = configuredTheme(config.theme);
      const themes = (["dark", "light"] as const).flatMap((mode): MenuItem[] => [
        { label: mode === "dark" ? "Dark Themes" : "Light Themes", heading: true },
        ...builtinThemes.filter((theme) => theme.mode === mode).map((theme): MenuItem => ({
          label: theme.name,
          action: "set-theme",
          theme,
          checked: theme.name === selectedTheme.name,
        })),
      ]);
      if (menuName === "theme") return themes;
      return [
        { label: "Options JSON", action: "open-config" },
        {
          label: terminalHeating ? "Disable Terminal Heating" : "Enable Terminal Heating",
          action: "toggle-terminal-heating",
        },
        { separator: true },
        { label: "Liquid Cursor", action: "open-liquid-cursor", opensView: true },
        { label: "Header Loading", action: "open-header-loading", opensView: true },
        { label: "Terminal Motion", action: "open-terminal-motion", opensView: true },
        { label: "Terminal Texture", action: "open-terminal-texture", opensView: true },
        { label: "Keyboard Feedback", action: "open-keyboard-feedback", opensView: true },
        { separator: true },
        { label: "UI Themes", heading: true },
        {
          label: "Default Theme",
          action: "set-ui-theme",
          uiThemeName: "Default Theme",
          checked: (config.uiThemeName ?? "Default Theme") === "Default Theme",
        },
        { separator: true },
        ...themes,
      ];
    }
    case "edit":
      return [
        { label: "Copy", action: "copy", hint: "Ctrl+C" },
        { label: "Paste", action: "paste", hint: "Ctrl+V" },
        { label: "Select All", action: "select-all", hint: "Ctrl+A" },
      ];
    case "window":
      return [
        { label: "Center Window in Desktop", action: "center-window", disabled: changingPlacement },
        { label: "Restore Window Position", action: "restore-window", disabled: changingPlacement || !previousPlacement },
      ];
    case "help":
      return [
        ...(import.meta.env.DEV
          ? [{ label: "Toggle DevTools", action: "toggle-devtools" as const, hint: "F12" }]
          : []),
        { label: "About pnex", action: "about" },
      ];
    default:
      return [];
  }
}

async function changeWindowPlacement(action: "center-window" | "restore-window"): Promise<void> {
  if (changingPlacement) return;
  changingPlacement = true;
  try {
    if (action === "restore-window") {
      if (!previousPlacement) return;
      if (await appWindow.isMaximized()) await appWindow.unmaximize();
      await appWindow.setPosition(previousPlacement.position);
      await appWindow.setSize(previousPlacement.size);
      if (previousPlacement.maximized) await appWindow.maximize();
      previousPlacement = null;
      return;
    }

    const monitor = await currentMonitor();
    if (!monitor) throw new Error("Could not determine the current monitor.");
    const maximized = await appWindow.isMaximized();
    if (maximized) await appWindow.unmaximize();
    // Keep the original normal bounds, even if Center is selected again.
    if (!previousPlacement) {
      const [position, size] = await Promise.all([appWindow.outerPosition(), appWindow.innerSize()]);
      previousPlacement = { position, size, maximized };
    }

    const { position, size } = monitor.workArea;
    const width = Math.round(size.width * 0.7);
    const height = Math.round(size.height * 0.85);
    await appWindow.setPosition(new PhysicalPosition(
      position.x + Math.round((size.width - width) / 2),
      position.y + Math.round((size.height - height) / 2),
    ));
    await appWindow.setSize(new PhysicalSize(width, height));
  } finally {
    changingPlacement = false;
  }
}

function selectTheme(terminal: Terminal, config: AppConfig, liquidCursor: LiquidCursor, theme: TerminalTheme): void {
  config.theme = theme;
  const appearance = themeAppearance(theme);
  applyTheme(theme, appearance);
  terminal.options.minimumContrastRatio = appearance.minimumContrastRatio;
  terminal.options.theme = toXtermTheme(theme, configuredCursorAnimation(config.cursorAnimation), appearance);
  bashEditor?.paint();
  liquidCursor.setColors(appearance.liquidCursor, appearance.liquidPulse);
}

async function runMenuAction(
  action: MenuAction,
  terminal: Terminal,
  config: AppConfig,
  liquidCursor: LiquidCursor,
  inputShadow: InputShadow,
  theme?: TerminalTheme,
  uiThemeName?: string,
): Promise<void> {
  switch (action) {
    case "new-window":
      await invoke("new_window");
      return;
    case "new-window-here":
      await invoke("new_window", { inheritedDirectory: currentCwd });
      return;
    case "new-window-here-command":
      await invoke("new_window", {
        inheritedDirectory: currentCwd,
        inheritedCommand: lastCommand,
      });
      return;
    case "reset-session":
      await resetTerminalSession(terminal, inputShadow);
      return;
    case "close-app":
      await invoke("request_close_app");
      return;
    case "open-config":
      await invoke("open_config");
      return;
    case "toggle-terminal-heating":
      await invoke("set_terminal_heating", { enabled: !terminalHeating });
      return;
    case "center-window":
    case "restore-window":
      await changeWindowPlacement(action);
      if (action === "center-window") terminal.focus();
      return;
    case "copy":
      await copyTerminal(terminal);
      return;
    case "paste":
      await pasteTerminal();
      return;
    case "select-all":
      terminal.selectAll();
      return;
    case "set-theme": {
      if (!theme) return;
      selectTheme(terminal, config, liquidCursor, theme);
      if (web) {
        web.saveTheme(theme.name);
        terminal.focus();
      } else {
        await invoke("save_config", { config });
      }
      return;
    }
    case "set-ui-theme":
      config.uiThemeName = uiThemeName ?? "Default Theme";
      applyUiTheme(config.uiThemeName);
      await invoke("save_config", { config });
      return;
    case "open-liquid-cursor":
      showLiquidCursorPanel();
      return;
    case "open-header-loading":
      showHeaderLoadingPanel();
      return;
    case "open-terminal-motion": {
      closeSettingsPanels();
      const panel = requiredElement("#terminal-motion-panel");
      panel.hidden = false;
      positionSettingsPanel(panel);
      requiredElement("#terminal-motion-enabled").focus();
      return;
    }
    case "open-terminal-texture": {
      closeSettingsPanels();
      const panel = requiredElement("#terminal-texture-panel");
      panel.hidden = false;
      positionSettingsPanel(panel);
      requiredElement("#terminal-texture-enabled").focus();
      return;
    }
    case "open-keyboard-feedback": {
      closeSettingsPanels();
      const panel = requiredElement("#keyboard-feedback-panel");
      panel.hidden = false;
      positionSettingsPanel(panel);
      requiredElement("#keyboard-feedback-enabled").focus();
      return;
    }
    case "toggle-devtools":
      if (import.meta.env.DEV) await invoke("toggle_devtools");
      return;
    case "about":
      window.alert("pnex\nTerminal workspace");
  }
}

function applyCursorAnimation(
  terminal: Terminal,
  config: AppConfig,
  liquidCursor: LiquidCursor,
  animation: CursorAnimation,
): void {
  config.cursorAnimation = animation;
  liquidCursor.setMode(animation);
  terminal.options.cursorBlink = animation === "disabled";
  terminal.options.cursorInactiveStyle = animation === "disabled" ? "outline" : "none";
  const theme = configuredTheme(config.theme);
  terminal.options.theme = toXtermTheme(theme, animation, themeAppearance(theme));
}

function positionSettingsPanel(panel: HTMLElement): void {
  const trigger = document.querySelector<HTMLButtonElement>('.menu-trigger[data-menu="options"]');
  const triggerBounds = trigger?.getBoundingClientRect();
  const left = Math.min(
    Math.max(triggerBounds?.left ?? 8, 8),
    Math.max(window.innerWidth - panel.offsetWidth - 8, 8),
  );
  panel.style.left = `${left}px`;
  panel.style.top = `${triggerBounds?.bottom ?? 34}px`;
}

function closeSettingsPanels(): void {
  document.querySelectorAll<HTMLElement>(".settings-panel").forEach((panel) => {
    panel.hidden = true;
  });
}

function configuredHeaderLoadingSettings(
  value?: { color?: string; maskOpacity?: number },
): HeaderLoadingSettings {
  const color = HEADER_LOADING_COLORS.find((color) => color === value?.color) ?? "green";
  const opacity = value?.maskOpacity;
  const maskOpacity = typeof opacity === "number" && Number.isFinite(opacity)
    ? Math.min(100, Math.max(0, Math.round(opacity)))
    : 10;
  return { color, maskOpacity };
}

function applyHeaderLoadingSettings(settings: HeaderLoadingSettings): void {
  const root = document.documentElement.style;
  root.setProperty("--header-loading-color", `var(--terminal-${settings.color})`);
  root.setProperty("--header-loading-mask-opacity", `${settings.maskOpacity}%`);
}

function showHeaderLoadingPanel(): void {
  closeSettingsPanels();
  const panel = requiredElement("#header-loading-panel");
  panel.hidden = false;
  positionSettingsPanel(panel);
  requiredElement("#header-loading-color").focus();
}

function setupHeaderLoadingPanel(terminal: Terminal, config: AppConfig): void {
  const panel = requiredElement("#header-loading-panel");
  const color = requiredElement("#header-loading-color") as HTMLSelectElement;
  const opacity = requiredElement("#header-loading-opacity") as HTMLInputElement;
  const opacityValue = requiredElement("#header-loading-opacity-value");
  let revision = 0;

  const synchronize = (value?: Partial<HeaderLoadingSettings>): void => {
    revision++;
    const settings = configuredHeaderLoadingSettings(value);
    config.headerLoading = settings;
    color.value = settings.color;
    opacity.value = String(settings.maskOpacity);
    opacityValue.textContent = `${settings.maskOpacity}%`;
    applyHeaderLoadingSettings(settings);
  };
  const applySettings = (): void => {
    synchronize(configuredHeaderLoadingSettings({
      color: color.value,
      maskOpacity: Number(opacity.value),
    }));
  };
  const persist = (): void => {
    const headerLoading = configuredHeaderLoadingSettings(config.headerLoading);
    const save = headerLoadingSaveQueue
      .catch(() => undefined)
      .then(() => invoke<void>("save_header_loading", { headerLoading }));
    headerLoadingSaveQueue = save;
    void save.catch((error: unknown) => {
      showError(`Could not save Header Loading settings: ${String(error)}`);
    });
  };
  const hidePanel = (restoreTerminalFocus: boolean): void => {
    panel.hidden = true;
    if (restoreTerminalFocus) terminal.focus();
  };

  synchronize(config.headerLoading);
  color.addEventListener("change", () => {
    applySettings();
    persist();
  });
  opacity.addEventListener("input", applySettings);
  opacity.addEventListener("change", () => {
    applySettings();
    persist();
  });
  requiredElement("#header-loading-reset").addEventListener("click", () => {
    synchronize();
    persist();
  });
  requiredElement("#header-loading-close").addEventListener("click", () => hidePanel(true));
  panel.addEventListener("click", (event) => event.stopPropagation());
  panel.addEventListener("keydown", (event) => {
    if (event.key !== "Tab") return;
    const focusable = [...panel.querySelectorAll<HTMLElement>("button, input, select")];
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  });
  document.addEventListener("click", (event) => {
    if (panel.hidden || !(event.target instanceof Node)
      || menuPopup.contains(event.target) || panel.contains(event.target)) return;
    hidePanel(false);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !panel.hidden) hidePanel(true);
  });
  window.addEventListener("resize", () => {
    if (!panel.hidden) positionSettingsPanel(panel);
  });
  void listen<HeaderLoadingConfigChanged>("header-loading-config-changed", ({ payload }) => {
    if (payload.sourceWindow !== appWindow.label) synchronize(payload.headerLoading);
  }).then(async () => {
    const initialRevision = revision;
    const latestConfig = await invoke<AppConfig>("get_config");
    if (revision === initialRevision) synchronize(latestConfig.headerLoading);
  }).catch((error: unknown) => {
    console.warn("Could not synchronize Header Loading settings.", error);
  });
}

function setupTerminalMotionPanel(terminal: Terminal, config: AppConfig, motion: TerminalMotion): void {
  const panel = requiredElement("#terminal-motion-panel");
  const enabled = requiredElement("#terminal-motion-enabled") as HTMLInputElement;
  const level = requiredElement("#terminal-motion-level") as HTMLInputElement;
  const reactive = requiredElement("#terminal-motion-reactive") as HTMLInputElement;
  const value = requiredElement("#terminal-motion-value");
  const particles = requiredElement("#terminal-motion-particles") as HTMLInputElement;
  const particleValue = requiredElement("#terminal-motion-particles-value");
  const requireFocus = requiredElement("#terminal-motion-particles-require-focus") as HTMLInputElement;
  let revision = 0;
  const synchronize = (settings?: Partial<TerminalMotionSettings>): void => {
    revision++;
    const normalized = configuredTerminalMotionSettings(settings);
    config.terminalMotion = normalized;
    enabled.checked = normalized.enabled;
    level.disabled = !normalized.enabled;
    reactive.checked = normalized.reactiveGlow;
    reactive.disabled = !normalized.enabled;
    level.value = String(normalized.motion);
    value.textContent = String(normalized.motion);
    particles.disabled = !normalized.enabled;
    particles.value = String(normalized.particleCount);
    particleValue.textContent = normalized.particleCount ? `${normalized.particleCount}/s` : "Off";
    requireFocus.checked = normalized.particlesRequireFocus;
    requireFocus.disabled = !normalized.enabled;
    motion.setSettings(normalized);
  };
  const apply = (): void => synchronize({
    enabled: enabled.checked, motion: Number(level.value), reactiveGlow: reactive.checked,
    particleCount: Number(particles.value),
    particlesRequireFocus: requireFocus.checked,
  });
  const persist = (): void => {
    const terminalMotion = configuredTerminalMotionSettings(config.terminalMotion);
    const save = terminalMotionSaveQueue.catch(() => undefined)
      .then(() => invoke<void>("save_terminal_motion", { terminalMotion }));
    terminalMotionSaveQueue = save;
    void save.catch((error: unknown) => showError(`Could not save Terminal Motion settings: ${String(error)}`));
  };
  const hide = (focus: boolean): void => {
    panel.hidden = true;
    if (focus) terminal.focus();
  };
  synchronize(config.terminalMotion);
  enabled.addEventListener("change", () => { apply(); persist(); });
  reactive.addEventListener("change", () => { apply(); persist(); });
  requireFocus.addEventListener("change", () => { apply(); persist(); });
  level.addEventListener("input", apply);
  level.addEventListener("change", () => { apply(); persist(); });
  particles.addEventListener("input", apply);
  particles.addEventListener("change", () => { apply(); persist(); });
  requiredElement("#terminal-motion-reset").addEventListener("click", () => { synchronize(); persist(); });
  requiredElement("#terminal-motion-close").addEventListener("click", () => hide(true));
  panel.addEventListener("click", (event) => event.stopPropagation());
  panel.addEventListener("keydown", (event) => {
    if (event.key !== "Tab") return;
    const controls = [...panel.querySelectorAll<HTMLElement>("button:not(:disabled), input:not(:disabled)")];
    const first = controls[0];
    const last = controls[controls.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  });
  document.addEventListener("click", (event) => {
    if (!panel.hidden && event.target instanceof Node
      && !menuPopup.contains(event.target) && !panel.contains(event.target)) hide(false);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !panel.hidden) hide(true);
  });
  window.addEventListener("resize", () => { if (!panel.hidden) positionSettingsPanel(panel); });
  window.addEventListener("beforeunload", () => motion.dispose(), { once: true });
  void listen<TerminalMotionConfigChanged>("terminal-motion-config-changed", ({ payload }) => {
    if (payload.sourceWindow !== appWindow.label) synchronize(payload.terminalMotion);
  }).then(async () => {
    const initialRevision = revision;
    const latest = await invoke<AppConfig>("get_config");
    if (revision === initialRevision) synchronize(latest.terminalMotion);
  }).catch((error: unknown) => console.warn("Could not synchronize Terminal Motion settings.", error));
}

function applyTexture({ enabled = true, intensity = 6 }: Partial<TerminalTextureSettings> = {}): void {
  terminalContainer.style.setProperty("--terminal-texture-opacity", `${intensity}%`);
  terminalContainer.toggleAttribute("data-terminal-texture", enabled);
}

function setupTerminalTexturePanel(terminal: Terminal, config: AppConfig): void {
  const panel = requiredElement("#terminal-texture-panel");
  const enabled = requiredElement<HTMLInputElement>("#terminal-texture-enabled");
  const intensity = requiredElement<HTMLInputElement>("#terminal-texture-intensity");
  const value = requiredElement("#terminal-texture-value");
  let revision = 0;

  const preview = (): void => {
    const opacity = `${intensity.value}%`;
    value.textContent = opacity;
    applyTexture({ enabled: enabled.checked, intensity: intensity.valueAsNumber });
  };
  const synchronize = (settings?: Partial<TerminalTextureSettings>): void => {
    revision++;
    enabled.checked = settings?.enabled ?? true;
    intensity.value = String(settings?.intensity ?? 6);
    preview();
  };
  const save = (): void => {
    const terminalTexture = { enabled: enabled.checked, intensity: intensity.valueAsNumber };
    config.terminalTexture = terminalTexture;
    const pending = terminalTextureSaveQueue.catch(() => undefined)
      .then(() => invoke<void>("save_terminal_texture", { terminalTexture }));
    terminalTextureSaveQueue = pending;
    void pending.catch((error: unknown) => showError(`Could not save Terminal Texture settings: ${String(error)}`));
  };
  const hide = (focus: boolean): void => {
    panel.hidden = true;
    if (focus) terminal.focus();
  };
  const previewChange = (): void => {
    revision++;
    preview();
  };

  synchronize(config.terminalTexture);
  enabled.addEventListener("change", () => {
    previewChange();
    save();
  });
  intensity.addEventListener("input", previewChange);
  intensity.addEventListener("change", save);
  requiredElement("#terminal-texture-reset").addEventListener("click", () => {
    synchronize();
    save();
  });
  requiredElement("#terminal-texture-close").addEventListener("click", () => hide(true));
  panel.addEventListener("click", (event) => event.stopPropagation());
  document.addEventListener("click", (event) => {
    if (!panel.hidden && event.target instanceof Node && !menuPopup.contains(event.target)) hide(false);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !panel.hidden) hide(true);
  });
  window.addEventListener("resize", () => { if (!panel.hidden) positionSettingsPanel(panel); });

  void listen<TerminalTextureConfigChanged>("terminal-texture-config-changed", ({ payload }) => {
    if (payload.sourceWindow !== appWindow.label) synchronize(payload.terminalTexture);
  }).then(async () => {
    const initialRevision = revision;
    const latest = await invoke<AppConfig>("get_config");
    if (revision === initialRevision) synchronize(latest.terminalTexture);
  }).catch((error: unknown) => console.warn("Could not synchronize Terminal Texture settings.", error));
}
function setupKeyboardFeedbackPanel(terminal: Terminal, config: AppConfig, feedback: KeyboardFeedback): void {
  const panel = requiredElement("#keyboard-feedback-panel");
  const enabled = requiredElement<HTMLInputElement>("#keyboard-feedback-enabled");
  const level = requiredElement<HTMLInputElement>("#keyboard-feedback-level");
  const intensity = requiredElement("#keyboard-feedback-value");
  const color = requiredElement<HTMLInputElement>("#keyboard-feedback-color");
  const fadeIn = requiredElement<HTMLInputElement>("#keyboard-feedback-fade-in");
  const fadeOut = requiredElement<HTMLInputElement>("#keyboard-feedback-fade-out");
  let revision = 0;

  const synchronize = (settings?: Partial<KeyboardFeedbackSettings>): KeyboardFeedbackSettings => {
    revision++;
    const normalized = configuredKeyboardFeedbackSettings(settings);
    config.keyboardFeedback = normalized;
    enabled.checked = normalized.enabled;
    level.value = String(normalized.level);
    intensity.textContent = level.value;
    color.value = normalized.color;
    fadeIn.value = String(normalized.fadeInMs);
    fadeOut.value = String(normalized.fadeOutMs);
    feedback.setSettings(normalized);
    return normalized;
  };
  const save = (keyboardFeedback: KeyboardFeedbackSettings): void => {
    const pending = keyboardFeedbackSaveQueue.catch(() => undefined)
      .then(() => invoke<void>("save_keyboard_feedback", { keyboardFeedback }));
    keyboardFeedbackSaveQueue = pending;
    void pending.catch((error: unknown) => showError(`Could not save Keyboard Feedback settings: ${String(error)}`));
  };
  const apply = (): void => save(synchronize({
    enabled: enabled.checked,
    level: level.valueAsNumber,
    color: color.value,
    fadeInMs: fadeIn.valueAsNumber,
    fadeOutMs: fadeOut.valueAsNumber,
  }));
  const hide = (focus: boolean): void => {
    panel.hidden = true;
    if (focus) terminal.focus();
  };

  synchronize(config.keyboardFeedback);
  level.addEventListener("input", () => { intensity.textContent = level.value; });
  for (const input of [enabled, level, color, fadeIn, fadeOut]) input.addEventListener("change", apply);
  requiredElement("#keyboard-feedback-preview").addEventListener("click", () => feedback.preview());
  requiredElement("#keyboard-feedback-reset").addEventListener("click", () => save(synchronize()));
  requiredElement("#keyboard-feedback-close").addEventListener("click", () => hide(true));
  panel.addEventListener("click", (event) => event.stopPropagation());
  panel.addEventListener("keydown", (event) => {
    if (event.key !== "Tab") return;
    const first = requiredElement("#keyboard-feedback-close");
    const last = requiredElement("#keyboard-feedback-reset");
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  });
  document.addEventListener("click", (event) => {
    if (!panel.hidden && event.target instanceof Node
      && !menuPopup.contains(event.target) && !panel.contains(event.target)) hide(false);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !panel.hidden) hide(true);
  });
  window.addEventListener("resize", () => { if (!panel.hidden) positionSettingsPanel(panel); });

  void listen<KeyboardFeedbackConfigChanged>("keyboard-feedback-config-changed", ({ payload }) => {
    if (payload.sourceWindow !== appWindow.label) synchronize(payload.keyboardFeedback);
  }).then(async () => {
    const initialRevision = revision;
    const latest = await invoke<AppConfig>("get_config");
    if (revision === initialRevision) synchronize(latest.keyboardFeedback);
  }).catch((error: unknown) => console.warn("Could not synchronize Keyboard Feedback settings.", error));
}

function showLiquidCursorPanel(): void {
  closeSettingsPanels();
  const panel = requiredElement("#liquid-cursor-panel");
  panel.hidden = false;
  positionSettingsPanel(panel);
  requiredElement("#liquid-cursor-enabled").focus();
}

function setupLiquidCursorPanel(
  terminal: Terminal,
  config: AppConfig,
  liquidCursor: LiquidCursor,
  inputShadow: InputShadow,
): void {
  const panel = requiredElement("#liquid-cursor-panel");
  const close = requiredElement("#liquid-cursor-close");
  const reset = requiredElement("#liquid-cursor-reset") as HTMLButtonElement;
  const enabled = requiredElement("#liquid-cursor-enabled") as HTMLInputElement;
  const controls = requiredElement("#liquid-cursor-controls");
  const overlayEnabled = requiredElement("#liquid-cursor-overlay-enabled") as HTMLInputElement;
  const animationLength = requiredElement("#liquid-cursor-animation-length") as HTMLInputElement;
  const shortAnimationLength = requiredElement(
    "#liquid-cursor-short-animation-length",
  ) as HTMLInputElement;
  const instantShortMoves = requiredElement(
    "#liquid-cursor-instant-short-moves",
  ) as HTMLInputElement;
  const instantShortMoveDistance = requiredElement(
    "#liquid-cursor-instant-short-move-distance",
  ) as HTMLInputElement;
  const instantShortMoveDelay = requiredElement(
    "#liquid-cursor-instant-short-move-delay",
  ) as HTMLInputElement;
  const trail = requiredElement("#liquid-cursor-trail") as HTMLInputElement;
  const shadowControls = requiredElement("#input-shadow-controls");
  const shadowEnabled = requiredElement("#input-shadow-enabled") as HTMLInputElement;
  const shadowOpacity = requiredElement("#input-shadow-opacity") as HTMLInputElement;
  const settings = configuredLiquidCursorSettings(config.liquidCursor);
  config.liquidCursor = settings;

  const persist = (): void => {
    const cursorAnimation = configuredCursorAnimation(config.cursorAnimation);
    const liquidCursorSettings = configuredLiquidCursorSettings(config.liquidCursor);
    const save = liquidCursorSaveQueue
      .catch(() => undefined)
      .then(() => invoke<void>("save_liquid_cursor", {
        cursorAnimation,
        liquidCursor: liquidCursorSettings,
      }));
    liquidCursorSaveQueue = save;
    void save.catch((error: unknown) => {
      showError(`Could not save Liquid Cursor settings: ${String(error)}`);
    });
  };
  const syncSettingsControls = (nextSettings: LiquidCursorSettings): void => {
    overlayEnabled.checked = nextSettings.typingOverlay;
    animationLength.value = String(nextSettings.animationLength);
    shortAnimationLength.value = String(nextSettings.shortAnimationLength);
    instantShortMoves.checked = nextSettings.instantShortMoves;
    instantShortMoveDistance.value = String(nextSettings.instantShortMoveDistance);
    instantShortMoveDelay.value = String(nextSettings.instantShortMoveDelay);
    trail.value = String(nextSettings.trailSize);
    shadowEnabled.checked = nextSettings.inputShadow;
    shadowOpacity.value = String(nextSettings.inputShadowOpacity);
  };
  const syncEnabledState = (): void => {
    const disabled = !enabled.checked;
    overlayEnabled.disabled = disabled;
    instantShortMoves.disabled = disabled;
    animationLength.disabled = disabled;
    trail.disabled = disabled;
    controls.setAttribute("aria-disabled", String(disabled));
    syncInstantShortMovesState();
  };
  const syncInstantShortMovesState = (): void => {
    const disabled = !enabled.checked || !instantShortMoves.checked;
    shortAnimationLength.disabled = disabled;
    instantShortMoveDistance.disabled = disabled;
    instantShortMoveDelay.disabled = disabled;
  };
  const syncShadowState = (): void => {
    const disabled = !shadowEnabled.checked;
    shadowOpacity.disabled = disabled;
    shadowControls.setAttribute("aria-disabled", String(disabled));
  };
  const applySettings = (): void => {
    const nextSettings = configuredLiquidCursorSettings({
      animationLength: Number(animationLength.value),
      shortAnimationLength: Number(shortAnimationLength.value),
      instantShortMoves: instantShortMoves.checked,
      instantShortMoveDistance: Number(instantShortMoveDistance.value),
      instantShortMoveDelay: Number(instantShortMoveDelay.value),
      trailSize: Number(trail.value),
      typingOverlay: overlayEnabled.checked,
      inputShadow: shadowEnabled.checked,
      inputShadowOpacity: Number(shadowOpacity.value),
    });
    config.liquidCursor = nextSettings;
    liquidCursor.setSettings(nextSettings);
    inputShadow.setSettings(nextSettings);
  };
  const hidePanel = (restoreTerminalFocus: boolean): void => {
    panel.hidden = true;
    if (restoreTerminalFocus) terminal.focus();
  };

  syncSettingsControls(settings);
  enabled.checked = configuredCursorAnimation(config.cursorAnimation) === "liquid";
  syncEnabledState();
  syncShadowState();
  enabled.addEventListener("change", () => {
    applyCursorAnimation(
      terminal,
      config,
      liquidCursor,
      enabled.checked ? "liquid" : "disabled",
    );
    syncEnabledState();
    persist();
  });
  overlayEnabled.addEventListener("change", () => {
    applySettings();
    persist();
  });
  instantShortMoves.addEventListener("change", () => {
    applySettings();
    syncInstantShortMovesState();
    persist();
  });
  shadowEnabled.addEventListener("change", () => {
    applySettings();
    syncShadowState();
    persist();
  });
  shadowOpacity.addEventListener("input", applySettings);
  shadowOpacity.addEventListener("change", persist);
  for (const slider of [
    animationLength,
    shortAnimationLength,
    instantShortMoveDistance,
    instantShortMoveDelay,
    trail,
  ]) {
    slider.addEventListener("input", applySettings);
    slider.addEventListener("change", persist);
  }
  reset.addEventListener("click", () => {
    const defaultSettings = configuredLiquidCursorSettings(DEFAULT_LIQUID_CURSOR_SETTINGS);
    config.liquidCursor = defaultSettings;
    syncSettingsControls(defaultSettings);
    enabled.checked = true;
    liquidCursor.setSettings(defaultSettings);
    inputShadow.setSettings(defaultSettings);
    applyCursorAnimation(terminal, config, liquidCursor, "liquid");
    syncEnabledState();
    syncShadowState();
    persist();
  });
  close.addEventListener("click", () => hidePanel(true));
  panel.addEventListener("click", (event) => event.stopPropagation());
  panel.addEventListener("keydown", (event) => {
    if (event.key !== "Tab") return;
    const focusable = [...panel.querySelectorAll<HTMLElement>(
      'button:not([disabled]), input:not([disabled])',
    )];
    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  });
  const synchronizeLiquidCursorConfig = (
    cursorAnimation: CursorAnimation | undefined,
    liquidCursorSettings?: Partial<LiquidCursorSettings>,
  ): void => {
    const nextSettings = configuredLiquidCursorSettings(liquidCursorSettings);
    const nextAnimation = configuredCursorAnimation(cursorAnimation);
    config.liquidCursor = nextSettings;
    syncSettingsControls(nextSettings);
    enabled.checked = nextAnimation === "liquid";
    liquidCursor.setSettings(nextSettings);
    inputShadow.setSettings(nextSettings);
    applyCursorAnimation(terminal, config, liquidCursor, nextAnimation);
    syncEnabledState();
    syncShadowState();
  };
  void listen<LiquidCursorConfigChanged>(
    "liquid-cursor-config-changed",
    ({ payload }) => {
      if (payload.sourceWindow === appWindow.label) return;
      synchronizeLiquidCursorConfig(payload.cursorAnimation, payload.liquidCursor);
    },
  ).then(async () => {
    const latestConfig = await invoke<AppConfig>("get_config");
    synchronizeLiquidCursorConfig(latestConfig.cursorAnimation, latestConfig.liquidCursor);
  }).catch((error: unknown) => {
    console.warn("Could not synchronize Liquid Cursor settings.", error);
  });
  document.addEventListener("click", (event) => {
    if (
      panel.hidden
      || !(event.target instanceof Node)
      || menuPopup.contains(event.target)
      || panel.contains(event.target)
    ) return;
    hidePanel(false);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !panel.hidden) hidePanel(true);
  });
  window.addEventListener("resize", () => {
    if (!panel.hidden) positionSettingsPanel(panel);
  });
}

function openMenu(
  trigger: HTMLButtonElement,
  terminal: Terminal,
  config: AppConfig,
  liquidCursor: LiquidCursor,
  inputShadow: InputShadow,
): void {
  const menuName = trigger.dataset.menu;
  if (!menuName) return;

  const items = menuItems(menuName, config);
  if (items.length === 0) return;

  menuPopup.replaceChildren();
  for (const item of items) {
    if (item.separator) {
      const separator = document.createElement("div");
      separator.className = "menu-separator";
      separator.setAttribute("role", "separator");
      menuPopup.append(separator);
      continue;
    }

    if (!item.label) continue;
    if (item.heading) {
      const label = document.createElement("div");
      label.className = "menu-label";
      label.setAttribute("role", "presentation");
      label.textContent = item.label;
      menuPopup.append(label);
      continue;
    }

    const action = item.action;
    if (!action) continue;
    const button = document.createElement("button");
    button.className = "menu-item";
    button.type = "button";
    button.disabled = item.disabled ?? false;
    button.setAttribute("role", item.theme ? "menuitemradio" : "menuitem");
    if (item.theme) button.setAttribute("aria-checked", String(item.checked));
    button.textContent = item.checked ? `✓ ${item.label}` : item.label;
    if (item.opensView) {
      const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      icon.setAttribute("class", "menu-view-icon");
      icon.setAttribute("viewBox", "0 0 16 16");
      icon.setAttribute("aria-hidden", "true");
      const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
      path.setAttribute("d", "m6 4 4 4-4 4");
      icon.append(path);
      button.append(icon);
    }
    if (item.hint) {
      const hint = document.createElement("span");
      hint.className = "menu-hint";
      hint.textContent = item.hint;
      button.append(hint);
    }
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      closeMenu();
      void runMenuAction(
        action,
        terminal,
        config,
        liquidCursor,
        inputShadow,
        item.theme,
        item.uiThemeName,
      ).catch((error: unknown) => {
        showError(`Could not perform the action: ${String(error)}`);
      });
    });
    menuPopup.append(button);
  }

  document.querySelectorAll("#titlebar-menu .menu-trigger").forEach((item) => {
    item.setAttribute("aria-expanded", String(item === trigger));
  });
  const bounds = trigger.getBoundingClientRect();
  menuPopup.style.left = `${bounds.left}px`;
  menuPopup.style.top = `${bounds.bottom - 1}px`;
  menuPopup.hidden = false;
}

function onTitlebarMouseDown(event: MouseEvent): void {
  if (event.buttons !== 1) return;
  if (event.target instanceof Element && event.target.closest("button")) return;

  if (event.altKey && !event.ctrlKey && !event.shiftKey && !event.metaKey) {
    event.preventDefault();
    if (!currentCwd) {
      showError("Could not clone the window before detecting the current directory.");
      return;
    }

    void invoke("new_window", {
      inheritedDirectory: currentCwd,
      inheritedCommand: activeSessionId === null ? undefined : runningCloneCommand ?? undefined,
      dragPosition: { x: event.screenX, y: event.screenY },
    }).catch((error: unknown) => {
      showError(`Could not clone the window: ${String(error)}`);
    });
    return;
  }

  if (event.detail === 2) {
    void appWindow.toggleMaximize();
    return;
  }

  void appWindow.startDragging().catch((error: unknown) => {
    showError(`Could not move the window: ${String(error)}`);
  });
}

function setupTitlebar(
  terminal: Terminal,
  config: AppConfig,
  liquidCursor: LiquidCursor,
  inputShadow: InputShadow,
  isWebUi: boolean,
): () => void {
  const titlebar = requiredElement("#titlebar");
  const titlebarIcon = requiredElement("#titlebar-icon");
  const titlebarToggle = requiredElement("#titlebar-toggle") as HTMLButtonElement;
  const titlebarMenu = requiredElement("#titlebar-menu");
  if (isWebUi) {
    const theme = requiredElement<HTMLButtonElement>('[data-menu="options"]');
    theme.dataset.menu = "theme";
    theme.textContent = "Theme";
    titlebarMenu.replaceChildren(theme);
    titlebarMenu.hidden = false;
    titlebarToggle.remove();
    titlebarIcon.remove();
    requiredElement(".window-controls").remove();
    document.querySelectorAll(".settings-panel").forEach((panel) => panel.remove());
  }
  const triggers = titlebarMenu.querySelectorAll<HTMLButtonElement>(".menu-trigger");

  const closeTitlebarMenu = (): void => {
    if (isWebUi) return;
    const titleWasHidden = titlebarTitle.hidden;
    titlebarIcon.setAttribute("hidden", "");
    titlebarMenu.hidden = true;
    titlebarToggle.hidden = false;
    titlebarTitle.hidden = false;
    if (titleWasHidden) animateTitlebarTitle();
    titlebarToggle.setAttribute("aria-expanded", "false");
  };
  const showTitlebarMenu = (): void => {
    closeSettingsPanels();
    titlebarIcon.removeAttribute("hidden");
    titlebarMenu.hidden = false;
    titlebarToggle.hidden = true;
    titlebarTitle.hidden = true;
    titlebarToggle.setAttribute("aria-expanded", "true");
  };

  titlebarToggle.addEventListener("click", (event) => {
    event.stopPropagation();
    showTitlebarMenu();
    triggers[0]?.focus();
  });

  triggers.forEach((trigger) => {
    trigger.addEventListener("click", (event) => {
      event.stopPropagation();
      closeSettingsPanels();
      if (trigger.getAttribute("aria-expanded") === "true") {
        closeMenu();
      } else {
        openMenu(trigger, terminal, config, liquidCursor, inputShadow);
      }
    });
    trigger.addEventListener("mouseenter", () => {
      if (!menuPopup.hidden && trigger.getAttribute("aria-expanded") !== "true") {
        openMenu(trigger, terminal, config, liquidCursor, inputShadow);
      }
    });
  });

  document.addEventListener("click", (event) => {
    closeMenu();
    if (event.target instanceof Node && !titlebar.contains(event.target)) closeTitlebarMenu();
  });
  document.addEventListener("focusin", (event) => {
    if (
      titlebarMenu.hidden
      || !(event.target instanceof Node)
      || titlebarMenu.contains(event.target)
      || menuPopup.contains(event.target)
    ) return;

    closeMenu();
    closeTitlebarMenu();
  });
  window.addEventListener("blur", () => {
    closeMenu();
    closeTitlebarMenu();
  });
  document.addEventListener("keydown", (event) => {
    if ((event.key === "ArrowDown" || event.key === "ArrowUp") && !menuPopup.hidden) {
      const items = [...menuPopup.querySelectorAll<HTMLButtonElement>(".menu-item:not(:disabled)")];
      if (items.length === 0) return;
      const current = items.indexOf(document.activeElement as HTMLButtonElement);
      const offset = event.key === "ArrowDown" ? 1 : -1;
      const next = current < 0
        ? (offset > 0 ? 0 : items.length - 1)
        : (current + offset + items.length) % items.length;
      event.preventDefault();
      items[next]?.focus();
      return;
    }
    if (event.key !== "Escape") return;
    closeMenu();
    closeTitlebarMenu();
    terminal.focus();
  });
  if (isWebUi) return closeMenu;

  setupLiquidCursorPanel(terminal, config, liquidCursor, inputShadow);
  setupHeaderLoadingPanel(terminal, config);
  const minimize = requiredElement("#window-minimize");
  const maximize = requiredElement("#window-maximize");
  const close = requiredElement("#window-close");

  titlebar.addEventListener("mousedown", onTitlebarMouseDown);
  window.addEventListener("keydown", (event) => {
    if (event.key === "Alt") {
      event.preventDefault();
      return;
    }
    if (!event.altKey || event.ctrlKey || event.shiftKey || event.metaKey) return;

    const trigger = document.querySelector<HTMLButtonElement>(
      `.menu-trigger[data-menu="${({ f: "file", o: "options", e: "edit", w: "window", h: "help" } as const)[event.key.toLowerCase() as "f" | "o" | "e" | "w" | "h"] ?? ""}"]`,
    );
    if (!trigger) return;
    event.preventDefault();
    event.stopPropagation();
    showTitlebarMenu();
    openMenu(trigger, terminal, config, liquidCursor, inputShadow);
    trigger.focus();
  }, true);
  window.addEventListener("keyup", (event) => {
    if (event.key === "Alt") event.preventDefault();
  }, true);

  minimize.addEventListener("click", () => {
    void appWindow.minimize();
  });
  maximize.addEventListener("click", () => {
    void appWindow.toggleMaximize();
  });
  close.addEventListener("click", () => {
    void appWindow.close();
  });

  const updateMaximizeGlyph = async (): Promise<void> => {
    maximize.textContent = (await appWindow.isMaximized()) ? "❐" : "□";
  };

  void updateMaximizeGlyph();
  void appWindow.onResized(() => {
    void updateMaximizeGlyph();
  });

  return () => {
    closeSettingsPanels();
    closeMenu();
    closeTitlebarMenu();
    terminal.focus();
  };
}

async function setupCloseAfterCursorSave(): Promise<void> {
  await Promise.all([
    appWindow.onCloseRequested((event) => {
      event.preventDefault();
      if (closingAfterCursorSave) return;
      closingAfterCursorSave = true;
      void Promise.all([liquidCursorSaveQueue, headerLoadingSaveQueue, terminalMotionSaveQueue, keyboardFeedbackSaveQueue, terminalTextureSaveQueue])
        .then(() => appWindow.destroy())
        .catch((error: unknown) => {
          closingAfterCursorSave = false;
          showError(`Could not close the window: ${String(error)}`);
        });
    }),
    listen("app-close-requested", () => {
      void Promise.all([liquidCursorSaveQueue, headerLoadingSaveQueue, terminalMotionSaveQueue, keyboardFeedbackSaveQueue, terminalTextureSaveQueue])
        .then(() => invoke("confirm_app_close"))
        .catch((error: unknown) => {
          showError(`Could not close the app: ${String(error)}`);
        });
    }),
  ]);
}

async function desktopConfig(): Promise<AppConfig> {
  appWindow = getCurrentWindow();
  await Promise.all([import("./window-loading"), setupCloseAfterCursorSave(), setupTerminalSessionEvents()]);
  setupLoadingScreenDragging();
  window.addEventListener("contextmenu", (event) => event.preventDefault());
  window.addEventListener("beforeunload", () => {
    activeSharedTerminalOutput?.dispose();
    activeSharedTerminalOutput = null;
    void invoke("stop_terminal");
  });
  return invoke<AppConfig>("get_config");
}

async function bootstrap(): Promise<void> {
  const isWebUi = !isTauri();
  if (isWebUi) web = await import("./web");
  const config = web ? await web.authenticate() : await desktopConfig();
  await mountUi(config, isWebUi);
}

async function mountUi(config: AppConfig, isWebUi: boolean): Promise<void> {
  requiredElement("#app").hidden = false;
  terminalHeating = !isWebUi && !!config.terminalHeating;
  shellName = configuredShellName(config.shell ?? "");
  applyUiTheme(config.uiThemeName);
  const { terminal, fitAddon, liquidCursor, inputShadow } = createTerminal(config);
  bashEditor = new BashEditor(terminal);
  window.addEventListener("beforeunload", () => bashEditor?.stop(), { once: true });
  const terminalMotion = new TerminalMotion(terminal, config.terminalMotion);
  const feedback = new KeyboardFeedback(terminalContainer, requiredElement("#keyboard-feedback"));
  feedback.setSettings(configuredKeyboardFeedbackSettings(config.keyboardFeedback));
  applyHeaderLoadingSettings(configuredHeaderLoadingSettings(config.headerLoading));
  applyTexture(config.terminalTexture);
  window.addEventListener("beforeunload", () => feedback.dispose(), { once: true });
  const restoreTerminalFocus = setupTitlebar(terminal, config, liquidCursor, inputShadow, isWebUi);
  const mapInput = isWebUi ? web?.setupMobileKeys(terminal) : undefined;
  setupTerminal(terminal, fitAddon, liquidCursor, inputShadow, terminalMotion, mapInput);
  clearError();

  if (web) {
    web.watchTheme((name) => selectTheme(terminal, config, liquidCursor, configuredTheme({ name })));
    const resetWebScreen = () => terminal.write("", () => {
      bashEditor?.prompt(null);
      terminal.reset();
      acceptingShellCommand = false;
      clearTrackedCommand();
      currentCwd = "";
      shellTitle = null;
      oscProgressRunning = false;
      activeHud = null;
      focusedHud = null;
      for (const hud of [...promptHuds]) disposePromptHud(hud);
      clearTitleProgress();
      updateWindowTitle();
    });
    let focusOnConnect = true;
    const socket = new web.WebTransport({
      size: () => currentSize(terminal),
      output: (bytes) => writeTerminalOutput(terminal, inputShadow, bytes, terminalConnectionVersion),
      outputGap: () => {
        resetWebScreen();
        terminal.write("\x1b[2m[Some terminal output was no longer available.]\x1b[0m\r\n");
      },
      afterOutput: (callback) => terminal.write("", callback),
      state: (state) => {
        terminal.options.disableStdin = state.kind !== "connected";
        revealTerminal(true);
        if (state.kind === "connected") {
          startBashEditor(state.bashWindows);
          clearError();
          if (focusOnConnect) terminal.focus();
          focusOnConnect = false;
          return;
        }
        showError(state.message);
        if (state.kind !== "ended") return;
        bashEditor?.stop();
        clearTitleProgress();
        const action = document.createElement("button");
        action.type = "button";
        action.id = "web-new-terminal";
        action.className = "settings-action";
        action.textContent = "Open New Terminal";
        action.onclick = () => {
          resetWebScreen();
          focusOnConnect = true;
          socket.startNew();
        };
        errorElement.append(action);
      },
    });
    transport = socket;
    terminal.options.disableStdin = true;
    socket.connect();
    return;
  }

  setupTerminalMotionPanel(terminal, config, terminalMotion);
  setupKeyboardFeedbackPanel(terminal, config, feedback);
  setupTerminalTexturePanel(terminal, config);
  await Promise.all([
    setupWindowFocus(() => {
      restoreTerminalFocus();
      warmCurrentDirectory(terminal);
    }),
    listen<boolean>("terminal-heating-changed", ({ payload: enabled }) => {
      terminalHeating = enabled;
      if (enabled) warmCurrentDirectory(terminal);
    }),
  ]);
  await connectTerminal(terminal, inputShadow);
}

void bootstrap().catch((error: unknown) => {
  const access = document.querySelector("#web-status");
  if (access) {
    access.textContent = `Could not start the terminal: ${String(error)}`;
    return;
  }
  requiredElement("#app").hidden = false;
  revealTerminal();
  showError(`Could not start the terminal: ${String(error)}`);
});
