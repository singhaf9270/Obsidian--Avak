import { MarkdownView } from "obsidian";

/** @param {ObsidianApp | null | undefined} app
 * @param {Element | null} [triggerEl]
 * @returns {Array<{ el: HTMLElement; top: number; left: number }>} */
export function captureActiveScrollPositions(app, triggerEl = null) {
  /** @type {Set<Element>} */
  const seen = new Set();
  /** @type {Array<{ el: HTMLElement; top: number; left: number }>} */
  const list = [];
  /** @param {Element | null | undefined} el */
  const addEl = (el) => {
    if (!el || seen.has(el) || !("scrollTop" in el)) return;
    const hEl = /** @type {HTMLElement} */ (el);
    seen.add(hEl);
    list.push({ el: hEl, top: hEl.scrollTop, left: hEl.scrollLeft || 0 });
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

/** @param {ObsidianApp | null | undefined} app
 * @param {Element | null} [triggerEl]
 * @returns {AvakScrollSnapshot} */
export function preserveScrollPositions(app, triggerEl = null) {
  const snaps = captureActiveScrollPositions(app, triggerEl);
  if (!snaps.length) return { restore: () => {}, cancel: () => {} };

  let cancelled = false;
  /** @type {number[]} */
  const timers = [];
  /** @type {number | null} */
  let raf1 = null;
  /** @type {number | null} */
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

  /** @param {Event} ev */
  const onUserScrollStart = (ev) => {
    const t = /** @type {Element | null} */ (ev?.target || null);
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

/** @param {ObsidianApp | null | undefined} app
 * @returns {ObsidianMarkdownView | null} */
export function resolveActiveMarkdownView(app) {
  const view = app?.workspace?.getActiveViewOfType?.(MarkdownView);
  if (view && view.editor) return view;
  const leaves = app?.workspace?.getLeavesOfType?.("markdown") || [];
  for (const leaf of leaves) {
    const v = /** @type {ObsidianMarkdownView} */ (leaf?.view);
    if (v?.editor) return v;
  }
  return null;
}

/** @param {ObsidianApp | null | undefined} app
 * @returns {ObsidianEditor | null} */
export function resolveActiveMarkdownEditor(app) {
  return resolveActiveMarkdownView(app)?.editor || null;
}
