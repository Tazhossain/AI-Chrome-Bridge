# AI Chrome Bridge

![Version](https://img.shields.io/badge/version-1.0-blue)
![Python](https://img.shields.io/badge/python-3.8%2B-blue)
![Chrome](https://img.shields.io/badge/chrome-MV3-green)
[![License: MIT](https://img.shields.io/badge/license-MIT-yellow)](LICENSE)

Developed by **Taz**.

Lets a local AI agent see, drive and debug your real Chrome: read pages, click, type, run JavaScript, take
screenshots, manage tabs and windows, and inspect console, network, storage and performance. Your passwords and
secrets stay hidden from the AI, and you decide how much it may do.

Works with Claude Code, Claude Desktop, Codex, ChatGPT desktop, Gemini CLI, Antigravity, OpenCode, Cursor, Windsurf
and any other MCP client. Python standard library only: nothing to `pip install`.

```
AI app ──MCP──> aib_mcp.py ──HTTP──> start.py (127.0.0.1:9333) <──WebSocket── Chrome extension ──> your tabs
```

<p align="center"><img src="docs/popup.png" width="320" alt="Extension popup: connection status, AI access, activity log and privacy settings"></p>

## Requirements
- Google Chrome (or another Chromium browser); Chrome 135+ for the User Scripts API
- Python 3.8 or newer
- Windows, macOS or Linux

## Setup
```
git clone https://github.com/Tazhossain/AI-Chrome-Bridge.git
cd AI-Chrome-Bridge
```
1. Chrome → `chrome://extensions` → Developer mode → **Load unpacked** → `extension/`
   (already loaded? press **Reload** on its card). The toolbar badge shows **ON** when connected.
2. On the extension's **Details** page turn on **Allow User Scripts** (lets `exec` run on every site without the debugger bar).
3. Double-click **install.bat** (or run `python install.py` on macOS and Linux) to add the tools to your AI apps, then
   restart them. For scripts and the CLI only, run **start.bat** (`python start.py`).

### Updating
After `git pull` or replacing the files: press **Reload** on AI Chrome Bridge in `chrome://extensions` once (the AI can also do this
itself with `browser_restart target=extension`). A bridge server of another version is restarted automatically by the
MCP server. Run `install.bat` again to refresh the AI skill text, then restart your AI apps.

## One-click setup for AI apps
Double-click **install.bat** (or `python install.py`). It finds Claude Code, Claude Desktop, Codex CLI / ChatGPT desktop,
Antigravity, Gemini CLI, OpenCode, Cursor and Windsurf, and adds the `chrome-bridge` tools to each one
(plus a skill for Claude Code and Codex). Apps that already have it are skipped; outdated entries are updated.
Double-click **uninstall.bat** to remove it from every app again.
`python install.py --list` shows what was found, `--force` rewrites everything.

### Self-healing
Every MCP tool call first makes sure everything is running:
- **Bridge server not running** → it is started in the background (and restarted if it dies mid-call).
- **Bridge server of another version than the MCP files** → it is restarted with this version.
- **Chrome not running** → Chrome is launched (set `AIB_AUTO_LAUNCH=0` to turn this off; `AIB_CHROME` = path to chrome.exe).
- **Extension not connected / outdated** → the error says exactly what to do. `browser_status` gives a full diagnosis.

## MCP tools
| Area | Tools |
|---|---|
| Health | `browser_status` (server / Chrome process / extension / versions + fixes, `log=N` server log), `browser_launch`, `browser_restart` (server / extension) |
| Tabs & windows | `browser_tabs` (`query` filter), `browser_open` (`reuse`, `new_window`, `incognito`), `browser_navigate`, `browser_history`, `browser_tab` (activate, close [many: `tab_ids`, `match`, `others`], duplicate, pin, mute, zoom, move, discard, group, ungroup, groups), `browser_window` (list, new, close, focus, resize, maximize, minimize, fullscreen), `browser_downloads` (list, wait, download) |
| Reading | `browser_snapshot` (`within` a region, `diff` for only what changed), `browser_find` (elements by text/selector/role, searches iframes too), `browser_text` (`html=true`), `browser_screenshot` (element crop, scaled to 1280 px wide by default, `path`), `browser_pdf` |
| Acting | `browser_click`, `browser_hover`, `browser_type`, `browser_press`, `browser_select`, `browser_scroll`, `browser_drag`, `browser_upload`, `browser_dialog`, `browser_unlock`, `browser_wait` (`network_idle`, `js`, `title_includes`...), `browser_exec`, `browser_batch` |
| Debugging | `browser_console`, `browser_network` (status, timing, size, failures, `capture` bodies), `browser_network_body`, `browser_inspect` (why a click fails), `browser_page_info` (frames, LCP/CLS/TTFB, memory, DOM size), `browser_storage` (local / session / cookies), `browser_emulate` (iPhone, Pixel, iPad, laptop or any size), `browser_cdp` (raw DevTools + event recording) |
| Record & replay | `browser_record` (start, then you use Chrome; stop returns the steps as a `browser_batch` to replay) |

Every action tool takes `snapshot: true` to return what changed on the page in the same call. Elements inside iframes
are found automatically; `frame_id` (from `browser_page_info`) picks a frame explicitly.

## CLI
| Command | What it does |
|---|---|
| `python aib.py status` | Diagnosis: server, Chrome process, extension, versions |
| `python aib.py launch https://example.com` | Start Chrome or open a window |
| `python aib.py snapshot` (`--diff`) | Title, URL, headings, clickable elements as `[ref]` lines, page text |
| `python aib.py find "Sign in"` | Just the matching elements |
| `python aib.py click --ref 12` | Or `--find "Sign in"`, or `--selector "#login"` |
| `python aib.py type "hello" --ref 7 --enter` | Type into a field |
| `python aib.py press Escape` | Real keyboard events; combos like `Control+a` |
| `python aib.py exec "document.title"` | Bare expressions are returned; `await` works; `exec -` reads stdin |
| `python aib.py screenshot -o shot.png` | `--ref 12` for one element, `--max-width 1000` to shrink |
| `python aib.py pdf -o page.pdf` | Save the page as PDF |
| `python aib.py wait --network-idle` | Wait for the page to settle |
| `python aib.py tabs -q github`, `open URL --reuse`, `close --match ads`, `pin`, `mute`, `zoom 1.25` | Tabs |
| `python aib.py group --title Work`, `ungroup`, `groups` | Tab groups |
| `python aib.py windows`, `window resize --width 1280 --height 800` | Windows |
| `python aib.py console`, `network --errors`, `network --capture on`, `network-body 12` | Debugging |
| `python aib.py info`, `inspect --ref 12`, `emulate iphone`, `emulate --reset` | Page details and device emulation |
| `python aib.py cookies`, `storage --session`, `dialog --accept`, `upload --ref 4 file.pdf`, `unlock` | Page state and input |
| `python aib.py record start`, `record stop` | Record what you do as replayable steps |
| `python aib.py downloads`, `downloads wait` | Downloads |
| `python aib.py log`, `restart-server`, `reload-extension` | Maintenance |
| `python aib.py help` | Every action and parameter |

Global options: `--tab TEXT` (match URL/title) or `--tab-id N`, `--profile NAME`, `--timeout SECONDS`, `--json`.
Default target is the active tab of the last focused Chrome window.

Every response is JSON: `{"ok": true, "result": ..., "tab": {...}, "ms": 42}` or
`{"ok": false, "error": "...", "hint": "what to do next"}`.

Python: `from aib import Bridge; b = Bridge(tab="github"); b.snapshot(); b.click(find="Issues")`.
Raw HTTP: `POST http://127.0.0.1:9333/cmd` with `{"action": "...", ...}`; `batch` runs several steps in one call.
`GET /status`, `GET /help`, `GET /log?n=100`, `POST /shutdown`. Every request needs the header `X-AIB-Token` with the
contents of `~/.aib/token` (the server creates it on first start); without it `/status` only says whether the server
is up.

## Notes
- `trusted=true` on click/type/hover, `drag`, `upload`, `dialog accept`, and `press` (unless `trusted=false`) use the
  Chrome debugger for real input. Chrome then shows a "started debugging this browser" bar; it detaches after 30 s idle.
- `exec` runs through Chrome's User Scripts API, so strict sites (YouTube, GitHub, Gmail) work without errors.
  If User Scripts is off, it falls back to the debugger.
- If commands time out with "page did not respond", a JavaScript alert is probably open: `browser_dialog accept=true`.
- The network log is recorded in memory per tab (last 800 requests) and can be turned off in the popup.
- `browser_unlock` lasts until the page reloads; `aggressive=true` also blocks mousedown/mouseup handlers and can break
  the page's own buttons.
- Chrome does not let extensions touch `chrome://` pages, the Web Store, or other extensions.
- Several Chrome profiles can use the extension at the same time. Commands go to the profile whose window you
  used last; add `--profile NAME` (or `profile` in JSON) to pick one. Name each profile in the popup.
  `tabs` and `windows` list every profile.
- Popup options: AI access, password protection, private sites, on-page activity indicator, console capture from page
  load, network recording, server port.
- Screenshots and PDFs the AI saves go to `Downloads/AI Chrome Bridge` (`AIB_SAVE_DIR` changes it); files are never
  overwritten.

## Privacy
With **Hide passwords and secrets from the AI** on (the default, in the popup's settings), the extension cleans every
result before it leaves Chrome:
- Password, one-time-code and card fields read as `••••`, even after a "show password" toggle. Anything you or the AI
  typed into such a field is replaced with `[hidden password]` wherever it shows up later, including `exec` results.
- Cookie values are hidden, both in `browser_storage` and when read through `document.cookie` or raw DevTools calls.
- Values under secret-looking names (password, token, api key, authorization, session id, cvv and so on) are hidden in
  storage, headers, JSON and network bodies, as are secret URL parameters (`?token=`, `?code=`...) and card numbers.
- Recording never stores what you type into password or other secret fields.

**Private sites**: list domains (your bank, your email) in the popup and the AI cannot open, read, screenshot or
control them, even through cookies, downloads, iframes or DevTools calls, and recordings skip them. Their tabs show
only as "Private site" in tab lists.

**AI access** in the popup: **Full**, **Ask first** (running JavaScript, closing tabs or windows, changing cookies or
storage, uploading files, downloading and raw DevTools commands wait for your Allow or Deny in a notification or the
popup) or
**Read only** (the AI can look but not click, type, run JavaScript or change anything).

The protection is a strong filter, not a sandbox: code the AI runs with `exec` could still encode a secret to slip past
it. Use Ask first or Read only, and private sites, for anything that really matters.

## Security
- The server listens on 127.0.0.1 only, sends no CORS headers, refuses any request from a web page
  (Origin / Sec-Fetch-Site) and checks the Host header.
- Every command needs the secret token in `~/.aib/token` (readable only by your user), so other web pages, browser
  extensions or local tools that do not have it cannot drive Chrome.
- The server is pinned to this extension's id (by `install.bat`, or to the first extension that connects), so no other
  extension can connect in its place. Run `install.bat` again if you load the extension from another folder. `--extension-id` adds an id by hand; `--no-auth` turns the token check
  off (not recommended).
- Programs running as your own Windows user can read the token file, as they can read the rest of your files; the
  bridge cannot protect against malware already on your account.

## Tests
```
python tests/test_bridge.py
node tests/test_extension.js
python tests/live_test.py
```
The first two need no browser. `live_test.py` drives your real Chrome on a local test
page and needs the extension connected.

## License
[MIT](LICENSE) © Taz
