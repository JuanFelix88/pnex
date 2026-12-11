# Hyper theme palettes

The presets in `src/hyper-themes.ts` adapt palettes from the [Hyper Newest catalog](https://hyper.is/themes/newest). Each entry records the source package and version; the colors are bundled locally. No plugin code, styling, images, Electron integration or network requests are used by pnex.

- **Already covered:** the default Rosé Pine palette, Dracula, and Solarized Dark/Light stay as they were. This covers `hyper-rose-pine` (main), `hyper-dracula`, `hyper-solarized`, `hyper-solarized-dark`, and `hyper-solarized-light`. Rosé Pine Moon and Dawn are new; Atom One Dark is distinct from One Dark Pro.
- **No palette:** [`hyper-cyberpunk@1.0.2`](https://www.npmjs.com/package/hyper-cyberpunk/v/1.0.2) applies a glitch effect on top of the current terminal; it does not define colors.
- **Static adaptations:** Hypest uses its opaque light/dark backgrounds. An Old Hype and Verminal use opaque black; Hyper Native contributes its white terminal palette, not the macOS window style. Pokémon uses the default Pikachu with its unibody background as the solid color.
- **Color fallbacks:** when upstream supplies no selection color, pnex uses a subtle overlay appropriate to the background. Where bright ANSI entries are unavailable, the corresponding normal shade or the upstream foreground is used. Alpha-based selections remain translucent.
- **Material:** the published package is no longer served by npm. The palette and variant backgrounds match the [archived 3.0.1 source](https://github.com/darneltaphil/hyper-material-theme) (MIT, Mattia Astorino).
