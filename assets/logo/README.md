# zWorkTracker logo

`logo.svg` is the only hand-made file here: a round wall clock with a rainbow dial on a transparent canvas (no tile, no pendulum).
Everything else is generated from it, never edited by hand:
the app icons in `src-tauri/icons` (PNGs, `.ico`, `.icns`) and `site/assets` (`logo.svg`, `favicon.svg`, `icon-64.png`, `apple-touch-icon.png`).
The Store logos are cut from `icon.png` by `scripts/package-msix.mjs`.
The macOS `.icns` alone puts the clock on a full-bleed purple tile (`TILE` in `build-icons.py`): macOS 26 and later show any icon that is not a full square small, on a grey plate, and mask a full square to their own rounded shape. Windows, the site and the Store keep the clock on its transparent canvas, which they show as drawn.

Regenerate from the repo root with `uv run assets/logo/build-icons.py`.
The `.icns` needs macOS (`iconutil`). The tray icons are separate files and are not generated.
