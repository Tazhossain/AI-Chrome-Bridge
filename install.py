import argparse
import json
import os
import re
import shutil
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
NAME = "chrome-bridge"
PY = sys.executable
MCP = os.path.join(HERE, "aib_mcp.py")
HOME = os.path.expanduser("~")
APPDATA = os.environ.get("APPDATA", os.path.join(HOME, "AppData", "Roaming"))
LOCALAPPDATA = os.environ.get("LOCALAPPDATA", os.path.join(HOME, "AppData", "Local"))

SKILL = """---
name: chrome-bridge
description: Control the user's real Chrome browser (open sites, read pages, click, type, run JavaScript, screenshots, debug network/console) through the chrome-bridge MCP tools. Use whenever a task needs the user's browser, logged-in websites, or checking or debugging a web page.
---

# Chrome Bridge

Drives the user's own Chrome (their tabs, logins and cookies) via the `chrome-bridge` MCP server.
The bridge server starts by itself, and Chrome is launched if it is not running.

## Workflow
1. `browser_snapshot` to see the page: elements appear as `[ref] role "name"`. `browser_find` is a cheap way to get refs for specific text/roles.
2. Act by ref: `browser_click {ref}`, `browser_type {ref, text, enter}`, `browser_select`, `browser_press {key}`, `browser_drag`, `browser_upload`.
3. Add `snapshot: true` to an action to get the updated page in the same call. Refs stay stable for the same element.
4. `browser_wait` for slow content (`network_idle`, `text`, `selector`, `js`), `browser_screenshot` to look (one element: pass its ref).

## Tabs and windows
- `browser_tabs {query}` lists tabs; `browser_open {url, reuse}` avoids duplicates; `browser_tab {do: close|duplicate|pin|mute|zoom|move...}`; `browser_window {do: list|new|resize|maximize...}`.
- No tab given = the focused tab. Use `tab` (URL/title text) or `tab_id` to aim elsewhere.

## Debugging
- `browser_status` first when anything fails: it says whether the server, Chrome and the extension are running and how to fix it.
- `browser_console` (errors, exceptions), `browser_network {errors_only}` (failed/4xx/5xx requests), `browser_page_info` (load state, timing, frames, memory).
- `browser_inspect {ref}` explains why a click does nothing (covered by an overlay, invisible, pointer-events, disabled).
- "Page did not respond" usually means an alert/confirm is open: `browser_dialog {accept}`.
- `browser_storage` reads localStorage/sessionStorage/cookies; `browser_cdp` gives raw DevTools Protocol access.
- `browser_unlock` re-enables copy, text selection and right-click on pages that block them.

## More tools
- `browser_snapshot {diff: true}` (and `snapshot: true` on actions) returns only what changed: cheaper than a full snapshot.
- `browser_network {capture: true}` then `browser_network_body {seq}` for request/response bodies.
- `browser_record {do: start}` lets the user demonstrate a task; `stop` returns `browser_batch` steps to replay.
- `browser_downloads`, `browser_pdf`, `browser_emulate {device: "iphone"}`, `browser_tab {do: group}`.

## Privacy and permissions
- Passwords, one-time codes, card numbers, tokens and cookie values are hidden from you on purpose. Never try to reveal them (for example with browser_exec); if a task needs a password, ask the user to type it.
- Private sites refuse every command. Do not work around that; ask the user to do that part.
- The user can set AI access to Ask first (risky actions wait for their approval) or Read only. If an action is blocked or denied, stop and ask the user instead of retrying.

## Tips
- If a click does nothing, retry with `trusted: true` (real mouse input) or close the covering overlay named in the warning.
- `browser_exec` returns bare expressions (`document.title`), supports `await`, and sees page globals.
- Inside iframes pass `frame_id` (from `browser_page_info`).
- Use `browser_batch` to chain several steps in one call.
- Never submit payments, send messages or delete data without the user's confirmation.

Developed by Taz.
"""


def read_json(path, default):
    if not os.path.exists(path):
        return default
    with open(path, encoding="utf-8") as f:
        text = f.read()
    if not text.strip():
        return default
    try:
        return json.loads(text)
    except ValueError:
        stripped = re.sub(r'("(?:\\.|[^"\\])*")|//[^\n]*|/\*.*?\*/', lambda m: m.group(1) or "", text, flags=re.S)
        stripped = re.sub(r",(\s*[}\]])", r"\1", stripped)
        return json.loads(stripped)


def write_json(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8", newline="\n") as f:
        json.dump(data, f, indent=2, ensure_ascii=False)
        f.write("\n")
    os.replace(tmp, path)


def skill_current(path):
    try:
        with open(path, encoding="utf-8") as f:
            return f.read() == SKILL
    except OSError:
        return False


def write_text(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8", newline="\n") as f:
        f.write(text)


SKIPPED = "already added - skipped"


def json_servers(path, key="mcpServers", entry=None):
    want = entry or {"command": PY, "args": [MCP]}

    def apply(remove, force):
        data = read_json(path, {})
        servers = data.setdefault(key, {})
        current = servers.get(NAME)
        if remove:
            if current is None:
                return "not installed"
            servers.pop(NAME)
            write_json(path, data)
            return "removed"
        if current is not None and not force and all(current.get(k) == v for k, v in want.items()):
            return SKIPPED
        servers[NAME] = want
        write_json(path, data)
        return ("updated " if current is not None else "added ") + path
    return apply


def claude_code(remove, force):
    exe = shutil.which("claude")
    if not exe:
        raise RuntimeError("claude CLI not found on PATH")
    skill = os.path.join(HOME, ".claude", "skills", NAME, "SKILL.md")
    existing = subprocess.run([exe, "mcp", "get", NAME], capture_output=True, text=True)
    present = existing.returncode == 0
    if remove:
        if os.path.exists(skill):
            shutil.rmtree(os.path.dirname(skill))
        if not present:
            return "not installed"
        subprocess.run([exe, "mcp", "remove", NAME, "--scope", "user"], capture_output=True, text=True)
        return "removed"
    if present and not force and MCP in existing.stdout and skill_current(skill):
        return SKIPPED
    if present:
        subprocess.run([exe, "mcp", "remove", NAME, "--scope", "user"], capture_output=True, text=True)
    r = subprocess.run([exe, "mcp", "add", "--scope", "user", NAME, "--", PY, MCP], capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError((r.stderr or r.stdout).strip())
    write_text(skill, SKILL)
    return ("updated" if present else "added") + " MCP server (user scope) + skill"


def codex(remove, force):
    path = os.path.join(HOME, ".codex", "config.toml")
    text = open(path, encoding="utf-8").read() if os.path.exists(path) else ""
    pattern = re.compile(rf"(?ms)^\[mcp_servers\.{re.escape(NAME)}(\.[^\]]+)?\]\n.*?(?=^\[|\Z)")
    block = f"[mcp_servers.{NAME}]\ncommand = '{PY}'\nargs = ['{MCP}']\nstartup_timeout_sec = 30\n"
    found = pattern.search(text)
    skill = os.path.join(HOME, ".codex", "skills", NAME, "SKILL.md")
    if remove:
        if os.path.exists(skill):
            shutil.rmtree(os.path.dirname(skill))
        if not found:
            return "not installed"
        write_text(path, pattern.sub("", text).rstrip("\n") + "\n")
        return "removed"
    if found and not force and found.group(0).strip() == block.strip() and skill_current(skill):
        return SKIPPED
    text = pattern.sub("", text).rstrip("\n")
    write_text(path, (text + "\n\n" + block).lstrip("\n"))
    write_text(skill, SKILL)
    return ("updated " if found else "added ") + path + " (+ skill)"


def claude_desktop_paths():
    paths = [os.path.join(APPDATA, "Claude", "claude_desktop_config.json")]
    pkgs = os.path.join(LOCALAPPDATA, "Packages")
    if os.path.isdir(pkgs):
        for d in os.listdir(pkgs):
            if d.lower().startswith("claude_"):
                paths.append(os.path.join(pkgs, d, "LocalCache", "Roaming", "Claude", "claude_desktop_config.json"))
    if sys.platform == "darwin":
        paths.append(os.path.join(HOME, "Library", "Application Support", "Claude", "claude_desktop_config.json"))
    return [p for p in paths if os.path.isdir(os.path.dirname(p))]


def opencode_path():
    base = os.path.join(HOME, ".config", "opencode")
    for f in ("opencode.jsonc", "opencode.json"):
        if os.path.exists(os.path.join(base, f)):
            return os.path.join(base, f)
    return os.path.join(base, "opencode.json")


def targets():
    t = []
    if shutil.which("claude") or os.path.exists(os.path.join(HOME, ".claude.json")):
        t.append(("Claude Code", claude_code))
    for p in claude_desktop_paths():
        t.append(("Claude Desktop", json_servers(p)))
    if os.path.isdir(os.path.join(HOME, ".codex")) or shutil.which("codex"):
        t.append(("Codex CLI / ChatGPT desktop", codex))
    if os.path.isdir(os.path.join(HOME, ".gemini", "config")) or os.path.isdir(os.path.join(HOME, ".gemini", "antigravity")) \
            or os.path.isdir(os.path.join(HOME, ".gemini", "antigravity-cli")):
        t.append(("Antigravity (app + CLI)", json_servers(os.path.join(HOME, ".gemini", "config", "mcp_config.json"))))
    if os.path.exists(os.path.join(HOME, ".gemini", "settings.json")) or shutil.which("gemini"):
        t.append(("Gemini CLI", json_servers(os.path.join(HOME, ".gemini", "settings.json"))))
    if os.path.isdir(os.path.join(HOME, ".config", "opencode")) or shutil.which("opencode"):
        t.append(("OpenCode", json_servers(opencode_path(), "mcp",
                                           {"type": "local", "command": [PY, MCP], "enabled": True})))
    if os.path.isdir(os.path.join(HOME, ".cursor")):
        t.append(("Cursor", json_servers(os.path.join(HOME, ".cursor", "mcp.json"))))
    if os.path.isdir(os.path.join(HOME, ".codeium", "windsurf")):
        t.append(("Windsurf", json_servers(os.path.join(HOME, ".codeium", "windsurf", "mcp_config.json"))))
    return t


CHROME_DATA_DIRS = [
    os.path.join(LOCALAPPDATA, "Google", "Chrome", "User Data"),
    os.path.join(LOCALAPPDATA, "Google", "Chrome Beta", "User Data"),
    os.path.join(LOCALAPPDATA, "Microsoft", "Edge", "User Data"),
    os.path.join(LOCALAPPDATA, "BraveSoftware", "Brave-Browser", "User Data"),
    os.path.join(HOME, "Library", "Application Support", "Google", "Chrome"),
    os.path.join(HOME, ".config", "google-chrome"),
    os.path.join(HOME, ".config", "chromium"),
]
AIB_HOME = os.environ.get("AIB_HOME") or os.path.join(HOME, ".aib")
CONFIG = os.path.join(AIB_HOME, "config.json")


def extension_ids():
    want = os.path.normcase(os.path.realpath(os.path.join(HERE, "extension")))
    ids = set()
    for base in CHROME_DATA_DIRS:
        if not os.path.isdir(base):
            continue
        for profile in os.listdir(base):
            for name in ("Secure Preferences", "Preferences"):
                path = os.path.join(base, profile, name)
                if not os.path.isfile(path):
                    continue
                try:
                    settings = read_json(path, {}).get("extensions", {}).get("settings", {})
                except (ValueError, OSError):
                    continue
                for ext_id, info in settings.items():
                    p = info.get("path") if isinstance(info, dict) else None
                    if p and os.path.normcase(os.path.realpath(p)) == want:
                        ids.add(ext_id)
    return sorted(ids)


def pin_extension(remove):
    data = read_json(CONFIG, {})
    if remove:
        if "extension_ids" not in data:
            return "not pinned"
        data.pop("extension_ids")
        write_json(CONFIG, data)
        return "unpinned"
    ids = extension_ids()
    if not ids:
        return "extension not found in any Chrome profile yet: load it, then run install again"
    if data.get("extension_ids") == ids:
        return SKIPPED
    data["extension_ids"] = ids
    write_json(CONFIG, data)
    return f"server accepts only extension id {', '.join(ids)} (restart the bridge server to apply)"


def main():
    p = argparse.ArgumentParser(description="Add AI Chrome Bridge to your AI apps in one go - developed by Taz")
    p.add_argument("--uninstall", action="store_true", help="remove it from every app instead")
    p.add_argument("--list", action="store_true", help="only show which apps were found")
    p.add_argument("--force", action="store_true", help="rewrite entries even if already added")
    p.add_argument("--no-pin", action="store_true", help="do not lock the bridge server to this extension's id")
    a = p.parse_args()
    found = targets()
    print("AI Chrome Bridge installer - developed by Taz\n")
    if not found:
        print("No supported AI apps found.")
        return 1
    if a.list:
        for name, _ in found:
            print(f"  found  {name}")
        return 0
    failures = 0
    for name, fn in found:
        try:
            msg = fn(a.uninstall, a.force)
            print(f"  {'SKIP' if msg == SKIPPED else 'OK  '}  {name:28} {msg}")
        except Exception as e:
            failures += 1
            print(f"  FAIL  {name:28} {e}")
    if not a.no_pin:
        try:
            msg = pin_extension(a.uninstall)
            print(f"  {'SKIP' if msg == SKIPPED else 'OK  '}  {'Bridge security':28} {msg}")
        except Exception as e:
            failures += 1
            print(f"  FAIL  {'Bridge security':28} {e}")
    if not a.uninstall:
        print("\nDone. Restart those apps (or start a new session) to load the 'chrome-bridge' tools.")
        print("Chrome needs the AI Chrome Bridge extension enabled; the bridge server starts automatically.")
        print("Updating from an older version? Press Reload on AI Chrome Bridge in chrome://extensions once.")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
