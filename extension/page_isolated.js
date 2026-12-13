(() => {
  if (globalThis.__aib && globalThis.__aib.v === 5) return;

  const INTERACTIVE = [
    "a[href]", "button", "input:not([type=hidden])", "select", "textarea", "summary",
    "[role=button]", "[role=link]", "[role=checkbox]", "[role=radio]", "[role=tab]", "[role=menuitem]",
    "[role=menuitemcheckbox]", "[role=menuitemradio]", "[role=option]", "[role=switch]", "[role=textbox]",
    "[role=combobox]", "[role=searchbox]", "[role=slider]", "[role=spinbutton]", "[role=treeitem]",
    "[contenteditable='']", "[contenteditable=true]", "[tabindex]:not([tabindex='-1'])", "[onclick]",
  ].join(",");

  class PageError extends Error {
    constructor(message, hint) { super(message); this.hint = hint; }
  }

  const refByEl = new WeakMap();
  const elByRef = new Map();
  let nextRef = 1;
  let ui = null;
  let lastSnap = null;

  const clean = (s, n = 80) => {
    s = String(s ?? "").replace(/\s+/g, " ").trim();
    return s.length > n ? s.slice(0, n - 1) + "…" : s;
  };

  function deepQueryAll(selector, root = document) {
    const out = [];
    const visit = (r) => {
      let found;
      try { found = r.querySelectorAll(selector); }
      catch { throw new PageError(`Invalid CSS selector: ${selector}`); }
      found.forEach((e) => out.push(e));
      r.querySelectorAll("*").forEach((e) => { if (e.shadowRoot) visit(e.shadowRoot); });
    };
    visit(root);
    return out;
  }

  function isVisible(el) {
    if (!el || !el.isConnected || !el.getBoundingClientRect) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    if (el.checkVisibility) return el.checkVisibility({ visibilityProperty: true, checkVisibilityCSS: true });
    const s = getComputedStyle(el);
    return s.visibility !== "hidden" && s.display !== "none";
  }

  const inViewport = (r) => r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;

  function roleOf(el) {
    const explicit = el.getAttribute("role");
    if (explicit) return explicit.split(/\s+/)[0];
    const tag = el.tagName.toLowerCase();
    if (tag === "a") return "link";
    if (tag === "button" || tag === "summary") return "button";
    if (tag === "select") return el.multiple ? "listbox" : "combobox";
    if (tag === "textarea") return "textbox";
    if (tag === "input") {
      const t = (el.type || "text").toLowerCase();
      return ({ checkbox: "checkbox", radio: "radio", range: "slider", number: "spinbutton", search: "searchbox",
        button: "button", submit: "button", reset: "button", image: "button", file: "file", color: "color",
        date: "date", "datetime-local": "datetime", time: "time" })[t] || "textbox";
    }
    if (el.isContentEditable) return "textbox";
    return tag;
  }

  function nameOf(el) {
    const aria = el.getAttribute("aria-label");
    if (aria && aria.trim()) return clean(aria);
    const lb = el.getAttribute("aria-labelledby");
    if (lb) {
      const t = lb.split(/\s+/).map((id) => document.getElementById(id)?.innerText || "").join(" ");
      if (t.trim()) return clean(t);
    }
    const tag = el.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
      if (el.labels && el.labels.length) {
        const t = Array.from(el.labels).map((l) => l.innerText).join(" ");
        if (t.trim()) return clean(t);
      }
      if (["submit", "button", "reset"].includes(el.type) && el.value) return clean(el.value);
      return clean(el.placeholder || el.title || el.getAttribute("name") || el.id || "");
    }
    const txt = el.innerText;
    if (txt && txt.trim()) return clean(txt);
    const img = el.querySelector && el.querySelector("img[alt],svg[aria-label]");
    if (img) return clean(img.getAttribute("alt") || img.getAttribute("aria-label"));
    return clean(el.title || el.getAttribute("alt") || el.getAttribute("name") || el.getAttribute("data-testid") || "");
  }

  function refFor(el) {
    let r = refByEl.get(el);
    if (!r) {
      r = nextRef++;
      refByEl.set(el, r);
      elByRef.set(r, new WeakRef(el));
    }
    return r;
  }

  function describe(el) {
    if (!el || !el.tagName) return String(el);
    let s = el.tagName.toLowerCase();
    if (el.id) s += "#" + el.id;
    const cls = typeof el.className === "string" ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 2) : [];
    if (cls.length) s += "." + cls.join(".");
    const n = nameOf(el);
    if (n) s += ` "${clean(n, 40)}"`;
    const r = refByEl.get(el);
    return r ? `[${r}] ${s}` : s;
  }

  const hasTarget = (t) => t && (t.ref != null || t.selector || t.find);

  function textSearch(q) {
    const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
    const hits = [];
    for (let n = walker.nextNode(); n && hits.length < 50; n = walker.nextNode()) {
      if (n.nodeValue && n.nodeValue.toLowerCase().includes(q)) {
        const el = n.parentElement;
        if (el && isVisible(el) && !["SCRIPT", "STYLE", "NOSCRIPT"].includes(el.tagName)) hits.push(el);
      }
    }
    return hits.map((el) => el.closest(INTERACTIVE) || el);
  }

  function resolve(t = {}) {
    if (t.ref != null) {
      const el = elByRef.get(Number(t.ref))?.deref();
      if (!el || !el.isConnected) {
        throw new PageError(`Ref ${t.ref} is not on the page any more`, "Take a new snapshot to get fresh refs");
      }
      return el;
    }
    if (t.selector) {
      const list = deepQueryAll(t.selector);
      if (!list.length) throw new PageError(`No element matches selector ${t.selector}`, "Run snapshot to see what is on the page");
      if (t.index != null) {
        const el = list[t.index];
        if (!el) throw new PageError(`Selector ${t.selector} has ${list.length} matches; index ${t.index} is out of range`);
        return el;
      }
      return list.find(isVisible) || list[0];
    }
    if (t.find != null) {
      const q = String(t.find).toLowerCase().trim();
      const scored = [];
      for (const el of deepQueryAll(INTERACTIVE)) {
        if (!isVisible(el)) continue;
        const n = nameOf(el).toLowerCase();
        if (!n) continue;
        if (n === q) scored.push([0, el]);
        else if (t.exact !== true && n.includes(q)) scored.push([1 + n.length / 10000, el]);
      }
      scored.sort((a, b) => a[0] - b[0]);
      let list = [...new Set(scored.map((s) => s[1]))];
      if (!list.length && t.exact !== true) list = [...new Set(textSearch(q))];
      const idx = t.index ?? 0;
      if (!list[idx]) throw new PageError(`No visible element with text "${t.find}"`, "Run snapshot to list elements, or use selector");
      return list[idx];
    }
    throw new PageError("No element target given", 'Pass "ref", "selector" or "find"');
  }

  function ensureInView(el) {
    const r = el.getBoundingClientRect();
    if (r.top < 0 || r.left < 0 || r.bottom > innerHeight || r.right > innerWidth) {
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    }
  }

  function deepElementFromPoint(x, y) {
    let el = document.elementFromPoint(x, y);
    while (el && el.shadowRoot) {
      const inner = el.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === el) break;
      el = inner;
    }
    return el;
  }

  function coveredBy(el, x, y) {
    const top = deepElementFromPoint(x, y);
    const covered = top && top !== el && !el.contains(top) && !top.contains(el)
      && !(el.getRootNode() !== document && el.getRootNode().host?.contains(top));
    return covered ? top : null;
  }

  function pointOf(el, scroll = true) {
    if (scroll) ensureInView(el);
    const r = el.getBoundingClientRect();
    const x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2);
    const out = { x, y, element: describe(el) };
    const top = coveredBy(el, x, y);
    if (top) out.obscured_by = describe(top);
    if (!inViewport(r)) out.offscreen = true;
    return out;
  }

  function cssPath(el) {
    if (!(el instanceof Element)) return null;
    const esc = (s) => (window.CSS && CSS.escape ? CSS.escape(s) : s);
    const root = el.getRootNode();
    const unique = (sel) => { try { return root.querySelectorAll(sel).length === 1; } catch { return false; } };
    if (el.id && unique(`#${esc(el.id)}`)) return `#${esc(el.id)}`;
    for (const a of ["data-testid", "data-test", "data-qa", "name", "aria-label"]) {
      const v = el.getAttribute(a);
      if (v && v.length < 80) {
        const sel = `${el.tagName.toLowerCase()}[${a}="${v.replace(/"/g, '\\"')}"]`;
        if (unique(sel)) return sel;
      }
    }
    const parts = [];
    let cur = el;
    for (let depth = 0; cur && cur.nodeType === 1 && depth < 8; depth++) {
      let part = cur.tagName.toLowerCase();
      if (cur.id && unique(`#${esc(cur.id)}`)) { parts.unshift(`#${esc(cur.id)}`); break; }
      const parent = cur.parentElement;
      if (parent) {
        const same = Array.from(parent.children).filter((x) => x.tagName === cur.tagName);
        if (same.length > 1) part += `:nth-of-type(${same.indexOf(cur) + 1})`;
      }
      parts.unshift(part);
      if (unique(parts.join(" > "))) break;
      cur = parent;
    }
    return parts.join(" > ");
  }

  let host, hudEl, hudMsg, boxEl, hideTimer;
  function ensureOverlay() {
    if (host && host.isConnected) return;
    host = document.createElement("aib-overlay");
    host.style.cssText = "all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647;";
    const root = host.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = `
      .hud{position:fixed;top:12px;right:12px;display:flex;align-items:center;gap:8px;max-width:420px;
        padding:8px 12px;border-radius:10px;background:rgba(15,23,42,.92);color:#e2e8f0;
        font:12px/1.4 system-ui,-apple-system,sans-serif;border:1px solid rgba(56,189,248,.5);
        box-shadow:0 8px 24px rgba(0,0,0,.35);opacity:0;transform:translateY(-4px);transition:opacity .2s,transform .2s}
      .hud.show{opacity:1;transform:none}
      .dot{width:8px;height:8px;flex:none;border-radius:50%;background:#38bdf8;box-shadow:0 0 8px #38bdf8}
      .msg{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      .box{position:fixed;border:2px solid #38bdf8;border-radius:6px;box-shadow:0 0 0 4px rgba(56,189,248,.25);
        opacity:0;transition:opacity .2s}
      .box.show{opacity:1}`;
    hudEl = document.createElement("div"); hudEl.className = "hud";
    const dot = document.createElement("span"); dot.className = "dot";
    hudMsg = document.createElement("span"); hudMsg.className = "msg";
    hudEl.append(dot, hudMsg);
    boxEl = document.createElement("div"); boxEl.className = "box";
    root.append(style, hudEl, boxEl);
    (document.documentElement || document.body).appendChild(host);
  }
  function showHud(msg, el) {
    try {
      ensureOverlay();
      hudMsg.textContent = msg;
      hudEl.classList.add("show");
      if (el) {
        const r = el.getBoundingClientRect();
        Object.assign(boxEl.style, { left: `${r.left - 3}px`, top: `${r.top - 3}px`, width: `${r.width + 6}px`, height: `${r.height + 6}px` });
        boxEl.classList.add("show");
      } else boxEl.classList.remove("show");
      clearTimeout(hideTimer);
      hideTimer = setTimeout(hideHud, 2200);
    } catch {}
  }
  function hideHud() {
    if (hudEl) hudEl.classList.remove("show");
    if (boxEl) boxEl.classList.remove("show");
  }
  const SECRET_AC = /current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp/i;
  const SECRET_NAME = /pass(word|wd|code)?|pwd|otp|one.?time|verification.?code|2fa|mfa|cvv|cvc|csc|security.?code|card.?num|ccnum|\bpin\b|secret|api.?key/i;
  const wasPassword = new WeakSet();
  const isSecret = (el) => {
    if (!(el instanceof HTMLInputElement)) return false;
    if (el.type === "password") { wasPassword.add(el); return true; }
    if (wasPassword.has(el)) return true;
    if (["checkbox", "radio", "button", "submit", "reset", "file", "hidden", "image", "range", "color"].includes(el.type)) return false;
    return SECRET_AC.test(el.autocomplete || "") || SECRET_NAME.test(`${el.name} ${el.id} ${el.getAttribute("aria-label") || ""}`);
  };
  const masked = (el) => (el.value ? "••••" : "");
  const notify = (el) => { if (ui && ui.hud) showHud(ui.hud, ui.highlight === false ? null : el); };

  function elementInfo(el, inView) {
    const e = { ref: refFor(el), role: roleOf(el), name: nameOf(el) };
    const tag = el.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
      if (isSecret(el)) e.value = masked(el);
      else if (el.type === "checkbox" || el.type === "radio") e.checked = el.checked;
      else if (tag === "SELECT") e.value = clean(el.selectedOptions?.[0]?.text || "", 60);
      else if (el.value) e.value = clean(el.value, 60);
      if (el.placeholder && clean(el.placeholder) !== e.name) e.placeholder = clean(el.placeholder, 40);
      if (el.required) e.required = true;
    }
    if (tag === "A" && el.href && !el.href.startsWith("javascript:")) {
      const origin = location.origin;
      const h = el.href.startsWith(origin) ? el.href.slice(origin.length) || "/" : el.href;
      e.href = h.length > 100 ? h.slice(0, 99) + "…" : h;
    }
    if (el.disabled || el.getAttribute("aria-disabled") === "true") e.disabled = true;
    const exp = el.getAttribute("aria-expanded");
    if (exp) e.expanded = exp === "true";
    const ac = el.getAttribute("aria-checked");
    if (ac) e.checked = ac === "true";
    if (el.getAttribute("aria-selected") === "true") e.selected = true;
    if (document.activeElement === el) e.focused = true;
    if (!inView) e.offscreen = true;
    return e;
  }

  function query(o = {}) {
    const limit = Math.min(Math.max(Number(o.limit) || 30, 1), 300);
    let list;
    if (o.selector) list = deepQueryAll(o.selector);
    else list = deepQueryAll(INTERACTIVE);
    if (!o.include_hidden) list = list.filter((el) => isVisible(el) && !el.closest("[aria-hidden=true]"));
    if (o.role) list = list.filter((el) => roleOf(el) === String(o.role));
    if (o.find != null) {
      const q = String(o.find).toLowerCase().trim();
      const named = list.filter((el) => {
        const n = nameOf(el).toLowerCase();
        return o.exact ? n === q : n.includes(q);
      });
      list = named.length || o.selector || o.exact ? named : [...new Set(textSearch(q))];
    }
    list = [...new Set(list)];
    const total = list.length;
    return {
      url: location.href, total, shown: Math.min(total, limit),
      elements: list.slice(0, limit).map((el) => elementInfo(el, inViewport(el.getBoundingClientRect()))),
    };
  }

  const STYLE_KEYS = ["display", "visibility", "opacity", "position", "z-index", "pointer-events", "overflow",
    "cursor", "color", "background-color", "font-size", "font-weight", "transform"];

  function inspect(t, o = {}) {
    const el = resolve(t);
    notify(el);
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    const keys = Array.isArray(o.styles) && o.styles.length ? o.styles : STYLE_KEYS;
    const styles = {};
    for (const k of keys) styles[k] = cs.getPropertyValue(k);
    const attrs = {};
    for (const a of Array.from(el.attributes || []).slice(0, 40)) attrs[a.name] = clean(a.value, 200);
    const cx = Math.round(r.left + r.width / 2), cy = Math.round(r.top + r.height / 2);
    const inView = inViewport(r);
    const top = inView ? coveredBy(el, cx, cy) : null;
    const disabledBy = el.closest("fieldset[disabled]");
    const out = {
      element: describe(el), ref: refFor(el), tag: el.tagName.toLowerCase(), role: roleOf(el), name: nameOf(el),
      selector: cssPath(el),
      box: { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) },
      visible: isVisible(el), in_viewport: inView,
      ...(top ? { covered_by: describe(top) } : {}),
      ...(el.disabled || disabledBy ? { disabled: true } : {}),
      focusable: el.tabIndex >= 0, focused: document.activeElement === el,
      in_shadow_dom: el.getRootNode() !== document,
      attributes: attrs, styles,
      text: clean(el.innerText ?? el.textContent, 300),
      children: el.children.length,
      outer_html: clean(isSecret(el) ? el.outerHTML.replace(/\svalue="[^"]*"/i, ' value="••••"') : el.outerHTML, 400),
    };
    if ("value" in el && typeof el.value === "string") out.value = isSecret(el) ? masked(el) : clean(el.value, 200);
    if (el.form) out.form = describe(el.form);
    if (el.labels && el.labels.length) out.labels = Array.from(el.labels, (l) => clean(l.innerText, 60));
    if (cs.pointerEvents === "none") out.warning = "pointer-events: none: clicks pass through this element";
    else if (top) out.warning = `Covered by ${describe(top)}: a real click would hit that instead`;
    else if (!out.visible) out.warning = "Element is not visible";
    return out;
  }

  function rect(t) {
    const el = resolve(t);
    ensureInView(el);
    const r = el.getBoundingClientRect();
    const x = Math.max(0, r.left), y = Math.max(0, r.top);
    return {
      element: describe(el), x, y,
      width: Math.max(1, Math.min(r.right, innerWidth) - x), height: Math.max(1, Math.min(r.bottom, innerHeight) - y),
    };
  }

  function mark(t, token) {
    let el = resolve(t);
    const isFile = (x) => x instanceof HTMLInputElement && x.type === "file";
    if (!isFile(el)) {
      const near = (el.control && isFile(el.control) && el.control)
        || el.querySelector?.("input[type=file]")
        || el.closest("label,form,[role=dialog],section,div")?.querySelector("input[type=file]");
      const all = deepQueryAll("input[type=file]");
      el = near || (all.length === 1 ? all[0] : null);
      if (!el) throw new PageError("No <input type=file> found for that target", all.length ? `There are ${all.length} file inputs; target one with selector "input[type=file]" and index` : "This page has no file input; the site may build it only after you click its upload button");
    }
    notify(el);
    el.setAttribute("data-aib-mark", token);
    return { input: describe(el), multiple: el.multiple, accept: el.accept || undefined };
  }

  async function info() {
    const r = (n) => (n == null ? undefined : Math.round(n));
    const nav = performance.getEntriesByType("navigation")[0];
    const fcp = performance.getEntriesByType("paint").find((p) => p.name === "first-contentful-paint");
    const observe = (type) => new Promise((resolve) => {
      try {
        const got = [];
        const po = new PerformanceObserver((l) => got.push(...l.getEntries()));
        po.observe({ type, buffered: true });
        setTimeout(() => { got.push(...po.takeRecords()); po.disconnect(); resolve(got); }, 60);
      } catch { resolve([]); }
    });
    const [lcp, shifts, longTasks] = await Promise.all([observe("largest-contentful-paint"), observe("layout-shift"), observe("longtask")]);
    const res = performance.getEntriesByType("resource");
    const byType = {};
    let transfer = 0;
    for (const e of res) {
      byType[e.initiatorType] = (byType[e.initiatorType] || 0) + 1;
      transfer += e.transferSize || 0;
    }
    const slowest = [...res].sort((a, b) => b.duration - a.duration).slice(0, 5)
      .map((e) => ({ ms: r(e.duration), type: e.initiatorType, url: e.name.length > 140 ? e.name.slice(0, 139) + "…" : e.name }));
    const se = document.scrollingElement || document.documentElement;
    const mem = performance.memory;
    return {
      url: location.href, title: document.title, ready_state: document.readyState,
      visibility: document.visibilityState, has_focus: document.hasFocus(),
      lang: document.documentElement.lang || undefined, charset: document.characterSet,
      viewport: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio },
      scroll: { y: Math.round(scrollY), max_y: Math.max(0, se.scrollHeight - innerHeight) },
      timing_ms: nav ? {
        type: nav.type, ttfb: r(nav.responseStart), first_contentful_paint: r(fcp && fcp.startTime),
        dom_content_loaded: r(nav.domContentLoadedEventEnd), load: r(nav.loadEventEnd) || "not finished",
        largest_contentful_paint: lcp.length ? r(lcp[lcp.length - 1].startTime) : undefined,
        page_transfer_kb: r((nav.transferSize || 0) / 1024),
      } : undefined,
      cumulative_layout_shift: +shifts.filter((s) => !s.hadRecentInput).reduce((a, s) => a + s.value, 0).toFixed(4),
      long_tasks: longTasks.length ? { count: longTasks.length, total_ms: r(longTasks.reduce((a, t) => a + t.duration, 0)) } : undefined,
      resources: { count: res.length, transfer_kb: r(transfer / 1024), by_type: byType, slowest },
      memory_mb: mem ? { used: r(mem.usedJSHeapSize / 1048576), total: r(mem.totalJSHeapSize / 1048576) } : undefined,
      dom: {
        elements: document.getElementsByTagName("*").length, iframes: document.querySelectorAll("iframe").length,
        forms: document.forms.length, images: document.images.length, scripts: document.scripts.length,
      },
    };
  }

  function storage(o = {}) {
    const kind = o.kind === "session" ? "session" : "local";
    const s = kind === "session" ? sessionStorage : localStorage;
    const op = o.op || "get";
    const max = o.max_chars ?? 2000;
    const cut = (v) => (v != null && v.length > max ? v.slice(0, max) + `…[${v.length - max} more chars]` : v);
    if (op === "get") {
      if (o.key != null) return { kind, key: o.key, value: cut(s.getItem(String(o.key))) };
      const items = {};
      for (let i = 0; i < s.length && i < 500; i++) { const k = s.key(i); items[k] = cut(s.getItem(k)); }
      return { kind, origin: location.origin, count: s.length, items };
    }
    if (op === "set") {
      if (o.key == null) throw new PageError('"key" is required');
      s.setItem(String(o.key), typeof o.value === "string" ? o.value : JSON.stringify(o.value ?? null));
      return { kind, set: o.key };
    }
    if (op === "remove") { s.removeItem(String(o.key)); return { kind, removed: o.key }; }
    if (op === "clear") { const n = s.length; s.clear(); return { kind, cleared: n }; }
    throw new PageError(`Unknown storage op "${op}"`, "Use get, set, remove or clear");
  }

  function keys(t, k, times = 1) {
    const el = t ? resolve(t) : (() => {
      let a = document.activeElement;
      while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
      return a || document.body;
    })();
    if (t) { ensureInView(el); el.focus?.({ preventScroll: true }); }
    notify(el);
    const m = k.modifiers || 0;
    const init = { key: k.key, code: k.code, keyCode: k.keyCode, which: k.keyCode, bubbles: true, cancelable: true, composed: true,
      altKey: !!(m & 1), ctrlKey: !!(m & 2), metaKey: !!(m & 4), shiftKey: !!(m & 8) };
    let prevented = 0;
    for (let i = 0; i < times; i++) {
      const down = el.dispatchEvent(new KeyboardEvent("keydown", init));
      if (!down) prevented++;
      if (down && k.text) el.dispatchEvent(new KeyboardEvent("keypress", { ...init, charCode: k.text.charCodeAt(0) }));
      if (down && k.text && k.key !== "Enter" && isTextField(el)) {
        setNativeValue(el, el.value + k.text);
        el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: k.text }));
      }
      el.dispatchEvent(new KeyboardEvent("keyup", init));
      if (down && k.key === "Enter" && !m && el instanceof HTMLInputElement && el.form) {
        el.form.requestSubmit ? el.form.requestSubmit() : el.form.submit();
      }
    }
    return { target: describe(el), ...(prevented ? { prevented_by_page: prevented } : {}) };
  }

  function drag5(src, dst) {
    const a = resolve(src), b = resolve(dst);
    const pa = pointOf(a), pb = pointOf(b, false);
    notify(a);
    const dt = new DataTransfer();
    const ev = (el, type, p) => el.dispatchEvent(new DragEvent(type, {
      bubbles: true, cancelable: true, composed: true, clientX: p.x, clientY: p.y, dataTransfer: dt }));
    fire(a, "pointerdown", pa.x, pa.y, { button: 0, buttons: 1 });
    fire(a, "mousedown", pa.x, pa.y, { button: 0, buttons: 1 });
    ev(a, "dragstart", pa);
    ev(a, "drag", pa);
    ev(b, "dragenter", pb);
    ev(b, "dragover", pb);
    const dropped = !ev(b, "drop", pb);
    ev(a, "dragend", pb);
    fire(b, "mouseup", pb.x, pb.y, { button: 0 });
    return { dragged: describe(a), to: describe(b), drop_handled: dropped, html5: true };
  }

  function snapshot(o = {}) {
    const max = o.max_elements ?? 250;
    const textChars = o.text_chars ?? 3000;
    const scope = o.within ? resolve({ selector: o.within }) : document;
    const items = [];
    const seen = new Set();
    deepQueryAll(INTERACTIVE, scope).forEach((el, idx) => {
      if (seen.has(el)) return;
      seen.add(el);
      if (el.closest("[aria-hidden=true]") || !isVisible(el)) return;
      items.push({ el, idx, inView: inViewport(el.getBoundingClientRect()) });
    });
    let chosen = o.viewport_only ? items.filter((i) => i.inView) : items;
    if (chosen.length > max) {
      chosen = chosen.filter((i) => i.inView).concat(chosen.filter((i) => !i.inView)).slice(0, max).sort((a, b) => a.idx - b.idx);
    }
    for (const [r, w] of elByRef) if (!w.deref()) elByRef.delete(r);

    const elements = chosen.map(({ el, inView }) => elementInfo(el, inView));

    const headings = deepQueryAll("h1,h2,h3").filter(isVisible).slice(0, 25)
      .map((h) => `${h.tagName}: ${clean(h.innerText, 80)}`);
    const se = document.scrollingElement || document.documentElement;
    const out = {
      url: location.href,
      title: document.title,
      viewport: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio },
      scroll: { y: Math.round(scrollY), max_y: Math.max(0, se.scrollHeight - innerHeight) },
      headings,
      elements,
      total_interactive: items.length,
      omitted: items.length - chosen.length,
    };
    if (document.querySelector("iframe")) out.iframes = document.querySelectorAll("iframe").length;
    const fullText = (document.body?.innerText || "").replace(/[ \t ]+/g, " ").replace(/\s*\n\s*/g, "\n").trim();
    if (textChars > 0) {
      out.text = fullText.length > textChars ? fullText.slice(0, textChars) + `\n…[${fullText.length - textChars} more chars; use action "text"]` : fullText;
    }
    const prev = lastSnap;
    lastSnap = { url: location.href, within: o.within || null, els: new Map(elements.map((e) => [e.ref, JSON.stringify(e)])), lines: new Set(fullText.split("\n")) };
    if (o.diff && prev && prev.url === location.href && prev.within === (o.within || null)) {
      const added = [], changed = [];
      for (const e of elements) {
        const before = prev.els.get(e.ref);
        if (before === undefined) added.push(e);
        else if (before !== JSON.stringify(e)) changed.push(e);
      }
      const removed = [];
      for (const [ref, json] of prev.els) {
        if (!lastSnap.els.has(ref)) { const e = JSON.parse(json); removed.push({ ref, role: e.role, name: e.name }); }
      }
      let newText = fullText.split("\n").filter((l) => l && !prev.lines.has(l)).join("\n");
      if (newText.length > textChars) newText = newText.slice(0, textChars) + "…";
      delete out.elements;
      delete out.text;
      out.diff = { added, changed, removed, unchanged: elements.length - added.length - changed.length, new_text: newText };
    } else if (o.diff) {
      out.diff_note = prev ? "Page changed (new URL or region), so this is a full snapshot" : "No earlier snapshot of this page, so this is a full snapshot";
    }
    return out;
  }

  function point(t, o = {}) {
    const el = resolve(t);
    const p = pointOf(el, o.scroll !== false);
    notify(el);
    return p;
  }

  function fire(el, type, x, y, extra = {}) {
    const init = { bubbles: true, cancelable: true, composed: true, view: window, clientX: x, clientY: y, ...extra };
    const ev = type.startsWith("pointer")
      ? new PointerEvent(type, { pointerId: 1, pointerType: "mouse", isPrimary: true, ...init })
      : new MouseEvent(type, init);
    return el.dispatchEvent(ev);
  }

  function click(t, o = {}) {
    const el = resolve(t);
    const p = pointOf(el);
    notify(el);
    const { x, y } = p;
    const button = { left: 0, middle: 1, right: 2 }[o.button || "left"] ?? 0;
    fire(el, "pointerover", x, y); fire(el, "mouseover", x, y);
    fire(el, "pointermove", x, y); fire(el, "mousemove", x, y);
    const buttons = [1, 4, 2][button];
    fire(el, "pointerdown", x, y, { button, buttons });
    fire(el, "mousedown", x, y, { button, buttons });
    if (typeof el.focus === "function" && el.tabIndex >= 0) el.focus({ preventScroll: true });
    fire(el, "pointerup", x, y, { button });
    fire(el, "mouseup", x, y, { button });
    if (button === 2) fire(el, "contextmenu", x, y, { button });
    else if (button === 1) fire(el, "auxclick", x, y, { button });
    else {
      if (typeof el.click === "function") el.click(); else fire(el, "click", x, y, { detail: 1 });
      if (o.double) {
        if (typeof el.click === "function") el.click(); else fire(el, "click", x, y, { detail: 2 });
        fire(el, "dblclick", x, y, { detail: 2 });
      }
    }
    const out = { clicked: p.element, x, y };
    if (p.obscured_by) out.warning = `Element may be covered by ${p.obscured_by}; if nothing happened, close the overlay or use trusted=true`;
    return out;
  }

  function hover(t) {
    const el = resolve(t);
    const p = pointOf(el);
    notify(el);
    for (const type of ["pointerover", "pointerenter", "mouseover", "mouseenter", "pointermove", "mousemove"]) {
      fire(el, type, p.x, p.y, type.endsWith("enter") ? { bubbles: false } : {});
    }
    return { hovered: p.element, x: p.x, y: p.y };
  }

  const NON_TEXT = ["checkbox", "radio", "button", "submit", "reset", "file", "image", "range", "color"];
  const isTextField = (el) => el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && !NON_TEXT.includes(el.type));

  function setNativeValue(el, v) {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype
      : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, v);
  }

  function targetOrFocused(t) {
    if (hasTarget(t)) return resolve(t);
    let el = document.activeElement;
    while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
    if (!el || el === document.body || el === document.documentElement) {
      throw new PageError("No element is focused", 'Pass "ref", "selector" or "find" to choose the field');
    }
    return el;
  }

  function clearField(el) {
    if (isTextField(el)) {
      setNativeValue(el, "");
      el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "deleteContentBackward" }));
    } else if (el.isContentEditable) {
      const range = document.createRange();
      range.selectNodeContents(el);
      const sel = getSelection(); sel.removeAllRanges(); sel.addRange(range);
      document.execCommand("delete");
    }
  }

  function focus(t, o = {}) {
    const el = targetOrFocused(t);
    ensureInView(el);
    notify(el);
    el.focus({ preventScroll: true });
    if (o.clear) clearField(el);
    if (isTextField(el) && !o.clear) { try { const n = el.value.length; el.setSelectionRange(n, n); } catch {} }
    return { focused: describe(el) };
  }

  function key(el, k) {
    const init = { key: k, code: k, bubbles: true, cancelable: true, composed: true };
    const down = el.dispatchEvent(new KeyboardEvent("keydown", init));
    if (down && k === "Enter") el.dispatchEvent(new KeyboardEvent("keypress", { ...init, charCode: 13 }));
    el.dispatchEvent(new KeyboardEvent("keyup", init));
    return down;
  }

  function type(t, text, o = {}) {
    const el = targetOrFocused(t);
    ensureInView(el);
    notify(el);
    el.focus({ preventScroll: true });
    if (isTextField(el)) {
      if (o.clear) clearField(el);
      el.dispatchEvent(new InputEvent("beforeinput", { bubbles: true, cancelable: true, composed: true, inputType: "insertText", data: text }));
      setNativeValue(el, (o.clear ? "" : el.value) + text);
      el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: text }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    } else if (el.isContentEditable) {
      if (o.clear) clearField(el);
      else { const s = getSelection(); s.selectAllChildren(el); s.collapseToEnd(); }
      document.execCommand("insertText", false, text);
    } else {
      throw new PageError(`Not a text field: ${describe(el)}`, "Target an input, textarea or contenteditable element");
    }
    let submitted = false;
    if (o.enter) {
      const notPrevented = key(el, "Enter");
      if (notPrevented && el instanceof HTMLInputElement && el.form) {
        el.form.requestSubmit ? el.form.requestSubmit() : el.form.submit();
        submitted = true;
      }
    }
    const value = isSecret(el) ? "••••" : clean(el.value ?? el.innerText, 200);
    return { typed: describe(el), value, ...(submitted ? { submitted } : {}) };
  }

  function select(t, value) {
    const el = resolve(t);
    notify(el);
    if (!(el instanceof HTMLSelectElement)) {
      throw new PageError(`Not a <select>: ${describe(el)}`, "For custom dropdowns, click the dropdown and then click the option");
    }
    const want = String(value).trim().toLowerCase();
    const opts = Array.from(el.options);
    const opt = opts.find((o) => o.value === String(value)) || opts.find((o) => o.text.trim().toLowerCase() === want)
      || opts.find((o) => o.text.toLowerCase().includes(want));
    if (!opt) throw new PageError(`No option "${value}"`, `Options: ${opts.slice(0, 30).map((o) => clean(o.text, 30)).join(" | ")}`);
    el.focus({ preventScroll: true });
    setNativeValue(el, opt.value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return { selected: clean(opt.text), value: opt.value };
  }

  function pickScroller() {
    const se = document.scrollingElement || document.documentElement;
    if (se.scrollHeight > innerHeight + 5) return se;
    let best = se, area = 0;
    for (const el of document.querySelectorAll("body *")) {
      if (el.scrollHeight <= el.clientHeight + 10 || el.clientHeight < 100) continue;
      const oy = getComputedStyle(el).overflowY;
      if (oy !== "auto" && oy !== "scroll" && oy !== "overlay") continue;
      const a = el.clientWidth * el.clientHeight;
      if (a > area) { area = a; best = el; }
    }
    return best;
  }

  function scroll(o = {}) {
    if (hasTarget(o)) {
      const el = resolve(o);
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      notify(el);
      return { scrolled_to: describe(el) };
    }
    const sc = o.container ? resolve({ selector: o.container }) : pickScroller();
    const page = sc === (document.scrollingElement || document.documentElement);
    const h = page ? innerHeight : sc.clientHeight;
    if (o.to === "top") sc.scrollTop = 0;
    else if (o.to === "bottom") sc.scrollTop = sc.scrollHeight;
    else if (o.y != null) sc.scrollTop = Number(o.y);
    else sc.scrollTop += o.by != null ? Number(o.by) : Math.round(h * 0.85);
    const max = Math.max(0, sc.scrollHeight - h);
    return { y: Math.round(sc.scrollTop), max_y: max, at_bottom: sc.scrollTop >= max - 2, container: page ? "page" : describe(sc) };
  }

  function check(o = {}) {
    let present = true;
    if (o.selector) {
      const list = deepQueryAll(o.selector);
      present = present && (o.visible === false ? list.length > 0 : list.some(isVisible));
    }
    if (o.find != null) {
      try { resolve({ find: o.find }); } catch { present = false; }
    }
    if (o.text != null) {
      present = present && (document.body?.innerText || "").toLowerCase().includes(String(o.text).toLowerCase());
    }
    return { present };
  }

  function text(o = {}) {
    const el = o.selector ? resolve({ selector: o.selector }) : document.body || document.documentElement;
    const max = o.max_chars ?? 20000;
    const t = (el.innerText || el.textContent || "").replace(/[ \t ]+/g, " ").replace(/\s*\n\s*/g, "\n").trim();
    return { text: t.slice(0, max), length: t.length, truncated: t.length > max };
  }

  function html(o = {}) {
    const el = o.selector ? resolve({ selector: o.selector }) : document.documentElement;
    const max = o.max_chars ?? 50000;
    const h = o.outer === false ? el.innerHTML : el.outerHTML;
    return { html: h.slice(0, max), length: h.length, truncated: h.length > max };
  }

  function viewport() {
    hideHud();
    return { width: innerWidth, height: innerHeight, dpr: devicePixelRatio, scroll_y: Math.round(scrollY) };
  }

  const API = { snapshot, query, inspect, rect, mark, info, storage, keys, drag5, point, click, hover, focus, type,
    select, scroll, check, text, html, viewport, hud: (msg) => { showHud(msg, null); return true; } };

  const fail = (e) => ({ ok: false, error: e && e.message ? e.message : String(e), hint: e && e.hint });

  function call(method, args, uiOpts) {
    ui = uiOpts || null;
    try {
      const fn = API[method];
      if (!fn) return { ok: false, error: `Unknown page method ${method}`, hint: "Reload the page so the updated bridge script is injected" };
      const out = fn(...(args || []));
      if (out && typeof out.then === "function") return out.then((result) => ({ ok: true, result }), fail);
      return { ok: true, result: out };
    } catch (e) {
      return fail(e);
    } finally {
      ui = null;
    }
  }

  Object.defineProperty(globalThis, "__aib", { value: { v: 5, call }, configurable: true });
})();
