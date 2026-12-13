import asyncio
import base64
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PORT = 9444
HOME = tempfile.mkdtemp(prefix="aib-test-")
SAVE = os.path.join(HOME, "saved")
ENV = dict(os.environ, AIB_PORT=str(PORT), AIB_URL=f"http://127.0.0.1:{PORT}", AIB_AUTO_LAUNCH="0",
           AIB_HOME=HOME, AIB_SAVE_DIR=SAVE)
os.environ.update(AIB_HOME=HOME, AIB_SAVE_DIR=SAVE)
sys.path.insert(0, ROOT)

PNG = base64.b64encode(b"\x89PNG\r\n\x1a\nfake").decode()
SNAPSHOT = {"url": "https://example.com/", "title": "Example", "viewport": {"width": 800, "height": 600, "dpr": 1},
            "scroll": {"y": 0, "max_y": 0}, "headings": ["H1: Example"],
            "elements": [{"ref": 1, "role": "link", "name": "More", "href": "/more"}],
            "total_interactive": 1, "omitted": 0, "text": "Example Domain"}
DIFF = {**SNAPSHOT, "diff": {"added": [{"ref": 2, "role": "button", "name": "Close"}], "changed": [], "removed": [],
                             "unchanged": 1, "new_text": "Dialog opened"}}
del DIFF["elements"]


def reply_for(cmd):
    a = cmd["action"]
    if a == "tabs":
        return {"ok": True, "result": [{"id": 5, "window": 1, "index": 0, "active": True, "focused": True,
                                        "title": "Example", "url": "https://example.com/", "pinned": True}]}
    if a == "snapshot":
        return {"ok": True, "result": DIFF if cmd.get("diff") else SNAPSHOT, "tab": {"id": 5}}
    if a == "network":
        return {"ok": True, "tab": {"id": 5}, "result": {"last_seq": 2, "matched": 1, "shown": 1, "pending": 0, "entries": [
            {"seq": 2, "at": "10:00:00.000", "method": "GET", "type": "xhr", "url": "https://example.com/api",
             "state": "done", "status": 500, "ms": 42, "bytes": 2048}]}}
    if a == "screenshot":
        return {"ok": True, "tab": {"id": 5}, "result": {"mime": "image/png", "base64": PNG, "size": {"width": 10, "height": 10}}}
    if a == "pdf":
        return {"ok": True, "tab": {"id": 5}, "result": {"mime": "application/pdf", "base64": base64.b64encode(b"%PDF-1.4").decode()}}
    if a == "record":
        return {"ok": True, "result": {"recording": False, "steps": 1, "batch": [{"action": "click", "find": "More"}]}}
    return {"ok": True, "result": {"echo": cmd}, "tab": {"id": 5}}


async def fake_extension(seen, stop):
    reader, writer = await asyncio.open_connection("127.0.0.1", PORT)
    key = base64.b64encode(os.urandom(16)).decode()
    writer.write((f"GET /ws HTTP/1.1\r\nHost: 127.0.0.1:{PORT}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                  f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\nOrigin: chrome-extension://testid\r\n\r\n").encode())
    await writer.drain()
    while (await reader.readline()) not in (b"\r\n", b""):
        pass

    def frame(obj):
        p = json.dumps(obj).encode()
        m = os.urandom(4)
        n = len(p)
        head = bytes([0x81, 0x80 | n]) if n < 126 else bytes([0x81, 0x80 | 126]) + n.to_bytes(2, "big")
        return head + m + bytes(b ^ m[i % 4] for i, b in enumerate(p))

    writer.write(frame({"type": "hello", "version": "1.0", "profile_id": "p1", "profile_name": "Test", "focused": True,
                        "windows": 1, "actions": ["tabs", "snapshot"]}))
    await writer.drain()
    try:
        while not stop.is_set():
            b1, b2 = await reader.readexactly(2)
            n = b2 & 0x7F
            if n == 126:
                n = int.from_bytes(await reader.readexactly(2), "big")
            elif n == 127:
                n = int.from_bytes(await reader.readexactly(8), "big")
            msg = json.loads(await reader.readexactly(n))
            if msg.get("type") != "cmd":
                continue
            seen.append(msg["cmd"])
            writer.write(frame({"type": "result", "id": msg["id"], **reply_for(msg["cmd"])}))
            await writer.drain()
    except (asyncio.IncompleteReadError, ConnectionError, OSError):
        pass


class Run:
    def __init__(self):
        self.fails = 0

    def check(self, label, cond, detail=""):
        print(("PASS " if cond else "FAIL ") + label + ("" if cond else f"  -> {str(detail)[:400]}"))
        self.fails += not cond


def main():
    t = Run()
    srv = subprocess.Popen([sys.executable, os.path.join(ROOT, "start.py"), "--port", str(PORT)], env=ENV,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    time.sleep(1.0)
    seen, stop = [], threading.Event()
    threading.Thread(target=lambda: asyncio.run(fake_extension(seen, stop)), daemon=True).start()
    time.sleep(0.5)

    try:
        req = urllib.request.Request(f"http://127.0.0.1:{PORT}/cmd", data=b'{"action":"tabs"}', method="POST",
                                     headers={"Content-Type": "application/json"})
        urllib.request.build_opener(urllib.request.ProxyHandler({})).open(req, timeout=5)
        t.check("request without token is refused", False, "accepted")
    except urllib.error.HTTPError as e:
        t.check("request without token is refused", e.code == 401, e.code)
    try:
        req = urllib.request.Request(f"http://127.0.0.1:{PORT}/cmd", data=b'{"action":"tabs"}', method="POST",
                                     headers={"Content-Type": "application/json", "Origin": "https://evil.example"})
        urllib.request.build_opener(urllib.request.ProxyHandler({})).open(req, timeout=5)
        t.check("request from a web page is refused", False, "accepted")
    except urllib.error.HTTPError as e:
        t.check("request from a web page is refused", e.code == 403, e.code)

    mcp = subprocess.Popen([sys.executable, os.path.join(ROOT, "aib_mcp.py")], env=ENV, stdin=subprocess.PIPE,
                           stdout=subprocess.PIPE)

    def rpc(i, method, params=None):
        mcp.stdin.write((json.dumps({"jsonrpc": "2.0", "id": i, "method": method, "params": params or {}}) + "\n").encode())
        mcp.stdin.flush()
        return json.loads(mcp.stdout.readline())

    def call(i, name, args=None):
        r = rpc(i, "tools/call", {"name": name, "arguments": args or {}})["result"]
        return r, "\n".join(c.get("text", "") for c in r["content"])

    r = rpc(1, "initialize", {"protocolVersion": "2025-06-18"})
    t.check("initialize reports v1.0", r["result"]["serverInfo"]["version"] == "1.0", r)
    tools = {x["name"]: x for x in rpc(2, "tools/list")["result"]["tools"]}
    t.check(f"tools/list ({len(tools)} tools, all annotated)", len(tools) >= 36 and all("annotations" in x for x in tools.values()))
    t.check("browser_wait is not marked read-only", tools["browser_wait"]["annotations"]["readOnlyHint"] is False)
    t.check("browser_screenshot is not marked read-only", tools["browser_screenshot"]["annotations"]["readOnlyHint"] is False)

    r, txt = call(3, "browser_tabs")
    t.check("tabs compact format", "*[5] w1 Example" in txt and "{focused, pinned}" in txt, txt)
    r, txt = call(4, "browser_click", {"ref": 1, "snapshot": True})
    t.check("snapshot after action uses diff", seen[-1].get("diff") is True and "+ [2] button" in txt, txt)
    r, txt = call(5, "browser_tab", {"do": "unpin"})
    t.check("tab unpin maps to pin value=false", seen[-1]["action"] == "pin" and seen[-1]["value"] is False, seen[-1])
    r, txt = call(6, "browser_tab", {"do": "group", "title": "Work"})
    t.check("tab group", seen[-1]["action"] == "group" and seen[-1]["title"] == "Work", seen[-1])
    r, txt = call(7, "browser_window", {"do": "resize", "width": 800})
    t.check("window resize", seen[-1]["action"] == "window" and seen[-1]["op"] == "resize", seen[-1])
    r, txt = call(8, "browser_network", {"errors_only": True})
    t.check("network format", "500 GET xhr 42ms 2.0KB" in txt, txt)
    r, txt = call(9, "browser_storage", {"kind": "cookies", "key": "sid"})
    t.check("cookies maps key to name", seen[-1]["action"] == "cookies" and seen[-1]["name"] == "sid", seen[-1])
    r, txt = call(10, "browser_screenshot", {})
    t.check("screenshot defaults to max_width 1280", seen[-1].get("max_width") == 1280, seen[-1])
    r, txt = call(11, "browser_screenshot", {"path": "shot.png"})
    saved = json.loads(r["content"][1]["text"]).get("saved_to", "")
    t.check("screenshot saves inside the save folder", saved.startswith(os.path.realpath(SAVE)) and os.path.exists(saved), txt)
    r, txt = call(12, "browser_screenshot", {"path": "shot.png"})
    saved2 = json.loads(r["content"][1]["text"]).get("saved_to", "")
    t.check("existing files are never overwritten", saved2 != saved and os.path.exists(saved2), txt)
    r, txt = call(13, "browser_screenshot", {"path": os.path.join(HOME, "outside.png")})
    t.check("paths outside the save folder are refused", "save_error" in txt and not os.path.exists(os.path.join(HOME, "outside.png")), txt)
    r, txt = call(14, "browser_pdf", {"path": "page.pdf"})
    t.check("pdf saved", not r["isError"] and "page.pdf" in txt, txt)
    r, txt = call(15, "browser_record", {"do": "stop"})
    t.check("record stop returns batch", '"find": "More"' in txt, txt)
    r, txt = call(16, "browser_status", {"log": 5})
    st = json.loads(r["content"][0]["text"])
    t.check("status ready, with log", st["ready"] and st["server_log"], st)

    import aib_mcp
    hint = aib_mcp.outdated_hint({"error": 'Unknown action "unlock"'})
    t.check("outdated extension hint", "Reload" in hint["hint"], hint)

    for i in range(20, 26):
        mcp.stdin.write((json.dumps({"jsonrpc": "2.0", "id": i, "method": "tools/call", "params": {
            "name": "browser_batch", "arguments": {"steps": [{"action": "sleep", "ms": 1}]}}}) + "\n").encode())
    mcp.stdin.flush()
    ids = {json.loads(mcp.stdout.readline())["id"] for _ in range(6)}
    t.check("parallel tool calls all answered", ids == set(range(20, 26)), ids)

    from aib import Bridge, restart_server
    b = Bridge(f"http://127.0.0.1:{PORT}")
    r2 = restart_server(b)
    t.check("restart_server", r2["ok"] and r2["previous_version"] == "1.0", r2)
    b.shutdown_server()
    time.sleep(0.8)
    t.check("server down after shutdown", not b.status().get("ok"))
    r, txt = call(30, "browser_status")
    t.check("browser_status starts the server", json.loads(r["content"][0]["text"])["server_running"], txt)
    b.shutdown_server()
    time.sleep(0.8)
    r, txt = call(31, "browser_tabs")
    t.check("any tool call starts the server", "server was not running" in txt or "extension" in txt.lower(), txt)

    mcp.stdin.close()
    mcp.wait(5)
    b.shutdown_server()
    stop.set()
    srv.kill()
    shutil.rmtree(HOME, ignore_errors=True)
    print(f"\n{t.fails} failure(s)")
    return 1 if t.fails else 0


if __name__ == "__main__":
    sys.exit(main())
