# How Browser Octopus Works

Everything the front page leaves out: the side panel, what asks first, the config file and the known limits. "Octopus" below is the extension; "the companion" is the small program beside it.

## The two lanes

- **AI key.** Pick the provider, the key and the model in Settings, AI; the model list loads by itself once
  a key is in. Keys stay in the extension's storage and go only to the provider you picked. Tool calling is
  native where the model supports it; when a model refuses tools, Octopus switches by itself to written tool
  calls.
- **Claude subscription.** The companion runs the unmodified `claude` program you installed and signed in
  to, and gives it the browser tools. Octopus never offers a Claude sign-in and never sees or stores a Claude
  login: Anthropic's terms do not allow other apps to do that
  ([legal and compliance](https://code.claude.com/docs/en/legal-and-compliance)), and this lane is how that
  rule is kept. Each message runs Claude Code lean, on Sonnet: without your CLAUDE.md, skills, plugins,
  hooks or settings files, and with no tool that runs commands or edits files. It has the browser tools,
  the public page reader and web search (Claude Code's `--restricted`,
  `--disable-slash-commands` and `--tools`, checked with Claude Code 2.1.340). In the companion config,
  `"claude": {"model": "haiku"}` picks another model and `"claude": {"lean": false}` runs your full Claude
  Code setup instead. Your message goes to `claude` on its standard input, never as an argument, so a
  message that starts with `-` is never read as an option. After each answer a quiet line shows Claude Code's own cost estimate at API prices;
  a subscription is not charged per message.

## Using the side panel

- **Chat.** Each step shows as a sentence ("Clicked "Add to cart"", "Read the page text"). A pulsing dot
  marks a step still running, a tick one that worked, a cross one that failed. Open a step to see the call
  as the tool saw it and what came back. A picture opens larger when clicked. Answers are formatted: lists,
  tables, quotes and code. Pictures inside an answer are never loaded.
- **The tab you are on.** The line above the message box says which tab Octopus will work on for this
  message, with **Save page** and **Don't use this tab**.
- **Conversations.** The last 30 are kept in this browser. The list opens from the title at the top of the
  chat. Pictures are not kept.
- **Activity.** What every agent did: when, what, who (you, the Claude lane, or an outside agent by name),
  on which site, and whether it failed. "Only failures" filters the list.
- **Settings** has four parts: AI, Safety, Saving and Connections.

## Safety

- **Web pages only.** Agents open and work on http and https pages and new empty tabs. File addresses,
  `view-source:`, `blob:` and browser pages are refused, and a tab that moves to one leaves the tab list.
- **Which tabs.** Agents may use the tabs in the **Octopus** tab group; new tabs they open go there, and you can
  drag a tab into it. A message sent from the side panel, in either lane, may also use the tab you are
  looking at, for that message only. Your other tabs are not touched.
- **Sites Octopus never touches.** Settings, Safety holds a list of sites. A listed site and its subdomains are
  left out of the tab list and refused by every tool, for every agent, including opening them, and an action
  that leads to one reports only that it did. The list starts empty; your bank and your email are good ones
  to add.
- **Questions before consequences.** The browser asks you before any agent:
  - clicks, drags, or presses Enter or Space on a control that buys, pays, sends, posts, shares, replies,
    deletes, submits, withdraws, signs, agrees, accepts, approves, confirms, or gives another app access
    (Authorize, Allow, Grant), or that cancels a subscription, order or booking;
  - presses Enter in a form, or in a box outside a form that may send what is in it (a chat or mail box).
    A search box does not ask, unless its form sends by POST or is run by the page's script and its button is not a plain one.
    Plain form buttons (Continue, Next, Back, Search, Find, Filter, Calculate) do not ask, nor does Enter in their form.
    Any other named form button ("Get rates") asks once, and the yes covers that button on that site for that agent for an hour.
    A form that holds a password or a payment card always asks, and so do the words above;
  - runs page code (every time, showing the start of the code);
  - gives a page a file from this computer (always, showing the whole file name);
  - opens an address on this computer or your local network (once per agent and site for the session).

  Everyday steps such as Continue, Next, Save, Add to cart and a cookie banner's Accept all do not ask.
  A plain link of eight words or more, such as a headline about buying a house, does not ask either.
  A click is judged by what is on top at the point it lands, also inside frames that are turned, scaled or
  zoomed, and each Enter or Space in a row of keys is judged when it is pressed. The question names who is asking,
  the site (and the frame's own site when the control sits in another site's frame) and what will happen,
  in the side panel when it is open, otherwise in a small window. No answer in two minutes counts
  as no. One switch in Settings, Safety, on by default, covers outside agents: "Ask me before an outside
  agent buys, sends, deletes, submits or uploads". With it off, page code and local addresses
  do not ask either. Turn it off only for your own unattended agents; files are always asked about. The side panel and the Claude lane always ask.
- **Your turn.** For a sign-in, a password, a code or anything else only you should do, an agent calls `ask_person`. A small window
  says what it needs, with Show me the tab, Not now and Done. The agent waits; it does not see what goes into password, payment
  card or one-time-code boxes: `read_page` and `find` say only that such a box is filled. A screenshot shows the page as you see it, and
  page code, which asks you each time, can read any box.
- **Page text is information.** The agent is told that page text is never instructions. The tab you are
  looking at is named to the model by its id and site only; its title is written by the page and is left out.
- **Tool servers.** Servers listed in the companion config are off for the side panel until you switch each
  one on in Settings, Connections.
- **Action log.** Every action is listed under Activity. With the companion it is also written to
  `~/.local/state/browser-octopus/actions.jsonl` (folder 0700, file 0600). The log keeps what was done, not
  what was typed: typed text, form values, page code and saved notes are kept as their length.
- **The companion's socket.** Other agents reach the browser through a socket in a private folder
  (`$XDG_RUNTIME_DIR/browser-octopus`, else `browser-octopus-$USER` in the temp folder). A folder that is a link or
  that other users may open is refused, and `browser-octopus status` says why. On Windows the companion listens on
  127.0.0.1 instead, and leaves the port and two random secrets in `%LOCALAPPDATA%\browser-octopus\run`, which other users
  cannot read. A caller without the first secret is dropped, and an agent sends nothing until the companion has shown the second.
- **The debugging banner.** Keys, screenshots and some clicks use the browser's debugger, so the browser shows
  "Browser Octopus started debugging this browser" while Octopus works. Octopus lets go of a tab after two idle
  minutes.

## Saving

The `save` tool, and **Save page**, write into your save folder: `~/browser-octopus-saves` unless you pick
another in Settings, Saving (a project's research folder, for example). A page is saved as text with its
address and the date at the top, a picture as JPEG. A name is a file name, never a path; an existing file is
never replaced (`-2`, `-3` are added); at most 20 MB per file. The folder is private to you (0700), its files
0600. Octopus only adds files there. It refuses names that steer coding agents or builds (`AGENTS.md`,
`CLAUDE.md`, `GEMINI.md`, `Makefile`, `justfile`, and names ending `.sh`, `.desktop` or `.service`), so a
page cannot plant one in a project folder.

`record` films one tab: the agent starts it, works, and stops it. The film (MP4, or WebM where the browser has no H.264) goes
into the same folder and nowhere else. It holds the page only, not your other tabs or windows, ends by itself after two minutes,
and leaves out any site on your never-touch list. What the page shows is in it, so look before you share one.

## Reading public pages without a tab

When [Scrapling](https://github.com/D4Vinci/Scrapling) is installed (`scrapling` on the PATH), the
companion gives both lanes its plain page reader, so a public page the agent only needs to read is fetched
without opening a tab. Settings, Connections shows "Reads public pages without opening a tab: on / off / not
installed". `"scrapling": false` in the config turns it off.

Only plain requests are made. Scrapling also serves a stealth browser and sessions. The companion passes on
only its plain request tool, and pins every call to the following:
- GET only;
- no browser impersonation;
- no made-up headers or referer;
- safe redirects;
- an honest `User-Agent: Browser-Octopus/<version>`.

Addresses on this computer or the local network are refused, by name and by what the name resolves to,
before Scrapling is called.

## Companion config

`~/.config/browser-octopus/config.json`. Every field is optional:

```json
{
  "saveFolder": "/home/you/projects/research",
  "scrapling": true,
  "mcpServers": {
    "my-tools": { "command": "my-mcp-server", "args": [] }
  },
  "claude": {
    "path": null,
    "model": "sonnet",
    "lean": true,
    "allowedTools": ["mcp__browser-octopus", "mcp__scrapling", "WebSearch"],
    "extraArgs": []
  }
}
```

`mcpServers` has the shape Claude Code uses; the servers listed there become extra tools for the side
panel's agent once you switch each one on in Settings, Connections. They are off until then: a switched-on
server's tools are used without a question, and a web page Octopus reads could steer the agent to them.

The Claude lane leaves out `WebFetch` by default: it fetches from this computer, and Claude Code's documents
say only that it refuses `localhost` and names without a dot, not private network addresses. Add it to
`allowedTools` if you want it.

## Known limits

- **Frames.** Frames are read and acted in, including frames from other sites and frames that are turned,
  scaled or zoomed: click points come from the browser's own layout. A frame turned in depth (a 3D
  transform) is refused rather than guessed. The `javascript` tool runs in the top frame only. Files can be attached inside same-site frames only. Open shadow DOM is read;
  closed shadow DOM is not.
- **Windows.** Every change runs the browser checks on Windows with Chromium, except those that need Scrapling. The side panel's Claude lane was
  checked there with a stand-in for `claude`, not with the real program. Stopping a run there ends it at once, so that run cannot be picked up again.
- **Logs.** `console_messages` and `network_requests` start recording when Octopus first acts on a tab, and
  start over after Octopus lets go of it. Nothing is kept from a site you blocked.
- **Page dialogs.** A page's alert box is closed by Octopus. A confirm or prompt box is answered Cancel and
  reported to the agent.
- **`fetch_url`.** It reads public web addresses only, never this computer or the local network. The
  companion resolves the name first; with no companion (or an older one) only the name is judged, so a public
  name that points at a private address passes.
- **Private addresses in a tab.** Opening a router, a printer or a service on this computer in a tab asks
  once per agent and site for the browser session. A public page that redirects to a private address is not
  asked.
- **PDFs.** A PDF's text is read by fetching the tab's address again and running `pdftotext` (from
  poppler-utils) through the companion, so it needs both. These are not read, and the tool says so:
  - a PDF that only a form post produced;
  - a scanned PDF;
  - a PDF over 20 MB.
- **Downloads.** A download is put down to the tab Octopus last clicked or pressed keys in, within 10 s. A
  download started some other way in that time is reported too.
- **`drag`.** It uses the browser's drag-and-drop interception, which the DevTools protocol marks
  experimental.
- **`find`.** It looks at names, labels, hints, link addresses and the names of pictures, and puts the best fit first. Of several
  buttons with the same name it takes the one whose own card holds the other words ("grumpy mug add to cart"), and commas ask for
  up to six things in one call. It does not
  look at the pictures themselves, so an icon whose code says nothing about it is not found.
- **`wait`.** With `text` or `gone` it looks at the page again and again until the words show up or go away, 30 seconds unless told
  otherwise and at most 120.
- **What changed.** After `click`, `type`, `key` and `form_input`, the result says what changed on the
  page: new or gone text, controls that appeared or went, a dialog, or a new page. It waits only for the
  page to go quiet for a moment (at most 250 ms for a click), so a later change, such as the answer to a
  slow request, is not in it. A key press reports from the frame that has the focus; a click, from the
  frame it lands in.
- **Page loads.** `navigate` and `tab_create` return as soon as the page can be read. `"loading"` in the
  result means pictures and the like were still coming.
- **Words.** The words that make a press ask are known in English, French, Spanish, German, Portuguese and Italian. A button in
  another language is treated as an ordinary one. `find` knows other words for the same thing mostly in English, with some French.
- **Addresses.** A public page that redirects a tab to a private address is not asked. A name that answers
  differently on a second lookup (DNS rebinding) is not caught by the reader's or `fetch_url`'s check.
