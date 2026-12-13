from __future__ import annotations

import argparse
import asyncio
import base64
import hashlib
import hmac
import json
import os
import secrets
import struct
import sys
import time
import uuid
from collections import deque

VERSION = "1.0"
AIB_HOME = os.environ.get("AIB_HOME") or os.path.join(os.path.expanduser("~"), ".aib")
TOKEN_FILE = os.path.join(AIB_HOME, "token")
CONFIG_FILE = os.path.join(AIB_HOME, "config.json")
WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
MAX_BODY = 16 * 1024 * 1024
MAX_WS_MSG = 96 * 1024 * 1024
HEARTBEAT_TIMEOUT = 65
REASONS = {200: "OK", 400: "Bad Request", 403: "Forbidden", 404: "Not Found", 410: "Gone",
           413: "Payload Too Large", 502: "Bad Gateway", 503: "Service Unavailable", 504: "Gateway Timeout"}

ACTIONS_HELP = {
    "profiles": "Several Chrome profiles can be connected at once. Commands go to the profile whose window was "
                "focused last; pass profile (its name from GET /status) to pick one. tabs lists every profile's tabs.",
    "targeting": "Every page action accepts tab_id (number) or tab (substring of URL/title). "
                 "Default: active tab of the last focused window. Elements are targeted with "
                 "ref (from snapshot), selector (CSS, pierces open shadow DOM), or find (visible text); "
                 "optional index picks the Nth match.",
    "privacy": "With privacy protection on (default) password, one-time-code and card field values, secret-looking "
               "keys, URL parameters and card numbers are hidden in every result, and private sites cannot be read.",
    "access": "The user picks Full, Ask first or Read only in the extension popup; blocked actions return an error.",
    "frames": "Page actions that run in the page (snapshot, find, click, type, text, ...) accept frame_id "
              "(from page_info) to work inside an iframe. Refs belong to their frame.",
    "common": "timeout (seconds, default 30) applies to every command; connect_wait (seconds) caps how long to "
              "wait for the extension to connect.",
    "actions": {
        "ping": "Check the extension is alive.",
        "tabs": "query, window_id -> list tabs (id, url, title, active, focused, status, pinned, audible, ...).",
        "windows": "List browser windows with their size, state and active tab.",
        "window": "op=new|close|focus|resize|maximize|minimize|fullscreen|normal, window_id (default: target tab's), "
                  "url, incognito, width, height, left, top.",
        "open": "url, active=true, wait=true, reuse=false (focus an existing tab with that URL), new_window, "
                "incognito, pinned, index, window_id -> open a new tab.",
        "navigate": "url, wait=true -> load a URL in the target tab.",
        "reload | back | forward": "wait=true; reload accepts hard=true.",
        "activate": "Focus the target tab and its window.",
        "close": "Close the target tab, or tab_ids=[...], or every tab matching match=TEXT, or others=true "
                 "(other unpinned tabs in its window).",
        "duplicate | discard": "Duplicate the target tab / unload it from memory.",
        "pin | mute": "value=true|false (default true).",
        "zoom": "level (e.g. 1.25) or reset=true; no args returns the current zoom.",
        "move": "index, window_id -> move the target tab.",
        "snapshot": "max_elements=250, text_chars=3000, viewport_only=false, within (CSS selector), diff=true (only "
                    "what changed since the last snapshot) -> interactive "
                    "elements with refs + page text. START HERE.",
        "find": "find (text) | selector | role, limit=30, include_hidden -> matching elements with refs (cheap snapshot).",
        "inspect": "ref|selector|find -> tag, attributes, box, visibility, what covers it, key computed styles, "
                   "a unique CSS selector. Use it to debug clicks that do nothing.",
        "page_info": "Tab/load state, readyState, frames (ids for frame_id), timing (TTFB, DCL, load, LCP, CLS), "
                     "resources, memory, DOM size, pending/failed requests, console error count.",
        "exec": "code -> run JS in the page (async OK; a bare expression is returned automatically). "
                "mode=auto|main|cdp (auto falls back to CDP when page CSP blocks eval), all_frames, frame_id, max_bytes.",
        "click": "ref|selector|find, or x+y (CSS px, trusted). trusted=false, double, button=left|right|middle, wait_nav.",
        "hover": "ref|selector|find, trusted=false.",
        "type": "text, ref|selector|find (default: focused element), clear=true, enter=false, trusted=false, wait_nav.",
        "press": "key e.g. Enter, Escape, Tab, ArrowDown, Control+a; optional ref|selector|find to focus first; "
                 "repeat; trusted=true (false = synthetic events, no debugger bar).",
        "select": "ref|selector|find, value (option value or label) for <select>.",
        "scroll": "to=top|bottom, y, by (px), or ref|selector|find to scroll into view; container to pick the scroller.",
        "drag": "source ref|selector|find (or x,y) -> to_ref|to_selector|to_find (or to_x,to_y); html5=true for "
                "synthetic HTML5 drag-and-drop events.",
        "upload": "files=[absolute paths], ref|selector|find of the <input type=file> (or of the button next to it).",
        "dialog": "accept=true|false, text -> answer an open alert/confirm/prompt; or auto=accept|dismiss|off to "
                  "answer future dialogs on this page automatically. Lists dialogs seen.",
        "wait": "selector|find|text|url_includes|title_includes|load|network_idle|js, gone=false, visible=true, "
                "idle_ms=500, timeout_ms=10000.",
        "text": "selector, max_chars=20000 -> visible text.",
        "html": "selector, max_chars=50000, outer=true -> HTML.",
        "screenshot": "full_page=false, format=png|jpeg, quality, ref|selector|find (crop to element), max_width "
                      "(downscale) -> base64 image (+ viewport/dpr).",
        "console": "since=0, clear=false, levels=[...], limit -> captured console messages and page errors.",
        "network": "since=0, errors_only, url_includes, types=[xhr,fetch,script,...], pending_only, clear, limit, "
                   "capture=true|false (record bodies through the debugger) "
                   "-> requests seen in the tab (method, status, type, ms, size, error).",
        "cookies": "op=get|set|remove|clear, name, value, url (default: tab URL), domain, path, secure, http_only, "
                   "expires (unix s).",
        "storage": "kind=local|session, op=get|set|remove|clear, key, value.",
        "cdp": "method, params, keep_attached=false -> raw Chrome DevTools Protocol command on the tab. "
               "keep_attached also records CDP events.",
        "cdp_events": "since, method (prefix), clear, limit -> CDP events recorded after cdp keep_attached=true.",
        "cdp_detach": "Detach the debugger from the tab now.",
        "batch": "steps=[{action...}, ...], stop_on_error=true -> run several actions in one round trip.",
        "sleep": "ms -> pause (useful inside batch).",
        "network_body": "seq or url_includes, max_chars -> response body (+ headers when capturing). Exact bodies need "
                        "network capture=true before the request; otherwise GET requests are fetched again.",
        "record": "op=start|stop|status|clear -> record the user's clicks and typing as batch steps to replay.",
        "downloads": "op=list|wait|download, id, url, filename, limit, timeout_ms.",
        "group | ungroup | groups": "tab_ids or target tab, title, color, collapsed, group_id -> tab groups.",
        "pdf": "landscape, background=true, scale -> PDF of the page (base64).",
        "emulate": "device=iphone|pixel|ipad|laptop|desktop or width, height, dpr, mobile; reset=true to stop.",
        "reload_extension": "Restart the Chrome extension (after updating its files).",
    },
}

LOG = deque(maxlen=400)


def log(msg: str) -> None:
    line = time.strftime("[%H:%M:%S] ") + msg
    LOG.append(line)
    try:
        print(line, flush=True)
    except (OSError, ValueError):
        pass


class WSClosed(Exception):
    pass


class ExtensionGone(Exception):
    pass


def _unmask(data: bytes, mask: bytes) -> bytes:
    n = len(data)
    if not n:
        return b""
    key = (mask * (n // 4 + 1))[:n]
    return (int.from_bytes(data, "little") ^ int.from_bytes(key, "little")).to_bytes(n, "little")


class WebSocket:

    def __init__(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter):
        self.reader = reader
        self.writer = writer
        self._wlock = asyncio.Lock()
        self.closed = False

    async def _write_frame(self, opcode: int, payload: bytes) -> None:
        if self.closed:
            raise WSClosed("closed")
        n = len(payload)
        if n < 126:
            head = struct.pack("!BB", 0x80 | opcode, n)
        elif n < 65536:
            head = struct.pack("!BBH", 0x80 | opcode, 126, n)
        else:
            head = struct.pack("!BBQ", 0x80 | opcode, 127, n)
        async with self._wlock:
            self.writer.write(head + payload)
            await self.writer.drain()

    async def send_json(self, obj) -> None:
        await self._write_frame(0x1, json.dumps(obj, separators=(",", ":"), ensure_ascii=False).encode("utf-8"))

    async def recv_json(self):
        while True:
            text = await self._recv_message()
            try:
                return json.loads(text)
            except ValueError:
                continue

    async def _recv_message(self) -> str:
        parts, total = [], 0
        while True:
            b1, b2 = await self.reader.readexactly(2)
            fin, opcode, n = b1 & 0x80, b1 & 0x0F, b2 & 0x7F
            if n == 126:
                (n,) = struct.unpack("!H", await self.reader.readexactly(2))
            elif n == 127:
                (n,) = struct.unpack("!Q", await self.reader.readexactly(8))
            if total + n > MAX_WS_MSG:
                await self.close(1009)
                raise WSClosed("message too big")
            mask = await self.reader.readexactly(4) if b2 & 0x80 else b""
            payload = await self.reader.readexactly(n) if n else b""
            if mask:
                payload = _unmask(payload, mask)
            if opcode == 0x8:
                await self.close()
                raise WSClosed("peer closed")
            if opcode == 0x9:
                await self._write_frame(0xA, payload)
                continue
            if opcode == 0xA:
                continue
            total += n
            parts.append(payload)
            if fin:
                return b"".join(parts).decode("utf-8", "replace")

    async def close(self, code: int = 1000) -> None:
        if self.closed:
            return
        try:
            await asyncio.wait_for(self._write_frame(0x8, struct.pack("!H", code)), 2)
        except Exception:
            pass
        self.closed = True
        try:
            self.writer.close()
        except Exception:
            pass


async def read_request(reader: asyncio.StreamReader):
    line = await reader.readline()
    if not line:
        return None
    parts = line.decode("latin-1").rstrip("\r\n").split(" ")
    if len(parts) < 2:
        raise ValueError("bad request line")
    method, target = parts[0].upper(), parts[1]
    headers = {}
    for _ in range(100):
        h = await reader.readline()
        if h in (b"\r\n", b"\n", b""):
            break
        k, _, v = h.decode("latin-1").partition(":")
        headers[k.strip().lower()] = v.strip()
    n = int(headers.get("content-length") or 0)
    if n > MAX_BODY:
        raise OverflowError("body too large")
    body = await reader.readexactly(n) if n else b""
    return method, target, headers, body


async def respond(writer: asyncio.StreamWriter, status: int, obj) -> None:
    body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
    head = (f"HTTP/1.1 {status} {REASONS.get(status, '')}\r\n"
            "Content-Type: application/json; charset=utf-8\r\n"
            f"Content-Length: {len(body)}\r\n"
            "Cache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n")
    try:
        writer.write(head.encode("latin-1") + body)
        await writer.drain()
    except (ConnectionError, OSError):
        pass
    finally:
        try:
            writer.close()
        except Exception:
            pass


def describe(cmd: dict) -> str:
    parts = [str(cmd.get("action"))]
    for k in ("ref", "selector", "find", "key", "url", "method"):
        if cmd.get(k) is not None:
            parts.append(f"{k}={str(cmd[k])[:50]}")
    if cmd.get("tab") or cmd.get("tab_id") is not None:
        parts.append(f"tab={cmd.get('tab_id', cmd.get('tab'))}")
    return " ".join(parts)


class Conn:
    def __init__(self, ws: WebSocket, ext_id: str):
        self.ws = ws
        self.ext_id = ext_id
        self.profile_id = None
        self.name = None
        self.version = None
        self.actions = None
        self.windows = None
        self.connected_since = self.last_seen = time.time()
        self.focused_at = 0.0

    @property
    def label(self) -> str:
        return self.name or (self.profile_id or self.ext_id)[:8]

    def info(self, active: bool) -> dict:
        out = {"profile": self.label, "profile_id": self.profile_id, "extension_id": self.ext_id,
               "version": self.version, "active": active, "connected_for_s": round(time.time() - self.connected_since)}
        if self.windows is not None:
            out["windows"] = self.windows
        if self.actions is None:
            out["stale_code"] = True
        return out


NOT_FOUND = ("No tab with id", "No tab matching")


class Bridge:
    def __init__(self, port: int, extension_ids: set, token: str | None):
        self.port = port
        self.extension_ids = extension_ids
        self.token = token
        self.allowed_hosts = {f"127.0.0.1:{port}", f"localhost:{port}", f"[::1]:{port}"}
        self.conns: list[Conn] = []
        self.connected = asyncio.Event()
        self.pending: dict[str, tuple[asyncio.Future, Conn]] = {}
        self.started = time.time()
        self.stats = {"ok": 0, "error": 0}
        self._warned_v2 = False

    def ordered(self) -> list[Conn]:
        return sorted(self.conns, key=lambda c: (c.windows != 0, c.focused_at, c.connected_since), reverse=True)

    async def run_extension(self, ws: WebSocket, origin: str) -> None:
        conn = Conn(ws, origin.split("://", 1)[1])
        self.conns.append(conn)
        self.connected.set()
        try:
            while True:
                msg = await ws.recv_json()
                conn.last_seen = time.time()
                if not isinstance(msg, dict):
                    continue
                kind = msg.get("type")
                if kind == "result":
                    entry = self.pending.pop(str(msg.get("id")), None)
                    if entry and not entry[0].done():
                        entry[0].set_result(msg)
                elif kind == "ping":
                    await ws.send_json({"type": "pong", "t": time.time()})
                elif kind == "focus":
                    conn.focused_at = time.time()
                elif kind == "hello":
                    first = conn.profile_id is None
                    conn.profile_id = msg.get("profile_id") or conn.profile_id
                    conn.name = (msg.get("profile_name") or "").strip() or None
                    conn.version = msg.get("version")
                    if isinstance(msg.get("actions"), list):
                        conn.actions = msg["actions"]
                    if isinstance(msg.get("windows"), int):
                        conn.windows = msg["windows"]
                    for other in [c for c in self.conns if c is not conn and c.profile_id == conn.profile_id
                                  and c.ext_id == conn.ext_id]:
                        asyncio.ensure_future(other.ws.close(4000))
                    if msg.get("focused"):
                        conn.focused_at = time.time()
                    if first:
                        log(f"Profile '{conn.label}' connected (extension v{conn.version}, {len(self.conns)} profile(s) online)")
        except (WSClosed, asyncio.IncompleteReadError, ConnectionError, OSError):
            pass
        finally:
            for cid, (fut, owner) in list(self.pending.items()):
                if owner is conn:
                    self.pending.pop(cid, None)
                    if not fut.done():
                        fut.set_exception(ExtensionGone())
            if conn in self.conns:
                self.conns.remove(conn)
                log(f"Profile '{conn.label}' disconnected ({len(self.conns)} profile(s) online)")
            if not self.conns:
                self.connected.clear()
            await ws.close()

    async def watchdog(self) -> None:
        while True:
            await asyncio.sleep(1)
            for conn in list(self.conns):
                if time.time() - conn.last_seen > HEARTBEAT_TIMEOUT:
                    log(f"Profile '{conn.label}' heartbeat lost; dropping connection")
                    await conn.ws.close(4001)

    async def send(self, conn: Conn, cmd: dict, deadline: float):
        loop = asyncio.get_running_loop()
        cid = uuid.uuid4().hex[:12]
        fut = loop.create_future()
        self.pending[cid] = (fut, conn)
        try:
            remaining = max(0.5, deadline - loop.time())
            await conn.ws.send_json({"type": "cmd", "id": cid, "cmd": cmd, "timeout_ms": int(remaining * 1000)})
            msg = await asyncio.wait_for(fut, remaining)
        finally:
            self.pending.pop(cid, None)
        msg.pop("type", None)
        msg.pop("id", None)
        msg["profile"] = conn.label
        return msg

    async def execute(self, cmd: dict):
        loop = asyncio.get_running_loop()
        try:
            timeout = min(max(float(cmd.pop("timeout", 30)), 1.0), 600.0)
        except (TypeError, ValueError):
            return 400, {"ok": False, "error": '"timeout" must be a number of seconds'}
        try:
            connect_wait = min(max(float(cmd.pop("connect_wait", 35)), 0.0), timeout)
        except (TypeError, ValueError):
            connect_wait = min(35.0, timeout)
        deadline = loop.time() + timeout
        if not self.connected.is_set():
            try:
                await asyncio.wait_for(self.connected.wait(), max(connect_wait, 0.05))
            except asyncio.TimeoutError:
                return 503, {"ok": False, "error": "Chrome extension is not connected",
                             "hint": "Open Chrome with 'AI Chrome Bridge' enabled (reload it in chrome://extensions "
                                     "after updating). Its popup shows the connection state."}
        want = cmd.pop("profile", None)
        for _ in range(20):
            if all(c.profile_id for c in self.conns):
                break
            await asyncio.sleep(0.1)
        conns = self.ordered()
        if want:
            q = str(want).lower()
            conns = [c for c in conns if q in c.label.lower() or q == (c.profile_id or "").lower()]
            if not conns:
                return 404, {"ok": False, "error": f"No connected profile matching \"{want}\"",
                             "hint": "Profiles online: " + ", ".join(c.label for c in self.ordered())}
        if not conns:
            return 503, {"ok": False, "error": "Chrome extension is not connected"}
        t0 = time.perf_counter()
        try:
            if cmd.get("action") in ("tabs", "windows") and not want and len(conns) > 1:
                results = await asyncio.gather(*(self.send(c, cmd, deadline) for c in conns), return_exceptions=True)
                items, errors = [], []
                for conn, r in zip(conns, results):
                    if isinstance(r, dict) and r.get("ok"):
                        items += [{**t, "profile": conn.label} for t in r.get("result") or []]
                    else:
                        errors.append(f"{conn.label}: {r.get('error') if isinstance(r, dict) else type(r).__name__}")
                msg = {"ok": True, "result": items}
                if errors:
                    msg["warnings"] = errors
            else:
                msg = None
                for i, conn in enumerate(conns):
                    msg = await self.send(conn, cmd, deadline)
                    retry = not msg.get("ok") and str(msg.get("error", "")).startswith(NOT_FOUND)
                    if not retry or i == len(conns) - 1 or (cmd.get("tab") is None and cmd.get("tab_id") is None):
                        break
        except asyncio.TimeoutError:
            return 504, {"ok": False, "error": f"Timed out after {timeout:g}s waiting for Chrome",
                         "hint": 'Raise "timeout", or check that the page is responsive'}
        except (ExtensionGone, WSClosed, ConnectionError, OSError):
            return 502, {"ok": False, "error": "Chrome extension disconnected while running the command",
                         "hint": "Retry; the extension reconnects automatically"}
        msg["ms"] = round((time.perf_counter() - t0) * 1000)
        return 200, msg

    def status(self) -> dict:
        conns = self.ordered()
        return {
            "ok": True,
            "server_version": VERSION,
            "extension_connected": bool(conns),
            "active_profile": conns[0].label if conns else None,
            "profiles": [c.info(i == 0) for i, c in enumerate(conns)],
            "uptime_s": round(time.time() - self.started),
            "commands": dict(self.stats),
            "in_flight": len(self.pending),
        }

    async def handle(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            req = await asyncio.wait_for(read_request(reader), 15)
        except OverflowError:
            return await respond(writer, 413, {"ok": False, "error": "Request body too large"})
        except Exception:
            writer.close()
            return
        if req is None:
            writer.close()
            return
        method, target, headers, body = req
        path = target.split("?", 1)[0]

        if headers.get("host", "").lower() not in self.allowed_hosts:
            return await respond(writer, 403, {"ok": False, "error": "Invalid Host header"})

        origin = headers.get("origin")

        if path == "/ws":
            if headers.get("upgrade", "").lower() != "websocket" or "sec-websocket-key" not in headers:
                return await respond(writer, 400, {"ok": False, "error": "Expected a WebSocket upgrade"})
            if not origin or not origin.startswith("chrome-extension://"):
                log(f"Refused WebSocket from origin {origin!r}")
                return await respond(writer, 403, {"ok": False, "error": "Forbidden origin"})
            ext_id = origin.split("://", 1)[1]
            if not self.extension_ids:
                self.extension_ids = {ext_id}
                save_extension_id(ext_id)
                log(f"Pinned extension id {ext_id}: other extensions are refused from now on")
            if ext_id not in self.extension_ids:
                log(f"Refused WebSocket from unexpected extension {origin}; run install.py if you moved the extension")
                return await respond(writer, 403, {"ok": False, "error": "Extension id not allowed"})
            accept = base64.b64encode(hashlib.sha1((headers["sec-websocket-key"] + WS_GUID).encode()).digest()).decode()
            writer.write(("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                          f"Sec-WebSocket-Accept: {accept}\r\n\r\n").encode())
            await writer.drain()
            await self.run_extension(WebSocket(reader, writer), origin)
            return

        if path == "/poll" and origin and origin.startswith("chrome-extension://"):
            if not self._warned_v2:
                self._warned_v2 = True
                log("Old v2 extension detected: reload 'AI Chrome Bridge' in chrome://extensions")
            await asyncio.sleep(5)
            return await respond(writer, 410, {"ok": False, "error": "Extension outdated; reload it"})

        if method == "GET" and path == "/status" and origin and origin.startswith("chrome-extension://"):
            return await respond(writer, 200, {"ok": True})

        site = headers.get("sec-fetch-site")
        if origin is not None or (site and site not in ("none",)):
            log(f"Blocked browser request to {path} from {origin or site}")
            return await respond(writer, 403, {"ok": False, "error": "Requests from web pages are not allowed"})

        authorized = self.token is None or hmac.compare_digest(headers.get("x-aib-token", ""), self.token)
        if not authorized:
            if method == "GET" and path == "/status":
                return await respond(writer, 200, {"ok": True, "server_version": VERSION, "auth_required": True,
                                                   "extension_connected": bool(self.conns)})
            return await respond(writer, 401, {"ok": False, "error": "Missing or wrong access token",
                                               "hint": f"Clients send the token from {TOKEN_FILE} as X-AIB-Token. "
                                                       "Restart your AI app so it loads the current chrome-bridge."})

        if method == "GET" and path in ("/", "/help"):
            return await respond(writer, 200, {"ok": True, "server_version": VERSION, **ACTIONS_HELP})
        if method == "GET" and path == "/status":
            return await respond(writer, 200, self.status())
        if method == "GET" and path == "/log":
            n = 50
            for part in target.partition("?")[2].split("&"):
                k, _, v = part.partition("=")
                if k == "n" and v.isdigit():
                    n = min(int(v), LOG.maxlen)
            return await respond(writer, 200, {"ok": True, "lines": list(LOG)[-n:]})
        if method == "POST" and path == "/shutdown":
            log("Shutdown requested over HTTP")
            await respond(writer, 200, {"ok": True, "stopping": True})
            asyncio.get_running_loop().call_later(0.2, os._exit, 0)
            return
        if method == "POST" and path == "/cmd":
            try:
                cmd = json.loads(body.decode("utf-8") or "{}")
            except (ValueError, UnicodeDecodeError) as e:
                return await respond(writer, 400, {"ok": False, "error": f"Invalid JSON: {e}"})
            if not isinstance(cmd, dict) or not cmd.get("action"):
                return await respond(writer, 400, {"ok": False, "error": 'Body must be a JSON object with "action"',
                                                   "hint": "GET /help lists actions"})
            label = describe(cmd)
            status, res = await self.execute(cmd)
            ok = bool(res.get("ok"))
            self.stats["ok" if ok else "error"] += 1
            note = f"OK {res.get('ms', '')}ms" if ok else f"FAIL {res.get('error', '')}"[:160]
            log(f"{label} -> {note}")
            return await respond(writer, status, res)
        return await respond(writer, 404, {"ok": False, "error": f"Unknown endpoint {method} {path}",
                                           "hint": "Use POST /cmd, GET /status, GET /help, GET /log or POST /shutdown"})


def load_token() -> str:
    try:
        with open(TOKEN_FILE, encoding="utf-8") as f:
            token = f.read().strip()
        if len(token) >= 32:
            return token
    except OSError:
        pass
    os.makedirs(AIB_HOME, exist_ok=True)
    token = secrets.token_hex(32)
    fd = os.open(TOKEN_FILE, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(token)
    return token


def load_extension_ids(cli_ids) -> set:
    ids = {i for i in (cli_ids or []) if i}
    try:
        with open(CONFIG_FILE, encoding="utf-8") as f:
            ids |= {str(i) for i in json.load(f).get("extension_ids") or []}
    except (OSError, ValueError, AttributeError):
        pass
    return ids


def save_extension_id(ext_id: str) -> None:
    try:
        try:
            with open(CONFIG_FILE, encoding="utf-8") as f:
                data = json.load(f)
        except (OSError, ValueError):
            data = {}
        if not isinstance(data, dict):
            data = {}
        ids = [i for i in data.get("extension_ids") or [] if isinstance(i, str)]
        if ext_id not in ids:
            data["extension_ids"] = ids + [ext_id]
            os.makedirs(AIB_HOME, exist_ok=True)
            with open(CONFIG_FILE, "w", encoding="utf-8") as f:
                json.dump(data, f, indent=2)
    except OSError as e:
        log(f"Could not save the pinned extension id: {e}")


async def amain(args) -> None:
    ids = load_extension_ids(args.extension_id)
    bridge = Bridge(args.port, ids, None if args.no_auth else load_token())
    try:
        server = await asyncio.start_server(bridge.handle, "127.0.0.1", args.port, limit=1 << 20)
    except OSError as e:
        print(f"Cannot listen on 127.0.0.1:{args.port} ({e}). Is another bridge server already running?")
        sys.exit(1)
    log(f"AI Chrome Bridge v{VERSION} - developed by Taz")
    log(f"Listening on http://127.0.0.1:{args.port}")
    if ids:
        log(f"Only accepting extension id(s): {', '.join(sorted(ids))}")
    log("Access token required" if bridge.token else "WARNING: access token check is off (--no-auth)")
    log("Waiting for the Chrome extension...")
    asyncio.ensure_future(bridge.watchdog())
    async with server:
        await server.serve_forever()


def main() -> None:
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(errors="replace")
        except Exception:
            pass
    p = argparse.ArgumentParser(description="AI Chrome Bridge server - developed by Taz")
    p.add_argument("--port", type=int, default=int(os.environ.get("AIB_PORT", 9333)))
    p.add_argument("--extension-id", action="append", default=[os.environ.get("AIB_EXTENSION_ID")],
                   help="only accept this Chrome extension id (repeatable; install.py also stores them)")
    p.add_argument("--no-auth", action="store_true", help="do not require the access token (not recommended)")
    args = p.parse_args()
    try:
        asyncio.run(amain(args))
    except KeyboardInterrupt:
        print("\nStopped.")


if __name__ == "__main__":
    main()
