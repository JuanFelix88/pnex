import { hyperThemes } from "./hyper-themes";
import { themeModeFromBackground } from "./theme-appearance";

export type ThemeMode = "dark" | "light";
export interface TerminalTheme {
  name: string;
  mode: ThemeMode;
  background: string;
  foreground: string;
  cursor: string;
  cursorAccent: string;
  selection: string;
  black: string;
  red: string;
  green: string;
  yellow: string;
  blue: string;
  magenta: string;
  cyan: string;
  white: string;
  brightBlack: string;
  brightRed: string;
  brightGreen: string;
  brightYellow: string;
  brightBlue: string;
  brightMagenta: string;
  brightCyan: string;
  brightWhite: string;
}

export const builtinThemes: TerminalTheme[] = [
  { name: "Vesper", mode: "dark", background: "#101010", foreground: "#ffffff", cursor: "#aeafad", cursorAccent: "#101010", selection: "#323232", black: "#101010", red: "#f5a191", green: "#90b99f", yellow: "#e6b99d", blue: "#aca1cf", magenta: "#e29eca", cyan: "#ea83a5", white: "#a0a0a0", brightBlack: "#7e7e7e", brightRed: "#ff8080", brightGreen: "#99ffe4", brightYellow: "#ffc799", brightBlue: "#b9aeda", brightMagenta: "#ecaad6", brightCyan: "#f591b2", brightWhite: "#ffffff" },
  { name: "pnex-dark", mode: "dark", background: "#1e1e1e", foreground: "#cccccc", cursor: "#aeafad", cursorAccent: "#1e1e1e", selection: "#264f78", black: "#000000", red: "#cd3131", green: "#0dbc79", yellow: "#e5e510", blue: "#2472c8", magenta: "#bc3fbc", cyan: "#11a8cd", white: "#e5e5e5", brightBlack: "#666666", brightRed: "#f14c4c", brightGreen: "#23d18b", brightYellow: "#f5f543", brightBlue: "#3b8eea", brightMagenta: "#d670d6", brightCyan: "#29b8db", brightWhite: "#ffffff" },
  { name: "Fleet Dark", mode: "dark", background: "#18191B", foreground: "#E0E1E4", cursor: "#E0E1E4", cursorAccent: "#18191B", selection: "#225090", black: "#4a4b4d", red: "#EB4056", green: "#82D2CE", yellow: "#FAD075", blue: "#4B8DEC", magenta: "#EB83E2", cyan: "#2CCCE6", white: "#E0E1E4", brightBlack: "#4a4b4d", brightRed: "#C7001B", brightGreen: "#009E6F", brightYellow: "#E09119", brightBlue: "#0067E6", brightMagenta: "#EB4DDE", brightCyan: "#00BAD6", brightWhite: "#9d9d9f" },
  { name: "One Dark Pro", mode: "dark", background: "#282c34", foreground: "#abb2bf", cursor: "#528bff", cursorAccent: "#282c34", selection: "#3e4451", black: "#3f4451", red: "#e06c75", green: "#98c379", yellow: "#e5c07b", blue: "#61afef", magenta: "#c678dd", cyan: "#56b6c2", white: "#d7dae0", brightBlack: "#4f5666", brightRed: "#be5046", brightGreen: "#98c379", brightYellow: "#d19a66", brightBlue: "#61afef", brightMagenta: "#c678dd", brightCyan: "#56b6c2", brightWhite: "#e6e6e6" },
  { name: "Dracula", mode: "dark", background: "#17171c", foreground: "#f8f8f2", cursor: "#f8f8f2", cursorAccent: "#282a36", selection: "#44475a", black: "#21222c", red: "#C46674", green: "#50fa7b", yellow: "#f1fa8c", blue: "#bd93f9", magenta: "#F09FC9", cyan: "#8be9fd", white: "#f8f8f2", brightBlack: "#808497", brightRed: "#ff6e6e", brightGreen: "#69ff94", brightYellow: "#ffffa5", brightBlue: "#d6acff", brightMagenta: "#ff92df", brightCyan: "#a4ffff", brightWhite: "#ffffff" },
  { name: "Nord", mode: "dark", background: "#2e3440", foreground: "#d8dee9", cursor: "#d8dee9", cursorAccent: "#2e3440", selection: "#434c5e", black: "#3b4252", red: "#bf616a", green: "#a3be8c", yellow: "#ebcb8b", blue: "#81a1c1", magenta: "#b48ead", cyan: "#88c0d0", white: "#e5e9f0", brightBlack: "#4c566a", brightRed: "#bf616a", brightGreen: "#a3be8c", brightYellow: "#ebcb8b", brightBlue: "#81a1c1", brightMagenta: "#b48ead", brightCyan: "#8fbcbb", brightWhite: "#eceff4" },
  { name: "Monokai Pro", mode: "dark", background: "#2d2a2e", foreground: "#fcfcfa", cursor: "#fcfcfa", cursorAccent: "#2d2a2e", selection: "#403e41", black: "#403e41", red: "#ff6188", green: "#a9dc76", yellow: "#ffd866", blue: "#fc9867", magenta: "#ab9df2", cyan: "#78dce8", white: "#fcfcfa", brightBlack: "#727072", brightRed: "#ff6188", brightGreen: "#a9dc76", brightYellow: "#ffd866", brightBlue: "#fc9867", brightMagenta: "#ab9df2", brightCyan: "#78dce8", brightWhite: "#fcfcfa" },
  { name: "Solarized Dark", mode: "dark", background: "#002b36", foreground: "#839496", cursor: "#839496", cursorAccent: "#002b36", selection: "#073642", black: "#073642", red: "#dc322f", green: "#859900", yellow: "#b58900", blue: "#268bd2", magenta: "#d33682", cyan: "#2aa198", white: "#eee8d5", brightBlack: "#586e75", brightRed: "#cb4b16", brightGreen: "#586e75", brightYellow: "#657b83", brightBlue: "#839496", brightMagenta: "#6c71c4", brightCyan: "#93a1a1", brightWhite: "#fdf6e3" },
  { name: "Solarized Light", mode: "light", background: "#fdf6e3", foreground: "#657b83", cursor: "#657b83", cursorAccent: "#fdf6e3", selection: "#eee8d5", black: "#073642", red: "#dc322f", green: "#859900", yellow: "#b58900", blue: "#268bd2", magenta: "#d33682", cyan: "#2aa198", white: "#eee8d5", brightBlack: "#586e75", brightRed: "#cb4b16", brightGreen: "#586e75", brightYellow: "#657b83", brightBlue: "#839496", brightMagenta: "#6c71c4", brightCyan: "#93a1a1", brightWhite: "#fdf6e3" },
  { name: "GitHub Dark", mode: "dark", background: "#24292e", foreground: "#e1e4e8", cursor: "#c8e1ff", cursorAccent: "#24292e", selection: "#284566", black: "#586069", red: "#ea4a5a", green: "#34d058", yellow: "#ffea7f", blue: "#2188ff", magenta: "#b392f0", cyan: "#39c5cf", white: "#d1d5da", brightBlack: "#959da5", brightRed: "#f97583", brightGreen: "#85e89d", brightYellow: "#ffea7f", brightBlue: "#79b8ff", brightMagenta: "#b392f0", brightCyan: "#56d4dd", brightWhite: "#fafbfc" },
  { name: "GitHub Light", mode: "light", background: "#ffffff", foreground: "#24292e", cursor: "#044289", cursorAccent: "#ffffff", selection: "#c8c8fa", black: "#24292e", red: "#d73a49", green: "#28a745", yellow: "#dbab09", blue: "#0366d6", magenta: "#5a32a3", cyan: "#0598bc", white: "#6a737d", brightBlack: "#959da5", brightRed: "#cb2431", brightGreen: "#22863a", brightYellow: "#b08800", brightBlue: "#005cc5", brightMagenta: "#5a32a3", brightCyan: "#3192aa", brightWhite: "#d1d5da" },
  { name: "Catppuccin Mocha", mode: "dark", background: "#1e1e2e", foreground: "#cdd6f4", cursor: "#f5e0dc", cursorAccent: "#1e1e2e", selection: "#45475a", black: "#45475a", red: "#f38ba8", green: "#a6e3a1", yellow: "#f9e2af", blue: "#89b4fa", magenta: "#f5c2e7", cyan: "#94e2d5", white: "#bac2de", brightBlack: "#585b70", brightRed: "#f38ba8", brightGreen: "#a6e3a1", brightYellow: "#f9e2af", brightBlue: "#89b4fa", brightMagenta: "#f5c2e7", brightCyan: "#94e2d5", brightWhite: "#a6adc8" },
  { name: "Tokyo Night", mode: "dark", background: "#1a1b26", foreground: "#a9b1d6", cursor: "#c0caf5", cursorAccent: "#1a1b26", selection: "#33467c", black: "#15161e", red: "#f7768e", green: "#9ece6a", yellow: "#e0af68", blue: "#7aa2f7", magenta: "#bb9af7", cyan: "#7dcfff", white: "#a9b1d6", brightBlack: "#414868", brightRed: "#f7768e", brightGreen: "#9ece6a", brightYellow: "#e0af68", brightBlue: "#7aa2f7", brightMagenta: "#bb9af7", brightCyan: "#7dcfff", brightWhite: "#c0caf5" },
  { name: "Gruvbox Dark", mode: "dark", background: "#282828", foreground: "#ebdbb2", cursor: "#ebdbb2", cursorAccent: "#282828", selection: "#504945", black: "#282828", red: "#cc241d", green: "#98971a", yellow: "#d79921", blue: "#458588", magenta: "#b16286", cyan: "#689d6a", white: "#a89984", brightBlack: "#928374", brightRed: "#fb4934", brightGreen: "#b8bb26", brightYellow: "#fabd2f", brightBlue: "#83a598", brightMagenta: "#d3869b", brightCyan: "#8ec07c", brightWhite: "#ebdbb2" },
  { name: "Rose Pine", mode: "dark", background: "#191724", foreground: "#e0def4", cursor: "#524f67", cursorAccent: "#e0def4", selection: "#2a283e", black: "#26233a", red: "#eb6f92", green: "#31748f", yellow: "#f6c177", blue: "#9ccfd8", magenta: "#c4a7e7", cyan: "#ebbcba", white: "#e0def4", brightBlack: "#6e6a86", brightRed: "#eb6f92", brightGreen: "#31748f", brightYellow: "#f6c177", brightBlue: "#9ccfd8", brightMagenta: "#c4a7e7", brightCyan: "#ebbcba", brightWhite: "#e0def4" },
  ...hyperThemes,
];

export function configuredTheme(value: unknown): TerminalTheme {
  if (!value || typeof value !== "object" || Array.isArray(value)) return builtinThemes[0];

  const fields = Object.fromEntries(Object.entries(value).filter(
    (entry): entry is [string, string] => typeof entry[1] === "string",
  ));
  const preset = builtinThemes.find((theme) => theme.name === fields.name) ?? builtinThemes[0];
  const theme = { ...preset, ...fields };
  return {
    ...theme,
    mode: theme.background === preset.background ? preset.mode : themeModeFromBackground(theme.background),
  };
}
