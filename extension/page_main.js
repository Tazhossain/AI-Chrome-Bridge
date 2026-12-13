(() => {
  if (globalThis.__aibSerialize && globalThis.__aibError) return;

  function serialize(root, maxBytes = 500000) {
    const ancestors = new WeakSet();
    const nodeDesc = (n) => {
      if (n.nodeType === 1) {
        let s = "<" + n.tagName.toLowerCase();
        if (n.id) s += "#" + n.id;
        if (typeof n.className === "string" && n.className.trim()) s += "." + n.className.trim().split(/\s+/).slice(0, 3).join(".");
        s += ">";
        const t = String(n.innerText ?? n.textContent ?? "").replace(/\s+/g, " ").trim();
        if (t) s += " " + (t.length > 80 ? t.slice(0, 79) + "…" : t);
        return s;
      }
      if (n.nodeType === 3) return n.textContent;
      if (n.nodeType === 9) return `[Document ${n.URL}]`;
      return `[${n.nodeName}]`;
    };
    const walk = (v, d) => {
      switch (typeof v) {
        case "undefined": return undefined;
        case "string": return v.length > 200000 ? v.slice(0, 200000) + "…[truncated]" : v;
        case "number": return Number.isFinite(v) ? v : String(v);
        case "boolean": return v;
        case "bigint": return v.toString() + "n";
        case "symbol": return v.toString();
        case "function": return `[Function ${v.name || "anonymous"}]`;
      }
      if (v === null) return null;
      if (d > 8) return "[…]";
      if (ancestors.has(v)) return "[Circular]";
      try {
        if (typeof Node !== "undefined" && v instanceof Node) return nodeDesc(v);
        if (v === globalThis) return "[Window]";
        if (v instanceof Error) return { error: v.name, message: v.message, stack: String(v.stack || "").split("\n").slice(1, 4).join("\n") };
        if (v instanceof Date) return isNaN(v) ? "Invalid Date" : v.toISOString();
        if (v instanceof RegExp) return String(v);
        if (typeof v.then === "function") return "[Promise]";
      } catch {}
      ancestors.add(v);
      try {
        const list = (arr) => {
          const out = arr.slice(0, 1000).map((x) => { const r = walk(x, d + 1); return r === undefined ? null : r; });
          if (arr.length > 1000) out.push(`…${arr.length - 1000} more`);
          return out;
        };
        if (v instanceof Map) return { "[Map]": list([...v].map(([k, x]) => [k, x])) };
        if (v instanceof Set) return list([...v]);
        if (ArrayBuffer.isView(v) && typeof v.length === "number") return list(Array.from(v.slice(0, 1001)));
        if (Array.isArray(v) || v instanceof NodeList || v instanceof HTMLCollection) return list(Array.from(v));
        const out = {};
        let i = 0;
        for (const k of Object.keys(v)) {
          if (++i > 500) { out["…"] = "more keys"; break; }
          let x;
          try { x = v[k]; } catch { x = "[Throws]"; }
          out[k] = walk(x, d + 1);
        }
        return out;
      } finally {
        ancestors.delete(v);
      }
    };
    const out = walk(root, 0);
    let json;
    try { json = JSON.stringify(out === undefined ? null : out); } catch { return String(root); }
    if (json && json.length > maxBytes) return { truncated: true, bytes: json.length, preview: json.slice(0, maxBytes) };
    return out === undefined ? null : out;
  }

  function formatError(e) {
    if (e instanceof Error) return { ok: false, error: `${e.name}: ${e.message}` };
    return { ok: false, error: "Thrown: " + JSON.stringify(serialize(e, 2000)) };
  }

  Object.defineProperty(globalThis, "__aibSerialize", { value: serialize, configurable: true });
  Object.defineProperty(globalThis, "__aibError", { value: formatError, configurable: true });
})();
