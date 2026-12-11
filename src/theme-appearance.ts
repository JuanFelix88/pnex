import type { TerminalTheme, ThemeMode } from "./themes";

type Rgb = readonly [number, number, number];
const defaultBackground: Rgb = [16, 16, 16];
let colorContext: CanvasRenderingContext2D | null | undefined;

function rgb(color: string, backdrop = defaultBackground): Rgb {
  const match = /^#([\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/i.exec(color.trim());
  if (match) {
    const hex = match[1].length < 5 ? match[1].replace(/./g, "$&$&") : match[1];
    const value = Number.parseInt(hex.slice(0, 6), 16);
    const channels: Rgb = [value >> 16, (value >> 8) & 255, value & 255];
    if (hex.length === 6) return channels;
    const alpha = Number.parseInt(hex.slice(6), 16) / 255;
    const mix = (ink: number, base: number) => Math.round(ink * alpha + base * (1 - alpha));
    return [mix(channels[0], backdrop[0]), mix(channels[1], backdrop[1]), mix(channels[2], backdrop[2])];
  }
  // Custom JSON themes can use any CSS color supported by the WebView.
  colorContext ??= document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  if (!colorContext) return backdrop;
  colorContext.fillStyle = `rgb(${backdrop.join(", ")})`;
  colorContext.fillRect(0, 0, 1, 1);
  colorContext.fillStyle = color;
  colorContext.fillRect(0, 0, 1, 1);
  const [r, g, b] = colorContext.getImageData(0, 0, 1, 1).data;
  return [r, g, b];
}

function luminance([r, g, b]: Rgb): number {
  const linear = (channel: number) => {
    const s = channel / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

export function themeModeFromBackground(background: string): ThemeMode {
  // The crossover where black provides more contrast than white.
  return luminance(rgb(background)) > Math.sqrt(1.05 * 0.05) - 0.05 ? "light" : "dark";
}

function readableOnLight(color: string, background: Rgb, backgroundLuminance: number, ratio: number): string {
  const [r, g, b] = rgb(color, background);
  const contrast = (ink: number) => {
    const [lighter, darker] = ink > backgroundLuminance ? [ink, backgroundLuminance] : [backgroundLuminance, ink];
    return (lighter + 0.05) / (darker + 0.05);
  };
  if (contrast(luminance([r, g, b])) >= ratio) return color;
  const shade = (value: number): Rgb => {
    const scale = (channel: number) => Math.round(channel * value / 255);
    return [scale(r), scale(g), scale(b)];
  };
  let low = 0;
  let high = 255;
  while (high - low > 1) {
    const mid = (low + high) >> 1;
    if (contrast(luminance(shade(mid))) >= ratio) low = mid;
    else high = mid;
  }
  return `#${shade(low).map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
}

export function themeAppearance(theme: TerminalTheme) {
  const light = theme.mode === "light";
  const background = light ? rgb(theme.background) : defaultBackground;
  const backgroundLuminance = light ? luminance(background) : 0;
  const ink = (color: string, ratio = 4.5) => light ? readableOnLight(color, background, backgroundLuminance, ratio) : color;
  const foreground = ink(theme.foreground);
  const cursor = ink(theme.cursor, 3);
  const border = ink(theme.brightBlack, 3);
  return {
    minimumContrastRatio: light ? 4.5 : 1,
    // The overlay uses difference blending: white inverts both the light backdrop and dark glyphs.
    liquidCursor: light ? "#ffffff" : theme.cursor,
    liquidPulse: light ? "#ffffff" : theme.brightBlue,
    uiColors: {
      foreground, border, cursor,
      muted: ink(theme.brightBlack),
      red: ink(theme.brightRed),
      green: ink(theme.brightGreen),
      yellow: ink(theme.yellow),
      cyan: ink(theme.cyan),
      blue: ink(theme.blue),
    },
  };
}

export type ThemeAppearance = ReturnType<typeof themeAppearance>;
