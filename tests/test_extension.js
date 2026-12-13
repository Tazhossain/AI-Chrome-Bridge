const fs = require("fs");
const path = require("path");
const vm = require("vm");

const stub = () => new Proxy(function () {}, {
  get: (t, k) => (k === "then" ? undefined : stub()),
  apply: () => Promise.resolve({}),
});
const ctx = {
  chrome: stub(), console, setTimeout, clearTimeout, setInterval, clearInterval, URL, crypto: globalThis.crypto,
  fetch: () => Promise.reject(new Error("offline")), WebSocket: function () {}, navigator: { userAgent: "test" },
  OffscreenCanvas: function () {}, createImageBitmap: () => Promise.resolve({}), self: {}, atob, btoa, Blob,
};
ctx.globalThis = ctx;
vm.createContext(ctx);
const src = fs.readFileSync(path.join(__dirname, "..", "extension", "background.js"), "utf8");
vm.runInContext(src + "\nglobalThis.__t = { settings, isPrivate, redactDeep, gate, luhn, isReadOnly, riskText, protect };", ctx);
const { settings, isPrivate, redactDeep, gate, luhn, isReadOnly, riskText, protect } = ctx.__t;

let fails = 0;
const check = (label, cond, detail) => {
  console.log((cond ? "PASS " : "FAIL ") + label + (cond ? "" : `  -> ${JSON.stringify(detail)}`));
  if (!cond) fails++;
};
const rejects = async (p) => { try { await p; return null; } catch (e) { return e; } };

(async () => {
  settings.private_sites = ["mybank.com", "https://mail.example.org/inbox"];
  check("private site matches domain", isPrivate("https://mybank.com/login"));
  check("private site matches www and subdomains", isPrivate("https://www.mybank.com/") && isPrivate("https://secure.mybank.com/x"));
  check("private site ignores look-alikes", !isPrivate("https://notmybank.com/") && !isPrivate("https://mybank.com.evil.io/"));
  check("private site entry with scheme and path", isPrivate("https://mail.example.org/u/0"));

  let e = await rejects(gate({ action: "open", url: "mybank.com" }, {}));
  check("opening a private site is blocked", e && /private site/.test(e.message), e && e.message);
  e = await rejects(gate({ action: "open", url: "https://example.com" }, {}));
  check("opening other sites is allowed", e === null, e && e.message);

  e = await rejects(gate({ action: "cookies", url: "https://mybank.com" }, {}));
  check("cookies of a private site are blocked", e && /private site/.test(e.message), e && e.message);
  e = await rejects(gate({ action: "downloads", op: "download", url: "https://secure.mybank.com/statement.pdf" }, {}));
  check("downloads from a private site are blocked", e && /private site/.test(e.message), e && e.message);
  for (const url of ["mybank.com:443/login", " MYBANK.com", "http:mybank.com", "https://user@mybank.com/"]) {
    e = await rejects(gate({ action: "navigate", url }, {}));
    check(`private site written as ${JSON.stringify(url)} is blocked`, e && /private site/.test(e.message), e && e.message);
  }
  e = await rejects(gate({ action: "cdp", method: "Network.getResponseBody", params: { requestId: "77.1" } }, {}));
  check("DevTools bodies of unknown requests are blocked", e && /needs a request/.test(e.message), e && e.message);
  e = await rejects(gate({ action: "cdp", method: "Target.getTargets" }, {}));
  check("cross-site DevTools commands are blocked", e && /turned off/.test(e.message), e && e.message);
  e = await rejects(gate({ action: "cdp", method: "Network.getCookies", params: { urls: ["https://mybank.com/"] } }, {}));
  check("DevTools params naming a private site are blocked", e && /private site/.test(e.message), e && e.message);

  const masked = redactDeep({ tabs: [{ id: 1, url: "https://mybank.com/acct", title: "Balance $5,000" }, { id: 2, url: "https://news.com", title: "News" }] }, []);
  const req = redactDeep({ events: [{ request: { url: "https://mybank.com/api", headers: { X: "1" }, postData: "acct=123" } }] }, []);
  check("private-site requests keep no details", JSON.stringify(req) === '{"events":[{"request":{"url":"(private site)"}}]}', req);
  check("private tabs are masked in listings", masked.tabs[0].title === "Private site" && masked.tabs[0].url === "(private site)" && masked.tabs[1].title === "News", masked);
  settings.private_sites = [];

  settings.privacy = true;
  const r = redactDeep({
    url: "https://x.com/cb?code=abc123&state=ok&access_token=eyJabc",
    body: "user=a&password=hunter2&remember=1",
    card: "Paid with 4111 1111 1111 1111 today",
    order: "Order 1234567890123 shipped",
    headers: { Authorization: "Bearer zzz", "Content-Type": "json", Cookie: "sid=1" },
    pairs: [{ name: "session_id", value: "s3cr3t" }, { name: "theme", value: "dark" }],
    json: '{"apiKey":"k-123","user":"bob"}',
    typed: "my pass is Hunter2Secret!",
  }, [["Hunter2Secret!", "[hidden password]"]]);
  check("URL secrets hidden", !r.url.includes("abc123") && !r.url.includes("eyJabc") && r.url.includes("state=ok"), r.url);
  check("form-encoded password hidden", !r.body.includes("hunter2") && r.body.includes("remember=1"), r.body);
  check("card numbers hidden (Luhn)", !r.card.includes("4111"), r.card);
  check("non-card numbers kept", r.order.includes("1234567890123"), r.order);
  check("auth headers hidden", r.headers.Authorization === "[hidden]" && r.headers.Cookie === "[hidden]" && r.headers["Content-Type"] === "json", r.headers);
  check("name/value secret pairs hidden", r.pairs[0].value === "[hidden]" && r.pairs[1].value === "dark", r.pairs);
  check("JSON strings redacted", !r.json.includes("k-123") && r.json.includes("bob"), r.json);
  check("known typed passwords hidden anywhere", !r.typed.includes("Hunter2Secret!"), r.typed);
  check("luhn", luhn("4111111111111111") && !luhn("4111111111111112"));
  const viaData = redactDeep({ data: "password=hunter2&x=1", base64: "token=abc" }, []);
  check("no key escapes redaction", !viaData.data.includes("hunter2") && !viaData.base64.includes("abc"), viaData);
  const shot = await protect({ ok: true, result: { base64: "token=abc", mime: "image/png" } }, { action: "screenshot" });
  check("screenshot image bytes untouched", shot.result.base64 === "token=abc", shot);
  check("ask first covers JavaScript", !!riskText({ action: "exec", code: "1+1" }) && !!riskText({ action: "wait", js: "x" }));

  settings.privacy = false;
  const off = redactDeep({ headers: { Authorization: "Bearer zzz" } }, []);
  check("privacy off leaves data alone", off.headers.Authorization === "Bearer zzz", off);
  settings.privacy = true;

  settings.access = "read_only";
  e = await rejects(gate({ action: "click", find: "Buy" }, {}));
  check("read-only blocks clicks", e && /read-only/.test(e.message), e && e.message);
  e = await rejects(gate({ action: "snapshot" }, {}));
  check("read-only allows reading", e === null, e && e.message);
  check("wait with js is not read-only", !isReadOnly({ action: "wait", js: "1" }) && isReadOnly({ action: "wait", selector: "a" }));
  settings.access = "full";

  console.log(`\n${fails} failure(s)`);
  process.exit(fails ? 1 : 0);
})();
