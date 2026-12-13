(() => {
  if (globalThis.__aibRecorder) {
    globalThis.__aibRecorder.on = true;
    return;
  }
  const R = { on: true };
  Object.defineProperty(globalThis, "__aibRecorder", { value: R, configurable: true });

  const CLICKABLE = "a[href],button,input,select,textarea,summary,label,[role=button],[role=link],[role=tab],[role=menuitem]," +
    "[role=menuitemcheckbox],[role=menuitemradio],[role=option],[role=checkbox],[role=radio],[role=switch],[role=treeitem]," +
    "[onclick],[tabindex]:not([tabindex='-1'])";
  const TEXT_TYPES = ["", "text", "search", "email", "url", "tel", "number", "password"];
  const isTextField = (el) => el instanceof HTMLTextAreaElement || el.isContentEditable
    || (el instanceof HTMLInputElement && TEXT_TYPES.includes((el.getAttribute("type") || "").toLowerCase()));

  const clean = (s, n = 80) => {
    s = String(s ?? "").replace(/\s+/g, " ").trim();
    return s.length > n ? s.slice(0, n) : s;
  };

  function nameOf(el) {
    const aria = el.getAttribute("aria-label");
    if (aria && aria.trim()) return clean(aria);
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
      if (el.labels && el.labels.length) return clean(Array.from(el.labels, (l) => l.innerText).join(" "));
      if (["submit", "button", "reset"].includes(el.type) && el.value) return clean(el.value);
      return clean(el.placeholder || el.title || "");
    }
    return clean(el.innerText || el.title || el.getAttribute("alt") || "");
  }

  function cssPath(el) {
    const esc = (s) => (window.CSS && CSS.escape ? CSS.escape(s) : s);
    const root = el.getRootNode();
    const unique = (sel) => { try { return root.querySelectorAll(sel).length === 1; } catch { return false; } };
    if (el.id && unique(`#${esc(el.id)}`)) return `#${esc(el.id)}`;
    for (const a of ["data-testid", "data-test", "data-qa", "name", "aria-label", "placeholder"]) {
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

  function locator(el) {
    const name = nameOf(el);
    if (name && name.length <= 60 && !isTextField(el)) {
      const q = name.toLowerCase();
      let hits = 0;
      for (const x of document.querySelectorAll(CLICKABLE)) {
        if (nameOf(x).toLowerCase() === q && ++hits > 1) break;
      }
      if (hits === 1) return { find: name, exact: true };
    }
    return { selector: cssPath(el), ...(name ? { label: name } : {}) };
  }

  const send = (step) => {
    if (!R.on) return;
    try { chrome.runtime.sendMessage({ type: "rec", step }); } catch {}
  };

  const pendingType = new Map();
  function flushType(el) {
    const t = pendingType.get(el);
    if (!t) return;
    pendingType.delete(el);
    clearTimeout(t);
    const secret = el instanceof HTMLInputElement && (el.type === "password"
      || /current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp/i.test(el.autocomplete || "")
      || /pass(word|wd|code)?|pwd|otp|one.?time|verification.?code|2fa|mfa|cvv|cvc|csc|security.?code|card.?num|ccnum|\bpin\b|secret|api.?key/i
        .test(`${el.name} ${el.id} ${el.getAttribute("aria-label") || ""}`));
    const text = el.isContentEditable ? el.innerText : el.value;
    send({ action: "type", ...locator(el), text: secret ? "" : text, ...(secret ? { secret: true, note: "secret field not recorded: fill in text" } : {}) });
  }

  addEventListener("click", (e) => {
    if (!R.on || !e.isTrusted) return;
    const path = e.composedPath ? e.composedPath() : [e.target];
    const target = path.find((n) => n instanceof Element && n.matches && n.matches(CLICKABLE)) || e.target;
    if (!(target instanceof Element)) return;
    if (target instanceof HTMLSelectElement) return;
    if (isTextField(target)) return;
    send({ action: "click", ...locator(target) });
  }, true);

  addEventListener("input", (e) => {
    if (!R.on || !e.isTrusted) return;
    const el = e.composedPath ? e.composedPath()[0] : e.target;
    if (!(el instanceof Element) || !isTextField(el)) return;
    clearTimeout(pendingType.get(el));
    pendingType.set(el, setTimeout(() => flushType(el), 800));
  }, true);

  addEventListener("change", (e) => {
    if (!R.on || !e.isTrusted) return;
    const el = e.target;
    if (el instanceof HTMLSelectElement) {
      const opt = el.selectedOptions[0];
      send({ action: "select", ...locator(el), value: opt ? clean(opt.text) || opt.value : el.value });
    } else if (isTextField(el)) {
      flushType(el);
    }
  }, true);

  addEventListener("keydown", (e) => {
    if (!R.on || !e.isTrusted) return;
    if (!["Enter", "Escape", "Tab"].includes(e.key)) return;
    const el = e.composedPath ? e.composedPath()[0] : e.target;
    if (el instanceof Element && pendingType.has(el)) flushType(el);
    if (e.key === "Tab") return;
    send({ action: "press", key: e.key });
  }, true);

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === "aib_rec") {
      if (!msg.on) for (const el of [...pendingType.keys()]) flushType(el);
      R.on = !!msg.on;
    }
  });
})();
