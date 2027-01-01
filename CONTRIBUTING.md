# Contributing

Bug reports, fixes and ideas are welcome. You do not need to ask before a small fix. Open an issue first for a new tool or a change to what asks the person, so we can agree on it.

## Wanted Most

- The asking words in more languages: `extension/lib/words.js`. Add each word to both lists in `tests/pure.test.mjs`: what must ask, and what must stay quiet.
- Reports from Chrome, Edge, Vivaldi and macOS. Say your system, your browser and its version, and what worked and what did not.

## Make A Change

1. Fork, and branch from `main`. One pull request makes one change.
2. Build and load it: see [Build It Yourself](README.md#build-it-yourself). The code rules are in [AGENTS.md](AGENTS.md), for people too.
3. Run the checks that fit your change:
   ```bash
   npm test
   cd host && cargo fmt --check && cargo clippy --all-targets --locked -- -D warnings && cargo test --locked && cd ..
   env -u DISPLAY -u XAUTHORITY -u WAYLAND_DISPLAY node e2e/run.mjs   # Linux with Brave; uses a throwaway profile
   ```
   No Brave? Say so in the pull request. GitHub runs the browser checks in Chromium on Windows.
4. A fix comes with a check that failed before it.
5. Leave the version numbers alone. We raise them when we release.

GitHub runs the checks on Linux, macOS and Windows. On your first pull request they wait until we approve the run.

Code written with an AI tool is fine. You answer for it, so read it and run it first.

Your work goes in under the [MIT licence](LICENSE). Report a security hole in private: [SECURITY.md](SECURITY.md).
