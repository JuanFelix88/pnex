import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

function load(name, imports = {}) {
  const exports = {};
  const source = readFileSync(new URL(`../src/${name}.ts`, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  });
  runInNewContext(outputText, { exports, require: (name) => imports[name] });
  return exports;
}

const appearance = load("theme-appearance");
const { hyperThemes } = load("hyper-themes");
const { builtinThemes, configuredTheme } = load("themes", {
  "./hyper-themes": { hyperThemes },
  "./theme-appearance": appearance,
});
const { themeAppearance, themeModeFromBackground } = appearance;
const ansi = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"];
const colors = ["background", "foreground", "cursor", "cursorAccent", "selection", ...ansi,
  ...ansi.map((name) => `bright${name[0].toUpperCase()}${name.slice(1)}`)];

function luminance(hex) {
  const s = [1, 3, 5].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16) / 255);
  const [r, g, b] = s.map((channel) => channel <= 0.04045
    ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a, b) {
  const l = [luminance(a), luminance(b)];
  return (Math.max(...l) + 0.05) / (Math.min(...l) + 0.05);
}

test("the catalog extends the existing themes without duplicate names or incomplete palettes", () => {
  assert.equal(hyperThemes.length, 34);
  assert.deepEqual(Array.from(builtinThemes.slice(0, 15), (theme) => theme.name), [
    "Vesper", "pnex-dark", "Fleet Dark", "One Dark Pro", "Dracula", "Nord", "Monokai Pro",
    "Solarized Dark", "Solarized Light", "GitHub Dark", "GitHub Light", "Catppuccin Mocha",
    "Tokyo Night", "Gruvbox Dark", "Rose Pine",
  ]);
  assert.equal(new Set(builtinThemes.map(({ name }) => name)).size, builtinThemes.length);
  for (const theme of builtinThemes) {
    for (const color of colors) assert.match(theme[color], /^#(?:[\da-f]{6}|[\da-f]{8})$/i, `${theme.name}: ${color}`);
    assert.equal(theme.mode, themeModeFromBackground(theme.background), theme.name);
  }
});

test("legacy configs resolve known names, but a custom background determines the rendered mode", () => {
  assert.equal(configuredTheme(null).name, "Vesper");
  assert.equal(configuredTheme({ name: "Solarized Light" }).background, "#fdf6e3");
  assert.equal(configuredTheme({ name: "One Light", mode: "light", background: "#123" }).mode, "dark");
  assert.equal(configuredTheme({ name: "Custom", mode: "dark", background: "#fff" }).mode, "light");
  assert.equal(themeModeFromBackground("#fff0"), "dark");
});

test("light theme chrome meets text and control contrast without rewriting the ANSI palette", () => {
  for (const theme of builtinThemes.filter(({ mode }) => mode === "light")) {
    const original = { ...theme };
    const { uiColors, liquidCursor, minimumContrastRatio } = themeAppearance(theme);
    for (const [name, color] of Object.entries(uiColors)) {
      const floor = name === "border" || name === "cursor" ? 3 : 4.5;
      assert.ok(contrast(theme.background, color) >= floor, `${theme.name}: ${name} (${color})`);
    }
    assert.equal(liquidCursor, "#ffffff");
    assert.equal(minimumContrastRatio, 4.5);
    assert.deepEqual({ ...theme }, original);
  }
});

test("dark themes retain the existing ink and ANSI rendering settings", () => {
  const theme = builtinThemes[0];
  const { uiColors, liquidCursor, liquidPulse, minimumContrastRatio } = themeAppearance(theme);
  assert.equal(uiColors.yellow, theme.yellow);
  assert.equal(uiColors.border, theme.brightBlack);
  assert.equal(liquidCursor, theme.cursor);
  assert.equal(liquidPulse, theme.brightBlue);
  assert.equal(minimumContrastRatio, 1);
});
