import json
import os
import sys
import tempfile
import threading
import time
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
from aib import Bridge

SECRET = "Sup3rSecret!pw"


def dumps(x):
    return json.dumps(x, ensure_ascii=False)


class Handler(SimpleHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def send_body(self, code, body, ctype):
        data = body.encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        path = self.path.split("?")[0]
        if path == "/":
            with open(os.path.join(HERE, "live_page.html"), encoding="utf-8") as f:
                return self.send_body(200, f.read(), "text/html; charset=utf-8")
        if path == "/api/data":
            return self.send_body(200, json.dumps({"items": [1, 2, 3], "access_token": "abcd1234efgh5678"}), "application/json")
        if path == "/download.txt":
            return self.send_body(200, "bridge download test\n", "text/plain")
        return self.send_body(404, "missing", "text/plain")


class Run:
    def __init__(self):
        self.fails = 0

    def check(self, label, cond, detail=""):
        print(("PASS " if cond else "FAIL ") + label + ("" if cond else f"  -> {json.dumps(detail, default=str)[:500]}"))
        self.fails += not cond


def main():
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{httpd.server_address[1]}/"
    b = Bridge()
    t = Run()
    st = b.status()
    if not st.get("extension_connected"):
        print("Chrome extension is not connected; start Chrome and the bridge first.")
        return 2

    opened = b.raw("open", url=url, active=False)
    t.check("open test page", opened.get("ok"), opened)
    tab = opened["tab"]["id"] if opened.get("ok") else None
    if tab is None:
        return 1

    def r(action, **kw):
        return b.raw(action, tab_id=tab, **kw)

    def js(code):
        return r("exec", code=code).get("result")

    w = r("wait", selector="#inc", timeout_ms=10000)
    t.check("page loaded", w.get("ok"), w)
    r("console")
    time.sleep(0.8)

    snap = r("snapshot")
    names = [e.get("name") for e in snap.get("result", {}).get("elements", [])]
    t.check("snapshot lists elements", "Increment" in names, names)
    r("click", find="Increment")
    d = r("snapshot", diff=True).get("result", {})
    t.check("snapshot diff shows only the change", "diff" in d and "Count: 1" in (d["diff"].get("new_text") or json.dumps(d["diff"])), d)

    r("type", selector="#name", text="Alice")
    typed = r("type", selector="#pw", text=SECRET)
    t.check("typing a password echoes a mask", typed.get("ok") and typed["result"]["value"] == "••••", typed)
    raw = dumps(r("exec", code="document.getElementById('pw').value"))
    t.check("exec cannot read the password", SECRET not in raw and "hidden" in raw, raw)
    raw = dumps(r("exec", code="JSON.stringify({user: 'a', password: document.getElementById('pw').value})"))
    t.check("password hidden inside JSON results", SECRET not in raw, raw)
    ins = r("inspect", selector="#pw")
    t.check("inspect masks the password", SECRET not in dumps(ins) and ins["result"].get("value") in ("••••", "[hidden]"),
            {k: v for k, v in ins["result"].items() if k in ("value", "outer_html")})
    js("document.getElementById('pw').type = 'text'")
    raw = dumps(r("snapshot"))
    t.check("revealed password field stays masked", SECRET not in raw, raw[:300])
    js("document.getElementById('pw').type = 'password'")

    sto = r("storage", kind="local")
    items = sto.get("result", {}).get("items", {})
    t.check("storage hides token values", items.get("auth_token") == "[hidden]" and items.get("theme") == "dark", sto)
    one = r("storage", kind="local", key="auth_token")
    t.check("storage single secret key hidden", "tok-live" not in dumps(one), one)
    ck = b.raw("cookies", tab_id=tab)
    t.check("cookie values hidden", "cookie-value-987" not in dumps(ck) and ck.get("ok"), ck)
    raw = dumps(r("exec", code="document.cookie"))
    t.check("document.cookie values hidden", "cookie-value-987" not in raw, raw)
    raw = dumps(r("cdp", method="Network.getCookies", params={"urls": [url]}))
    t.check("raw CDP cookie values hidden", "cookie-value-987" not in raw, raw[:300])

    r("select", selector="#color", value="Green")
    r("click", selector="#agree")
    r("click", find="Send form")
    out = js("document.getElementById('out').textContent")
    t.check("form fill and submit", out == "Submitted Alice / g / true", out)

    r("dialog", auto="accept")
    r("click", selector="#confirmBtn")
    t.check("confirm dialog auto-accepted", js("document.getElementById('dialogOut').textContent") == "confirmed: true")
    r("dialog", auto="off")

    tmp = os.path.join(tempfile.mkdtemp(), "notes.txt")
    with open(tmp, "w") as f:
        f.write("hello")
    up = r("upload", selector="#file", files=[tmp])
    t.check("file upload", js("document.getElementById('fileOut').textContent") == "notes.txt", up)

    dr = r("drag", selector="#drag", to_selector="#drop", html5=True)
    t.check("html5 drag and drop", js("document.getElementById('drop').textContent") == "Dropped card-7", dr)

    un = r("unlock")
    t.check("unlock copy protection", un.get("ok") and js("getComputedStyle(document.getElementById('locked')).userSelect") != "none", un)

    cov = r("click", selector="#covered")
    t.check("covered element is reported", "cover" in json.dumps(cov).lower(), cov)

    net = r("network", errors_only=True)
    t.check("network shows the 404", "/api/missing" in json.dumps(net), net)
    r("network", capture=True)
    js("fetch('/api/data?x=2').then(r => r.text())")
    time.sleep(1.0)
    body = r("network_body", url_includes="api/data?x=2")
    raw = dumps(body)
    t.check("network body returned", body.get("ok") and "items" in raw, body)
    t.check("token in response body hidden", "abcd1234efgh5678" not in raw, raw[:400])
    r("network", capture=False)

    js("console.error('expected test error')")
    con = r("console", levels=["error"])
    t.check("console errors captured", "expected test error" in json.dumps(con), con)

    shot = r("screenshot", selector="#form", max_width=300)
    size = shot.get("result", {}).get("size", {})
    t.check("element screenshot scaled", shot.get("ok") and 0 < size.get("width", 0) <= 300,
            {k: v for k, v in shot.items() if k != "result"} | {"size": size})

    info = r("page_info")
    t.check("page info", info.get("ok"), info)

    pdf = r("pdf")
    t.check("pdf", pdf.get("ok") and pdf["result"]["base64"].startswith("JVBER"), str(pdf)[:200])

    em = r("emulate", device="iphone")
    width = js("screen.width")
    r("emulate", reset=True)
    t.check("device emulation", em.get("ok") and width == 390, [em, width])
    t.check("emulation reset", js("screen.width") != 390)

    r("click", selector="#dl")
    dl = b.raw("downloads", op="wait", timeout_ms=15000)
    path = dl.get("result", {}).get("file", "")
    t.check("download finished", dl.get("ok") and dl["result"]["state"] == "complete", dl)
    if path and os.path.basename(path).startswith("download") and os.path.exists(path):
        os.remove(path)

    g = b.raw("group", tab_ids=[tab], title="AIB test", color="cyan")
    gs = b.raw("groups")
    t.check("tab group", g.get("ok") and any(x["title"] == "AIB test" for x in gs.get("result", [])), [g, gs])
    t.check("tab ungroup", b.raw("ungroup", tab_ids=[tab]).get("ok"))

    rec = b.raw("record", op="start", tab_id=tab)
    time.sleep(0.6)
    def user_click(selector):
        box = r("inspect", selector=selector)["result"]["box"]
        x, y = box["x"] + box["width"] / 2, box["y"] + box["height"] / 2
        for kind in ("mousePressed", "mouseReleased"):
            r("cdp", method="Input.dispatchMouseEvent", params={"type": kind, "x": x, "y": y, "button": "left", "clickCount": 1})

    def user_type(selector, text):
        user_click(selector)
        r("cdp", method="Input.insertText", params={"text": text})

    user_click("#inc")
    user_type("#name", "Bob")
    user_type("#pw", SECRET)
    user_click("#agree")
    time.sleep(1.2)
    stop = b.raw("record", op="stop")
    raw = dumps(stop)
    steps = stop.get("result", {}).get("batch", [])
    t.check("recording captures steps", rec.get("ok") and any(s.get("action") == "click" for s in steps), stop)
    t.check("recording never stores passwords", SECRET not in raw and any(s.get("secret") for s in steps), steps)

    frame = r("click", find="Inner button")
    t.check("click inside iframe", frame.get("ok"), frame)

    b.raw("close", tab_ids=[tab])
    httpd.shutdown()
    print(f"\n{t.fails} failure(s)")
    return 1 if t.fails else 0


if __name__ == "__main__":
    sys.exit(main())
