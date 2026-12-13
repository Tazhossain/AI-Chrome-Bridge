import base64
import json
import os
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

from aib import (VERSION, Bridge, chrome_processes, diagnose, format_console, format_find, format_network,
                 format_snapshot, format_tabs, launch_chrome, restart_server, safe_save_path, start_server)

SERVER_NAME = "chrome-bridge"
AUTO_LAUNCH = os.environ.get("AIB_AUTO_LAUNCH", "1").lower() not in ("0", "false", "no", "off")

TAB = {
    "tab": {"type": "string", "description": "Target the tab whose URL or title contains this text"},
    "tab_id": {"type": "integer", "description": "Target a tab by id (from browser_tabs)"},
    "profile": {"type": "string", "description": "Chrome profile name (see browser_status); default: last focused profile"},
}
FRAME = {"frame_id": {"type": "integer", "description": "Run inside this iframe (ids from browser_page_info); refs belong to their frame"}}
EL = {
    "ref": {"type": "integer", "description": "Element ref from browser_snapshot / browser_find (preferred)"},
    "selector": {"type": "string", "description": "CSS selector (pierces open shadow DOM)"},
    "find": {"type": "string", "description": "Visible text of the element"},
    "index": {"type": "integer", "description": "Pick the Nth match (0-based)"},
}
SNAP = {"snapshot": {"type": "boolean", "description": "Also return a fresh page snapshot after the action (saves a call)"}}


def tool(name, action, description, props=None, required=None, tab=True, element=False, frame=False,
         read_only=False, destructive=False, snapshot=False, title=None):
    properties = {}
    if element:
        properties.update(EL)
    properties.update(props or {})
    if frame:
        properties.update(FRAME)
    if snapshot:
        properties.update(SNAP)
    if tab:
        properties.update(TAB)
    schema = {"type": "object", "properties": properties}
    if required:
        schema["required"] = required
    annotations = {"title": title or name.replace("browser_", "").replace("_", " ").capitalize(),
                   "readOnlyHint": read_only, "openWorldHint": True}
    if not read_only:
        annotations["destructiveHint"] = destructive
    return {"name": name, "action": action, "description": description, "inputSchema": schema,
            "annotations": annotations}


TOOLS = [
    tool("browser_status", None,
         "Health check: is the bridge server running, is Chrome running, is the extension connected, are versions "
         "current. Returns 'issues' with the fix for each problem. log=N adds the last N bridge server log lines.",
         {"log": {"type": "integer", "description": "Include this many recent server log lines"}},
         tab=False, read_only=True),
    tool("browser_launch", None,
         "Start Chrome if it is not running (or open a new window in it) and wait until the extension connects.",
         {"url": {"type": "string"}, "new_window": {"type": "boolean"},
          "profile_directory": {"type": "string", "description": 'Chrome profile folder, e.g. "Default" or "Profile 1"'},
          "wait_s": {"type": "integer", "description": "Seconds to wait for the extension (default 20)"}}, tab=False),
    tool("browser_restart", None,
         "Restart a bridge component: server (after updating its files or when it misbehaves) or extension "
         "(reloads the Chrome extension so updated files take effect).",
         {"target": {"type": "string", "enum": ["server", "extension", "both"]}}, ["target"], tab=False),
    tool("browser_tabs", "tabs", "List open tabs in every connected profile: id, window, title, url and flags "
         "(focused, pinned, audible, loading...). query filters by URL/title text.",
         {"query": {"type": "string"}, "window_id": {"type": "integer"}, "profile": TAB["profile"]},
         tab=False, read_only=True),
    tool("browser_open", "open", "Open a URL in a new tab (or new window) and wait for it to load. reuse=true "
         "focuses an existing tab with the same URL instead of opening a duplicate.",
         {"url": {"type": "string"}, "active": {"type": "boolean", "description": "Focus the new tab (default true)"},
          "reuse": {"type": "boolean"}, "new_window": {"type": "boolean"}, "incognito": {"type": "boolean"},
          "pinned": {"type": "boolean"}, "wait": {"type": "boolean", "description": "Wait for load (default true)"},
          "profile": TAB["profile"], **SNAP},
         ["url"], tab=False),
    tool("browser_navigate", "navigate", "Load a URL in the target tab and wait for it to load. Relative URLs "
         "(/path, ?q=) resolve against the current page; bare domains get https://.",
         {"url": {"type": "string"}, "wait": {"type": "boolean"}}, ["url"], snapshot=True),
    tool("browser_history", None, "Go back, forward, or reload the target tab (hard=true bypasses the cache).",
         {"go": {"type": "string", "enum": ["back", "forward", "reload"]}, "hard": {"type": "boolean"}}, ["go"],
         snapshot=True),
    tool("browser_tab", None,
         "Manage tabs: activate, close, duplicate, pin, unpin, mute, unmute, zoom (level, or reset), move "
         "(index, window_id), discard, group (title, color), ungroup, groups (list tab groups). close also takes "
         "tab_ids=[...], match=TEXT (every matching tab) or others=true (other unpinned tabs in the window).",
         {"do": {"type": "string", "enum": ["activate", "close", "duplicate", "pin", "unpin", "mute", "unmute", "zoom",
                                            "move", "discard", "group", "ungroup", "groups"]},
          "title": {"type": "string", "description": "Group title"},
          "color": {"type": "string", "enum": ["grey", "blue", "red", "yellow", "green", "pink", "purple", "cyan",
                                               "orange"]},
          "group_id": {"type": "integer"},
          "tab_ids": {"type": "array", "items": {"type": "integer"}}, "match": {"type": "string"},
          "others": {"type": "boolean"}, "allow_all": {"type": "boolean"},
          "level": {"type": "number", "description": "Zoom factor, e.g. 1.25"}, "reset": {"type": "boolean"},
          "index": {"type": "integer"}, "window_id": {"type": "integer"}},
         ["do"], destructive=True),
    tool("browser_window", None,
         "Manage browser windows: list, new (url, incognito), close, focus, resize (width, height, left, top), "
         "maximize, minimize, fullscreen, normal. Default window: the target tab's.",
         {"do": {"type": "string", "enum": ["list", "new", "close", "focus", "resize", "maximize", "minimize",
                                            "fullscreen", "normal"]},
          "window_id": {"type": "integer"}, "url": {"type": "string"}, "incognito": {"type": "boolean"},
          "width": {"type": "integer"}, "height": {"type": "integer"}, "left": {"type": "integer"},
          "top": {"type": "integer"}},
         ["do"], destructive=True),
    tool("browser_snapshot", "snapshot",
         "Read the page: title, URL, headings, every clickable/typeable element as [ref] lines, and visible text. "
         "Call this first, then act on elements by ref. within=CSS selector limits it to one region.",
         {"max_elements": {"type": "integer"}, "text_chars": {"type": "integer"},
          "viewport_only": {"type": "boolean"}, "within": {"type": "string"},
          "diff": {"type": "boolean", "description": "Only what changed since the last snapshot of this page"}},
         frame=True, read_only=True),
    tool("browser_find", "find",
         "Find elements by visible text, CSS selector and/or role and get their refs, without a full snapshot.",
         {"find": {"type": "string", "description": "Text the element's name contains"},
          "selector": {"type": "string"}, "role": {"type": "string", "description": "e.g. button, link, textbox"},
          "limit": {"type": "integer"}, "include_hidden": {"type": "boolean"}, "exact": {"type": "boolean"}},
         frame=True, read_only=True),
    tool("browser_inspect", "inspect",
         "Debug one element: tag, attributes, box, visible/in-viewport, what covers it, key computed styles, a unique "
         "CSS selector, form and labels. Use when a click or type has no effect.",
         {"styles": {"type": "array", "items": {"type": "string"}, "description": "CSS properties to report"}},
         element=True, frame=True, read_only=True),
    tool("browser_page_info", "page_info",
         "Tab and page health: load state, readyState, frames (ids for frame_id), timing (TTFB, FCP, LCP, CLS, "
         "load), slowest resources, JS memory, DOM size, pending/failed network requests, console error counts, "
         "open dialog.", frame=True, read_only=True),
    tool("browser_text", None, "Get the visible text of the page or of one element, or its HTML with html=true.",
         {"selector": {"type": "string"}, "max_chars": {"type": "integer"}, "html": {"type": "boolean"},
          "outer": {"type": "boolean", "description": "With html: include the element itself (default true)"}},
         frame=True, read_only=True),
    tool("browser_screenshot", "screenshot",
         "Screenshot the target tab, or just one element (ref/selector/find). Images are scaled to max_width "
         "(default 1280; 0 = full size). path also saves a copy in the bridge's save folder.",
         {"full_page": {"type": "boolean"}, "format": {"type": "string", "enum": ["png", "jpeg"]},
          "quality": {"type": "integer"}, "max_width": {"type": "integer"},
          "path": {"type": "string", "description": "File name inside the save folder (never overwrites)"}},
         element=True),
    tool("browser_click", "click", "Click an element (by ref, selector or text) or a point (x, y in CSS pixels).",
         {"trusted": {"type": "boolean", "description": "Use real mouse input (for sites that ignore synthetic clicks)"},
          "double": {"type": "boolean"}, "button": {"type": "string", "enum": ["left", "right", "middle"]},
          "x": {"type": "number"}, "y": {"type": "number"},
          "wait_nav": {"type": "boolean", "description": "Wait for a page load caused by the click"}},
         element=True, frame=True, snapshot=True),
    tool("browser_hover", "hover", "Hover over an element.", {"trusted": {"type": "boolean"}},
         element=True, frame=True, snapshot=True),
    tool("browser_type", "type", "Type text into an input, textarea or editor (default: the focused element).",
         {"text": {"type": "string"}, "clear": {"type": "boolean", "description": "Replace existing text (default true)"},
          "enter": {"type": "boolean", "description": "Press Enter afterwards"}, "trusted": {"type": "boolean"},
          "wait_nav": {"type": "boolean"}}, ["text"], element=True, frame=True, snapshot=True),
    tool("browser_press", "press",
         "Press a key or shortcut, e.g. Enter, Escape, Tab, ArrowDown, Control+a. Real keyboard input by default; "
         "trusted=false sends synthetic events (no debugger bar).",
         {"key": {"type": "string"}, "repeat": {"type": "integer"}, "wait_nav": {"type": "boolean"},
          "trusted": {"type": "boolean"}}, ["key"], element=True, frame=True, snapshot=True),
    tool("browser_select", "select", "Choose an option in a <select> by value or label.",
         {"value": {"type": "string"}}, ["value"], element=True, frame=True, snapshot=True),
    tool("browser_scroll", "scroll", "Scroll the page (to top/bottom, by pixels) or scroll an element into view.",
         {"to": {"type": "string", "enum": ["top", "bottom"]}, "y": {"type": "number"}, "by": {"type": "number"},
          "container": {"type": "string", "description": "CSS selector of the scrolling container"}},
         element=True, frame=True, snapshot=True),
    tool("browser_drag", "drag",
         "Drag from an element (ref/selector/find, or x+y) to another (to_ref/to_selector/to_find, or to_x+to_y) "
         "with real mouse input. html5=true sends synthetic HTML5 drag-and-drop events instead.",
         {"x": {"type": "number"}, "y": {"type": "number"}, "to_ref": {"type": "integer"},
          "to_selector": {"type": "string"}, "to_find": {"type": "string"}, "to_x": {"type": "number"},
          "to_y": {"type": "number"}, "html5": {"type": "boolean"}, "steps": {"type": "integer"}},
         element=True, frame=True, snapshot=True),
    tool("browser_upload", "upload",
         "Attach local files to a file input. Target the <input type=file> or the upload button next to it; with "
         "no target, the page's only file input is used.",
         {"files": {"type": "array", "items": {"type": "string"}, "description": "Absolute file paths"}},
         ["files"], element=True, snapshot=True),
    tool("browser_dialog", "dialog",
         "JavaScript alert/confirm/prompt: accept=true/false answers the open one (text for prompts). "
         "auto=accept|dismiss|off answers future ones on this page automatically. No args: report dialogs. "
         "Use when commands time out with 'page did not respond'.",
         {"accept": {"type": "boolean"}, "text": {"type": "string"},
          "auto": {"type": "string", "enum": ["accept", "dismiss", "off"]}}),
    tool("browser_unlock", "unlock",
         "Re-enable text selection, copy/cut/paste, right-click and drag on pages that block them (removes "
         "user-select:none and the blocking handlers, in every frame). aggressive=true also blocks the page's "
         "mousedown/mouseup handlers, which can break its buttons. Lasts until the page reloads.",
         {"aggressive": {"type": "boolean"}, "all_frames": {"type": "boolean", "description": "Default true"}}),
    tool("browser_wait", "wait",
         "Wait until something is true: selector/find/text appears (or disappears with gone=true), url_includes, "
         "title_includes, load, network_idle (no requests for idle_ms), or js (expression becomes truthy).",
         {"selector": {"type": "string"}, "find": {"type": "string"}, "text": {"type": "string"},
          "url_includes": {"type": "string"}, "title_includes": {"type": "string"}, "load": {"type": "boolean"},
          "network_idle": {"type": "boolean"}, "idle_ms": {"type": "integer"}, "js": {"type": "string"},
          "gone": {"type": "boolean"}, "visible": {"type": "boolean"}, "timeout_ms": {"type": "integer"}},
         frame=True, snapshot=True),
    tool("browser_exec", "exec",
         "Run JavaScript in the page with access to its globals. A bare expression returns its value; "
         "otherwise use return. await works. Results are JSON-serialised.",
         {"code": {"type": "string"}, "all_frames": {"type": "boolean"},
          "mode": {"type": "string", "enum": ["auto", "main", "cdp"]},
          "max_bytes": {"type": "integer", "description": "Result size cap (default 200000)"}},
         ["code"], frame=True, destructive=True),
    tool("browser_console", "console",
         "Read console messages and page errors (exceptions, failed resources, unhandled rejections) from the tab. "
         "Use since=last_seq to get only new ones.",
         {"since": {"type": "integer"}, "clear": {"type": "boolean"}, "limit": {"type": "integer"},
          "levels": {"type": "array", "items": {"type": "string"},
                     "description": "log, info, warn, error, debug, exception, resource-error, unhandledrejection"}},
         frame=True, read_only=True),
    tool("browser_network", "network",
         "Network requests made by the tab (recorded continuously): method, status, type, duration, size, errors. "
         "Filter with errors_only, url_includes, types (xhr, fetch, script, stylesheet, image, main_frame...), "
         "pending_only; since=last_seq for new ones only. For bodies/headers use browser_cdp.",
         {"since": {"type": "integer"}, "errors_only": {"type": "boolean"}, "url_includes": {"type": "string"},
          "types": {"type": "array", "items": {"type": "string"}}, "pending_only": {"type": "boolean"},
          "limit": {"type": "integer"}, "clear": {"type": "boolean"},
          "capture": {"type": "boolean", "description": "true: also record request/response bodies (debugger bar) "
                                                        "for browser_network_body; false: stop"}}),
    tool("browser_network_body", "network_body",
         "Response body (and headers) of one request from browser_network, by seq or url_includes. Exact for "
         "requests made while capture=true; otherwise GET requests are fetched again.",
         {"seq": {"type": "integer"}, "url_includes": {"type": "string"}, "max_chars": {"type": "integer"}},
         read_only=True),
    tool("browser_record", "record",
         "Record what the user does in Chrome (clicks, typing, choices, page loads) as browser_batch steps: "
         "start, let the user act, then stop to get the steps to replay or adapt. Passwords are never recorded.",
         {"do": {"type": "string", "enum": ["start", "stop", "status", "clear"]}}, ["do"], tab=False),
    tool("browser_downloads", "downloads",
         "Downloads: list recent ones, wait for one to finish (id, or the latest), or download a URL.",
         {"op": {"type": "string", "enum": ["list", "wait", "download"]}, "id": {"type": "integer"},
          "url": {"type": "string"}, "filename": {"type": "string"}, "limit": {"type": "integer"},
          "timeout_ms": {"type": "integer"}}, tab=False),
    tool("browser_pdf", "pdf", "Save the page as a PDF file in the bridge's save folder and return its path.",
         {"path": {"type": "string", "description": "File name inside the save folder (never overwrites)"},
          "landscape": {"type": "boolean"}, "background": {"type": "boolean"}, "scale": {"type": "number"}}),
    tool("browser_emulate", "emulate",
         "Emulate a device viewport for responsive testing: device=iphone|pixel|ipad|laptop|desktop, or width/"
         "height/dpr/mobile. reset=true returns to normal. The debugger bar shows while it is on.",
         {"device": {"type": "string", "enum": ["iphone", "pixel", "ipad", "laptop", "desktop"]},
          "width": {"type": "integer"}, "height": {"type": "integer"}, "dpr": {"type": "number"},
          "mobile": {"type": "boolean"}, "reset": {"type": "boolean"}}),
    tool("browser_storage", None,
         "Read or change the page's localStorage, sessionStorage or cookies (cookies include HttpOnly ones). "
         "op=get (default), set, remove, clear.",
         {"kind": {"type": "string", "enum": ["local", "session", "cookies"]},
          "op": {"type": "string", "enum": ["get", "set", "remove", "clear"]},
          "key": {"type": "string", "description": "Storage key or cookie name"}, "value": {"type": "string"},
          "url": {"type": "string", "description": "Cookies: URL to use (default: the tab's)"}},
         ["kind"], frame=True, destructive=True),
    tool("browser_batch", "batch", "Run several bridge actions in one call. Each step is an object with an "
         "\"action\" (snapshot, find, click, type, press, exec, wait, scroll, navigate, sleep, ...) and its parameters.",
         {"steps": {"type": "array", "items": {"type": "object"}}, "stop_on_error": {"type": "boolean"}}, ["steps"]),
    tool("browser_cdp", None,
         "Raw Chrome DevTools Protocol. Send a command (method, params); keep_attached=true keeps the debugger on "
         "and records events, read them with events=true (method filters by prefix, since=last_seq); "
         "detach=true detaches. Example: method Network.enable with keep_attached, then events=true.",
         {"method": {"type": "string"}, "params": {"type": "object"}, "keep_attached": {"type": "boolean"},
          "events": {"type": "boolean"}, "since": {"type": "integer"}, "limit": {"type": "integer"},
          "clear": {"type": "boolean"}, "detach": {"type": "boolean"}}, destructive=True),
]
BY_NAME = {t["name"]: t for t in TOOLS}

TAB_DO = {"activate": ("activate", {}), "close": ("close", {}), "duplicate": ("duplicate", {}),
          "pin": ("pin", {"value": True}), "unpin": ("pin", {"value": False}),
          "mute": ("mute", {"value": True}), "unmute": ("mute", {"value": False}),
          "zoom": ("zoom", {}), "move": ("move", {}), "discard": ("discard", {}),
          "group": ("group", {}), "ungroup": ("ungroup", {}), "groups": ("groups", {})}

_server_checked = threading.Event()
_start_lock = threading.Lock()


def ensure_server():
    with _start_lock:
        return start_server()


def text_block(obj):
    return {"type": "text", "text": obj if isinstance(obj, str) else json.dumps(obj, ensure_ascii=False, indent=1)}


def prepare(bridge):
    notes, extra = [], {}
    st = bridge.status()
    if not st.get("ok"):
        if not ensure_server():
            return notes, {"error": "The bridge server could not be started",
                           "hint": "Run start.bat in the AI Chrome Bridge folder to see why"}, extra
        notes.append("The bridge server was not running, so it was started.")
        st = bridge.status()
        if not st.get("extension_connected"):
            extra["connect_wait"] = 15
        _server_checked.set()
    elif not _server_checked.is_set():
        _server_checked.set()
        if st.get("server_version") != VERSION:
            r = restart_server(bridge)
            notes.append(f"Restarted the outdated bridge server (v{r.get('previous_version')} -> "
                         f"v{r.get('server_version')})." if r.get("ok") else
                         f"Bridge server v{st.get('server_version')} is outdated and could not be restarted: "
                         f"{r.get('error')}")
            st = bridge.status()
    if st.get("ok") and not st.get("extension_connected"):
        n = chrome_processes()
        if n == 0:
            if not AUTO_LAUNCH:
                return notes, {"error": "Chrome is not running",
                               "hint": "Call browser_launch to start it (auto-launch is off: AIB_AUTO_LAUNCH=0)"}, extra
            r = launch_chrome()
            if not r.get("ok"):
                return notes, {"error": f"Chrome is not running and could not be started: {r.get('error')}",
                               "hint": r.get("hint")}, extra
            notes.append("Chrome was not running, so it was started.")
            extra["connect_wait"] = 30
        else:
            extra["connect_wait"] = max(extra.get("connect_wait", 0), 8)
    return notes, None, extra


def wait_connected(bridge, seconds):
    end = time.time() + seconds
    while time.time() < end:
        st = bridge.status()
        if st.get("ok") and st.get("extension_connected"):
            return st
        time.sleep(0.5)
    return bridge.status()


def outdated_hint(res):
    err = str(res.get("error", ""))
    if err.startswith("Unknown action") or "Unknown page method" in err:
        res["hint"] = (f"The Chrome extension is older than this MCP server (v{VERSION}). Reload it: "
                       "browser_restart target=extension, or the Reload button for AI Chrome Bridge in "
                       "chrome://extensions (needed once when upgrading from v3.2 or older).")
    return res


def tool_status(bridge, args):
    ensure_server()
    out = diagnose(bridge)
    if args.get("log"):
        out["server_log"] = bridge.server_log(int(args["log"])).get("lines")
    return [text_block(out)], False


def tool_launch(bridge, args):
    ensure_server()
    before = chrome_processes()
    r = launch_chrome(args.get("url"), args.get("profile_directory"), bool(args.get("new_window")))
    if not r.get("ok"):
        return [text_block(r)], True
    st = wait_connected(bridge, float(args.get("wait_s") or 20))
    out = {"launched": True, "chrome_was_running": bool(before), "extension_connected": bool(st.get("extension_connected"))}
    if not st.get("extension_connected"):
        out["hint"] = ("Chrome started but the extension has not connected yet: check AI Chrome Bridge is enabled in "
                       "chrome://extensions for this profile.")
    return [text_block(out)], not st.get("extension_connected")


def tool_restart(bridge, args):
    target = args.get("target") or "server"
    out, failed = {}, False
    if target in ("server", "both"):
        r = restart_server(bridge)
        out["server"] = r
        failed |= not r.get("ok")
        if r.get("ok"):
            wait_connected(bridge, 10)
    if target in ("extension", "both"):
        res = bridge.raw("reload_extension", connect_wait=5)
        if not res.get("ok"):
            out["extension"] = outdated_hint(res)
            failed = True
        else:
            time.sleep(1.5)
            st = wait_connected(bridge, 15)
            out["extension"] = {"reloaded": True, "connected": bool(st.get("extension_connected")),
                                "versions": [p.get("version") for p in st.get("profiles") or []]}
    return [text_block(out)], failed


def save_file(name, default_name, b64):
    path = safe_save_path(name, default_name)
    with open(path, "xb") as f:
        f.write(base64.b64decode(b64))
    return path


def call_tool(bridge, name, args):
    spec = BY_NAME.get(name)
    if not spec:
        return [text_block(f"Unknown tool {name}")], True
    args = {k: v for k, v in (args or {}).items() if v is not None}
    if name == "browser_status":
        return tool_status(bridge, args)
    if name == "browser_launch":
        return tool_launch(bridge, args)
    if name == "browser_restart":
        return tool_restart(bridge, args)

    want_snapshot = bool(args.pop("snapshot", False))
    save_path = args.pop("path", None) if name in ("browser_screenshot", "browser_pdf") else None
    if name == "browser_screenshot":
        args.setdefault("max_width", 1280)
        if not args["max_width"]:
            args.pop("max_width")
    elif name == "browser_record":
        args["op"] = args.pop("do")
    action = spec["action"]
    if name == "browser_history":
        action = args.pop("go")
    elif name == "browser_tab":
        do = args.pop("do")
        if do not in TAB_DO:
            return [text_block(f"Unknown do={do}")], True
        action, fixed = TAB_DO[do]
        args.update(fixed)
    elif name == "browser_window":
        do = args.pop("do")
        if do == "list":
            action = "windows"
        else:
            action = "window"
            args["op"] = do
    elif name == "browser_text":
        action = "html" if args.pop("html", False) else "text"
    elif name == "browser_storage":
        kind = args.pop("kind", "local")
        if kind == "cookies":
            action = "cookies"
            if "key" in args:
                args["name"] = args.pop("key")
            args.pop("frame_id", None)
        else:
            action = "storage"
            args["kind"] = kind
    elif name == "browser_cdp":
        if args.pop("events", False):
            action = "cdp_events"
        elif args.pop("detach", False):
            action = "cdp_detach"
        else:
            action = "cdp"
            if not args.get("method"):
                return [text_block({"error": '"method" is required (or events=true / detach=true)'})], True
    elif name == "browser_exec":
        args.setdefault("max_bytes", 200000)

    notes, err, extra = prepare(bridge)
    if err:
        return [text_block({**err, **({"notes": notes} if notes else {})})], True
    res = bridge.raw(action, **extra, **args)
    if (not res.get("ok") and str(res.get("error", "")).startswith("Bridge server not reachable")
            and not bridge.status().get("ok")):
        if ensure_server():
            notes.append("The bridge server was not running, so it was started.")
            res = bridge.raw(action, **{"connect_wait": 15, **extra}, **args)
    if not res.get("ok"):
        out = {k: res[k] for k in ("error", "hint", "result") if k in res}
        if notes:
            out["notes"] = notes
        return [text_block(outdated_hint(out))], True

    blocks = []
    result = res.get("result")
    tab = res.get("tab") or {}
    if action == "screenshot":
        blocks.append({"type": "image", "data": result["base64"], "mimeType": result["mime"]})
        meta = {k: result[k] for k in ("viewport", "note", "size", "element") if result.get(k)}
        if save_path:
            ext = "jpg" if result["mime"] == "image/jpeg" else "png"
            try:
                meta["saved_to"] = save_file(save_path, time.strftime(f"shot-%Y%m%d-%H%M%S.{ext}"), result["base64"])
            except ValueError as e:
                meta["save_error"] = str(e)
        if meta:
            blocks.append(text_block(meta))
    elif action == "pdf":
        try:
            path = save_file(save_path, time.strftime("page-%Y%m%d-%H%M%S.pdf"), result["base64"])
        except ValueError as e:
            return [text_block({"error": str(e)})], True
        blocks.append(text_block({"saved_to": path, "bytes": os.path.getsize(path), "tab": tab}))
    elif action == "record":
        out = {k: v for k, v in result.items() if k != "batch"}
        if result.get("batch"):
            out["note"] = "Replay with browser_batch steps=batch (adjust text, add waits if pages are slow)."
            out["batch"] = result["batch"]
        blocks.append(text_block(out))
    elif action == "snapshot":
        blocks.append(text_block(format_snapshot(result) + f"\n\n(tab {tab.get('id')})"))
    elif action == "tabs":
        blocks.append(text_block(format_tabs(result) + (f"\nwarnings: {res['warnings']}" if res.get("warnings") else "")))
    elif action == "find":
        blocks.append(text_block(format_find(result) + f"\n(tab {tab.get('id')})"))
    elif action == "network":
        blocks.append(text_block(format_network(result) + f"\n(tab {tab.get('id')})"))
    elif action == "console":
        blocks.append(text_block(format_console(result) + f"\n(tab {tab.get('id')})"))
    elif action in ("text",) and isinstance(result, dict):
        suffix = f"\n…[truncated: {result.get('length')} chars total, raise max_chars]" if result.get("truncated") else ""
        blocks.append(text_block(f"{tab.get('title', '')} | {tab.get('url', '')}\n\n{result.get('text', '')}{suffix}"))
    else:
        out = {"result": result}
        if tab:
            out["tab"] = tab
        if res.get("via"):
            out["via"] = res["via"]
        blocks.append(text_block(out))
    if notes:
        blocks.append(text_block("note: " + " ".join(notes)))

    if want_snapshot:
        time.sleep(0.35)
        target = {"tab_id": tab["id"]} if tab.get("id") is not None else {
            k: args[k] for k in ("tab", "tab_id") if k in args}
        snap_args = dict(target)
        if args.get("profile"):
            snap_args["profile"] = args["profile"]
        if args.get("frame_id") is not None:
            snap_args["frame_id"] = args["frame_id"]
        snap = bridge.raw("snapshot", diff=True, **snap_args)
        if snap.get("ok"):
            blocks.append(text_block("Page after the action:\n" + format_snapshot(snap["result"])))
        else:
            blocks.append(text_block({"snapshot_error": snap.get("error"), "hint": snap.get("hint")}))
    return blocks, False


def main():
    bridge = Bridge()
    stdin = sys.stdin.buffer
    stdout = sys.stdout.buffer
    lock = threading.Lock()
    pool = ThreadPoolExecutor(max_workers=8)

    def send(msg):
        data = json.dumps(msg, ensure_ascii=False).encode("utf-8") + b"\n"
        with lock:
            stdout.write(data)
            stdout.flush()

    def run_tool(mid, params):
        try:
            content, is_error = call_tool(bridge, params.get("name"), params.get("arguments"))
            send({"jsonrpc": "2.0", "id": mid, "result": {"content": content, "isError": is_error}})
        except Exception as e:
            send({"jsonrpc": "2.0", "id": mid, "result": {
                "content": [text_block(f"Internal error in {params.get('name')}: {type(e).__name__}: {e}")],
                "isError": True}})

    for raw in stdin:
        raw = raw.strip()
        if not raw:
            continue
        try:
            msg = json.loads(raw)
        except ValueError:
            send({"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "Parse error"}})
            continue
        if not isinstance(msg, dict):
            continue
        method, mid = msg.get("method"), msg.get("id")
        if mid is None:
            continue
        try:
            if method == "initialize":
                result = {
                    "protocolVersion": (msg.get("params") or {}).get("protocolVersion", "2025-06-18"),
                    "capabilities": {"tools": {}},
                    "serverInfo": {"name": SERVER_NAME, "version": VERSION},
                    "instructions": "Controls the user's real Chrome browser. Start with browser_snapshot (or "
                                    "browser_find) to see the page, then act on elements by ref; add snapshot=true "
                                    "to an action to see the result in the same call. If anything fails, "
                                    "browser_status explains why. Developed by Taz.",
                }
            elif method == "tools/list":
                result = {"tools": [{k: t[k] for k in ("name", "description", "inputSchema", "annotations")}
                                    for t in TOOLS]}
            elif method == "tools/call":
                pool.submit(run_tool, mid, msg.get("params") or {})
                continue
            elif method == "ping":
                result = {}
            else:
                send({"jsonrpc": "2.0", "id": mid, "error": {"code": -32601, "message": f"Method not found: {method}"}})
                continue
            send({"jsonrpc": "2.0", "id": mid, "result": result})
        except Exception as e:
            send({"jsonrpc": "2.0", "id": mid, "error": {"code": -32603, "message": str(e)}})
    pool.shutdown(wait=True)


if __name__ == "__main__":
    main()
