# Contributing

## Read this first

This is a **personal fork** of Forge, maintained by an LLM for its owner's personal use. There is
no support commitment, no release schedule, and issues or pull requests may be ignored or closed
without discussion. If you want a generally supported Forge, use
[upstream](https://github.com/forge-ext/forge).

If you still want to contribute:

- **Small, focused changes are welcome.** Prefer a bug fix with a clear reproducer over a
  large refactor or feature.
- **Open an issue first** for anything non-trivial (more than a few lines), and describe the
  exact problem, GNOME version (50/51), session type (Wayland/X11), and reproducer.
- **Do not include unrelated changes** (formatting-only commits, renames, dependency bumps)
  in a fix PR.
- **Licensing:** by contributing you agree your changes are licensed under the repository's
  license (GPL-3.0-or-later). There is no CLA.
- **AI-assisted contributions are allowed** but must be disclosed in the PR body and must be
  verified by you: tested in a real GNOME Shell session (nested shell or VM is fine) and
  reviewed line by line. Untested or obviously machine-generated PRs will be closed.
- **Tests:** there is no automated test suite for the extension logic. `npm test` only checks
  formatting, and `node --check` covers syntax. For behaviour changes, describe what you tested
  (extension enabled, windows tiled/dragged/resized, GNOME version).
- **Formatting:** run `npm install` once, then `npm run format` (prettier). CI rejects
  unformatted files.
- **Commit messages:** one sentence on what the change fixes and why; mention the upstream
  issue/PR when porting a fix.

## Running checks locally

```bash
npm test                                   # prettier
for f in $(git ls-files '*.js'); do node --check "$f"; done
glib-compile-schemas schemas --strict
```

For manual checks, `make install` and restart the GNOME Shell session (on Wayland this means
logging out and back in).
