const $ = (id) => document.getElementById(id);
let settingsShown = false;
let lastCommands = null;
let lastLogKey = "";

function fmtDuration(ms) {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

function spark(failed) {
  const el = $("spark");
  el.classList.remove("go", "fail");
  void el.offsetWidth;
  el.classList.toggle("fail", failed);
  el.classList.add("go");
}

function renderState(res) {
  const on = res.connected;
  $("link").classList.toggle("on", on);
  $("link").setAttribute("aria-label", on ? "Connected" : "Not connected");
  const state = $("state");
  state.replaceChildren();
  if (on) {
    const who = res.settings.profile_name ? ` as ${res.settings.profile_name}` : "";
    state.append("Connected", document.createTextNode(who), " for ");
    const b = document.createElement("b");
    b.textContent = res.connectedSince ? fmtDuration(Date.now() - res.connectedSince) : "a moment";
    state.append(b);
  } else if (res.idle) {
    state.textContent = "Offline because this profile has no open windows. It reconnects when you open one.";
  } else {
    state.textContent = `Bridge server offline (port ${res.settings.port}). It starts with your AI's next browser command, or run start.bat.`;
  }
}

function renderLogs(logs) {
  const key = logs.length ? `${logs.length}:${logs[0].t}` : "empty";
  if (key === lastLogKey) return;
  lastLogKey = key;
  const box = $("logs");
  box.replaceChildren();
  if (!logs.length) {
    const p = document.createElement("div");
    p.className = "empty";
    p.textContent = "Nothing yet. Commands from your AI show up here.";
    box.append(p);
    return;
  }
  for (const l of logs) {
    const row = document.createElement("div");
    row.className = "row" + (l.ok ? "" : " err") + (l.sys ? " sys" : "");
    const time = document.createElement("time");
    time.textContent = new Date(l.t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
    const dot = document.createElement("span");
    dot.className = "dot";
    const what = document.createElement("span");
    what.className = "what";
    what.textContent = l.error ? `${l.text}: ${l.error}` : l.text;
    row.title = what.textContent;
    const ms = document.createElement("span");
    ms.className = "ms";
    ms.textContent = l.ms != null ? `${l.ms}ms` : "";
    row.append(time, dot, what, ms);
    box.append(row);
  }
}

let askId = null;
let wasRecording = false;

function renderAccess(mode) {
  for (const b of document.querySelectorAll(".seg button")) b.setAttribute("aria-pressed", String(b.dataset.mode === (mode || "full")));
}

function renderAsk(ask) {
  const box = $("ask");
  box.classList.toggle("show", !!ask);
  if (!ask) { askId = null; return; }
  if (askId !== ask.id) {
    askId = ask.id;
    $("askText").replaceChildren("The AI wants to ", Object.assign(document.createElement("b"), { textContent: ask.text }), ".");
  }
  $("askLeft").textContent = `${Math.max(0, Math.round((ask.until - Date.now()) / 1000))}s`;
}

async function renderRecording(rec) {
  const b = $("record");
  b.classList.toggle("rec-on", rec.on);
  b.textContent = rec.on ? `Stop (${rec.steps})` : "Record";
  if (wasRecording && !rec.on && rec.batch && rec.batch.length) {
    try {
      await navigator.clipboard.writeText(JSON.stringify(rec.batch, null, 1));
      toast(`${rec.batch.length} steps copied`, "ok");
    } catch {
      toast(`${rec.batch.length} steps recorded`, "ok");
    }
  }
  wasRecording = rec.on;
}

function render(res) {
  if (!res) return;
  renderAccess(res.settings.access);
  renderAsk(res.ask);
  if (res.recording) renderRecording(res.recording);
  $("ver").textContent = `v${res.version}`;
  renderState(res);
  $("cmds").textContent = res.commands;
  $("errs").textContent = res.errors;
  $("errWrap").classList.toggle("bad", res.errors > 0);
  $("usNotice").classList.toggle("show", res.userScripts === false);

  if (lastCommands !== null && res.commands > lastCommands) spark(res.logs[0] && !res.logs[0].ok);
  lastCommands = res.commands;

  if (!settingsShown) {
    settingsShown = true;
    $("hud").checked = !!res.settings.hud;
    $("privacy").checked = res.settings.privacy !== false;
    $("private_sites").value = (res.settings.private_sites || []).join("\n");
    $("console_capture").checked = !!res.settings.console_capture;
    $("network_log").checked = res.settings.network_log !== false;
    $("port").value = res.settings.port;
    $("profile_name").value = res.settings.profile_name || "";
  }
  renderLogs(res.logs);
}

function refresh() {
  chrome.runtime.sendMessage({ type: "status" }, (res) => {
    if (chrome.runtime.lastError) return;
    render(res);
  });
}

function toast(text, kind) {
  const t = $("toast");
  t.textContent = text;
  t.className = "toast" + (kind ? " " + kind : "");
  $("credit").hidden = !!text;
  clearTimeout(toast.timer);
  if (text) toast.timer = setTimeout(() => toast(""), 4000);
}

const set = (settings) => chrome.runtime.sendMessage({ type: "set", settings }, refresh);
$("private_sites").addEventListener("change", (e) => {
  const sites = e.target.value.split(/[\s,]+/).map((x) => x.trim().toLowerCase()).filter(Boolean);
  set({ private_sites: [...new Set(sites)] });
});
for (const id of ["hud", "console_capture", "network_log", "privacy"]) {
  $(id).addEventListener("change", (e) => set({ [id]: e.target.checked }));
}
$("profile_name").addEventListener("change", (e) => set({ profile_name: e.target.value.trim() }));
$("port").addEventListener("change", (e) => {
  const p = Number(e.target.value);
  if (Number.isInteger(p) && p > 0 && p < 65536) set({ port: p });
});
$("openSettings").addEventListener("click", () => chrome.runtime.sendMessage({ type: "open_settings" }));
$("reconnect").addEventListener("click", () => {
  const b = $("reconnect");
  b.classList.remove("spin");
  void b.offsetWidth;
  b.classList.add("spin");
  chrome.runtime.sendMessage({ type: "reconnect" }, refresh);
});
$("clearLog").addEventListener("click", () => chrome.runtime.sendMessage({ type: "clear_logs" }, refresh));
$("unlock").addEventListener("click", () => {
  const b = $("unlock");
  b.disabled = true;
  chrome.runtime.sendMessage({ type: "unlock_active" }, (res) => {
    b.disabled = false;
    if (chrome.runtime.lastError || !res) return toast("Could not reach the extension", "bad");
    if (res.ok) toast("Page unlocked", "ok");
    else toast(res.error && /Cannot access|chrome:\/\//i.test(res.error) ? "Chrome blocks this page" : "Could not unlock this page", "bad");
    refresh();
  });
});

for (const b of document.querySelectorAll(".seg button")) {
  b.addEventListener("click", () => { renderAccess(b.dataset.mode); set({ access: b.dataset.mode }); });
}
const answer = (allow) => askId && chrome.runtime.sendMessage({ type: "answer_ask", id: askId, allow }, refresh);
$("askAllow").addEventListener("click", () => answer(true));
$("askDeny").addEventListener("click", () => answer(false));
$("record").addEventListener("click", () => {
  const on = $("record").classList.contains("rec-on");
  chrome.runtime.sendMessage({ type: "record", op: on ? "stop" : "start" }, refresh);
});

const box = $("settingsBox");
box.open = localStorage.getItem("aib.settingsOpen") === "1";
box.addEventListener("toggle", () => localStorage.setItem("aib.settingsOpen", box.open ? "1" : "0"));

refresh();
setInterval(refresh, 1000);
