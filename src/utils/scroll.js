import { MarkdownView } from "obsidian";

export function captureActiveScrollPositions(app, triggerEl = null) {
  const seen = new Set();
  const list = [];
  const addEl = (el) => {
    if (!el || seen.has(el) || typeof el.scrollTop !== "number") return;
    seen.add(el);
    list.push({ el, top: el.scrollTop, left: el.scrollLeft || 0 });
  };

  try {
    const selectors = [
      ".workspace-leaf.mod-active .cm-scroller",
      ".workspace-leaf.mod-active .markdown-preview-view",
      ".workspace-leaf.mod-active .view-content",
    ];
    for (const sel of selectors) {
      document.querySelectorAll(sel).forEach(addEl);
    }
    const activeView = resolveActiveMarkdownView(app);
    if (activeView?.editor?.cm?.scrollDOM) {
      addEl(activeView.editor.cm.scrollDOM);
    }
    let cur = triggerEl?.parentElement || null;
    while (cur && cur !== document.body) {
      const st = window.getComputedStyle(cur);
      if (
        (st.overflowY === "auto" || st.overflowY === "scroll" || st.overflowY === "overlay") &&
        cur.scrollHeight > cur.clientHeight + 2
      ) {
        addEl(cur);
      }
      cur = cur.parentElement;
    }
  } catch { /* ignored */ }

  return list;
}

export function preserveScrollPositions(app, triggerEl = null) {
  const snaps = captureActiveScrollPositions(app, triggerEl);
  if (!snaps.length) return { restore: () => {}, cancel: () => {} };

  let cancelled = false;
  const timers = [];
  let raf1 = null;
  let raf2 = null;

  const restore = () => {
    if (cancelled) return;
    for (const s of snaps) {
      if (!s.el || !s.el.isConnected) continue;
      if (Math.abs((s.el.scrollTop || 0) - s.top) > 2) {
        s.el.scrollTop = s.top;
      }
    }
  };

  const onUserScrollStart = (ev) => {
    const t = ev?.target;
    if (t && triggerEl && (t === triggerEl || triggerEl.contains?.(t))) return;
    if (t && t.closest?.(".vt-ts-pill, .vt-ts-link, .vt-mini-player")) return;
    cancel();
  };

  const cancel = () => {
    if (cancelled) return;
    cancelled = true;
    if (raf1 !== null) { window.cancelAnimationFrame(raf1); raf1 = null; }
    if (raf2 !== null) { window.cancelAnimationFrame(raf2); raf2 = null; }
    while (timers.length) window.clearTimeout(timers.pop());
    document.removeEventListener("touchstart", onUserScrollStart, true);
    document.removeEventListener("wheel", onUserScrollStart, true);
  };

  document.addEventListener("touchstart", onUserScrollStart, { capture: true, passive: true });
  document.addEventListener("wheel", onUserScrollStart, { capture: true, passive: true });

  raf1 = window.requestAnimationFrame(() => {
    raf1 = null;
    restore();
    raf2 = window.requestAnimationFrame(() => {
      raf2 = null;
      restore();
    });
  });

  for (const ms of [45, 110, 210]) {
    timers.push(window.setTimeout(restore, ms));
  }
  timers.push(window.setTimeout(cancel, 320));

  return { restore, cancel };
}

export function resolveActiveMarkdownView(app) {
  const view = app?.workspace?.getActiveViewOfType?.(MarkdownView);
  if (view && view.editor) return view;
  const leaves = app?.workspace?.getLeavesOfType?.("markdown") || [];
  for (const leaf of leaves) {
    if (leaf?.view?.editor) return leaf.view;
  }
  return null;
}

export function resolveActiveMarkdownEditor(app) {
  return resolveActiveMarkdownView(app)?.editor || null;
}
