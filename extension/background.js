const VERSION = chrome.runtime.getManifest().version;
const PAGE_V = 5;
const HEARTBEAT_MS = 20000;
const DETACH_IDLE_MS = 30000;
const RESTRICTED_HINT = "Chrome blocks extensions on this page (chrome://, Chrome Web Store, other extensions, PDF viewer). Use a normal web page.";
const DIALOG_HINT = "A JavaScript alert/confirm/prompt may be open on the page: answer it with the dialog action " +
  "(accept=true or false). Otherwise the page is busy or frozen: retry, or reload the tab.";

class BridgeError extends Error {
  constructor(message, hint) { super(message); this.hint = hint; }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function withTimeout(promise, ms, makeError) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(makeError()), ms); }),
  ]).finally(() => clearTimeout(timer));
}

const settings = { hud: true, console_capture: false, network_log: true, port: 9333, profile_name: "", access: "full",
  privacy: true, private_sites: [] };
let profileId = null;
const settingsReady = chrome.storage.local.get({ ...settings, profile_id: null }).then(async (s) => {
  profileId = s.profile_id || crypto.randomUUID();
  if (!s.profile_id) await chrome.storage.local.set({ profile_id: profileId });
  delete s.profile_id;
  Object.assign(settings, s);
}).catch(() => {});

async function windowCount() {
  try { return (await chrome.windows.getAll({ windowTypes: ["normal", "popup", "app"] })).length; }
  catch { return 1; }
}

async function sendHello() {
  let focused = false;
  try { focused = (await chrome.windows.getLastFocused()).focused; } catch {}
  send({ type: "hello", version: VERSION, ua: navigator.userAgent, profile_id: profileId, profile_name: settings.profile_name,
    focused, windows: await windowCount(), actions: Object.keys(ACTIONS) });
}

chrome.windows.onFocusChanged.addListener((windowId) => {
  if (windowId !== chrome.windows.WINDOW_ID_NONE) send({ type: "focus" });
});

chrome.windows.onCreated.addListener(() => {
  if (state.idle) addLog("Window opened; reconnecting", true, { sys: true });
  state.idle = false;
  backoff = 400;
  connect();
  sendHello();
});
chrome.windows.onRemoved.addListener(async () => {
  if ((await windowCount()) > 0) return sendHello();
  state.idle = true;
  addLog("Last window closed; going offline until a window opens", true, { sys: true });
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  if (ws) ws.close(1000, "no windows");
});
const state = { connected: false, connectedSince: null, commands: 0, errors: 0, logs: [], idle: false, ask: null };

function addLog(text, ok = true, extra = {}) {
  state.logs.unshift({ t: Date.now(), text, ok, ...extra });
  if (state.logs.length > 40) state.logs.length = 40;
}

let ws = null, heartbeat = null, reconnectTimer = null, backoff = 400, probing = false;

async function serverUp() {
  try {
    await fetch(`http://127.0.0.1:${settings.port}/status`, { cache: "no-store" });
    return true;
  } catch {
    return false;
  }
}

async function connect() {
  await settingsReady;
  if (probing || (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN))) return;
  if ((await windowCount()) === 0) {
    state.idle = true;
    if (performance.now() < 20000) setTimeout(connect, 1500);
    return;
  }
  state.idle = false;
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  probing = true;
  const up = await serverUp();
  probing = false;
  if (!up) {
    scheduleReconnect();
    return;
  }
  if (ws) return;
  let sock;
  try {
    sock = new WebSocket(`ws://127.0.0.1:${settings.port}/ws`);
  } catch {
    scheduleReconnect();
    return;
  }
  ws = sock;
  sock.onopen = () => {
    backoff = 400;
    state.connected = true;
    state.connectedSince = Date.now();
    sendHello();
    clearInterval(heartbeat);
    heartbeat = setInterval(() => send({ type: "ping" }), HEARTBEAT_MS);
    updateBadge();
    addLog("Connected to the bridge server", true, { sys: true });
  };
  sock.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.type === "cmd") handleCommand(msg);
  };
  sock.onclose = () => {
    if (ws !== sock) return;
    ws = null;
    clearInterval(heartbeat);
    heartbeat = null;
    if (state.connected && !state.idle) addLog("Lost the bridge server; reconnecting", false, { sys: true });
    state.connected = false;
    state.connectedSince = null;
    updateBadge();
    if (!state.idle) scheduleReconnect();
  };
  sock.onerror = () => {};
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => { reconnectTimer = null; connect(); }, backoff);
  backoff = Math.min(Math.round(backoff * 1.6), 5000);
}

function send(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(obj));
    return true;
  }
  return false;
}

function updateBadge() {
  chrome.action.setBadgeText({ text: state.connected ? "ON" : "" }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ color: "#16a34a" }).catch(() => {});
}

function describeCmd(c) {
  let s = String(c.action);
  if (c.ref != null) s += ` [${c.ref}]`;
  if (c.selector) s += ` ${c.selector}`;
  if (c.find) s += ` "${c.find}"`;
  if (c.key) s += ` ${c.key}`;
  if (c.url) s += ` ${c.url}`;
  if (c.method) s += ` ${c.method}`;
  if (c.op) s += ` ${c.op}`;
  return s.length > 70 ? s.slice(0, 69) + "…" : s;
}

function hintFor(msg) {
  if (/Cannot access|cannot be scripted|chrome-extension:\/\/|extensions gallery|chrome:\/\//i.test(msg)) return RESTRICTED_HINT;
  if (/No tab with id/i.test(msg)) return 'The tab was closed. Run "tabs" to list open tabs.';
  if (/Frame with ID|No frame with id|document was unloaded|Execution context was destroyed/i.test(msg)) return "The page navigated during the command. Retry it.";
  if (/Another debugger/i.test(msg)) return "Another debugger is attached to this tab. Close DevTools on it, or avoid trusted/cdp mode.";
  if (/incognito/i.test(msg)) return "Enable 'Allow in Incognito' for AI Chrome Bridge in chrome://extensions (Details).";
  return undefined;
}

const READ_ACTIONS = new Set(["ping", "sleep", "tabs", "windows", "snapshot", "find", "inspect", "text", "html", "page_info",
  "screenshot", "console", "network", "network_body", "cdp_events", "batch", "record"]);

function isReadOnly(c) {
  if (c.action === "cookies" || c.action === "storage") return (c.op || "get") === "get";
  if (c.action === "downloads") return (c.op || "list") !== "download";
  if (c.action === "wait") return !c.js;
  return READ_ACTIONS.has(c.action);
}

function riskText(c) {
  const where = c.tab_id != null ? ` (tab ${c.tab_id})` : c.tab ? ` (tab "${c.tab}")` : "";
  switch (c.action) {
    case "close":
      if (Array.isArray(c.tab_ids)) return `close ${c.tab_ids.length} tab(s)`;
      if (c.match != null) return `close every tab matching "${c.match}"`;
      if (c.others) return `close the other tabs in the window${where}`;
      return `close a tab${where}`;
    case "window": return c.op === "close" ? "close a browser window" : null;
    case "cookies": return (c.op || "get") !== "get" ? `${c.op} cookies${c.name ? ` "${c.name}"` : ""}${where}` : null;
    case "storage": return (c.op || "get") !== "get" ? `${c.op} ${c.kind === "session" ? "session" : "local"} storage${where}` : null;
    case "upload": return `upload ${Array.isArray(c.files) ? c.files.map((f) => String(f).split(/[\\/]/).pop()).join(", ") : "files"} to a page${where}`;
    case "cdp": return `send the DevTools command ${c.method}${where}`;
    case "downloads": return c.op === "download" ? `download ${c.url}` : null;
    case "exec": return `run JavaScript on the page${where}: ${String(c.code || "").replace(/\s+/g, " ").slice(0, 120)}`;
    case "wait": return c.js ? `run a JavaScript check on the page${where}` : null;
    default: return null;
  }
}

const askResolvers = new Map();

function askUser(text, ctx) {
  const id = `aib-ask-${crypto.randomUUID()}`;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (allow) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      askResolvers.delete(id);
      if (state.ask && state.ask.id === id) state.ask = null;
      try { chrome.notifications.clear(id); } catch {}
      resolve(allow);
    };
    const wait = Math.max(3000, Math.min(120000, ctx.deadline - Date.now() - 500));
    const timer = setTimeout(() => finish(false), wait);
    askResolvers.set(id, finish);
    state.ask = { id, text, until: Date.now() + wait };
    try {
      chrome.notifications.create(id, {
        type: "basic", iconUrl: "icon128.png", title: "Allow the AI to do this?",
        message: `The AI wants to ${text}.`, buttons: [{ title: "Allow" }, { title: "Deny" }],
        requireInteraction: true, priority: 2,
      });
    } catch {}
  });
}

if (chrome.notifications) {
  chrome.notifications.onButtonClicked.addListener((id, index) => { const f = askResolvers.get(id); if (f) f(index === 0); });
  chrome.notifications.onClosed.addListener((id, byUser) => { const f = askResolvers.get(id); if (f && byUser) f(false); });
}

const hostnameOf = (u) => { try { return new URL(u).hostname.toLowerCase().replace(/^www\./, ""); } catch { return ""; } };

function isPrivate(url) {
  const sites = settings.private_sites || [];
  if (!sites.length || !url) return false;
  const h = hostnameOf(url);
  if (!h) return false;
  return sites.some((d) => {
    d = String(d).trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^\*?\./, "").replace(/^www\./, "").split("/")[0];
    return d && (h === d || h.endsWith("." + d));
  });
}

const NO_TAB_ACTIONS = new Set(["ping", "sleep", "tabs", "windows", "window", "open", "close", "batch", "record", "downloads",
  "groups", "group", "ungroup", "reload_extension"]);

function privateError(url) {
  return new BridgeError(`${hostnameOf(url) || "This site"} is a private site: the user does not let the AI read or control it`,
    "Do not try to work around this; ask the user to do this part themselves.");
}

const CROSS_SITE_CDP = /^(Target\.|Network\.getAllCookies|Storage\.(getCookies|setCookies|clearCookies|clearDataForOrigin|getStorageKey)|Browser\.|SystemInfo\.)/;

function privateUrlIn(v, depth = 0) {
  if (typeof v === "string") {
    const t = v.trim();
    if (!t || t.length > 4096) return null;
    for (const u of [t, normUrl(t), "https://" + t, "https://" + t.replace(/^[a-z][\w+.-]*:\/*/i, "")]) {
      if (u && isPrivate(u)) return u;
    }
    return null;
  }
  if (!v || typeof v !== "object" || depth > 6) return null;
  for (const x of Object.values(v)) {
    const hit = privateUrlIn(x, depth + 1);
    if (hit) return hit;
  }
  return null;
}

async function gatePrivate(c) {
  if (!(settings.private_sites || []).length) return;
  const named = privateUrlIn({ url: c.url, urls: c.urls, params: c.params, domain: c.domain });
  if (named) throw privateError(named);
  if (c.action === "cdp" && CROSS_SITE_CDP.test(String(c.method || ""))) {
    throw new BridgeError(`DevTools command ${c.method} is turned off while private sites are set`, "It can reach every site, including private ones.");
  }
  const rid = c.params && (c.params.requestId || c.params.interceptionId);
  if (c.action === "cdp" && rid != null && /^(Network|Fetch)\./.test(String(c.method || ""))) {
    const t = await resolveTab(c).catch(() => null);
    const e = t && debuggees.get(t.id);
    const ev = e && e.events.find((x) => x.params && (x.params.requestId === rid || x.params.interceptionId === rid)
      && ((x.params.request && x.params.request.url) || (x.params.response && x.params.response.url)));
    const url = ev && ((ev.params.request && ev.params.request.url) || ev.params.response.url);
    if (!url) throw new BridgeError(`DevTools command ${c.method} needs a request seen by this bridge while private sites are set`, "Use browser_network_body instead.");
    if (isPrivate(url)) throw privateError(url);
  }
  if (!NO_TAB_ACTIONS.has(c.action)) {
    const t = await resolveTab(c).catch(() => null);
    if (t && isPrivate(t.url || t.pendingUrl)) throw privateError(t.url || t.pendingUrl);
    if (t && (c.all_frames || c.action === "unlock") && chrome.webNavigation) {
      const frames = await chrome.webNavigation.getAllFrames({ tabId: t.id }).catch(() => []);
      const hit = (Array.isArray(frames) ? frames : []).find((f) => isPrivate(f.url));
      if (hit) throw privateError(hit.url);
    }
    if (t && c.frame_id != null && chrome.webNavigation) {
      const f = await chrome.webNavigation.getFrame({ tabId: t.id, frameId: Number(c.frame_id) }).catch(() => null);
      if (f && isPrivate(f.url)) throw privateError(f.url);
    }
  }
}

async function gate(c, ctx) {
  await gatePrivate(c);
  const mode = settings.access || "full";
  if (mode === "full" || isReadOnly(c)) return;
  if (mode === "read_only") {
    throw new BridgeError(`Blocked: the user set AI access to read-only (action "${c.action}")`,
      "Only reading actions work now (snapshot, find, text, screenshot, tabs, console, network...). Ask the user to switch AI access to Full in the extension popup.");
  }
  const text = riskText(c);
  if (!text) return;
  addLog(`Waiting for approval: ${text}`, true, { sys: true });
  const allowed = await askUser(text, ctx);
  if (!allowed) throw new BridgeError(`The user did not allow this: ${text}`, "Do not retry it; ask the user what to do instead.");
}

const CONTENT_ACTIONS = new Set(["exec", "html", "text", "console", "network", "network_body", "storage", "snapshot",
  "find", "inspect", "page_info", "batch", "cdp", "cdp_events", "wait", "type", "click", "press", "select"]);
const SENSITIVE_KEY = /pass(word|wd)?$|^pwd$|secret|token|api[_-]?key|^authorization$|^proxy-authorization$|^cookie$|^set-cookie$|session[_-]?id|^otp$|cvv|cvc|card[_-]?number|private[_-]?key/i;
const URL_SECRET = /([?&#](?:access_token|id_token|refresh_token|token|api_key|apikey|key|secret|password|pwd|code|sig|signature|auth|session)=)[^&#\s"'<>]+/gi;
const FORM_SECRET = /((?:^|&)[^=&\s]*(?:pass|pwd|secret|token|otp|cvv|cvc)[^=&\s]*=)[^&\s]*/gi;
const CARD = /\b[3-6](?:[ -]?\d){12,18}\b/g;
const secretsByTab = new Map();

function luhn(num) {
  const d = num.replace(/\D/g, "");
  if (d.length < 13 || d.length > 19) return false;
  let sum = 0;
  for (let i = 0; i < d.length; i++) {
    let n = Number(d[d.length - 1 - i]);
    if (i % 2) { n *= 2; if (n > 9) n -= 9; }
    sum += n;
  }
  return sum % 10 === 0;
}

function rememberSecret(tabId, value) {
  if (!value || String(value).length < 4) return;
  if (!secretsByTab.has(tabId)) secretsByTab.set(tabId, new Set());
  secretsByTab.get(tabId).add(String(value));
}

async function collectSecrets(tabId) {
  try {
    const results = await withTimeout(chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => {
        const sel = 'input[type=password],input[autocomplete~="current-password"],input[autocomplete~="new-password"],' +
          'input[autocomplete~="one-time-code"],input[autocomplete^="cc-"],input[name*="cvv" i],input[name*="cvc" i]';
        const out = [];
        const visit = (root) => {
          root.querySelectorAll(sel).forEach((el) => { if (el.value) out.push(el.value); });
          root.querySelectorAll("*").forEach((e) => { if (e.shadowRoot) visit(e.shadowRoot); });
        };
        visit(document);
        return out;
      },
    }), 1500, () => new Error("timeout"));
    for (const r of results) for (const v of r.result || []) rememberSecret(tabId, v);
  } catch {}
}

async function cookieSecrets(tab) {
  if (!chrome.cookies || !/^https?:/i.test((tab && tab.url) || "")) return [];
  try {
    const list = await chrome.cookies.getAll({ url: tab.url });
    return list.filter((k) => k.value && k.value.length >= 6 && (SENSITIVE_KEY.test(k.name) || /sess|auth|sid|jwt|csrf|xsrf/i.test(k.name)
      || (k.value.length >= 16 && /\d/.test(k.value) && /[a-z]/i.test(k.value)))).map((k) => k.value);
  } catch { return []; }
}

function redactString(str, secrets) {
  let s = str;
  for (const [sec, label] of secrets) if (s.includes(sec)) s = s.split(sec).join(label);
  if (!settings.privacy) return s;
  s = s.replace(URL_SECRET, "$1[hidden]").replace(FORM_SECRET, "$1[hidden]").replace(CARD, (m) => (luhn(m) ? "[hidden card number]" : m));
  if (s.length < 2000000 && /^\s*[{[]/.test(s)) {
    try { return JSON.stringify(redactDeep(JSON.parse(s), secrets)); } catch {}
  }
  return s;
}

function redactDeep(v, secrets, depth = 0) {
  if (typeof v === "string") return redactString(v, secrets);
  if (!v || typeof v !== "object" || depth > 40) return v;
  if (Array.isArray(v)) return v.map((x) => redactDeep(x, secrets, depth + 1));
  if (typeof v.url === "string" && isPrivate(v.url)) {
    const masked = { url: "(private site)" };
    for (const k of ["id", "seq", "window", "windowId", "index", "active", "focused", "pinned", "frame_id", "type"]) {
      if (k in v && typeof v[k] !== "object") masked[k] = v[k];
    }
    if ("title" in v) masked.title = "Private site";
    return masked;
  }
  const out = {};
  const label = typeof v.name === "string" ? v.name : typeof v.key === "string" ? v.key : "";
  const pairSecret = settings.privacy && label && SENSITIVE_KEY.test(label);
  for (const [k, x] of Object.entries(v)) {
    if (pairSecret && k === "value" && typeof x === "string" && x) out[k] = "[hidden]";
    else if (settings.privacy && typeof x === "string" && x && SENSITIVE_KEY.test(k)) out[k] = "[hidden]";
    else out[k] = redactDeep(x, secrets, depth + 1);
  }
  return out;
}

async function protect(reply, cmd) {
  if (!settings.privacy && !(settings.private_sites || []).length) return reply;
  if (settings.privacy && reply.tab && reply.tab.id != null && CONTENT_ACTIONS.has(cmd.action)) {
    if (cmd.action === "type" && reply.result && reply.result.value === "••••") rememberSecret(reply.tab.id, cmd.text ?? cmd.value);
    await collectSecrets(reply.tab.id);
  }
  const secrets = new Map();
  if (settings.privacy) {
    if (reply.tab && reply.tab.id != null && CONTENT_ACTIONS.has(cmd.action)) {
      const tab = await chrome.tabs.get(reply.tab.id).catch(() => null);
      for (const v of await cookieSecrets(tab)) secrets.set(v, "[hidden cookie]");
    }
    for (const set of secretsByTab.values()) for (const v of set) secrets.set(v, "[hidden password]");
  }
  const ordered = [...secrets].sort((a, b) => b[0].length - a[0].length);
  const binary = (cmd.action === "screenshot" || cmd.action === "pdf") && reply.result && typeof reply.result.base64 === "string"
    ? reply.result.base64 : null;
  if (binary != null) reply = { ...reply, result: { ...reply.result, base64: "" } };
  const out = redactDeep(reply, ordered);
  if (binary != null) out.result.base64 = binary;
  return out;
}

async function handleCommand(msg) {
  const { id, cmd = {}, timeout_ms } = msg;
  const t0 = performance.now();
  let reply;
  try {
    await settingsReady;
    const ctx = { deadline: Date.now() + (timeout_ms || 30000) };
    await gate(cmd, ctx);
    const out = await runAction(cmd, ctx);
    reply = await protect({ ok: true, ...out }, cmd);
  } catch (e) {
    const error = String((e && e.message) || e);
    reply = await protect({ ok: false, error, hint: (e && e.hint) || hintFor(error) }, cmd);
  }
  state.commands++;
  if (!reply.ok) state.errors++;
  const ms = Math.round(performance.now() - t0);
  addLog(describeCmd(cmd), reply.ok, { ms, ...(reply.ok ? {} : { error: String(reply.error).slice(0, 200) }) });
  if (!send({ type: "result", id, ...reply })) addLog("Result not delivered: server disconnected", false, { sys: true });
}

function runAction(c, ctx) {
  const fn = ACTIONS[c.action];
  if (!fn) throw new BridgeError(`Unknown action "${c.action}"`, `Available actions: ${Object.keys(ACTIONS).join(", ")}`);
  return fn(c, ctx);
}

const tabInfo = (t) => ({ id: t.id, url: t.url, title: t.title, ...(t.status && t.status !== "complete" ? { status: t.status } : {}) });
const tabMatches = (t, q) => (t.url || "").toLowerCase().includes(q) || (t.title || "").toLowerCase().includes(q);

function normUrl(u) {
  if (u == null) return u;
  u = String(u).trim();
  if (!u) return u;
  if (/^(localhost|127\.\d+\.\d+\.\d+|\d+\.\d+\.\d+\.\d+|\[[0-9a-f:]+\])(:\d+)?([/?#]|$)/i.test(u)) return "http://" + u;
  if (/^[a-z][a-z0-9+.-]*:/i.test(u)) return u;
  if (u.startsWith("//")) return "https:" + u;
  return "https://" + u;
}

function resolveUrl(u, base) {
  if (u != null && /^[/?#.]/.test(String(u).trim()) && base) {
    try { return new URL(String(u).trim(), base).href; } catch {}
  }
  return normUrl(u);
}

async function resolveTab(c) {
  if (c.tab_id != null) {
    try { return await chrome.tabs.get(Number(c.tab_id)); }
    catch { throw new BridgeError(`No tab with id ${c.tab_id}`, 'Run "tabs" to list open tabs'); }
  }
  const m = c.tab;
  if (m) {
    const q = String(m).toLowerCase();
    const hits = (await chrome.tabs.query({})).filter((t) => tabMatches(t, q));
    if (!hits.length) throw new BridgeError(`No tab matching "${m}"`, 'Run "tabs" to list tabs, or "open" to open one');
    hits.sort((a, b) => (b.active - a.active) || ((b.lastAccessed || 0) - (a.lastAccessed || 0)));
    return hits[0];
  }
  const [t] = await chrome.tabs.query({ active: true, lastFocusedWindow: true, windowType: "normal" });
  if (t) return t;
  const [any] = await chrome.tabs.query({ active: true, windowType: "normal" });
  if (any) return any;
  throw new BridgeError("No open browser tab", 'Use "open" with a url');
}

function withTab(fn) {
  return async (c, ctx) => {
    const tab = await resolveTab(c);
    const out = (await fn(c, tab, ctx)) || {};
    if (out.tab === undefined) {
      try { out.tab = tabInfo(await chrome.tabs.get(tab.id)); } catch {}
    }
    return out;
  };
}

const uiFor = (msg) => (settings.hud ? { hud: msg, highlight: true } : null);
const pick = (c, keys) => Object.fromEntries(keys.filter((k) => c[k] !== undefined).map((k) => [k, c[k]]));
const targetOf = (c) => pick(c, ["ref", "selector", "find", "index", "exact"]);
const hasTarget = (c) => c.ref != null || !!c.selector || c.find != null;
const targetLabel = (c) => (c.ref != null ? `[${c.ref}]` : c.selector || (c.find != null ? `"${c.find}"` : "focused element"));
const toTargetOf = (c) => {
  const t = {};
  if (c.to_ref != null) t.ref = c.to_ref;
  if (c.to_selector) t.selector = c.to_selector;
  if (c.to_find != null) t.find = c.to_find;
  if (c.to_index != null) t.index = c.to_index;
  return t;
};

async function waitForNavigation(tabId, ctx, graceMs = 1000) {
  const start = Date.now();
  const end = Math.min(ctx.deadline - 250, start + 60000);
  let sawLoading = false, t = await chrome.tabs.get(tabId);
  while (Date.now() < end) {
    t = await chrome.tabs.get(tabId);
    if (t.status === "loading") sawLoading = true;
    else if (t.status === "complete" && (sawLoading || Date.now() - start > graceMs)) return t;
    await sleep(100);
  }
  return t;
}

async function page(tab, method, args = [], opts = {}) {
  const target = { tabId: tab.id };
  if (opts.frameId != null) target.frameIds = [Number(opts.frameId)];
  const invoke = () => chrome.scripting.executeScript({
    target,
    func: (v, m, a, ui) => (globalThis.__aib && globalThis.__aib.v === v ? globalThis.__aib.call(m, a, ui) : { missing: true }),
    args: [PAGE_V, method, args, opts.ui || null],
  });
  const run = async () => {
    let [r] = await invoke();
    if (r && r.result && r.result.missing) {
      await chrome.scripting.executeScript({ target, files: ["page_isolated.js"] });
      [r] = await invoke();
    }
    return r && r.result;
  };
  const deadline = opts.deadline || Date.now() + 30000;
  const limit = Math.max(1000, deadline - Date.now() - 400);
  const res = await withTimeout(run(), limit,
    () => new BridgeError(`The page did not respond within ${Math.round(limit / 1000)}s`, DIALOG_HINT));
  if (!res) throw new BridgeError("No result from page", "The page may have navigated; retry");
  if (!res.ok) throw new BridgeError(res.error, res.hint);
  return res.result;
}

const NOT_FOUND = /^No (visible element with text|element matches selector)/;
const FRAME_FALLBACK = new Set(["click", "hover", "type", "select", "scroll", "inspect", "query", "rect", "keys", "wait", "drag5"]);

const pager = (c, tab, ctx) => async (method, args = [], ui = null) => {
  const deadline = ctx && ctx.deadline;
  try {
    return await page(tab, method, args, { ui, frameId: c.frame_id, deadline });
  } catch (e) {
    if (c.frame_id != null || c.ref != null || !FRAME_FALLBACK.has(method) || !NOT_FOUND.test(String(e.message))) throw e;
    const frames = await chrome.webNavigation.getAllFrames({ tabId: tab.id }).catch(() => []);
    for (const f of frames || []) {
      if (f.frameId === 0 || !/^(https?:|about:srcdoc|file:)/.test(f.url) || isPrivate(f.url)) continue;
      try {
        const r = await page(tab, method, args, { ui, frameId: f.frameId, deadline });
        return r && typeof r === "object" && !Array.isArray(r) ? { ...r, frame_id: f.frameId } : r;
      } catch {}
    }
    throw e;
  }
};

async function mainWorld(tab, func, args = [], { frameId, allFrames, ms = 5000 } = {}) {
  const target = { tabId: tab.id };
  if (allFrames) target.allFrames = true;
  else if (frameId != null) target.frameIds = [Number(frameId)];
  const results = await withTimeout(chrome.scripting.executeScript({ target, world: "MAIN", func, args }), ms,
    () => new BridgeError("The page did not respond", DIALOG_HINT));
  return allFrames ? results : results[0] && results[0].result;
}

const debuggees = new Map();

function armDetach(tabId, entry) {
  clearTimeout(entry.timer);
  if (entry.persist) return;
  entry.timer = setTimeout(() => {
    debuggees.delete(tabId);
    chrome.debugger.detach({ tabId }).catch(() => {});
  }, DETACH_IDLE_MS);
}

async function captureHidden(tab, params) {
  const shot = (ms) => withTimeout(cdp(tab.id, "Page.captureScreenshot", params), ms, () => new BridgeError("timeout"));
  try {
    return (await shot(tab.active ? 20000 : 4000)).data;
  } catch (e) {
    if (tab.active || e.message !== "timeout") throw e;
  }
  const entry = debuggees.get(tab.id);
  if (entry && entry.persist) {
    throw new BridgeError("This background tab is not painting, so it cannot be captured right now",
      "Activate it first (browser_tab do=activate), or stop network capture / emulation on it");
  }
  if (entry) clearTimeout(entry.timer);
  debuggees.delete(tab.id);
  await chrome.debugger.detach({ tabId: tab.id }).catch(() => {});
  try {
    return (await shot(8000)).data;
  } catch (e) {
    if (e.message !== "timeout") throw e;
    throw new BridgeError("Chrome did not render this background tab in time", "Activate it first (browser_tab do=activate) and retry");
  }
}

async function ensureAttached(tabId) {
  if (!debuggees.has(tabId)) {
    try {
      await chrome.debugger.attach({ tabId }, "1.3");
    } catch (e) {
      if (!/already attached/i.test(e.message)) {
        throw new BridgeError(`Cannot attach debugger: ${e.message}`, hintFor(e.message) || "Close DevTools-based tools on this tab, or avoid trusted/cdp mode");
      }
    }
    if (!debuggees.has(tabId)) debuggees.set(tabId, { events: [], seq: 0, persist: false, capture: false });
  }
  const entry = debuggees.get(tabId);
  armDetach(tabId, entry);
  return entry;
}

async function cdp(tabId, method, params = {}) {
  await ensureAttached(tabId);
  try {
    return await chrome.debugger.sendCommand({ tabId }, method, params);
  } catch (e) {
    throw new BridgeError(`CDP ${method} failed: ${e.message}`, hintFor(e.message));
  }
}

chrome.debugger.onDetach.addListener(({ tabId }, reason) => {
  const e = debuggees.get(tabId);
  if (e) clearTimeout(e.timer);
  debuggees.delete(tabId);
  if (reason === "canceled_by_user") addLog(`Debugger bar dismissed on tab ${tabId}`, false, { sys: true });
});

chrome.debugger.onEvent.addListener((src, method, params) => {
  const e = debuggees.get(src.tabId);
  if (!e) return;
  if (method === "Page.javascriptDialogOpening") e.dialog = { type: params.type, message: params.message, t: Date.now() };
  if (method === "Page.javascriptDialogClosed") e.dialog = null;
  if (!e.capture || method === "Network.dataReceived") return;
  e.events.push({ seq: ++e.seq, t: Date.now(), method, params });
  const cap = e.netCapture ? 4000 : 1000;
  if (e.events.length > cap) e.events.splice(0, e.events.length - cap);
});

async function cdpClick(tabId, x, y, { button = "left", clickCount = 1 } = {}) {
  await cdp(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  for (let i = 1; i <= clickCount; i++) {
    await cdp(tabId, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, clickCount: i });
    await cdp(tabId, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, clickCount: i });
  }
}

const KEYS = {
  Enter: [13, "Enter", "\r"], Tab: [9, "Tab"], Escape: [27, "Escape"], Esc: [27, "Escape"], Backspace: [8, "Backspace"],
  Delete: [46, "Delete"], Insert: [45, "Insert"], Space: [32, "Space", " "], " ": [32, "Space", " "],
  ArrowUp: [38, "ArrowUp"], ArrowDown: [40, "ArrowDown"], ArrowLeft: [37, "ArrowLeft"], ArrowRight: [39, "ArrowRight"],
  Up: [38, "ArrowUp"], Down: [40, "ArrowDown"], Left: [37, "ArrowLeft"], Right: [39, "ArrowRight"],
  Home: [36, "Home"], End: [35, "End"], PageUp: [33, "PageUp"], PageDown: [34, "PageDown"],
};
for (let i = 1; i <= 12; i++) KEYS[`F${i}`] = [111 + i, `F${i}`];
const MODS = { alt: 1, control: 2, ctrl: 2, meta: 4, cmd: 4, command: 4, shift: 8 };

function parseCombo(combo) {
  const parts = String(combo).split("+").filter((p, i, a) => p !== "" || i === a.length - 1);
  const name = parts.pop() || "+";
  let modifiers = 0;
  for (const p of parts) {
    const m = MODS[p.toLowerCase()];
    if (!m) throw new BridgeError(`Unknown modifier "${p}"`, "Use Control, Shift, Alt or Meta, e.g. Control+a");
    modifiers |= m;
  }
  let key, code, vk, text;
  if (KEYS[name]) {
    [vk, code, text] = KEYS[name];
    key = code === "Space" ? " " : code;
  } else if (name.length === 1) {
    key = name;
    const up = name.toUpperCase();
    if (/[A-Z]/.test(up)) { code = `Key${up}`; vk = up.charCodeAt(0); }
    else if (/[0-9]/.test(name)) { code = `Digit${name}`; vk = name.charCodeAt(0); }
    else { code = ""; vk = 0; }
    text = name;
    if ((modifiers & 8) && /[a-z]/.test(name)) { key = up; text = up; }
  } else {
    throw new BridgeError(`Unknown key "${name}"`, `Known keys: ${Object.keys(KEYS).join(", ")}, or any single character`);
  }
  if (modifiers & (1 | 2 | 4)) text = undefined;
  return { key, code, vk, text, modifiers };
}

async function cdpKey(tabId, combo) {
  const { key, code, vk, text, modifiers } = parseCombo(combo);
  const base = { modifiers, key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk };
  await cdp(tabId, "Input.dispatchKeyEvent", { ...base, type: text ? "keyDown" : "rawKeyDown", ...(text ? { text, unmodifiedText: text } : {}) });
  await cdp(tabId, "Input.dispatchKeyEvent", { ...base, type: "keyUp" });
}

const USER_SCRIPTS_HINT = "Turn on 'Allow User Scripts' for AI Chrome Bridge in chrome://extensions (Details) to run JavaScript without the debugger bar.";

const wrapExec = (body, max) =>
  `(async () => { try { const __v = await (async () => { ${body}\n })();` +
  ` return { ok: true, result: globalThis.__aibSerialize(__v, ${Number(max)}) }; }` +
  ` catch (__e) { return globalThis.__aibError(__e); } })()`;

function userScriptsReady() {
  try {
    if (!chrome.userScripts || typeof chrome.userScripts.execute !== "function") return false;
    chrome.userScripts.getScripts().catch(() => {});
    return true;
  } catch {
    return false;
  }
}

async function userScriptEval(target, code, max) {
  const run = async (body) => {
    try {
      const results = await chrome.userScripts.execute({ target, world: "MAIN", js: [{ code: wrapExec(body, max) }] });
      return results.every((r) => r.result != null) ? results : null;
    } catch (e) {
      if (/SyntaxError/.test(String(e))) return null;
      throw e;
    }
  };
  const results = (await run(`return (${code}
);`)) || (await run(code));
  if (!results) throw new BridgeError("SyntaxError: the code could not be parsed", "Fix the JavaScript syntax");
  return results;
}

async function cdpEval(tabId, code, max) {
  const run = (body) => cdp(tabId, "Runtime.evaluate", {
    expression: wrapExec(body, max), awaitPromise: true, returnByValue: true, userGesture: true, allowUnsafeEvalBlockedByCSP: true,
  });
  let r = await run(`return (${code}\n);`);
  const d0 = r.exceptionDetails;
  if (d0 && d0.exception && d0.exception.className === "SyntaxError") r = await run(code);
  if (r.exceptionDetails) {
    const d = r.exceptionDetails;
    throw new BridgeError((d.exception && d.exception.description ? d.exception.description.split("\n")[0] : d.text) || "Script error");
  }
  return r.result ? r.result.value : null;
}

function unwrapExec(res) {
  if (!res) throw new BridgeError("No result returned from page", "The page may have navigated; retry");
  if (!res.ok) throw new BridgeError(res.error, res.hint);
  return { result: res.result };
}

async function injectMain(tab, c) {
  const target = { tabId: tab.id };
  if (c.all_frames) target.allFrames = true;
  else if (c.frame_id != null) target.frameIds = [Number(c.frame_id)];
  await chrome.scripting.executeScript({ target, world: "MAIN", files: ["page_main.js"] });
  return target;
}

const NET_MAX = 800;
const net = new Map();

function netTab(tabId) {
  let T = net.get(tabId);
  if (!T) net.set(tabId, (T = { seq: 0, list: [], byId: new Map(), last: Date.now() }));
  return T;
}

function netFinish(d, fields) {
  const T = net.get(d.tabId);
  const e = T && T.byId.get(d.requestId);
  if (!e) return;
  T.byId.delete(d.requestId);
  T.last = Date.now();
  Object.assign(e, fields, { ms: Math.max(0, Math.round(d.timeStamp - e.t)) });
}

function headerVal(headers, name) {
  const h = (headers || []).find((x) => x.name.toLowerCase() === name);
  return h ? h.value : undefined;
}

if (chrome.webRequest) {
  const filter = { urls: ["<all_urls>"] };
  chrome.webRequest.onBeforeRequest.addListener((d) => {
    if (d.tabId < 0 || !settings.network_log) return;
    const T = netTab(d.tabId);
    const e = { seq: ++T.seq, id: d.requestId, t: d.timeStamp, method: d.method, type: d.type, url: d.url, state: "pending" };
    if (d.frameId) e.frame_id = d.frameId;
    T.list.push(e);
    T.byId.set(d.requestId, e);
    T.last = Date.now();
    if (T.list.length > NET_MAX) {
      for (const old of T.list.splice(0, T.list.length - NET_MAX)) if (T.byId.get(old.id) === old) T.byId.delete(old.id);
    }
  }, filter);
  chrome.webRequest.onBeforeRedirect.addListener((d) => {
    netFinish(d, { state: "redirect", status: d.statusCode, redirect_to: d.redirectUrl });
  }, filter);
  chrome.webRequest.onCompleted.addListener((d) => {
    const len = Number(headerVal(d.responseHeaders, "content-length"));
    const f = { state: "done", status: d.statusCode };
    if (d.fromCache) f.from_cache = true;
    if (d.ip) f.ip = d.ip;
    if (Number.isFinite(len)) f.bytes = len;
    const ct = headerVal(d.responseHeaders, "content-type");
    if (ct) f.content_type = ct.split(";")[0];
    netFinish(d, f);
  }, filter, ["responseHeaders"]);
  chrome.webRequest.onErrorOccurred.addListener((d) => {
    netFinish(d, { state: "failed", error: d.error });
  }, filter);
}
chrome.tabs.onRemoved.addListener((tabId) => { net.delete(tabId); debuggees.delete(tabId); secretsByTab.delete(tabId); });

function netPending(tabId, ignoreOlderMs = 15000) {
  const T = net.get(tabId);
  if (!T) return 0;
  const now = Date.now();
  let n = 0;
  for (const e of T.byId.values()) {
    if (e.type !== "websocket" && now - e.t < ignoreOlderMs) n++;
  }
  return n;
}

function toBase64(buf) {
  const bytes = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

async function processImage(b64, mime, { clip, viewportWidth, maxWidth, quality }) {
  const blob = await (await fetch(`data:${mime};base64,${b64}`)).blob();
  const bmp = await createImageBitmap(blob);
  const ratio = viewportWidth ? bmp.width / viewportWidth : 1;
  let sx = 0, sy = 0, sw = bmp.width, sh = bmp.height;
  if (clip) {
    sx = Math.max(0, Math.floor(clip.x * ratio));
    sy = Math.max(0, Math.floor(clip.y * ratio));
    sw = Math.max(1, Math.min(bmp.width - sx, Math.ceil(clip.width * ratio)));
    sh = Math.max(1, Math.min(bmp.height - sy, Math.ceil(clip.height * ratio)));
  }
  const scale = maxWidth && sw > maxWidth ? maxWidth / sw : 1;
  const w = Math.max(1, Math.round(sw * scale)), h = Math.max(1, Math.round(sh * scale));
  const canvas = new OffscreenCanvas(w, h);
  canvas.getContext("2d").drawImage(bmp, sx, sy, sw, sh, 0, 0, w, h);
  bmp.close();
  const out = await canvas.convertToBlob({ type: mime, ...(mime === "image/jpeg" ? { quality: quality / 100 } : {}) });
  return { base64: toBase64(await out.arrayBuffer()), width: w, height: h, css_px_per_image_px: +(1 / (ratio * scale)).toFixed(4) };
}

const nav = (fn) => withTab(async (c, tab, ctx) => {
  await fn(tab.id, c);
  if (c.wait !== false) await waitForNavigation(tab.id, ctx);
  return { result: { done: true } };
});

const tabOp = (fn) => withTab(async (c, tab, ctx) => ({ result: await fn(c, tab, ctx) }));

function windowInfo(w) {
  const active = (w.tabs || []).find((t) => t.active);
  return {
    id: w.id, focused: w.focused, state: w.state, type: w.type, ...(w.incognito ? { incognito: true } : {}),
    left: w.left, top: w.top, width: w.width, height: w.height,
    ...(w.tabs ? { tabs: w.tabs.length } : {}), ...(active ? { active_tab: tabInfo(active) } : {}),
  };
}

const ACTIONS = {
  ping: async () => ({ result: { pong: true, version: VERSION } }),

  sleep: async (c) => {
    const ms = Math.min(Math.max(Number(c.ms) || 0, 0), 60000);
    await sleep(ms);
    return { result: { slept_ms: ms } };
  },

  reload_extension: async () => {
    setTimeout(() => chrome.runtime.reload(), 300);
    return { result: { reloading: true, version: VERSION } };
  },

  tabs: async (c) => {
    const [focused] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    let tabs = await chrome.tabs.query(c.window_id != null ? { windowId: Number(c.window_id) } : {});
    if (c.query) {
      const q = String(c.query).toLowerCase();
      tabs = tabs.filter((t) => tabMatches(t, q));
    }
    return {
      result: tabs.map((t) => ({
        id: t.id, window: t.windowId, index: t.index, active: t.active,
        ...(focused && focused.id === t.id ? { focused: true } : {}),
        title: t.title, url: t.url,
        ...(t.status !== "complete" ? { status: t.status } : {}),
        ...(t.pinned ? { pinned: true } : {}), ...(t.audible ? { audible: true } : {}),
        ...(t.mutedInfo && t.mutedInfo.muted ? { muted: true } : {}), ...(t.discarded ? { discarded: true } : {}),
        ...(t.incognito ? { incognito: true } : {}), ...(t.groupId > 0 ? { group: t.groupId } : {}),
      })),
    };
  },

  windows: async () => ({ result: (await chrome.windows.getAll({ populate: true })).map(windowInfo) }),

  window: async (c, ctx) => {
    const op = c.op || "focus";
    const geo = pick(c, ["width", "height", "left", "top"]);
    for (const k of Object.keys(geo)) geo[k] = Math.round(Number(geo[k]));
    if (op === "new") {
      const w = await chrome.windows.create({
        url: c.url ? normUrl(c.url) : undefined, incognito: !!c.incognito, focused: c.focused !== false, ...geo,
      });
      let t = w.tabs && w.tabs[0];
      if (t && c.url && c.wait !== false) t = await waitForNavigation(t.id, ctx);
      return { result: windowInfo(await chrome.windows.get(w.id, { populate: true })), tab: t ? tabInfo(t) : null };
    }
    const wid = c.window_id != null ? Number(c.window_id) : (await resolveTab(c)).windowId;
    if (op === "close") {
      await chrome.windows.remove(wid);
      return { result: { closed_window: wid }, tab: null };
    }
    const upd = {
      focus: { focused: true },
      resize: { state: "normal", ...geo },
      maximize: { state: "maximized" }, minimize: { state: "minimized" },
      fullscreen: { state: "fullscreen" }, normal: { state: "normal", ...geo },
    }[op];
    if (!upd) throw new BridgeError(`Unknown window op "${op}"`, "Use new, close, focus, resize, maximize, minimize, fullscreen or normal");
    if (op === "resize" && !Object.keys(geo).length) throw new BridgeError("resize needs width and/or height (or left/top)");
    await chrome.windows.update(wid, upd);
    return { result: windowInfo(await chrome.windows.get(wid, { populate: true })) };
  },

  open: async (c, ctx) => {
    const url = normUrl(c.url) || "about:blank";
    if (c.reuse && c.url) {
      const strip = (u) => String(u || "").replace(/#.*$/, "").replace(/\/$/, "");
      const want = strip(url);
      const hit = (await chrome.tabs.query({})).find((t) => strip(t.url) === want || strip(t.pendingUrl) === want);
      if (hit) {
        await chrome.tabs.update(hit.id, { active: true });
        await chrome.windows.update(hit.windowId, { focused: true }).catch(() => {});
        return { result: { reused: true }, tab: tabInfo(hit) };
      }
    }
    let tab;
    if (c.new_window || c.incognito) {
      const w = await chrome.windows.create({ url, incognito: !!c.incognito, focused: c.active !== false });
      tab = w.tabs[0];
    } else {
      const opts = { url, active: c.active !== false };
      if (c.pinned) opts.pinned = true;
      if (c.index != null) opts.index = Number(c.index);
      if (c.window_id != null) opts.windowId = Number(c.window_id);
      tab = await chrome.tabs.create(opts);
    }
    const t = c.wait === false ? tab : await waitForNavigation(tab.id, ctx);
    return { result: { opened: true }, tab: tabInfo(t) };
  },

  navigate: withTab(async (c, tab, ctx) => {
    if (!c.url) throw new BridgeError('"url" is required');
    await chrome.tabs.update(tab.id, { url: resolveUrl(c.url, tab.url) });
    if (c.wait !== false) await waitForNavigation(tab.id, ctx);
    return { result: { navigated: true } };
  }),
  reload: nav((id, c) => chrome.tabs.reload(id, { bypassCache: !!c.hard })),
  back: nav((id) => chrome.tabs.goBack(id)),
  forward: nav((id) => chrome.tabs.goForward(id)),

  activate: withTab(async (c, tab) => {
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
    return { result: { activated: true } };
  }),

  close: async (c) => {
    const all = await chrome.tabs.query({});
    const exists = new Set(all.map((t) => t.id));
    let ids;
    if (Array.isArray(c.tab_ids)) {
      ids = c.tab_ids.map(Number).filter((id) => exists.has(id));
    } else if (c.match != null) {
      const q = String(c.match).toLowerCase().trim();
      if (!q) throw new BridgeError('"match" must not be empty');
      ids = all.filter((t) => tabMatches(t, q)).map((t) => t.id);
    } else {
      const tab = await resolveTab(c);
      ids = c.others ? all.filter((t) => t.windowId === tab.windowId && t.id !== tab.id && !t.pinned).map((t) => t.id) : [tab.id];
    }
    if (!ids.length) throw new BridgeError("No matching tabs to close", 'Run "tabs" to list open tabs');
    if (ids.length >= all.length && !c.allow_all) {
      throw new BridgeError(`Refusing to close all ${all.length} open tabs (Chrome would close)`, "Pass allow_all=true if that is really intended");
    }
    await chrome.tabs.remove(ids);
    return { result: { closed: ids }, tab: null };
  },

  duplicate: withTab(async (c, tab, ctx) => {
    let t = await chrome.tabs.duplicate(tab.id);
    if (c.wait !== false) t = await waitForNavigation(t.id, ctx);
    return { result: { duplicated_from: tab.id }, tab: tabInfo(t) };
  }),
  pin: tabOp(async (c, tab) => ({ pinned: (await chrome.tabs.update(tab.id, { pinned: c.value !== false })).pinned })),
  mute: tabOp(async (c, tab) => ({ muted: (await chrome.tabs.update(tab.id, { muted: c.value !== false })).mutedInfo.muted })),
  discard: tabOp(async (c, tab) => {
    if (tab.active) throw new BridgeError("Cannot discard the active tab", "Activate another tab first");
    const t = await chrome.tabs.discard(tab.id);
    return { discarded: !!(t && t.discarded) };
  }),
  zoom: tabOp(async (c, tab) => {
    if (c.reset) await chrome.tabs.setZoom(tab.id, 0);
    else if (c.level != null) await chrome.tabs.setZoom(tab.id, Math.min(Math.max(Number(c.level), 0.25), 5));
    return { zoom: await chrome.tabs.getZoom(tab.id) };
  }),
  move: tabOp(async (c, tab) => {
    const opts = { index: c.index != null ? Number(c.index) : -1 };
    if (c.window_id != null) opts.windowId = Number(c.window_id);
    const t = await chrome.tabs.move(tab.id, opts);
    if (c.window_id != null) await chrome.tabs.update(tab.id, { active: true });
    return { window: t.windowId, index: t.index };
  }),

  snapshot: withTab(async (c, tab, ctx) => ({
    result: await pager(c, tab, ctx)("snapshot", [pick(c, ["max_elements", "text_chars", "viewport_only", "within", "diff"])]),
    ...(c.frame_id != null ? { frame_id: Number(c.frame_id) } : {}),
  })),

  find: withTab(async (c, tab, ctx) => {
    const q = [pick(c, ["find", "selector", "role", "limit", "include_hidden", "exact"])];
    const res = await pager(c, tab, ctx)("query", q);
    if (res.total || c.frame_id != null) return { result: res };
    const frames = await chrome.webNavigation.getAllFrames({ tabId: tab.id }).catch(() => []);
    for (const f of frames || []) {
      if (f.frameId === 0 || !/^(https?:|about:srcdoc|file:)/.test(f.url) || isPrivate(f.url)) continue;
      const r = await page(tab, "query", q, { frameId: f.frameId, deadline: ctx.deadline }).catch(() => null);
      if (r && r.total) return { result: { ...r, frame_id: f.frameId, note: `Found inside iframe ${f.frameId}: pass frame_id=${f.frameId} to act on these refs` } };
    }
    return { result: res };
  }),

  inspect: withTab(async (c, tab, ctx) => ({
    result: await pager(c, tab, ctx)("inspect", [targetOf(c), pick(c, ["styles"])], uiFor(`AI inspecting ${targetLabel(c)}`)),
  })),

  text: withTab(async (c, tab, ctx) => ({ result: await pager(c, tab, ctx)("text", [pick(c, ["selector", "max_chars"])]) })),
  html: withTab(async (c, tab, ctx) => ({ result: await pager(c, tab, ctx)("html", [pick(c, ["selector", "max_chars", "outer"])]) })),

  page_info: withTab(async (c, tab, ctx) => {
    const t = await chrome.tabs.get(tab.id);
    const out = {
      tab_status: t.status, window: t.windowId, active: t.active,
      ...(t.discarded ? { discarded: true } : {}), ...(t.audible ? { audible: true } : {}),
      ...(t.mutedInfo && t.mutedInfo.muted ? { muted: true } : {}),
      debugger_attached: debuggees.has(tab.id),
    };
    try { out.zoom = await chrome.tabs.getZoom(tab.id); } catch {}
    const dbg = debuggees.get(tab.id);
    if (dbg && dbg.dialog) out.open_dialog = dbg.dialog;
    if (dbg && dbg.emulating) out.emulating = dbg.emulating;
    if (dbg && dbg.netCapture) out.capturing_network_bodies = true;
    if (chrome.webNavigation) {
      try {
        const frames = (await chrome.webNavigation.getAllFrames({ tabId: tab.id })) || [];
        out.frames = frames.slice(0, 60).map((f) => ({
          frame_id: f.frameId, parent: f.parentFrameId, url: f.url.length > 150 ? f.url.slice(0, 149) + "…" : f.url,
          ...(f.errorOccurred ? { error: true } : {}),
        }));
      } catch {}
    }
    const T = net.get(tab.id);
    if (T) {
      const failed = T.list.filter((e) => e.state === "failed" || e.status >= 400);
      out.network = {
        recorded: T.list.length, pending: netPending(tab.id), failed: failed.length,
        idle_for_ms: Date.now() - T.last,
        ...(failed.length ? { last_failures: failed.slice(-5).map((e) => `${e.status || e.error} ${e.method} ${e.url.slice(0, 120)}`) } : {}),
      };
    }
    try {
      out.page = await pager(c, tab, { deadline: Math.min(ctx.deadline, Date.now() + 8000) })("info", []);
    } catch (e) {
      out.page = { error: e.message, hint: e.hint || hintFor(e.message) };
    }
    try {
      out.console = await mainWorld(tab, () => {
        const C = globalThis.__aibConsole;
        if (!C) return null;
        const counts = {};
        for (const e of C.buf) counts[e.level] = (counts[e.level] || 0) + 1;
        return { capturing_since: new Date(C.started).toISOString(), counts };
      }, [], { frameId: c.frame_id, ms: 3000 });
      if (!out.console) out.console = "not capturing yet (call console once, or enable capture in the popup)";
    } catch {}
    return { result: out };
  }),

  exec: withTab(async (c, tab) => {
    const code = c.code;
    if (typeof code !== "string" || !code.trim()) throw new BridgeError('"code" is required');
    const max = Number(c.max_bytes) || 500000;
    const mode = c.mode || "auto";
    if (settings.hud && c.hud !== false) page(tab, "hud", [c.label || "AI running JavaScript"], { deadline: Date.now() + 3000 }).catch(() => {});
    const target = await injectMain(tab, c);
    if (mode !== "cdp" && userScriptsReady()) {
      const results = await userScriptEval(target, code, max);
      if (c.all_frames) {
        return { result: results.map((r) => ({ frame_id: r.frameId, ...(r.result || { ok: false, error: r.error || "No result" }) })) };
      }
      return unwrapExec(results && results[0] && results[0].result);
    }
    if (mode === "main" || c.all_frames) throw new BridgeError("User Scripts are not enabled for this extension", USER_SCRIPTS_HINT);
    if (c.frame_id != null && Number(c.frame_id) !== 0) throw new BridgeError("frame_id needs User Scripts (cdp mode runs in the top frame)", USER_SCRIPTS_HINT);
    return { ...unwrapExec(await cdpEval(tab.id, code, max)), via: "cdp" };
  }),

  click: withTab(async (c, tab, ctx) => {
    const pg = pager(c, tab, ctx);
    let result;
    if (c.x != null && c.y != null && !hasTarget(c)) {
      await cdpClick(tab.id, Number(c.x), Number(c.y), { button: c.button || "left", clickCount: c.double ? 2 : 1 });
      result = { clicked: `point (${c.x}, ${c.y})`, trusted: true };
    } else if (c.trusted) {
      if (c.frame_id != null && Number(c.frame_id) !== 0) throw new BridgeError("trusted clicks inside iframes are not supported", "Drop trusted, or click by x/y from a screenshot");
      const p = await pg("point", [targetOf(c)], uiFor(`AI clicking ${targetLabel(c)}`));
      await cdpClick(tab.id, p.x, p.y, { button: c.button || "left", clickCount: c.double ? 2 : 1 });
      result = { clicked: p.element, x: p.x, y: p.y, trusted: true };
      if (p.obscured_by) result.warning = `Point is covered by ${p.obscured_by}; the click went to that element`;
    } else {
      result = await pg("click", [targetOf(c), pick(c, ["double", "button"])], uiFor(`AI clicking ${targetLabel(c)}`));
    }
    if (c.wait_nav) await waitForNavigation(tab.id, ctx, 1500);
    return { result };
  }),

  hover: withTab(async (c, tab, ctx) => {
    const pg = pager(c, tab, ctx);
    if (!c.trusted) return { result: await pg("hover", [targetOf(c)], uiFor(`AI hovering ${targetLabel(c)}`)) };
    const p = await pg("point", [targetOf(c)], uiFor(`AI hovering ${targetLabel(c)}`));
    await cdp(tab.id, "Input.dispatchMouseEvent", { type: "mouseMoved", x: p.x, y: p.y });
    return { result: { hovered: p.element, x: p.x, y: p.y, trusted: true } };
  }),

  type: withTab(async (c, tab, ctx) => {
    const pg = pager(c, tab, ctx);
    const text = String(c.text ?? c.value ?? "");
    const ui = uiFor(`AI typing into ${targetLabel(c)}`);
    let result;
    if (c.trusted) {
      result = await pg("focus", [targetOf(c), { clear: c.clear !== false }], ui);
      if (text) await cdp(tab.id, "Input.insertText", { text });
      if (c.enter) await cdpKey(tab.id, "Enter");
      result.trusted = true;
    } else {
      result = await pg("type", [targetOf(c), text, { clear: c.clear !== false, enter: !!c.enter }], ui);
    }
    if (c.wait_nav) await waitForNavigation(tab.id, ctx, 1500);
    return { result };
  }),

  press: withTab(async (c, tab, ctx) => {
    if (!c.key) throw new BridgeError('"key" is required', "e.g. Enter, Escape, Tab, ArrowDown, Control+a");
    const pg = pager(c, tab, ctx);
    const n = Math.min(Math.max(Number(c.repeat) || 1, 1), 100);
    if (c.trusted === false) {
      const k = parseCombo(c.key);
      const r = await pg("keys", [hasTarget(c) ? targetOf(c) : null, { key: k.key, code: k.code, keyCode: k.vk, text: k.text, modifiers: k.modifiers }, n],
        uiFor(`AI pressing ${c.key}`));
      if (c.wait_nav) await waitForNavigation(tab.id, ctx, 1500);
      return { result: { pressed: c.key, times: n, trusted: false, ...r } };
    }
    if (hasTarget(c)) await pg("focus", [targetOf(c), { clear: false }], uiFor(`AI pressing ${c.key}`));
    for (let i = 0; i < n; i++) await cdpKey(tab.id, c.key);
    if (c.wait_nav) await waitForNavigation(tab.id, ctx, 1500);
    return { result: { pressed: c.key, times: n } };
  }),

  select: withTab(async (c, tab, ctx) => {
    if (c.value == null) throw new BridgeError('"value" is required');
    return { result: await pager(c, tab, ctx)("select", [targetOf(c), c.value], uiFor(`AI selecting "${c.value}"`)) };
  }),

  scroll: withTab(async (c, tab, ctx) => ({
    result: await pager(c, tab, ctx)("scroll", [{ ...targetOf(c), ...pick(c, ["to", "y", "by", "container"]) }]),
  })),

  drag: withTab(async (c, tab, ctx) => {
    const pg = pager(c, tab, ctx);
    const dst = toTargetOf(c);
    const hasDst = Object.keys(dst).length > 0;
    if (!hasTarget(c) && (c.x == null || c.y == null)) throw new BridgeError("drag needs a source: ref|selector|find or x+y");
    if (!hasDst && (c.to_x == null || c.to_y == null)) throw new BridgeError("drag needs a destination: to_ref|to_selector|to_find or to_x+to_y");
    if (c.html5) {
      if (!hasTarget(c) || !hasDst) throw new BridgeError("html5 drag needs element source and destination");
      return { result: await pg("drag5", [targetOf(c), dst], uiFor(`AI dragging ${targetLabel(c)}`)) };
    }
    const a = hasTarget(c) ? await pg("point", [targetOf(c)], uiFor(`AI dragging ${targetLabel(c)}`)) : { x: Number(c.x), y: Number(c.y) };
    const b = hasDst ? await pg("point", [dst, { scroll: false }]) : { x: Number(c.to_x), y: Number(c.to_y) };
    const steps = Math.min(Math.max(Number(c.steps) || 12, 2), 100);
    await cdp(tab.id, "Input.dispatchMouseEvent", { type: "mouseMoved", x: a.x, y: a.y });
    await cdp(tab.id, "Input.dispatchMouseEvent", { type: "mousePressed", x: a.x, y: a.y, button: "left", buttons: 1, clickCount: 1 });
    for (let i = 1; i <= steps; i++) {
      const x = a.x + ((b.x - a.x) * i) / steps, y = a.y + ((b.y - a.y) * i) / steps;
      await cdp(tab.id, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "left", buttons: 1 });
      await sleep(16);
    }
    await cdp(tab.id, "Input.dispatchMouseEvent", { type: "mouseReleased", x: b.x, y: b.y, button: "left", buttons: 0, clickCount: 1 });
    return { result: { dragged: a.element || `(${a.x}, ${a.y})`, to: b.element || `(${b.x}, ${b.y})`, trusted: true,
      ...(b.offscreen ? { warning: "Destination was outside the viewport" } : {}) } };
  }),

  upload: withTab(async (c, tab, ctx) => {
    const files = Array.isArray(c.files) ? c.files.map(String) : c.file ? [String(c.file)] : [];
    if (!files.length) throw new BridgeError('"files" (array of absolute paths) is required');
    if (c.frame_id != null && Number(c.frame_id) !== 0) throw new BridgeError("upload inside iframes is not supported");
    const token = crypto.randomUUID();
    const marked = await pager(c, tab, ctx)("mark", [hasTarget(c) ? targetOf(c) : { selector: "input[type=file]" }, token], uiFor("AI attaching files"));
    const find = `(() => { const f = (r) => { const e = r.querySelector('[data-aib-mark="${token}"]'); if (e) return e;
      for (const x of r.querySelectorAll('*')) if (x.shadowRoot) { const y = f(x.shadowRoot); if (y) return y; } return null; };
      return f(document); })()`;
    const ev = await cdp(tab.id, "Runtime.evaluate", { expression: find });
    const objectId = ev.result && ev.result.objectId;
    if (!objectId) throw new BridgeError("Could not locate the file input", "Retry, or pass its selector");
    await cdp(tab.id, "DOM.setFileInputFiles", { files, objectId });
    const after = await cdp(tab.id, "Runtime.callFunctionOn", {
      objectId, returnByValue: true,
      functionDeclaration: "function () { this.removeAttribute('data-aib-mark'); return Array.from(this.files || [], (f) => ({ name: f.name, bytes: f.size, type: f.type })); }",
    });
    return { result: { input: marked.input, files: after.result && after.result.value } };
  }),

  dialog: withTab(async (c, tab) => {
    if (c.auto) {
      const policy = String(c.auto);
      if (!["accept", "dismiss", "off"].includes(policy)) throw new BridgeError('auto must be "accept", "dismiss" or "off"');
      const res = await mainWorld(tab, (pol, text) => {
        const W = window;
        if (!W.__aibDialogs) {
          Object.defineProperty(W, "__aibDialogs", {
            value: { seen: [], orig: { alert: W.alert, confirm: W.confirm, prompt: W.prompt } }, configurable: true,
          });
        }
        const st = W.__aibDialogs;
        st.policy = pol; st.text = text;
        if (pol === "off") Object.assign(W, st.orig);
        else {
          const log = (type, message, answer) => { st.seen.push({ type, message: String(message ?? ""), answer, t: Date.now() }); if (st.seen.length > 50) st.seen.shift(); };
          W.alert = function (m) { log("alert", m, true); };
          W.confirm = function (m) { const a = st.policy === "accept"; log("confirm", m, a); return a; };
          W.prompt = function (m, d) { const a = st.policy === "accept" ? (st.text ?? d ?? "") : null; log("prompt", m, a); return a; };
        }
        return { policy: pol, seen: st.seen.slice(-20) };
      }, [policy, c.text ?? null], { allFrames: false });
      return { result: { ...res, note: "Applies to this page until it navigates; window.onbeforeunload prompts are not covered." } };
    }
    if (c.accept != null) {
      await cdp(tab.id, "Page.enable");
      await cdp(tab.id, "Page.handleJavaScriptDialog", { accept: !!c.accept, ...(c.text != null ? { promptText: String(c.text) } : {}) });
      return { result: { handled: true, accepted: !!c.accept } };
    }
    let seen = null, blocked = false;
    try {
      seen = await mainWorld(tab, () => (window.__aibDialogs ? { policy: window.__aibDialogs.policy, seen: window.__aibDialogs.seen.slice(-20) } : null), [], { ms: 1500 });
    } catch { blocked = true; }
    const dbg = debuggees.get(tab.id);
    return { result: { open_dialog: (dbg && dbg.dialog) || (blocked ? "probably (page is not responding)" : null), auto: seen } };
  }),

  unlock: withTab(async (c, tab) => {
    const frames = await mainWorld(tab, (aggressive) => {
      const W = window, D = document;
      const st = W.__aibUnlock || (Object.defineProperty(W, "__aibUnlock", { value: { aggressive: false }, configurable: true }), W.__aibUnlock);
      if (!D.getElementById("__aib_unlock_css")) {
        const style = D.createElement("style");
        style.id = "__aib_unlock_css";
        style.textContent = "*, *::before, *::after { user-select: text !important; -webkit-user-select: text !important; " +
          "-webkit-touch-callout: default !important; } ::selection { background: #b3d4fc !important; color: inherit !important; }";
        (D.head || D.documentElement).appendChild(style);
      }
      const props = ["oncontextmenu", "onselectstart", "oncopy", "oncut", "onpaste", "ondragstart", "onbeforecopy"];
      if (aggressive) props.push("onmousedown", "onmouseup", "onkeydown");
      let cleared = 0;
      const strip = (el) => {
        for (const p of props) {
          if (el[p]) { el[p] = null; cleared++; }
          if (el.removeAttribute && el.hasAttribute && el.hasAttribute(p)) { el.removeAttribute(p); cleared++; }
        }
      };
      [W, D, D.documentElement, D.body].forEach((el) => el && strip(el));
      D.querySelectorAll("*").forEach(strip);
      if (!st.installed) {
        st.installed = true;
        const stop = (e) => { e.stopImmediatePropagation(); };
        for (const ev of ["contextmenu", "selectstart", "copy", "cut", "paste", "dragstart", "beforecopy"]) W.addEventListener(ev, stop, true);
        W.addEventListener("keydown", (e) => {
          const k = String(e.key || "").toLowerCase();
          if ((e.ctrlKey || e.metaKey) && ["c", "x", "v", "a"].includes(k)) e.stopImmediatePropagation();
        }, true);
      }
      if (aggressive && !st.aggressive) {
        st.aggressive = true;
        for (const ev of ["mousedown", "mouseup"]) W.addEventListener(ev, (e) => { e.stopImmediatePropagation(); }, true);
      }
      try { console.info("[AI Chrome Bridge] copy / select / right-click restrictions removed"); } catch {}
      return { cleared_handlers: cleared, aggressive: st.aggressive };
    }, [!!c.aggressive], { allFrames: c.all_frames !== false, ms: 8000 });
    const per = (Array.isArray(frames) ? frames : [{ result: frames }]).filter((f) => f && f.result);
    return {
      result: {
        unlocked: true, frames: per.length,
        cleared_handlers: per.reduce((n, f) => n + f.result.cleared_handlers, 0),
        aggressive: !!c.aggressive,
        note: "Text selection, copy/cut/paste, right-click and drag are re-enabled until the page reloads." +
          (c.aggressive ? " mousedown/mouseup handlers are blocked too, which can break buttons and menus: reload to undo." : ""),
      },
    };
  }),

  wait: withTab(async (c, tab, ctx) => {
    const budget = Math.max(200, ctx.deadline - Date.now() - 300);
    const timeout = Math.min(Number(c.timeout_ms) || 10000, budget);
    const start = Date.now();
    const pageCond = c.selector || c.find != null || c.text != null;
    if (!pageCond && !c.url_includes && !c.title_includes && !c.load && !c.network_idle && !c.js) {
      throw new BridgeError("Nothing to wait for", "Pass selector, find, text, url_includes, title_includes, load, network_idle or js");
    }
    const idleMs = Math.max(100, Number(c.idle_ms) || 500);
    const pg = pager(c, tab, { deadline: start + timeout + 2000 });
    let lastErr;
    for (;;) {
      try {
        const t = await chrome.tabs.get(tab.id);
        let ok = true;
        if (c.url_includes) ok = (t.url || "").includes(c.url_includes);
        if (ok && c.title_includes) ok = (t.title || "").toLowerCase().includes(String(c.title_includes).toLowerCase());
        if (ok && c.load) ok = t.status === "complete";
        if (ok && c.network_idle) {
          const T = net.get(tab.id);
          ok = t.status === "complete" && netPending(tab.id) === 0 && (!T || Date.now() - T.last >= idleMs);
        }
        if (ok && pageCond) {
          const { present } = await pg("check", [pick(c, ["selector", "find", "text", "visible"])]);
          ok = c.gone ? !present : present;
        }
        if (ok && c.js) {
          const r = await runAction({ action: "exec", code: c.js, tab_id: tab.id, frame_id: c.frame_id, hud: false }, ctx);
          ok = !!r.result;
        }
        if (ok) return { result: { met: true, waited_ms: Date.now() - start } };
      } catch (e) {
        lastErr = e;
      }
      if (Date.now() - start >= timeout) {
        throw new BridgeError(`Condition not met within ${timeout}ms`, lastErr ? `Last error: ${lastErr.message}` : "Check the condition with snapshot");
      }
      await sleep(Math.max(50, Number(c.interval_ms) || 200));
    }
  }),

  record: async (c) => {
    const op = c.op || "status";
    if (op === "start") return { result: await startRecording(c.tab_id) };
    if (op === "stop") return { result: await stopRecording() };
    if (op === "clear") { recording.steps = []; await saveRecording(); return { result: { cleared: true } }; }
    return { result: { recording: recording.on, steps: recording.steps.length, batch: recording.steps } };
  },

  downloads: async (c, ctx) => {
    if (!chrome.downloads) throw new BridgeError("Downloads access is unavailable", "Reload the extension so it gets the downloads permission");
    const op = c.op || "list";
    const view = (d) => ({
      id: d.id, state: d.state, file: d.filename, url: d.finalUrl || d.url, mime: d.mime,
      bytes: d.bytesReceived, total: d.totalBytes > 0 ? d.totalBytes : undefined, ...(d.error ? { error: d.error } : {}),
      started: d.startTime, ...(d.exists === false ? { missing: true } : {}),
    });
    if (op === "download") {
      if (!c.url) throw new BridgeError('"url" is required');
      const id = await chrome.downloads.download({ url: normUrl(c.url), ...(c.filename ? { filename: String(c.filename) } : {}), saveAs: false });
      return { result: { started: id } };
    }
    if (op === "wait") {
      const timeout = Math.min(Number(c.timeout_ms) || 60000, Math.max(500, ctx.deadline - Date.now() - 300));
      const start = Date.now();
      for (;;) {
        const [d] = c.id != null ? await chrome.downloads.search({ id: Number(c.id) })
          : await chrome.downloads.search({ orderBy: ["-startTime"], limit: 1 });
        if (!d) throw new BridgeError("No download found", "Start one first (click a download link or op=download)");
        if (d.state !== "in_progress") return { result: view(d) };
        if (Date.now() - start > timeout) throw new BridgeError(`Download still running after ${timeout}ms`, `Progress: ${d.bytesReceived} of ${d.totalBytes} bytes`);
        await sleep(300);
      }
    }
    const list = await chrome.downloads.search({ orderBy: ["-startTime"], limit: Math.min(Number(c.limit) || 10, 100) });
    return { result: list.map(view) };
  },

  group: async (c) => {
    if (!chrome.tabGroups) throw new BridgeError("Tab groups are unavailable", "Reload the extension so it gets the tabGroups permission");
    let ids = Array.isArray(c.tab_ids) ? c.tab_ids.map(Number) : [(await resolveTab(c)).id];
    const opts = { tabIds: ids };
    if (c.group_id != null) opts.groupId = Number(c.group_id);
    const gid = await chrome.tabs.group(opts);
    const upd = pick(c, ["title", "color", "collapsed"]);
    if (Object.keys(upd).length) await chrome.tabGroups.update(gid, upd);
    const g = await chrome.tabGroups.get(gid);
    return { result: { group_id: gid, title: g.title, color: g.color, collapsed: g.collapsed, tabs: ids } };
  },

  ungroup: async (c) => {
    const ids = Array.isArray(c.tab_ids) ? c.tab_ids.map(Number) : [(await resolveTab(c)).id];
    await chrome.tabs.ungroup(ids);
    return { result: { ungrouped: ids } };
  },

  groups: async () => {
    if (!chrome.tabGroups) throw new BridgeError("Tab groups are unavailable");
    const groups = await chrome.tabGroups.query({});
    const tabs = await chrome.tabs.query({});
    return { result: groups.map((g) => ({ id: g.id, title: g.title, color: g.color, collapsed: g.collapsed, window: g.windowId,
      tabs: tabs.filter((t) => t.groupId === g.id).map((t) => t.id) })) };
  },

  pdf: withTab(async (c, tab) => {
    const params = { printBackground: c.background !== false, landscape: !!c.landscape, preferCSSPageSize: true };
    if (c.scale) params.scale = Math.min(Math.max(Number(c.scale), 0.1), 2);
    const r = await cdp(tab.id, "Page.printToPDF", params);
    return { result: { mime: "application/pdf", base64: r.data } };
  }),

  emulate: withTab(async (c, tab) => {
    const PRESETS = {
      iphone: { width: 390, height: 844, dpr: 3, mobile: true }, pixel: { width: 412, height: 915, dpr: 2.625, mobile: true },
      ipad: { width: 820, height: 1180, dpr: 2, mobile: true }, laptop: { width: 1366, height: 768, dpr: 1, mobile: false },
      desktop: { width: 1920, height: 1080, dpr: 1, mobile: false },
    };
    if (c.reset) {
      const e = debuggees.get(tab.id);
      if (e) {
        await cdp(tab.id, "Emulation.clearDeviceMetricsOverride").catch(() => {});
        await cdp(tab.id, "Emulation.setTouchEmulationEnabled", { enabled: false }).catch(() => {});
        e.emulating = null;
        if (!e.netCapture) { e.persist = false; armDetach(tab.id, e); }
      }
      return { result: { reset: true } };
    }
    const p = { ...(c.device ? PRESETS[String(c.device).toLowerCase()] : {}), ...pick(c, ["width", "height", "dpr", "mobile"]) };
    if (c.device && !PRESETS[String(c.device).toLowerCase()]) throw new BridgeError(`Unknown device "${c.device}"`, `Use one of: ${Object.keys(PRESETS).join(", ")}, or width/height`);
    if (!p.width || !p.height) throw new BridgeError("emulate needs device or width+height", 'e.g. device="iphone" or width=375, height=812');
    const e = await ensureAttached(tab.id);
    e.persist = true;
    armDetach(tab.id, e);
    await cdp(tab.id, "Emulation.setDeviceMetricsOverride", {
      width: Math.round(p.width), height: Math.round(p.height), deviceScaleFactor: Number(p.dpr) || 0, mobile: !!p.mobile,
    });
    await cdp(tab.id, "Emulation.setTouchEmulationEnabled", { enabled: !!p.mobile, ...(p.mobile ? { maxTouchPoints: 5 } : {}) });
    e.emulating = p;
    return { result: { emulating: p, note: "Stays on until emulate reset=true (the debugger bar shows meanwhile)." } };
  }),

  network_body: withTab(async (c, tab) => {
    const T = net.get(tab.id);
    let entry = null;
    if (c.seq != null && T) entry = T.list.find((e) => e.seq === Number(c.seq));
    else if (c.url_includes && T) {
      const q = String(c.url_includes).toLowerCase();
      entry = [...T.list].reverse().find((e) => e.url.toLowerCase().includes(q));
    }
    if (!entry) throw new BridgeError("No such request in the network log", "Use seq from browser_network, or url_includes");
    if (isPrivate(entry.url)) throw privateError(entry.url);
    const max = Math.min(Math.max(Number(c.max_chars) || 20000, 100), 2000000);
    const out = { seq: entry.seq, url: entry.url, method: entry.method, status: entry.status, type: entry.type };
    const dbg = debuggees.get(tab.id);
    if (dbg && dbg.netCapture) {
      const ev = [...dbg.events].reverse().find((x) => x.method === "Network.responseReceived" && x.params.response.url === entry.url);
      if (ev) {
        const reqEv = dbg.events.find((x) => x.method === "Network.requestWillBeSent" && x.params.requestId === ev.params.requestId);
        if (reqEv) {
          out.request_headers = reqEv.params.request.headers;
          if (reqEv.params.request.postData) out.request_body = String(reqEv.params.request.postData).slice(0, max);
        }
        out.response_headers = ev.params.response.headers;
        out.mime = ev.params.response.mimeType;
        try {
          const b = await cdp(tab.id, "Network.getResponseBody", { requestId: ev.params.requestId });
          if (b.base64Encoded && !/json|text|xml|javascript|html|css/i.test(out.mime || "")) {
            out.body_base64_bytes = Math.round((b.body.length * 3) / 4);
            out.note = "Binary body not shown";
          } else {
            const body = b.base64Encoded ? atob(b.body) : b.body;
            out.body = body.length > max ? body.slice(0, max) + `…[${body.length - max} more chars]` : body;
          }
          out.source = "captured";
          return { result: out };
        } catch (e) {
          out.capture_error = e.message;
        }
      }
    }
    if (entry.method !== "GET") {
      throw new BridgeError(`The ${entry.method} body was not captured`, "Turn on capture first: network capture=true, then repeat the request");
    }
    const r = await mainWorld(tab, async (url, maxChars) => {
      try {
        const res = await fetch(url, { credentials: "include", cache: "force-cache" });
        const text = await res.text();
        const headers = {};
        res.headers.forEach((v, k) => { headers[k] = v; });
        return { status: res.status, headers, body: text.length > maxChars ? text.slice(0, maxChars) + `…[${text.length - maxChars} more chars]` : text };
      } catch (e) {
        return { error: String(e) };
      }
    }, [entry.url, max], { frameId: entry.frame_id, ms: 15000 });
    if (r && r.error) throw new BridgeError(`Re-fetching the URL failed: ${r.error}`, "Turn on capture (network capture=true) and repeat the request");
    return { result: { ...out, response_headers: r.headers, body: r.body, source: "refetched",
      note: "Not captured live, so this is a fresh GET of the same URL (it may differ). Use network capture=true for exact bodies." } };
  }),

  screenshot: withTab(async (c, tab, ctx) => {
    const format = c.format === "jpeg" || c.format === "jpg" ? "jpeg" : "png";
    const mime = `image/${format}`;
    const quality = Math.min(Math.max(Number(c.quality) || 80, 1), 100);
    let clip = null;
    if (hasTarget(c)) {
      if (c.full_page) throw new BridgeError("Use either full_page or an element target, not both");
      clip = await pager(c, tab, ctx)("rect", [targetOf(c)]);
      await sleep(80);
    }
    const view = await page(tab, "viewport", [], { deadline: Date.now() + 3000 }).catch(() => null);
    let data = null;
    if (!c.full_page && tab.active && !c.cdp) {
      try {
        await sleep(60);
        const url = await chrome.tabs.captureVisibleTab(tab.windowId, { format, quality });
        data = url.slice(url.indexOf(",") + 1);
      } catch {}
    }
    if (!data) {
      const params = { format, captureBeyondViewport: !!c.full_page };
      if (format === "jpeg") params.quality = quality;
      if (c.full_page) {
        const m = await cdp(tab.id, "Page.getLayoutMetrics");
        const s = m.cssContentSize || m.contentSize;
        params.clip = { x: 0, y: 0, width: Math.ceil(s.width), height: Math.min(Math.ceil(s.height), 16384), scale: 1 };
      }
      data = await captureHidden(tab, params);
    }
    const result = { mime, base64: data };
    const maxWidth = Number(c.max_width) || 0;
    if ((clip || maxWidth) && !c.full_page) {
      const img = await processImage(data, mime, { clip, viewportWidth: view && view.width, maxWidth, quality });
      result.base64 = img.base64;
      result.size = { width: img.width, height: img.height };
      if (clip) result.element = clip.element;
      if (!clip) result.note = `Image px x ${img.css_px_per_image_px} = CSS px for click x/y`;
    } else if (maxWidth && c.full_page) {
      const img = await processImage(data, mime, { maxWidth, quality });
      result.base64 = img.base64;
      result.size = { width: img.width, height: img.height };
    }
    if (view) {
      result.viewport = view;
      if (!result.note && !clip) result.note = `Image pixels / ${view.dpr} = CSS pixels for click x/y`;
    }
    return { result };
  }),

  console: withTab(async (c, tab) => {
    const target = { tabId: tab.id };
    if (c.frame_id != null) target.frameIds = [Number(c.frame_id)];
    await withTimeout(chrome.scripting.executeScript({ target, world: "MAIN", files: ["page_console.js"] }), 5000,
      () => new BridgeError("The page did not respond", DIALOG_HINT));
    const [r] = await chrome.scripting.executeScript({
      target,
      world: "MAIN",
      func: (since, clear, levels, limit) => {
        const C = globalThis.__aibConsole;
        let entries = C.buf.filter((e) => e.seq > since && (!levels || levels.includes(e.level)));
        if (limit > 0 && entries.length > limit) entries = entries.slice(-limit);
        const last = C.buf.length ? C.buf[C.buf.length - 1].seq : since;
        if (clear) C.clear();
        return { capturing_since: new Date(C.started).toISOString(), last_seq: last, entries };
      },
      args: [Number(c.since) || 0, !!c.clear, Array.isArray(c.levels) ? c.levels : null, Number(c.limit) || 0],
    });
    const result = r.result;
    if (!result.entries.length && Date.now() - Date.parse(result.capturing_since) < 1500) {
      result.hint = "Capture just started on this tab. Earlier messages were not recorded; turn on 'Capture console on all pages' in the extension popup to record from page load (or reload the tab now).";
    }
    return { result };
  }),

  network: withTab(async (c, tab) => {
    if (!chrome.webRequest) throw new BridgeError("Network logging is unavailable", "Reload the extension so it gets the webRequest permission");
    if (!settings.network_log) throw new BridgeError("Network logging is turned off", "Turn on 'Record network requests' in the extension popup");
    if (c.capture != null) {
      if (c.capture) {
        const e = await ensureAttached(tab.id);
        e.persist = true; e.capture = true; e.netCapture = true;
        armDetach(tab.id, e);
        await cdp(tab.id, "Network.enable", { maxTotalBufferSize: 50000000, maxResourceBufferSize: 10000000 });
      } else {
        const e = debuggees.get(tab.id);
        if (e) {
          await cdp(tab.id, "Network.disable").catch(() => {});
          e.netCapture = false;
          if (!e.emulating) { e.persist = false; e.capture = false; armDetach(tab.id, e); }
        }
      }
    }
    const T = net.get(tab.id) || { list: [], seq: 0, last: Date.now() };
    const since = Number(c.since) || 0;
    const q = c.url_includes ? String(c.url_includes).toLowerCase() : null;
    const types = Array.isArray(c.types) ? c.types : c.types ? [String(c.types)] : null;
    let list = T.list.filter((e) => e.seq > since
      && (!q || e.url.toLowerCase().includes(q))
      && (!types || types.includes(e.type))
      && (!c.errors_only || e.state === "failed" || e.status >= 400)
      && (!c.pending_only || e.state === "pending"));
    const total = list.length;
    const limit = Math.min(Math.max(Number(c.limit) || 100, 1), NET_MAX);
    if (list.length > limit) list = list.slice(-limit);
    const now = Date.now();
    const entries = list.map((e) => {
      const { id, t, ...rest } = e;
      const o = { ...rest, url: e.url.length > 300 ? e.url.slice(0, 299) + "…" : e.url, at: new Date(t).toISOString().slice(11, 23) };
      if (e.state === "pending") o.ms = Math.round(now - t);
      return o;
    });
    if (c.clear) { T.list = []; if (T.byId) T.byId.clear(); }
    const dbgE = debuggees.get(tab.id);
    return { result: { last_seq: T.seq, matched: total, shown: entries.length, pending: netPending(tab.id),
      capturing_bodies: !!(dbgE && dbgE.netCapture), entries } };
  }),

  cookies: withTab(async (c, tab) => {
    if (!chrome.cookies) throw new BridgeError("Cookie access is unavailable", "Reload the extension so it gets the cookies permission");
    const url = c.url ? normUrl(c.url) : tab.url;
    if (!/^https?:/i.test(url || "")) throw new BridgeError(`Cookies need an http(s) URL (got ${url})`);
    let storeId;
    try {
      const stores = await chrome.cookies.getAllCookieStores();
      const s = stores.find((x) => x.tabIds.includes(tab.id));
      if (s) storeId = s.id;
    } catch {}
    const op = c.op || "get";
    const base = storeId ? { storeId } : {};
    const view = (k) => ({
      name: k.name,
      value: settings.privacy ? `[hidden, ${k.value.length} chars]` : k.value.length > 300 ? k.value.slice(0, 299) + "…" : k.value,
      domain: k.domain, path: k.path,
      ...(k.secure ? { secure: true } : {}), ...(k.httpOnly ? { http_only: true } : {}), same_site: k.sameSite,
      expires: k.session ? "session" : new Date(k.expirationDate * 1000).toISOString(),
    });
    const cookieUrl = (k) => `http${k.secure ? "s" : ""}://${k.domain.replace(/^\./, "")}${k.path}`;
    if (op === "get") {
      let list = await chrome.cookies.getAll({ ...base, url });
      if (c.name) list = list.filter((k) => k.name === c.name);
      return { result: { url, count: list.length, cookies: list.map(view) } };
    }
    if (op === "set") {
      if (!c.name) throw new BridgeError('"name" is required');
      const k = await chrome.cookies.set({
        ...base, url, name: String(c.name), value: String(c.value ?? ""),
        ...pick(c, ["domain", "path", "secure"]), ...(c.http_only != null ? { httpOnly: !!c.http_only } : {}),
        ...(c.same_site ? { sameSite: c.same_site } : {}), ...(c.expires != null ? { expirationDate: Number(c.expires) } : {}),
      });
      if (!k) throw new BridgeError("Chrome refused to set the cookie", "Check domain/secure/sameSite against the URL");
      return { result: { set: view(k) } };
    }
    if (op === "remove") {
      if (!c.name) throw new BridgeError('"name" is required');
      await chrome.cookies.remove({ ...base, url, name: String(c.name) });
      return { result: { removed: c.name } };
    }
    if (op === "clear") {
      const list = await chrome.cookies.getAll({ ...base, url });
      for (const k of list) await chrome.cookies.remove({ ...base, url: cookieUrl(k), name: k.name });
      return { result: { removed: list.length } };
    }
    throw new BridgeError(`Unknown cookies op "${op}"`, "Use get, set, remove or clear");
  }),

  storage: withTab(async (c, tab, ctx) => ({
    result: await pager(c, tab, ctx)("storage", [pick(c, ["kind", "op", "key", "value", "max_chars"])]),
  })),

  cdp: withTab(async (c, tab) => {
    if (!c.method) throw new BridgeError('"method" is required', "e.g. Runtime.evaluate, Network.getCookies, Page.printToPDF");
    if (c.keep_attached) {
      const e = await ensureAttached(tab.id);
      e.persist = true;
      e.capture = true;
      armDetach(tab.id, e);
    }
    return { result: await cdp(tab.id, c.method, c.params || {}) };
  }),

  cdp_events: withTab(async (c, tab) => {
    const e = debuggees.get(tab.id);
    if (!e || !e.capture) throw new BridgeError("No CDP events are being recorded for this tab", 'Call cdp with keep_attached=true first (e.g. method "Network.enable")');
    const since = Number(c.since) || 0;
    const prefix = c.method ? String(c.method) : "";
    let list = e.events.filter((x) => x.seq > since && x.method.startsWith(prefix));
    const limit = Math.min(Math.max(Number(c.limit) || 100, 1), 1000);
    if (list.length > limit) list = list.slice(-limit);
    if (c.clear) e.events = [];
    return { result: { last_seq: e.seq, events: list } };
  }),

  cdp_detach: withTab(async (c, tab) => {
    const e = debuggees.get(tab.id);
    if (e) clearTimeout(e.timer);
    debuggees.delete(tab.id);
    await chrome.debugger.detach({ tabId: tab.id }).catch(() => {});
    return { result: { detached: !!e } };
  }),

  batch: async (c, ctx) => {
    const steps = Array.isArray(c.steps) ? c.steps : [];
    if (!steps.length) throw new BridgeError('"steps" must be a non-empty array of commands');
    const results = [];
    let allOk = true;
    for (let i = 0; i < steps.length; i++) {
      const step = { ...pick(c, ["tab", "tab_id", "frame_id"]), ...steps[i] };
      const t0 = Date.now();
      try {
        if (step.action === "batch") throw new BridgeError("batch cannot be nested");
        if (Date.now() > ctx.deadline - 200) throw new BridgeError("Out of time before this step", 'Raise "timeout"');
        await gate(step, ctx);
        const out = await runAction(step, ctx);
        results.push({ step: i, action: step.action, ok: true, result: out.result, ...(out.tab ? { tab: out.tab } : {}), ms: Date.now() - t0 });
      } catch (e) {
        allOk = false;
        results.push({ step: i, action: step.action, ok: false, error: e.message, hint: e.hint || hintFor(e.message), ms: Date.now() - t0 });
        if (c.stop_on_error !== false) break;
      }
    }
    const out = { result: results };
    if (!allOk) {
      const bad = results.find((r) => !r.ok);
      Object.assign(out, { ok: false, error: `Step ${bad.step} (${bad.action}) failed: ${bad.error}`, hint: bad.hint });
    }
    return out;
  },
};

const recording = { on: false, steps: [], lastTab: null };
const REC_ID = "aib-recorder";
chrome.storage.session.get({ aib_recording: null }).then((r) => {
  if (r.aib_recording) Object.assign(recording, r.aib_recording);
}).catch(() => {});

const saveRecording = () => chrome.storage.session.set({ aib_recording: { on: recording.on, steps: recording.steps } }).catch(() => {});

function addRecordedStep(step, tab, frameId) {
  if (!step || !step.action || isPrivate(tab.url)) return;
  if (frameId) step.frame_note = "recorded inside an iframe; add frame_id when replaying";
  const prev = recording.steps[recording.steps.length - 1];
  if (recording.lastTab != null && recording.lastTab !== tab.id) {
    recording.steps.push({ action: "activate", tab: hostOf(tab.url) || tab.title });
  }
  recording.lastTab = tab.id;
  if (prev && step.action === "type" && prev.action === "type" && prev.selector === step.selector && prev.find === step.find) {
    prev.text = step.text;
  } else {
    recording.steps.push(step);
  }
  if (recording.steps.length > 500) recording.steps.shift();
  saveRecording();
}

const hostOf = (u) => { try { return new URL(u).host; } catch { return ""; } };

async function startRecording(tabId) {
  recording.on = true;
  recording.steps = [];
  recording.lastTab = null;
  const tab = tabId != null ? await chrome.tabs.get(Number(tabId)) : await resolveTab({}).catch(() => null);
  if (tab && /^https?:/.test(tab.url || "") && !isPrivate(tab.url)) {
    recording.steps.push({ action: "navigate", url: tab.url });
    recording.lastTab = tab.id;
  }
  try {
    const existing = await chrome.scripting.getRegisteredContentScripts({ ids: [REC_ID] });
    if (!existing.length) {
      await chrome.scripting.registerContentScripts([{ id: REC_ID, js: ["page_recorder.js"], matches: ["<all_urls>"], runAt: "document_idle", allFrames: true, persistAcrossSessions: false }]);
    }
  } catch {}
  const tabs = await chrome.tabs.query({});
  await Promise.all(tabs.filter((t) => /^https?:|^file:/.test(t.url || "") && !isPrivate(t.url)).map((t) =>
    chrome.scripting.executeScript({ target: { tabId: t.id, allFrames: true }, files: ["page_recorder.js"] }).catch(() => {})));
  await Promise.all(tabs.map((t) => chrome.tabs.sendMessage(t.id, { type: "aib_rec", on: true }).catch(() => {})));
  await saveRecording();
  addLog("Recording started", true, { sys: true });
  return { recording: true };
}

async function stopRecording() {
  recording.on = false;
  try { await chrome.scripting.unregisterContentScripts({ ids: [REC_ID] }); } catch {}
  const tabs = await chrome.tabs.query({});
  await Promise.all(tabs.map((t) => chrome.tabs.sendMessage(t.id, { type: "aib_rec", on: false }).catch(() => {})));
  await saveRecording();
  addLog(`Recording stopped (${recording.steps.length} steps)`, true, { sys: true });
  return { recording: false, steps: recording.steps.length, batch: recording.steps };
}

if (chrome.webNavigation) {
  chrome.webNavigation.onCommitted.addListener((d) => {
    if (!recording.on || d.frameId !== 0 || isPrivate(d.url)) return;
    const q = d.transitionQualifiers || [];
    if (d.transitionType === "reload") recording.steps.push({ action: "reload" });
    else if (q.includes("forward_back")) recording.steps.push({ action: "back", note: "or forward" });
    else if (["typed", "auto_bookmark", "generated", "keyword"].includes(d.transitionType)) recording.steps.push({ action: "navigate", url: d.url });
    else if (d.transitionType === "link" || d.transitionType === "form_submit") recording.steps.push({ action: "wait", load: true });
    else return;
    recording.lastTab = d.tabId;
    saveRecording();
  });
}

async function syncConsoleCapture() {
  const id = "aib-console";
  const existing = await chrome.scripting.getRegisteredContentScripts({ ids: [id] });
  if (settings.console_capture && !existing.length) {
    await chrome.scripting.registerContentScripts([{
      id, js: ["page_console.js"], matches: ["<all_urls>"], runAt: "document_start", world: "MAIN", allFrames: true,
      persistAcrossSessions: true,
    }]);
  } else if (!settings.console_capture && existing.length) {
    await chrome.scripting.unregisterContentScripts({ ids: [id] });
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return;
  if (msg.type === "status") {
    sendResponse({ ...state, version: VERSION, settings: { ...settings }, userScripts: userScriptsReady(),
      recording: { on: recording.on, steps: recording.steps.length, batch: recording.on ? null : recording.steps } });
  } else if (msg.type === "set") {
    const prevPort = settings.port;
    Object.assign(settings, msg.settings || {});
    chrome.storage.local.set(settings);
    if ("console_capture" in (msg.settings || {})) syncConsoleCapture().catch(() => {});
    if ("network_log" in (msg.settings || {}) && !settings.network_log) net.clear();
    if (settings.port !== prevPort && ws) ws.close();
    else if ("profile_name" in (msg.settings || {})) sendHello();
    sendResponse({ ok: true });
  } else if (msg.type === "rec") {
    if (recording.on && sender.tab) addRecordedStep(msg.step, sender.tab, sender.frameId);
    sendResponse({ ok: true });
  } else if (msg.type === "answer_ask") {
    const f = askResolvers.get(msg.id);
    if (f) f(!!msg.allow);
    sendResponse({ ok: true });
  } else if (msg.type === "record") {
    const run = msg.op === "start" ? startRecording() : msg.op === "stop" ? stopRecording() : Promise.resolve({});
    run.then((r) => sendResponse({ ok: true, ...r })).catch((e) => sendResponse({ ok: false, error: String(e.message || e) }));
    return true;
  } else if (msg.type === "clear_logs") {
    state.logs = [];
    state.commands = 0;
    state.errors = 0;
    sendResponse({ ok: true });
  } else if (msg.type === "unlock_active") {
    runAction({ action: "unlock" }, { deadline: Date.now() + 10000 })
      .then((out) => sendResponse({ ok: true, ...out }))
      .catch((e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
    return true;
  } else if (msg.type === "open_settings") {
    chrome.tabs.create({ url: `chrome://extensions/?id=${chrome.runtime.id}` });
    sendResponse({ ok: true });
  } else if (msg.type === "reconnect") {
    backoff = 400;
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    if (ws) ws.close(); else connect();
    sendResponse({ ok: true });
  }
});

chrome.alarms.create("aib-keepalive", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(() => connect());
chrome.runtime.onStartup.addListener(() => connect());
chrome.runtime.onInstalled.addListener(() => connect());
settingsReady.then(() => syncConsoleCapture()).catch(() => {});
updateBadge();
connect();
