from __future__ import annotations

import argparse
import base64
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request

VERSION = "1.0"
AIB_HOME = os.environ.get("AIB_HOME") or os.path.join(os.path.expanduser("~"), ".aib")
TOKEN_FILE = os.path.join(AIB_HOME, "token")
SAVE_DIR = os.environ.get("AIB_SAVE_DIR") or os.path.join(os.path.expanduser("~"), "Downloads", "AI Chrome Bridge")
DEFAULT_URL = os.environ.get("AIB_URL", "http://127.0.0.1:9333")
HERE = os.path.dirname(os.path.abspath(__file__))
NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)
_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def read_token() -> str | None:
    env = os.environ.get("AIB_TOKEN")
    if env:
        return env.strip()
    try:
        with open(TOKEN_FILE, encoding="utf-8") as f:
            return f.read().strip() or None
    except OSError:
        return None


def safe_save_path(name: str | None, default_name: str) -> str:
    base = os.path.realpath(SAVE_DIR)
    os.makedirs(base, exist_ok=True)
    name = (name or default_name).strip()
    path = os.path.realpath(name if os.path.isabs(os.path.expanduser(name)) else os.path.join(base, name))
    if os.path.commonpath([base, path]) != base:
        raise ValueError(f"Files can only be saved inside {base} (set AIB_SAVE_DIR to change it)")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    root, ext = os.path.splitext(path)
    n = 1
    while os.path.exists(path):
        path = f"{root}-{n}{ext}"
        n += 1
    return path


class BridgeError(RuntimeError):
    def __init__(self, response: dict):
        self.response = response
        msg = response.get("error", "unknown error")
        if response.get("hint"):
            msg += f"  (hint: {response['hint']})"
        super().__init__(msg)


class Bridge:
    def __init__(self, url: str = DEFAULT_URL, tab: str | None = None, tab_id: int | None = None, timeout: float = 30,
                 profile: str | None = None):
        self.url = url.rstrip("/")
        self.tab = tab
        self.tab_id = tab_id
        self.profile = profile
        self.timeout = timeout

    def _http(self, method: str, path: str, body: dict | None = None, timeout: float = 10) -> dict:
        data = json.dumps(body).encode("utf-8") if body is not None else None
        headers = {"Content-Type": "application/json"} if data else {}
        token = read_token()
        if token:
            headers["X-AIB-Token"] = token
        req = urllib.request.Request(self.url + path, data=data, method=method, headers=headers)
        try:
            with _opener.open(req, timeout=timeout) as r:
                return json.loads(r.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            try:
                return json.loads(e.read().decode("utf-8"))
            except Exception:
                return {"ok": False, "error": f"HTTP {e.code} {e.reason}"}
        except (urllib.error.URLError, ConnectionError, socket.timeout, TimeoutError) as e:
            reason = getattr(e, "reason", e)
            return {"ok": False, "error": f"Bridge server not reachable at {self.url}: {reason}",
                    "hint": "Start it with: python start.py"}

    def raw(self, action: str, **params) -> dict:
        body = {"action": action, **{k: v for k, v in params.items() if v is not None}}
        if "tab" not in body and "tab_id" not in body:
            if self.tab_id is not None:
                body["tab_id"] = self.tab_id
            elif self.tab:
                body["tab"] = self.tab
        if self.profile and "profile" not in body:
            body["profile"] = self.profile
        body.setdefault("timeout", self.timeout)
        return self._http("POST", "/cmd", body, timeout=float(body["timeout"]) + 10)

    def call(self, action: str, **params):
        res = self.raw(action, **params)
        if not res.get("ok"):
            raise BridgeError(res)
        return res.get("result")

    def status(self) -> dict:
        return self._http("GET", "/status", timeout=3)

    def server_log(self, n: int = 50) -> dict:
        return self._http("GET", f"/log?n={int(n)}", timeout=3)

    def shutdown_server(self) -> dict:
        return self._http("POST", "/shutdown", {}, timeout=3)

    def tabs(self): return self.call("tabs")
    def open(self, url, **kw):
        res = self.raw("open", url=url, **kw)
        if not res.get("ok"):
            raise BridgeError(res)
        return res.get("tab")
    def navigate(self, url, **kw): return self.call("navigate", url=url, **kw)
    def exec(self, code, **kw): return self.call("exec", code=code, **kw)
    def snapshot(self, **kw): return self.call("snapshot", **kw)
    def text(self, **kw): return self.call("text", **kw)
    def click(self, ref=None, selector=None, find=None, **kw): return self.call("click", ref=ref, selector=selector, find=find, **kw)
    def type(self, text, ref=None, selector=None, find=None, **kw): return self.call("type", text=text, ref=ref, selector=selector, find=find, **kw)
    def press(self, key, **kw): return self.call("press", key=key, **kw)
    def wait(self, **kw): return self.call("wait", **kw)
    def batch(self, steps, **kw): return self.call("batch", steps=steps, **kw)

    def screenshot(self, path: str | None = None, **kw) -> str:
        res = self.call("screenshot", **kw)
        ext = "jpg" if res["mime"] == "image/jpeg" else "png"
        path = path or os.path.join("aib_screenshots", time.strftime(f"shot-%Y%m%d-%H%M%S.{ext}"))
        os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
        with open(path, "wb") as f:
            f.write(base64.b64decode(res["base64"]))
        return os.path.abspath(path)


def _browser_exe_name(exe: str | None) -> str:
    if exe:
        return os.path.basename(exe)
    if os.name == "nt":
        return "chrome.exe"
    return "Google Chrome" if sys.platform == "darwin" else "chrome"


def find_chrome() -> str | None:
    env = os.environ.get("AIB_CHROME")
    if env and os.path.exists(env):
        return env
    if os.name == "nt":
        try:
            import winreg
            for hive in (winreg.HKEY_CURRENT_USER, winreg.HKEY_LOCAL_MACHINE):
                try:
                    with winreg.OpenKey(hive, r"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe") as k:
                        path = winreg.QueryValue(k, None)
                        if path and os.path.exists(path.strip('"')):
                            return path.strip('"')
                except OSError:
                    pass
        except ImportError:
            pass
        for base in (os.environ.get("ProgramFiles"), os.environ.get("ProgramFiles(x86)"), os.environ.get("LOCALAPPDATA")):
            if base:
                path = os.path.join(base, "Google", "Chrome", "Application", "chrome.exe")
                if os.path.exists(path):
                    return path
        return None
    if sys.platform == "darwin":
        path = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
        return path if os.path.exists(path) else None
    for name in ("google-chrome", "google-chrome-stable", "chromium", "chromium-browser"):
        path = shutil.which(name)
        if path:
            return path
    return None


def chrome_processes(exe: str | None = None) -> int | None:
    name = _browser_exe_name(exe or os.environ.get("AIB_CHROME"))
    try:
        if os.name == "nt":
            out = subprocess.run(["tasklist", "/FI", f"IMAGENAME eq {name}", "/FO", "CSV", "/NH"], capture_output=True,
                                 text=True, timeout=8, creationflags=NO_WINDOW).stdout
            return sum(1 for line in out.splitlines() if line.lower().startswith(f'"{name.lower()}"'))
        out = subprocess.run(["pgrep", "-x", name], capture_output=True, text=True, timeout=5).stdout
        return len(out.split())
    except Exception:
        return None


def launch_chrome(url: str | None = None, profile_directory: str | None = None, new_window: bool = False) -> dict:
    exe = find_chrome()
    if not exe:
        return {"ok": False, "error": "Chrome executable not found",
                "hint": "Set the AIB_CHROME environment variable to the full path of chrome.exe"}
    if url is not None:
        url = str(url).strip()
        if url.startswith("-") or any(ch in url for ch in "\r\n\x00") or not re.match(
                r"^(https?://|file:///|about:|chrome://)|^[\w.-]+(:\d+)?([/?#]|$)", url, re.I):
            return {"ok": False, "error": f"Not a web address: {url!r}", "hint": "Pass an http(s) URL such as https://example.com"}
    if profile_directory is not None and not re.fullmatch(r"[\w .-]{1,64}", str(profile_directory)):
        return {"ok": False, "error": f"Invalid profile directory {profile_directory!r}", "hint": 'e.g. "Default" or "Profile 1"'}
    args = [exe]
    if profile_directory:
        args.append(f"--profile-directory={profile_directory}")
    if new_window:
        args.append("--new-window")
    if url:
        args.append(url)
    try:
        if os.name == "nt":
            flags = subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP
            subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                             creationflags=flags, close_fds=True)
        else:
            subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                             start_new_session=True)
    except OSError as e:
        return {"ok": False, "error": f"Could not start Chrome: {e}", "exe": exe}
    return {"ok": True, "launched": exe, "args": args[1:]}


def start_server(wait: float = 6.0, url: str = DEFAULT_URL) -> bool:
    b = Bridge(url)
    if b.status().get("ok"):
        return True
    flags = 0
    if os.name == "nt":
        flags = subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP | NO_WINDOW
    exe = sys.executable
    if os.name == "nt" and os.path.basename(exe).lower() == "pythonw.exe":
        alt = os.path.join(os.path.dirname(exe), "python.exe")
        exe = alt if os.path.exists(alt) else exe
    cmd = [exe, os.path.join(HERE, "start.py")]
    port = url.rstrip("/").rsplit(":", 1)[-1]
    if port.isdigit():
        cmd += ["--port", port]
    subprocess.Popen(cmd, cwd=HERE,
                     stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                     creationflags=flags, start_new_session=os.name != "nt")
    end = time.time() + wait
    while time.time() < end:
        time.sleep(0.2)
        if b.status().get("ok"):
            return True
    return False


def version_tuple(v) -> tuple:
    try:
        return tuple(int(x) for x in str(v).split(".")[:3])
    except ValueError:
        return (0,)


def diagnose(bridge: "Bridge", check_chrome: bool = True) -> dict:
    st = bridge.status()
    out = {"server_running": bool(st.get("ok")), "client_version": VERSION}
    if st.get("ok"):
        out.update({k: st[k] for k in ("server_version", "extension_connected", "active_profile", "profiles",
                                       "uptime_s", "commands", "in_flight") if k in st})
    if check_chrome:
        n = chrome_processes()
        out["chrome_running"] = None if n is None else n > 0
        out["chrome_path"] = find_chrome()
    issues = []
    if not st.get("ok"):
        issues.append("Bridge server is not running (it starts automatically on the next browser command).")
    else:
        if st.get("server_version") != VERSION:
            issues.append(f"Bridge server is v{st.get('server_version')}, but these files are v{VERSION}: "
                          "restart it (browser_restart target=server).")
        if st.get("auth_required"):
            issues.append(f"This client has no valid access token ({TOKEN_FILE}). Restart the bridge server "
                          "(browser_restart target=server) so it creates one, or restart your AI app.")
        if not st.get("extension_connected"):
            if out.get("chrome_running") is False:
                issues.append("Chrome is not running: start it (browser_launch).")
            else:
                issues.append("Chrome is running but the AI Chrome Bridge extension is not connected: check it is "
                              "enabled in chrome://extensions, or click Reconnect in its popup.")
        for p in st.get("profiles") or []:
            if p.get("stale_code"):
                issues.append(f"Profile '{p.get('profile')}' reports v{p.get('version')} but is still running the old "
                              "extension code (Chrome keeps the old background script until a reload): press Reload "
                              "on AI Chrome Bridge in chrome://extensions in that profile.")
            elif p.get("version") != VERSION:
                issues.append(f"Extension in profile '{p.get('profile')}' is v{p.get('version')}, but these files are "
                              f"v{VERSION}: reload it (browser_restart target=extension, or the Reload button in "
                              "chrome://extensions).")
    out["ready"] = bool(st.get("ok") and st.get("extension_connected"))
    out["issues"] = issues
    return out


def _trim(s, n):
    s = str(s or "")
    return s if len(s) <= n else s[: n - 1] + "…"


def format_tabs(tabs: list) -> str:
    if not tabs:
        return "No tabs."
    lines = []
    for t in tabs:
        flags = [k for k in ("focused", "pinned", "audible", "muted", "discarded", "incognito") if t.get(k)]
        if t.get("status"):
            flags.append(t["status"])
        mark = "*" if t.get("active") else " "
        prof = f" ({t['profile']})" if t.get("profile") else ""
        line = f"{mark}[{t.get('id')}] w{t.get('window')}{prof} {_trim(t.get('title'), 70)} | {_trim(t.get('url'), 120)}"
        if flags:
            line += "  {" + ", ".join(flags) + "}"
        lines.append(line)
    return f"{len(tabs)} tab(s); * = active in its window\n" + "\n".join(lines)


def format_element(e: dict) -> str:
    line = f"[{e['ref']}] {e['role']} \"{e.get('name', '')}\""
    if "value" in e:
        line += f" value=\"{e['value']}\""
    if e.get("placeholder"):
        line += f" placeholder=\"{e['placeholder']}\""
    if "checked" in e:
        line += " (checked)" if e["checked"] else " (unchecked)"
    if e.get("href"):
        line += f" -> {e['href']}"
    flags = [k for k in ("disabled", "focused", "selected", "required", "offscreen") if e.get(k)]
    if "expanded" in e:
        flags.append("expanded" if e["expanded"] else "collapsed")
    if flags:
        line += "  {" + ", ".join(flags) + "}"
    return line


def format_find(r: dict) -> str:
    head = f"{r.get('shown')} of {r.get('total')} matching element(s) on {r.get('url')}"
    return head + ("\n" + "\n".join(format_element(e) for e in r.get("elements", [])) if r.get("elements") else "")


def _kb(n):
    return f"{n / 1024:.1f}KB" if n is not None else ""


def format_network(r: dict) -> str:
    lines = [f"{r.get('shown')} of {r.get('matched')} request(s); {r.get('pending')} pending; last_seq={r.get('last_seq')}"]
    for e in r.get("entries", []):
        status = e.get("status") or ("ERR " + str(e.get("error")) if e.get("state") == "failed" else e.get("state"))
        extra = []
        if e.get("from_cache"):
            extra.append("cache")
        if e.get("redirect_to"):
            extra.append("-> " + _trim(e["redirect_to"], 80))
        lines.append(f"[{e.get('seq')}] {e.get('at')} {status} {e.get('method')} {e.get('type')} {e.get('ms', '?')}ms "
                     f"{_kb(e.get('bytes'))} {_trim(e.get('url'), 160)}" + (f"  ({', '.join(extra)})" if extra else ""))
    return "\n".join(lines)


def format_console(r: dict) -> str:
    lines = [f"Capturing since {r.get('capturing_since')}; last_seq={r.get('last_seq')}"]
    for e in r.get("entries", []):
        t = time.strftime("%H:%M:%S", time.localtime(e.get("t", 0) / 1000))
        lines.append(f"[{e.get('seq')}] {t} {e.get('level').upper()}: {e.get('text')}")
    if len(lines) == 1:
        lines.append("(no messages)")
    if r.get("hint"):
        lines.append("hint: " + r["hint"])
    return "\n".join(lines)


def format_snapshot(s: dict) -> str:
    out = [f"Page: {s.get('title', '')}", f"URL:  {s.get('url', '')}"]
    vp, sc = s.get("viewport", {}), s.get("scroll", {})
    out.append(f"Viewport {vp.get('width')}x{vp.get('height')} (dpr {vp.get('dpr')}), scroll {sc.get('y')}/{sc.get('max_y')}"
               + (f", {s['iframes']} iframe(s)" if s.get("iframes") else ""))
    d = s.get("diff")
    if d is not None:
        if not (d["added"] or d["changed"] or d["removed"] or d["new_text"]):
            out.append(f"\nNo visible change since the last snapshot ({d['unchanged']} elements unchanged).")
            return "\n".join(out)
        out.append(f"\nChanges since the last snapshot ({d['unchanged']} elements unchanged):")
        out += ["+ " + format_element(e) for e in d["added"]]
        out += ["~ " + format_element(e) for e in d["changed"]]
        out += [f"- [{e['ref']}] {e['role']} \"{e.get('name', '')}\" (gone)" for e in d["removed"]]
        if d["new_text"]:
            out.append("\nNew text:\n" + d["new_text"])
        return "\n".join(out)
    if s.get("diff_note"):
        out.append(s["diff_note"])
    if s.get("headings"):
        out.append("Headings: " + " | ".join(s["headings"]))
    out.append(f"\nInteractive elements ({len(s.get('elements', []))} of {s.get('total_interactive')}):")
    for e in s.get("elements", []):
        out.append(format_element(e))
    if s.get("omitted"):
        out.append(f"... {s['omitted']} more omitted (raise --max-elements)")
    if s.get("text"):
        out.append("\n--- Page text ---\n" + s["text"])
    return "\n".join(out)


def restart_server(bridge: "Bridge", wait: float = 8.0) -> dict:
    st = bridge.status()
    old = st.get("server_version") if st.get("ok") else None
    if st.get("ok"):
        r = bridge.shutdown_server()
        if not r.get("ok") and os.name == "nt":
            port = bridge.url.rsplit(":", 1)[-1].strip("/")
            out = subprocess.run(["netstat", "-ano", "-p", "TCP"], capture_output=True, text=True,
                                 creationflags=NO_WINDOW).stdout
            pids = {line.split()[-1] for line in out.splitlines()
                    if "LISTENING" in line and line.split()[1].endswith(":" + port)}
            for pid in pids:
                subprocess.run(["taskkill", "/PID", pid, "/F"], capture_output=True, creationflags=NO_WINDOW)
        elif not r.get("ok"):
            return {"ok": False, "error": "This server version cannot be stopped remotely",
                    "hint": "Stop the old bridge server process yourself, then retry"}
        end = time.time() + 5
        while time.time() < end and bridge.status().get("ok"):
            time.sleep(0.2)
    up = start_server(wait, bridge.url)
    st = bridge.status()
    return {"ok": up, "previous_version": old, "server_version": st.get("server_version"),
            **({} if up else {"error": "The new server did not start", "hint": "Run start.bat to see its error"})}


def read_code(value: str | None, file: str | None) -> str:
    if file:
        with open(file, encoding="utf-8") as f:
            return f.read()
    if value in (None, "-"):
        return sys.stdin.read()
    return value


def main(argv=None) -> int:
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass

    def make_common(sub_level: bool):
        d = (lambda v: argparse.SUPPRESS) if sub_level else (lambda v: v)
        c = argparse.ArgumentParser(add_help=False)
        c.add_argument("--tab", default=d(None), help="tab whose URL or title contains this text")
        c.add_argument("--tab-id", type=int, default=d(None))
        c.add_argument("--profile", default=d(None), help="Chrome profile name (default: last focused profile)")
        c.add_argument("--timeout", type=float, default=d(30), help="seconds (default 30)")
        c.add_argument("--json", action="store_true", default=d(False), help="print the raw JSON response")
        c.add_argument("--url", default=d(DEFAULT_URL), help="bridge server URL")
        return c

    common, common_sub = make_common(False), make_common(True)

    target = argparse.ArgumentParser(add_help=False)
    target.add_argument("--ref", type=int, help="element ref from snapshot")
    target.add_argument("--selector", "-s", help="CSS selector")
    target.add_argument("--find", "-f", help="visible text of the element")
    target.add_argument("--index", type=int, help="pick the Nth match")

    p = argparse.ArgumentParser(prog="aib", description="Drive Chrome through AI Chrome Bridge - developed by Taz", parents=[common])
    sub = p.add_subparsers(dest="cmd", required=True)
    add = lambda name, *parents, **kw: sub.add_parser(name, parents=[common_sub, *parents], **kw)

    add("status", help="server, extension and Chrome process status with diagnosis")
    add("help", help="list actions and parameters")
    x = add("log", help="recent bridge server log lines"); x.add_argument("-n", type=int, default=50)
    add("restart-server", help="stop the bridge server and start the current version")
    add("reload-extension", help="restart the Chrome extension (after updating its files)")
    x = add("launch", help="start Chrome (or open a window in it)"); x.add_argument("launch_url", nargs="?")
    x.add_argument("--profile-directory", help='Chrome profile folder, e.g. "Default" or "Profile 1"')
    x.add_argument("--new-window", action="store_true")
    x = add("tabs", help="list tabs"); x.add_argument("--query", "-q", help="only tabs whose URL/title contains this")
    add("windows", help="list windows")
    x = add("window", help="manage a window")
    x.add_argument("op", choices=["new", "close", "focus", "resize", "maximize", "minimize", "fullscreen", "normal"])
    x.add_argument("--window-id", type=int); x.add_argument("--open-url"); x.add_argument("--incognito", action="store_true")
    for k in ("width", "height", "left", "top"):
        x.add_argument(f"--{k}", type=int)
    add("ping")
    x = add("open", help="open a URL in a new tab"); x.add_argument("open_url"); x.add_argument("--background", action="store_true")
    x.add_argument("--reuse", action="store_true", help="focus an existing tab with this URL instead")
    x.add_argument("--new-window", action="store_true"); x.add_argument("--incognito", action="store_true")
    x = add("navigate", help="load a URL in the target tab"); x.add_argument("nav_url")
    for name in ("reload", "back", "forward", "activate", "duplicate", "discard", "pin", "unpin", "mute", "unmute"):
        add(name)
    x = add("close", help="close the target tab (or several)"); x.add_argument("--ids", type=int, nargs="+")
    x.add_argument("--match", help="close every tab whose URL/title contains this")
    x.add_argument("--others", action="store_true", help="close the other unpinned tabs in its window")
    x.add_argument("--allow-all", action="store_true")
    x = add("zoom", help="get or set the tab zoom"); x.add_argument("level", nargs="?", type=float)
    x.add_argument("--reset", action="store_true")
    x = add("move", help="move the tab"); x.add_argument("--index", type=int, default=-1); x.add_argument("--window-id", type=int)
    x = add("snapshot", help="elements with refs + page text")
    x.add_argument("--max-elements", type=int); x.add_argument("--text-chars", type=int); x.add_argument("--viewport-only", action="store_true")
    x.add_argument("--within", help="only inside this CSS selector"); x.add_argument("--frame-id", type=int)
    x.add_argument("--diff", action="store_true", help="only what changed since the last snapshot")
    x = add("find", help="find elements by text/selector/role (refs)"); x.add_argument("text", nargs="?")
    x.add_argument("--selector", "-s"); x.add_argument("--role"); x.add_argument("--limit", type=int)
    x.add_argument("--include-hidden", action="store_true"); x.add_argument("--frame-id", type=int)
    x = add("inspect", target, help="debug one element: box, cover, styles, selector"); x.add_argument("--frame-id", type=int)
    add("info", help="page/tab state, frames, timing, network + console summary")
    x = add("network", help="requests recorded in the tab"); x.add_argument("--since", type=int); x.add_argument("--errors", action="store_true")
    x.add_argument("--url-includes"); x.add_argument("--types", nargs="+"); x.add_argument("--pending", action="store_true")
    x.add_argument("--limit", type=int); x.add_argument("--clear", action="store_true")
    x.add_argument("--capture", choices=["on", "off"], help="record request/response bodies through the debugger")
    x = add("dialog", help="answer or auto-answer alert/confirm/prompt"); x.add_argument("--accept", action="store_true")
    x.add_argument("--dismiss", action="store_true"); x.add_argument("--text"); x.add_argument("--auto", choices=["accept", "dismiss", "off"])
    x = add("upload", target, help="attach files to an <input type=file>"); x.add_argument("files", nargs="+")
    x = add("drag", target, help="drag an element to another"); x.add_argument("--to-ref", type=int); x.add_argument("--to-selector")
    x.add_argument("--to-find"); x.add_argument("--html5", action="store_true")
    x = add("cookies", help="tab cookies"); x.add_argument("op", nargs="?", default="get", choices=["get", "set", "remove", "clear"])
    x.add_argument("--name"); x.add_argument("--value"); x.add_argument("--cookie-url")
    x = add("storage", help="localStorage / sessionStorage"); x.add_argument("op", nargs="?", default="get", choices=["get", "set", "remove", "clear"])
    x.add_argument("--session", action="store_true"); x.add_argument("--key"); x.add_argument("--value")
    x = add("unlock", help="re-enable copy, text selection and right-click on the page")
    x.add_argument("--aggressive", action="store_true", help="also block mousedown/mouseup handlers (may break the page)")
    x = add("exec", help="run JavaScript (code, or - for stdin)"); x.add_argument("code", nargs="?"); x.add_argument("--file")
    x.add_argument("--mode", choices=["auto", "main", "cdp"]); x.add_argument("--all-frames", action="store_true")
    x = add("click", target); x.add_argument("--trusted", action="store_true"); x.add_argument("--double", action="store_true")
    x.add_argument("--button", choices=["left", "right", "middle"]); x.add_argument("--x", type=float); x.add_argument("--y", type=float)
    x.add_argument("--wait-nav", action="store_true")
    x = add("hover", target); x.add_argument("--trusted", action="store_true")
    x = add("type", target, help="type text (into target or focused element)"); x.add_argument("text")
    x.add_argument("--append", action="store_true", help="do not clear first"); x.add_argument("--enter", action="store_true")
    x.add_argument("--trusted", action="store_true"); x.add_argument("--wait-nav", action="store_true")
    x = add("press", target, help="press a key, e.g. Enter, Control+a"); x.add_argument("key"); x.add_argument("--repeat", type=int)
    x.add_argument("--synthetic", action="store_true", help="synthetic events instead of real input (no debugger bar)")
    x.add_argument("--wait-nav", action="store_true")
    x = add("select", target); x.add_argument("value")
    x = add("scroll", target); x.add_argument("--to", choices=["top", "bottom"]); x.add_argument("--y", type=float)
    x.add_argument("--by", type=float); x.add_argument("--container")
    x = add("wait", help="wait for a condition"); x.add_argument("--selector", "-s"); x.add_argument("--find", "-f")
    x.add_argument("--text"); x.add_argument("--url-includes"); x.add_argument("--load", action="store_true")
    x.add_argument("--title-includes"); x.add_argument("--network-idle", action="store_true"); x.add_argument("--js")
    x.add_argument("--gone", action="store_true"); x.add_argument("--timeout-ms", type=int)
    x = add("text"); x.add_argument("--selector", "-s"); x.add_argument("--max-chars", type=int)
    x = add("html"); x.add_argument("--selector", "-s"); x.add_argument("--max-chars", type=int); x.add_argument("--inner", action="store_true")
    x = add("screenshot", target); x.add_argument("-o", "--output"); x.add_argument("--full-page", action="store_true")
    x.add_argument("--max-width", type=int, help="downscale to this many pixels wide")
    x.add_argument("--format", choices=["png", "jpeg"]); x.add_argument("--quality", type=int)
    x = add("console"); x.add_argument("--since", type=int); x.add_argument("--clear", action="store_true")
    x.add_argument("--levels", nargs="+"); x.add_argument("--limit", type=int)
    x = add("record", help="record your clicks and typing as replayable steps")
    x.add_argument("op", choices=["start", "stop", "status", "clear"])
    x = add("downloads", help="list, wait for, or start downloads"); x.add_argument("op", nargs="?", default="list", choices=["list", "wait", "download"])
    x.add_argument("--id", type=int); x.add_argument("--download-url"); x.add_argument("--limit", type=int)
    x = add("group", help="put tabs in a tab group"); x.add_argument("--ids", type=int, nargs="+"); x.add_argument("--title")
    x.add_argument("--color"); x.add_argument("--group-id", type=int)
    x = add("ungroup", help="remove tabs from their group"); x.add_argument("--ids", type=int, nargs="+")
    add("groups", help="list tab groups")
    x = add("pdf", help="save the page as PDF"); x.add_argument("-o", "--output"); x.add_argument("--landscape", action="store_true")
    x = add("emulate", help="emulate a device viewport"); x.add_argument("device", nargs="?")
    x.add_argument("--width", type=int); x.add_argument("--height", type=int); x.add_argument("--reset", action="store_true")
    x = add("network-body", help="body of one request from the network log"); x.add_argument("seq", type=int)
    x.add_argument("--max-chars", type=int)
    x = add("cdp", help="raw DevTools Protocol command"); x.add_argument("method"); x.add_argument("params", nargs="?", default="{}")
    x = add("raw", help="send a JSON command (or - for stdin)"); x.add_argument("payload")

    a = p.parse_args(argv)
    b = Bridge(a.url, tab=a.tab, tab_id=a.tab_id, timeout=a.timeout, profile=a.profile)

    def emit(res: dict, pretty=None) -> int:
        if pretty and res.get("ok") and not a.json:
            print(pretty(res))
        else:
            print(json.dumps(res, ensure_ascii=False, indent=1 if not a.json else None))
        return 0 if res.get("ok") else 1

    tgt = lambda: dict(ref=getattr(a, "ref", None), selector=getattr(a, "selector", None),
                       find=getattr(a, "find", None), index=getattr(a, "index", None))
    c = a.cmd
    if c == "status":
        d = diagnose(b)
        if a.json:
            return emit({"ok": True, **d})
        print(json.dumps(d, ensure_ascii=False, indent=1))
        return 0 if d["ready"] else 1
    if c == "help":
        return emit(b._http("GET", "/help"))
    if c == "log":
        return emit(b.server_log(a.n), lambda r: "\n".join(r["lines"]))
    if c == "restart-server":
        return emit(restart_server(b))
    if c == "launch":
        return emit(launch_chrome(a.launch_url, a.profile_directory, a.new_window))
    if c == "screenshot":
        try:
            path = b.screenshot(a.output, full_page=a.full_page or None, format=a.format, quality=a.quality,
                                max_width=a.max_width, **{k: v for k, v in tgt().items() if v is not None})
            print(json.dumps({"ok": True, "path": path}))
            return 0
        except BridgeError as e:
            return emit(e.response)
    if c == "snapshot":
        res = b.raw("snapshot", max_elements=a.max_elements, text_chars=a.text_chars, viewport_only=a.viewport_only or None,
                    within=a.within, frame_id=a.frame_id, diff=a.diff or None)
        return emit(res, lambda r: format_snapshot(r["result"]) + f"\n\n(tab {r.get('tab', {}).get('id')}, {r.get('ms')}ms)")
    if c == "exec":
        return emit(b.raw("exec", code=read_code(a.code, a.file), mode=a.mode, all_frames=a.all_frames or None))
    if c == "raw":
        payload = json.loads(read_code(a.payload, None))
        action = payload.pop("action", None)
        if not action:
            print('{"ok": false, "error": "payload needs an \\"action\\""}')
            return 1
        return emit(b.raw(action, **payload))
    if c == "cdp":
        try:
            params = json.loads(a.params)
        except ValueError as e:
            return emit({"ok": False, "error": f"params is not valid JSON: {e}"})
        return emit(b.raw("cdp", method=a.method, params=params))
    if c == "pdf":
        res = b.raw("pdf", landscape=a.landscape or None)
        if not res.get("ok"):
            return emit(res)
        path = os.path.abspath(a.output or time.strftime("page-%Y%m%d-%H%M%S.pdf"))
        with open(path, "wb") as f:
            f.write(base64.b64decode(res["result"]["base64"]))
        print(json.dumps({"ok": True, "path": path}))
        return 0
    if c == "tabs":
        return emit(b.raw("tabs", query=a.query), lambda r: format_tabs(r["result"]))
    if c == "find":
        return emit(b.raw("find", find=a.text, selector=a.selector, role=a.role, limit=a.limit,
                          include_hidden=a.include_hidden or None, frame_id=a.frame_id), lambda r: format_find(r["result"]))
    if c == "network":
        return emit(b.raw("network", since=a.since, errors_only=a.errors or None, url_includes=a.url_includes, types=a.types,
                          pending_only=a.pending or None, limit=a.limit, clear=a.clear or None,
                          capture=None if a.capture is None else a.capture == "on"),
                    lambda r: format_network(r["result"]))
    if c == "console":
        return emit(b.raw("console", since=a.since, clear=a.clear or None, levels=a.levels, limit=a.limit),
                    lambda r: format_console(r["result"]))
    if c == "text":
        res = b.raw("text", selector=a.selector, max_chars=a.max_chars)
        return emit(res, lambda r: r["result"]["text"])

    simple = {
        "ping": lambda: b.raw("ping"),
        "reload-extension": lambda: b.raw("reload_extension"),
        "windows": lambda: b.raw("windows"),
        "window": lambda: b.raw("window", op=a.op, window_id=a.window_id, url=a.open_url, incognito=a.incognito or None,
                                width=a.width, height=a.height, left=a.left, top=a.top),
        "open": lambda: b.raw("open", url=a.open_url, active=False if a.background else None, reuse=a.reuse or None,
                              new_window=a.new_window or None, incognito=a.incognito or None),
        "duplicate": lambda: b.raw("duplicate"), "discard": lambda: b.raw("discard"),
        "pin": lambda: b.raw("pin"), "unpin": lambda: b.raw("pin", value=False),
        "mute": lambda: b.raw("mute"), "unmute": lambda: b.raw("mute", value=False),
        "close": lambda: b.raw("close", tab_ids=a.ids, match=a.match, others=a.others or None, allow_all=a.allow_all or None),
        "zoom": lambda: b.raw("zoom", level=a.level, reset=a.reset or None),
        "move": lambda: b.raw("move", index=a.index, window_id=a.window_id),
        "inspect": lambda: b.raw("inspect", **tgt(), frame_id=a.frame_id),
        "info": lambda: b.raw("page_info"),
        "dialog": lambda: b.raw("dialog", auto=a.auto, text=a.text,
                                accept=True if a.accept else False if a.dismiss else None),
        "upload": lambda: b.raw("upload", **tgt(), files=[os.path.abspath(f) for f in a.files]),
        "drag": lambda: b.raw("drag", **tgt(), to_ref=a.to_ref, to_selector=a.to_selector, to_find=a.to_find,
                              html5=a.html5 or None),
        "cookies": lambda: b.raw("cookies", op=a.op, name=a.name, value=a.value, url=a.cookie_url),
        "storage": lambda: b.raw("storage", op=a.op, kind="session" if a.session else "local", key=a.key, value=a.value),
        "unlock": lambda: b.raw("unlock", aggressive=a.aggressive or None),
        "record": lambda: b.raw("record", op=a.op),
        "downloads": lambda: b.raw("downloads", op=a.op, id=a.id, url=a.download_url, limit=a.limit),
        "group": lambda: b.raw("group", tab_ids=a.ids, title=a.title, color=a.color, group_id=a.group_id),
        "ungroup": lambda: b.raw("ungroup", tab_ids=a.ids),
        "groups": lambda: b.raw("groups"),
        "emulate": lambda: b.raw("emulate", device=a.device, width=a.width, height=a.height, reset=a.reset or None),
        "network-body": lambda: b.raw("network_body", seq=a.seq, max_chars=a.max_chars),
        "navigate": lambda: b.raw("navigate", url=a.nav_url),
        "reload": lambda: b.raw("reload"), "back": lambda: b.raw("back"), "forward": lambda: b.raw("forward"),
        "activate": lambda: b.raw("activate"), "close": lambda: b.raw("close"),
        "click": lambda: b.raw("click", **tgt(), trusted=a.trusted or None, double=a.double or None, button=a.button,
                               x=a.x, y=a.y, wait_nav=a.wait_nav or None),
        "hover": lambda: b.raw("hover", **tgt(), trusted=a.trusted or None),
        "type": lambda: b.raw("type", **tgt(), text=a.text, clear=False if a.append else None, enter=a.enter or None,
                              trusted=a.trusted or None, wait_nav=a.wait_nav or None),
        "press": lambda: b.raw("press", **tgt(), key=a.key, repeat=a.repeat, wait_nav=a.wait_nav or None,
                               trusted=False if a.synthetic else None),
        "select": lambda: b.raw("select", **tgt(), value=a.value),
        "scroll": lambda: b.raw("scroll", **tgt(), to=a.to, y=a.y, by=a.by, container=a.container),
        "wait": lambda: b.raw("wait", selector=a.selector, find=a.find, text=a.text, url_includes=a.url_includes,
                              load=a.load or None, gone=a.gone or None, timeout_ms=a.timeout_ms,
                              title_includes=a.title_includes, network_idle=a.network_idle or None, js=a.js),
        "html": lambda: b.raw("html", selector=a.selector, max_chars=a.max_chars, outer=False if a.inner else None),
    }
    return emit(simple[c]())


if __name__ == "__main__":
    sys.exit(main())
