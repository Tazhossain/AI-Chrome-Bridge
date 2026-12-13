(() => {
  if (globalThis.__aibConsole) return;
  const buf = [];
  const MAX = 500;
  let seq = 0;
  const fmt = (a) => {
    try {
      if (typeof a === "string") return a;
      if (a instanceof Error) return a.stack || String(a);
      if (typeof Node !== "undefined" && a instanceof Node) return `<${String(a.nodeName).toLowerCase()}>`;
      const j = JSON.stringify(a);
      return j === undefined ? String(a) : j;
    } catch {
      return String(a);
    }
  };
  const push = (level, args) => {
    try {
      buf.push({ seq: ++seq, t: Date.now(), level, text: Array.from(args, fmt).join(" ").slice(0, 2000) });
      if (buf.length > MAX) buf.shift();
    } catch {}
  };
  for (const level of ["log", "info", "warn", "error", "debug"]) {
    const orig = console[level];
    if (typeof orig !== "function") continue;
    console[level] = function (...args) {
      push(level, args);
      queueMicrotask(Function.prototype.apply.bind(orig, this, args));
    };
  }
  addEventListener("error", (e) => {
    if (e instanceof ErrorEvent) {
      push("exception", [`${e.message}${e.filename ? ` (${e.filename}:${e.lineno}:${e.colno})` : ""}`]);
    } else if (e.target && e.target !== window) {
      const t = e.target;
      push("resource-error", [`Failed to load <${String(t.tagName).toLowerCase()}> ${t.src || t.href || ""}`]);
    }
  }, true);
  addEventListener("unhandledrejection", (e) => push("unhandledrejection", [e.reason]));
  Object.defineProperty(globalThis, "__aibConsole", {
    value: { started: Date.now(), buf, clear: () => { buf.length = 0; } },
    configurable: true,
  });
})();
