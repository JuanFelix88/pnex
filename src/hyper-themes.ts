import type { TerminalTheme, ThemeMode } from "./themes";

type Ansi = readonly [string, string, string, string, string, string, string, string];

function palette(
  name: string, mode: ThemeMode, background: string, foreground: string, cursor: string,
  selection: string | null, normal: Ansi, bright: Ansi = normal, cursorAccent = background,
): TerminalTheme {
  const [black, red, green, yellow, blue, magenta, cyan, white] = normal;
  const [brightBlack, brightRed, brightGreen, brightYellow, brightBlue, brightMagenta, brightCyan, brightWhite] = bright;
  return {
    name, mode, background, foreground, cursor, cursorAccent,
    selection: selection ?? (mode === "light" ? "#00000033" : "#ffffff33"),
    black, red, green, yellow, blue, magenta, cyan, white,
    brightBlack, brightRed, brightGreen, brightYellow, brightBlue, brightMagenta, brightCyan, brightWhite,
  };
}

const hypest: Ansi = ["#222222", "#ff3b30", "#00cb24", "#ffa600", "#0095ff", "#ef338e", "#11b5ff", "#ffffff"];
const hypestBright: Ansi = ["#aaaaaa", hypest[1], hypest[2], hypest[3], hypest[4], hypest[5], hypest[6], "#eeeeee"];
const material: Ansi = ["#000000", "#e54b4b", "#9ece58", "#faed70", "#396fe2", "#bb80b3", "#2ddafd", "#d0d0d0"];
const materialBright: Ansi = ["#6b6b6b", "#ff5370", "#c3e88d", "#ffcb6b", "#82aaff", "#c792ea", "#89ddff", "#ffffff"];

// Offline palette data, not Hyper plugins. See docs/hyper-themes.md for coverage and adaptations.
export const hyperThemes: TerminalTheme[] = [
  // hyper-aura-theme@2.0.0
  palette("Aura", "dark", "#15141b", "#edecee", "#a277ff", "#a394f033",
    ["#110f18", "#ff6767", "#61ffca", "#ffca85", "#61ffca", "#a277ff", "#edecee", "#edecee"],
    ["#4d4d4d", "#ffca85", "#a277ff", "#ffca85", "#a277ff", "#a277ff", "#61ffca", "#edecee"], "#110f18"),
  // hyper-rose-pine@3.0.2 (the main variant is already built in)
  palette("Rose Pine Moon", "dark", "#232136", "#e0def4", "#56526e", "#44415a",
    ["#393552", "#eb6f92", "#3e8fb0", "#f6c177", "#9ccfd8", "#c4a7e7", "#ea9a97", "#e0def4"],
    ["#908caa", "#eb6f92", "#3e8fb0", "#f6c177", "#9ccfd8", "#c4a7e7", "#ea9a97", "#e0def4"], "#e0def4"),
  palette("Rose Pine Dawn", "light", "#faf4ed", "#575279", "#cecacd", "#dfdad9",
    ["#f2e9de", "#b4637a", "#286983", "#ea9d34", "#56949f", "#907aa9", "#d7827e", "#575279"],
    ["#797593", "#b4637a", "#286983", "#ea9d34", "#56949f", "#907aa9", "#d7827e", "#575279"], "#575279"),
  // hyper-hypest@1.3.0 (non-vibrant backgrounds)
  palette("Hypest Light", "light", "#ffffff", "#222222", "#0095ff", "#0095ff32", hypest, hypestBright),
  palette("Hypest Dark", "dark", "#222222", "#ffffff", "#0095ff", "#0095ff32", hypest, hypestBright),
  // hyper-npm-theme@0.1.3
  palette("npm", "light", "#f3f3f3", "#6e7278", "#6e7278", null,
    ["#333333", "#cb3837", "#00c642", "#9e7800", "#28008a", "#782176", "#2aa198", "#eee8d5"],
    ["#6e7278", "#cb3837", "#57d57f", "#ffcd3a", "#8a56ff", "#c836c3", "#2aa198", "#fdf6e3"]),
  // hyper-afterglow@1.0.0
  palette("Afterglow", "dark", "#202020", "#d0d0d0", "#d0d0d0cc", "#3030304d",
    ["#151515", "#ac4142", "#7e8d50", "#e5b567", "#6c99ba", "#9e4e85", "#7dd5cf", "#d0d0d0"],
    ["#505050", "#ac4142", "#7e8d50", "#e5b566", "#6c99bb", "#9e4e85", "#7dd5cf", "#f5f5f5"], "#151515"),
  // xi-hyper@0.1.0
  palette("Xi", "light", "#ffffff", "#495057", "#212529", "#0000001a",
    ["#343a40", "#495057", "#868e96", "#adb5bd", "#212529", "#ced4da", "#dee2e6", "#ffffff"],
    ["#343a40", "#495057", "#868e96", "#adb5bd", "#212529", "#ced4da", "#dee2e6", "#f8f9fa"]),
  // hyper-named-css-colors@1.3.1
  palette("Named CSS Colors", "dark", "#1e1e1e", "#f5f5f5", "#ff6347", "#69696980",
    ["#000000", "#ff6347", "#3cb371", "#ffd700", "#4682b4", "#c71585", "#48d1cc", "#f5f5f5"],
    ["#696969", "#fa8072", "#00fa9a", "#f0e68c", "#87cefa", "#ff69b4", "#00ffff", "#ffffff"]),
  // hyperocean@1.1.2
  palette("HyperOcean", "dark", "#0f111a", "#8f93a2", "#8f93a2", "#3a75c44d",
    ["#000000", "#e25822", "#14b37d", "#f2f27a", "#3a75c4", "#703faf", "#87d3f8", "#ffffff"],
    ["#3f4148", "#e25822", "#14b37d", "#f2f27a", "#3a75c4", "#703faf", "#87d3f8", "#f3efe0"]),
  // hyper-subliminal-theme@1.0.1
  palette("Subliminal", "dark", "#2c313a", "#d0d0d0", "#d0d0d0", null,
    ["#7f7f7f", "#e15a60", "#99c794", "#ffe2a9", "#6796e6", "#c594c5", "#5fb3b3", "#d0d0d0"],
    ["#808080", "#f1a5ab", "#a9cfa4", "#ffe2a9", "#6699cc", "#c594c5", "#91c5d3", "#d4d4d4"]),
  // hyper-night-owl@1.1.0
  palette("Night Owl", "dark", "#011627", "#d6deeb", "#7e57c2", "#f81ce54d",
    ["#011627", "#ef5350", "#22da6e", "#addb67", "#82aaff", "#c792ea", "#21c7a8", "#ffffff"],
    ["#575656", "#ef5350", "#22da6e", "#ffeb95", "#82aaff", "#c792ea", "#7fdbca", "#ffffff"], "#ffffff"),
  // hyper-pokemon@0.4.6 (default Pikachu, unibody)
  palette("Pokémon Pikachu", "light", "#f7de82", "#4c1803", "#4c1803", "#f6bd204d",
    ["#de7329", "#4c1803", "#de7329", "#4c1803", "#4c1803", "#4c1803", "#4c1803", "#c7c7c7"],
    ["#de7329", "#4c1803", "#de7329", "#4c1803", "#4c1803", "#4c1803", "#4c1803", "#ffffff"]),
  // hyper-oceanic-next@0.0.2
  palette("Oceanic Next", "dark", "#1b2b34", "#d8dee9", "#d8dee9", "#d8dee94d",
    ["#1b2b34", "#ec5f67", "#99c794", "#fac863", "#6699cc", "#c594c5", "#5fb3b3", "#a7adba"],
    ["#343d46", "#ec5f67", "#99c794", "#fac863", "#6699cc", "#c594c5", "#5fb3b3", "#d8dee9"]),
  // hyper-relaxed@1.0.7
  palette("Relaxed", "dark", "#353a44", "#d9d9d9", "#d9d9d9", "#6a79854d",
    ["#151515", "#bc5653", "#909d63", "#ebc17a", "#6a8799", "#b06698", "#c9dfff", "#d9d9d9"],
    ["#636363", "#bc5653", "#a0ac77", "#ebc17a", "#7eaac7", "#b48ead", "#acbbd0", "#f7f7f7"]),
  // an-old-hype@0.1.6 (default Luke accent; opaque black)
  palette("An Old Hype", "dark", "#000000", "#cbcdd2", "#ef7c2a", "#ef7c2a",
    ["#1c1d21", "#eb3d54", "#78bd65", "#e5cd52", "#4fb4d8", "#ef7c2a", "#4fb4d8", "#cbcdd2"],
    ["#686b78", "#eb3d54", "#78bd65", "#e5cd52", "#4fb4d8", "#ef7c2a", "#4fb4d8", "#cbcdd2"]),
  // hyper-whimsy@1.1.5
  palette("Whimsy", "dark", "#29283b", "#b3b0d6", "#b3b0d6", null,
    ["#535178", "#ef6487", "#5eca89", "#fdd877", "#65aef7", "#aa7ff0", "#43c1be", "#ffffff"]),
  // hyper-electron-highlighter@4.4.0
  palette("Electron Highlighter", "dark", "#24283b", "#a8b5d1", "#a8b5d1", "#82aaff4d",
    ["#24283b", "#f7768e", "#58ffc7", "#ffd9af", "#82aaff", "#d2a6ef", "#57f9ff", "#a8b5d1"],
    ["#7c8eac", "#f7768e", "#58ffc7", "#ffd9af", "#82aaff", "#d2a6ef", "#57f9ff", "#a8b5d1"]),
  // hyper-website-theme@3.0.2
  palette("Hyper Website", "dark", "#000000", "#ffffff", "#f81de5", null,
    ["#000000", "#ff2e88", "#50e3c2", "#cccccc", "#cccccc", "#cccccc", "#50e3c2", "#ffffff"],
    ["#777777", "#ff2e88", "#50e3c2", "#cccccc", "#cccccc", "#cccccc", "#50e3c2", "#cccccc"]),
  // hyper-firefox-devtools@1.1.1
  palette("Firefox DevTools", "dark", "#0c0c0d", "#97a4b3", "#75bfff", null,
    ["#0c0c0d", "#ff7de9", "#86de74", "#fff89e", "#75bfff", "#b98eff", "#75bfff", "#97a4b3"],
    ["#737373", "#ff7de9", "#86de74", "#fff89e", "#75bfff", "#b98eff", "#75bfff", "#97a4b3"]),
  // hyper-mono-christmas@1.0.1
  palette("Mono Christmas", "dark", "#181818", "#f8f8f8", "#6af699", null,
    ["#181818", "#ff5869", "#6af699", "#b8b8b8", "#989898", "#b8b8b8", "#b8b8b8", "#f8f8f8"],
    ["#686868", "#ff5869", "#6af699", "#b8b8b8", "#989898", "#b8b8b8", "#b8b8b8", "#d8d8d8"]),
  // shades-of-purple-hyper@1.2.0
  palette("Shades of Purple", "dark", "#1e1d40", "#c7c7c7", "#fad000", null,
    ["#000000", "#d90429", "#3ad900", "#fad000", "#6943ff", "#ff2c70", "#80fcff", "#c7c7c7"],
    ["#808080", "#ff0000", "#33ff00", "#ffff00", "#0066ff", "#cc00ff", "#00ffff", "#ffffff"]),
  // hyper-flat@1.2.0 (bright channels lifted by 25, as upstream)
  palette("Hyper Flat", "dark", "#000000", "#dadfdd", "#d45fb1", "#d4a14b",
    ["#2d3e4f", "#be3a31", "#30ad63", "#f19b2c", "#3498db", "#bb4698", "#239f85", "#d9dfdd"],
    ["#465768", "#d7534a", "#49c67c", "#ffb445", "#4db1f4", "#d45fb1", "#3cb89e", "#f2f8f6"]),
  // hyper-one-dark@1.0.0 (Atom One Dark, distinct from One Dark Pro)
  palette("One Dark", "dark", "#282c34", "#abb2bf", "#abb2bf", null,
    ["#282c34", "#e06c75", "#98c379", "#d19a66", "#56b6c2", "#c678dd", "#56b6c2", "#d0d0d0"],
    ["#808080", "#e06c75", "#98c379", "#d19a66", "#56b6c2", "#c678dd", "#56b6c2", "#d0d0d0"]),
  // hyper-one-light@1.1.5
  palette("One Light", "light", "#fafafa", "#383a42", "#526eff", null,
    ["#383a42", "#e45649", "#50a14f", "#c18401", "#4078f2", "#a626a4", "#0184bc", "#a0a1a7"],
    ["#696c77", "#e45649", "#50a14f", "#c18401", "#4078f2", "#a626a4", "#0184bc", "#fafafa"]),
  // hyper-chesterish@1.2.8
  palette("Chesterish", "dark", "#293340", "#cdd2e9", "#2c85f7", "#9198a2",
    ["#293340", "#e17e85", "#61ba86", "#ffec8e", "#4cb2ff", "#be86e3", "#2dced0", "#cdd2e9"],
    ["#546386", "#e17e85", "#61ba86", "#ffb68e", "#4cb2ff", "#be86e3", "#2dced0", "#cdd2e9"]),
  // verminal@1.5.1 (opaque black in place of vibrancy)
  palette("Verminal", "dark", "#000000", "#ffffff", "#0095ff", null,
    ["#000000", "#ff3b30", "#4cd964", "#ffcc00", "#0095ff", "#ff2d55", "#5ac8fa", "#ffffff"],
    ["#686868", "#ff3b30", "#4cd964", "#ffcc00", "#0095ff", "#ff2d55", "#5ac8fa", "#ffffff"]),
  // hyper-material-theme@3.0.1 (archived source linked in docs)
  palette("Material", "dark", "#263238", "#eceff1", "#ffcc00", "#ffffff26", material, materialBright),
  palette("Material Darker", "dark", "#212121", "#eceff1", "#ffcc00", "#ffffff26", material, materialBright),
  palette("Material Ocean", "dark", "#090b10", "#eceff1", "#ffcc00", "#ffffff26", material, materialBright),
  palette("Material Palenight", "dark", "#292d3e", "#eceff1", "#ffcc00", "#ffffff26", material, materialBright),
  // hyper-native@1.0.4 (static terminal palette, not the native window treatment)
  palette("Hyper Native", "light", "#ffffff", "#000000", "#000000", null,
    ["#000000", "#990000", "#00a600", "#999900", "#0000b2", "#b200b2", "#00a6b2", "#bfbfbf"],
    ["#666666", "#e50000", "#00d900", "#e5e500", "#0000ff", "#e500e5", "#00e5e5", "#e5e5e5"]),
  // hyper-snazzy@1.3.0
  palette("Snazzy", "dark", "#282a36", "#eff0eb", "#97979b", "#97979b33",
    ["#282a36", "#ff5c57", "#5af78e", "#f3f99d", "#57c7ff", "#ff6ac1", "#9aedfe", "#f1f1f0"],
    ["#686868", "#ff5c57", "#5af78e", "#f3f99d", "#57c7ff", "#ff6ac1", "#9aedfe", "#eff0eb"]),
  // hyper-corubo@1.0.0 (upstream defines only eight colors)
  palette("Corubo", "dark", "#231f20", "#d9d8d8", "#ff0099", null,
    ["#000000", "#ff4136", "#33ff00", "#ffff00", "#0066ff", "#ff0099", "#00ffff", "#737171"]),
];
