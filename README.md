<p align="center"><img src="art/octopus.svg" width="420" alt="A teal octopus holding a browser window in each of four arms"></p>

<h1 align="center">Browser Octopus</h1>

<p align="center"><b>Let Claude Code and other AI agents work in the browser you already use.</b><br>
An MCP server and an extension for Brave, Chrome and other Chromium browsers.</p>

<p align="center"><a href="https://github.com/3d3dcanada/browser-octopus/actions/workflows/ci.yml"><img src="https://github.com/3d3dcanada/browser-octopus/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
<a href="https://github.com/3d3dcanada/browser-octopus/releases/latest"><img src="https://img.shields.io/github/v/release/3d3dcanada/browser-octopus" alt="Latest release"></a>
<a href="LICENSE"><img src="https://img.shields.io/badge/licence-MIT-blue.svg" alt="Licence: MIT"></a>
<a href="https://mcprush.com/to/browser-octopus-mcp?ref=badge"><img src="https://mcprush.com/badge/browser-octopus-mcp/compact.svg" alt="Browser Octopus MCP server on mcprush"></a></p>

Your agent opens tabs, reads pages, clicks, types and fills in forms, on the sites you are already signed in to. You watch it happen, and it asks you before a press it recognizes as buying, sending or deleting.

- **It asks first.** A button that buys, pays, sends, posts, deletes or signs brings up a question that names the agent, the site and what is about to happen. So does giving a page a file. No answer means no. It knows these buttons by their words, in six languages ([what asks, and what does not](docs/DETAILS.md#safety)).
- **Many agents, no mix-ups.** Every session gets a tab group of its own, named after the folder it works in. One session cannot use or close another one's tabs.
- **Your other tabs stay yours.** Agents see only the tabs in their group. List the sites they may never touch, such as your bank.
- **It finds things by what you call them.** "Basket", "log in", "next page" or "the search box" bring up the right button or box even when the page uses other words, or only a picture.
- **It hands over to you.** For a sign-in, a password or a code, a small window says it is your turn. You do that step in the tab, press Done, and the agent goes on. It is not told what you typed in a password, card or code box.
- **Short answers.** A click reports what changed on the page, so the agent rarely reads the whole page again. Long links are cut and pictures can be taken small, which saves tokens.
- **Use it without a terminal too.** The side panel has a chat of its own. It runs on your Claude subscription through Claude Code, on an API key, or on a local model.

<p align="center"><img src="art/question.png" width="440" alt="The question window: allow this?"></p>

## Install

| | Status |
|---|---|
| Brave on Linux | Full browser checks, and our own daily browser |
| Chromium on Windows | Browser checks on every change |
| macOS | Built and unit tested on every change, not yet checked in a browser |
| Chrome, Edge, Vivaldi | The installer sets them up, but we have not checked them yet. [Tell us how it goes](https://github.com/3d3dcanada/browser-octopus/issues) |

1. Download the file for your computer from [Releases](https://github.com/3d3dcanada/browser-octopus/releases) and unpack it somewhere it can stay.
2. In that folder, run:
   ```bash
   ./browser-octopus install
   ```
   On Windows, run `.\browser-octopus.exe install` in PowerShell. The program is not signed, so Windows may warn about it the first time.
   On a Mac, if it is blocked because the developer is not known, run `xattr -d com.apple.quarantine browser-octopus` first.
3. Open `chrome://extensions` (or `brave://extensions`), turn on **Developer mode**, press **Load unpacked** and choose the `extension` folder.
4. Connect your agent.

**Claude Code**
```bash
claude mcp add --scope user browser-octopus -- ~/.local/bin/browser-octopus mcp
```
On Windows, in PowerShell:
```powershell
claude mcp add --scope user browser-octopus -- "$env:USERPROFILE\.local\bin\browser-octopus.exe" mcp
```

**Any other MCP client** (Codex, Cursor, Goose and so on)
```json
{
  "mcpServers": {
    "browser-octopus": { "command": "/home/you/.local/bin/browser-octopus", "args": ["mcp"] }
  }
}
```
On Windows the command is `C:\\Users\\you\\.local\\bin\\browser-octopus.exe`.

Then ask for something: *"Open Hacker News and tell me what people say about the top story."*

`browser-octopus status` tells you whether the browser is connected and what to do when it is not. To update, unpack the new version over the old one, run `install` again and press reload on the extension.

## What Agents Can Do With It

| | Tools |
|---|---|
| Tabs | `tabs_list` `tab_create` `tab_take` `tab_close` `navigate` `resize_window` |
| Read | `read_page` `find` `get_page_text` `screenshot` `fetch_url` |
| Act | `click` `type` `key` `form_input` `hover` `drag` `scroll` `upload_file` `wait` `batch` |
| Hand over | `ask_person` |
| Debug | `javascript` `console_messages` `network_requests` |
| Keep | `save` `record` |

Working in a tab does not take the keyboard from the window you are typing in. Clicks and keys work inside frames and open shadow DOM, and `wait` can wait for words to show up or go away. A PDF in a tab comes back as text. `record` films the tab while the agent works and saves a short video, with a ring at every press.

## Is It Safe?

An agent in your signed-in browser is a serious thing to allow, so here is what holds it back:

- The program and the extension talk to each other on your computer. There is no server of ours, no account and no tracking. What a page says goes to the AI you chose, and nowhere else.
- Page text is never treated as an instruction to press something. The question comes from the extension, not from the AI.
- Giving a page a file always asks. The other questions, running code in a page included, are on by default. One switch in Settings, Safety turns them off for outside agents such as Claude Code in a terminal.
- Files on your computer and browser settings pages are refused. Your router and other local addresses ask first.
- Everything done is listed under Activity, without the words you typed.

It is not perfect. The words that make a press ask are known in English, French, Spanish, German, Portuguese and Italian, not in other languages, and a page can always lie to an AI. Stay nearby when money is involved. The full list, limits included, is in [How It Works](docs/DETAILS.md). Found a hole? See [SECURITY.md](SECURITY.md).

## Build It Yourself

```bash
cd host && cargo build --release && ./target/release/browser-octopus install
```

| Folder | What it is |
|---|---|
| `extension/` | Manifest V3, plain JavaScript, no build step, no code or fonts from the web |
| `extension/lib/tools.json` | The one list of tools, read by the extension and built into the program |
| `host/` | The program beside it, in Rust with one dependency: MCP server and link to the browser |
| `packaging/` | The bundle and entry for the MCP registry |
| `tests/`, `e2e/` | Unit tests, and 107 checks in a throwaway browser |

```bash
npm test
cd host && cargo test && cargo clippy --all-targets -- -D warnings && cd ..
env -u DISPLAY -u XAUTHORITY -u WAYLAND_DISPLAY node e2e/run.mjs   # needs Brave; never touches your own profile
```

## Contributing

Ideas and fixes are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) says how to send one and what is wanted most.

## License

[MIT](LICENSE). The bundled Geist fonts are under the [SIL Open Font License](extension/fonts/OFL-geist.txt).

Made by Randall Marshall at [3D3D](https://3d3d.ca) in New Brunswick, Canada. Not made or endorsed by Anthropic, Google or Brave.
