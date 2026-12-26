# Forge Patched

A personal, heavily patched fork of [Forge](https://github.com/forge-ext/forge), a tree-based
tiling extension for GNOME Shell.

> **Disclaimer — LLM-maintained, personal use only.**
> This fork is maintained by an LLM for its owner's personal use. Expect no regular updates, no
> support, and no stability guarantees. It is public only as a record of the changes; use it at
> your own risk. Upstream Forge is the place to report general Forge bugs.

## What this fork changes

Most of the work here is about making tiling feel closer to a dedicated tiling compositor while
staying on stock GNOME Shell (currently tested on GNOME 50 and 51, Wayland).

- **Tile move animations** — window moves/resizes are tweened (`smooth`, `snappy`, or a custom
  cubic-bezier curve and duration from preferences) instead of snapping.
- **New-window placement** — choose whether a new window splits the focused window or the
  largest window, pick the monitor it opens on (pointer, focused window, or GNOME's choice),
  insert on the side of the split where the pointer is, and optionally focus new windows.
- **Clean new-window appearance** — a newly mapped window stays hidden until its tile geometry
  has been acknowledged by the Wayland client, so it no longer flashes at GNOME's placement or
  shows an oversized/stretched frame while it is being split into a tile. The shell's own open
  animation is kept.
- **Drag preview hints** — the tile-drop preview outline now animates between target rects
  using the same curve/duration as window moves, and no longer gets stuck on screen after a
  drag, a closed window, or extension disable.
- **Minimum-size aware layout** — windows are not squeezed below their minimum size when
  possible, and resize bumps are clamped by the neighbour's minimum size.
- **Float rules** — per-process / per-title regex rules to keep windows floating; preferences
  page exposure for the relevant settings.
- **GNOME 50/51 fixes** — carried forward the Wayland/multi-monitor fixes from upstream PR #589,
  pointer warp on GNOME 50+, unmaximize readback fixes, and selected upstream resize fixes
  (#544/#545/#546/#550) and the redraw-overlap avoidance (#565).
- **Preferences cleanup** — animation controls, float rules, and layout widgets.

## Installation

This fork uses the extension UUID `forge-patched@sagi-cha` and its own settings schema, so it can
coexist with an installed upstream Forge package.

```bash
# Build, install into ~/.local/share/gnome-shell/extensions/forge-patched@sagi-cha and enable
make install

# Compile schemas and build a distributable zip
make build
```

Restart the GNOME Shell session (log out/in on Wayland) after updating the extension files.
Runtime settings live under the `org.gnome.shell.extensions.forge-patched` schema.

## Known limitations

Inherited from Forge, plus the fact that this fork is not actively supported.
Dynamic workspaces and some tabbed/stacked layouts still have rough edges.

## Keybindings

| Action | Shortcut |
| --- | --- |
| Increase active window size left | `<Ctrl> + <Super> + y` |
| Decrease active window size left | `<Ctrl> + <Shift> + <Super> + o` |
| Increase active window size bottom | `<Ctrl> + <Super> + u` |
| Decrease active window size bottom | `<Ctrl> + <Shift> + <Super> + i` |
| Increase active window size top | `<Ctrl> + <Super> + i` |
| Decrease active window size top | `<Ctrl> + <Shift> + <Super> + u` |
| Increase active window size right | `<Ctrl> + <Super> + o` |
| Decrease active window size right | `<Ctrl> + <Shift> + <Super> + y` |
| Open preferences | `<Super> + period` |
| Toggle tiling mode | `<Super> + w` |
| Focus left | `<Super> + h` |
| Focus right | `<Super> + l` |
| Focus up | `<Super> + k` |
| Focus down | `<Super> + j` |
| Swap current window with last active | `<Super> + Return` |
| Swap active window left | `<Ctrl> + <Super> + h` |
| Swap active window right | `<Ctrl> + <Super> + l` |
| Swap active window up | `<Ctrl> + <Super> + k` |
| Swap active window down | `<Ctrl> + <Super> + j` |
| Move active window left | `<Shift> + <Super> + h` |
| Move active window right | `<Shift> + <Super> + l` |
| Move active window up | `<Shift> + <Super> + k` |
| Move active window down | `<Shift> + <Super> + j` |
| Split container horizontally | `<Super> + z` |
| Split container vertically | `<Super> + v` |
| Toggle split container | `<Super> + g` |
| Gap increase | `<Ctrl> + <Super> + Plus` |
| Gap decrease | `<Ctrl> + <Super> + Minus` |
| Toggle focus hint | `<Super> + x` |
| Toggle active workspace tiling | `<Shift> + <Super> + w` |
| Toggle stacked layout | `<Shift> + <Super> + s` |
| Toggle tabbed layout | `<Shift> + <Super> + t` |
| Show/hide tab decoration | `<Ctrl> + <Alt> + y` |
| Snap active window left two thirds | `<Ctrl> + <Alt> + e` |
| Snap active window right two thirds | `<Ctrl> + <Alt> + t` |
| Snap active window left third | `<Ctrl> + <Alt> + d` |
| Snap active window right third | `<Ctrl> + <Alt> + g` |
| Toggle floating for active window | `<Super> + c` |
| Toggle floating for active window class | `<Super> + <Shift> + c` |

## Configuration paths

- Window overrides: `$HOME/.config/forge-patched/config/windows.json`
- Stylesheet overrides: `$HOME/.config/forge-patched/stylesheet/forge/stylesheet.css`

## Development

Requirements: Node.js 16+, `glib-compile-schemas` (glib2), `gettext`.

```bash
npm install
npm run format      # prettier
npm test            # prettier --list-different (used by CI)
make build          # package the extension into a zip
make install        # copy into the local GNOME Shell extension directory
```

CI (`.github/workflows/ci.yml`) checks formatting, JavaScript syntax, and that the GSettings
schemas compile.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). This is a personal fork; drive-by PRs may be ignored.

## Credits and license

Based on [Forge](https://github.com/forge-ext/forge) by its contributors. This fork keeps the
upstream license: **GPL-3.0-or-later** (see [LICENSE](LICENSE)). All upstream copyright notices
remain in place.
