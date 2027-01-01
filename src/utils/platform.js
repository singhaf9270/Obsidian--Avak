import { Platform } from "obsidian";

export function isMobilePlatform() {
  try {
    if (Platform && typeof Platform.isMobile === "boolean") return Platform.isMobile;
    if (typeof document !== "undefined" && document.body?.classList?.contains("is-mobile")) return true;
  } catch { /* ignored */ }
  return typeof window !== "undefined" && window.innerWidth <= 600 && ("ontouchstart" in window);
}

let _avakMobileBaseHeight = 0;

let _avakMobileBaseOrientation = "";

export function getMobileSafeRect() {
  const vv = window.visualViewport;
  const winH = window.innerHeight || 0;
  const docH = document.documentElement?.clientHeight || winH || 640;
  const docW = document.documentElement?.clientWidth || window.innerWidth || 360;
  const orient = docW > docH ? "L" : "P";
  if (_avakMobileBaseOrientation !== orient) {
    _avakMobileBaseOrientation = orient;
    _avakMobileBaseHeight = 0;
  }

  const visTop = vv ? Math.max(0, Math.round(vv.offsetTop)) : 0;
  const visLeft = vv ? Math.max(0, Math.round(vv.offsetLeft)) : 0;
  const visH = vv ? Math.round(vv.height) : docH;
  const visW = vv ? Math.round(vv.width) : docW;

  const tallestNow = Math.max(winH, docH, visH);
  if (tallestNow > _avakMobileBaseHeight) {
    _avakMobileBaseHeight = tallestNow;
  }

  // Visible bottom in layout-viewport coordinates (handles iOS WKWebView & Android adjustResize)
  let safeBottom = visTop + visH;

  // Fallback for Capacitor/Android WebViews that expose --keyboard-height on body/html without shrinking vv
  let kbCss = 0;
  try {
    const bodyKb = parseFloat(window.getComputedStyle(document.body).getPropertyValue("--keyboard-height") || "0") || 0;
    const rootKb = parseFloat(window.getComputedStyle(document.documentElement).getPropertyValue("--keyboard-height") || "0") || 0;
    kbCss = Math.max(bodyKb, rootKb);
    if (kbCss > 80 && Math.abs(visH - _avakMobileBaseHeight) < 60) {
      safeBottom = Math.min(safeBottom, docH - kbCss);
    }
  } catch { /* ignored */ }

  // Respect Obsidian Mobile's .mobile-toolbar (above keyboard) and .mobile-navbar (bottom bar)
  let toolbarTop = null;
  try {
    const bars = document.querySelectorAll(".mobile-toolbar, .mobile-navbar");
    for (const el of bars) {
      const st = window.getComputedStyle(el);
      if (st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity) === 0) continue;
      const r = el.getBoundingClientRect();
      if (r.height >= 20 && r.width >= 80 && r.top > visTop + 70 && r.top < safeBottom) {
        safeBottom = Math.round(r.top);
        if (el.classList.contains("mobile-toolbar")) {
          toolbarTop = Math.round(r.top);
        }
      }
    }
  } catch { /* ignored */ }

  const kbOpen =
    kbCss > 80 ||
    (_avakMobileBaseHeight - visH > 120) ||
    (toolbarTop !== null && toolbarTop < docH - 120);

  const safeTop = visTop + 52;
  safeBottom = Math.max(safeTop + 72, Math.min(visTop + visH, safeBottom));
  return { visTop, visLeft, visH, visW, safeTop, safeBottom, kbOpen };
}

/** @param {ObsidianApp | null | undefined} app
 * @param {(bounds: AvakMobileBounds) => void} onSync
 * @returns {AvakMobileKeyboardWatcher} */
export function attachMobileKeyboardWatcher(app, onSync) {
  if (!isMobilePlatform() || typeof onSync !== "function") {
    return { sync: () => {}, dispose: () => {} };
  }
  /** @type {number[]} */
  const timers = [];
  let lastSig = "";

  const clearTimers = () => {
    while (timers.length) window.clearTimeout(timers.pop());
  };

  const runNow = () => {
    try { onSync(getMobileSafeRect()); } catch { /* ignored */ }
  };

  /** @param {boolean} [multiPass] */
  const schedule = (multiPass = false) => {
    clearTimers();
    const delays = multiPass ? [30, 120, 260, 460] : [40, 180, 360];
    for (const ms of delays) {
      timers.push(window.setTimeout(runNow, ms));
    }
  };

  const onFocus = () => schedule(true);
  const onResize = () => schedule(false);
  const onOrient = () => schedule(true);

  document.addEventListener("focusin", onFocus, true);
  document.addEventListener("focusout", onFocus, true);
  window.addEventListener("resize", onResize);
  window.addEventListener("orientationchange", onOrient);
  const wsRef = app?.workspace?.on?.("resize", onResize) || null;
  if (window.visualViewport) {
    window.visualViewport.addEventListener("resize", onResize);
    window.visualViewport.addEventListener("scroll", onResize);
  }

  /** @type {MutationObserver | null} */
  let observer = null;
  if (typeof MutationObserver !== "undefined" && document.body) {
    observer = new MutationObserver(() => {
      const bKb = document.body.style.getPropertyValue("--keyboard-height") || "";
      const rKb = document.documentElement?.style?.getPropertyValue("--keyboard-height") || "";
      const bCls = document.body.className || "";
      const sig = `${bKb}|${rKb}|${bCls.includes("keyboard") ? "1" : "0"}`;
      if (sig === lastSig) return;
      lastSig = sig;
      schedule(true);
    });
    observer.observe(document.body, { attributes: true, attributeFilter: ["class", "style"] });
    if (document.documentElement) {
      observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "style"] });
    }
  }

  runNow();
  schedule(true);

  return {
    sync: () => {
      runNow();
      schedule(false);
    },
    dispose: () => {
      clearTimers();
      document.removeEventListener("focusin", onFocus, true);
      document.removeEventListener("focusout", onFocus, true);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("orientationchange", onOrient);
      if (wsRef && app?.workspace?.offref) {
        try { app.workspace.offref(wsRef); } catch { /* ignored */ }
      }
      if (window.visualViewport) {
        window.visualViewport.removeEventListener("resize", onResize);
        window.visualViewport.removeEventListener("scroll", onResize);
      }
      if (observer) {
        try { observer.disconnect(); } catch { /* ignored */ }
        observer = null;
      }
    },
  };
}

let _avakFloatingStackRaf = null;

/** @param {AvakMobileBounds | null} [bounds] */
export function syncAvakFloatingStack(bounds = null) {
  const run = () => {
    _avakFloatingStackRaf = null;
    try {
      const mobile = isMobilePlatform();
      const miniEl = document.querySelector(".vt-mini-player");
      const fileEl = document.querySelector(".vt-file-quickbar");
      const dlEl = document.querySelector(".vt-download-bar");

      /** @param {HTMLElement | null} el
   * @returns {el is HTMLElement} */
  const isVisible = (el) => {
        if (!el || !el.isConnected) return false;
        const st = window.getComputedStyle(el);
        return st.display !== "none";
      };

      const stack = [miniEl, fileEl, dlEl].filter(isVisible);
      if (!stack.length) return;

      const GAP = 8;

      if (mobile) {
        const rect = bounds || getMobileSafeRect();
        let curBottom = rect.safeBottom - GAP;

        // Reserve height for compact progress/download bars above mini player so mini player doesn't push them off-screen
        const otherHeights = stack
          .filter((el) => el !== miniEl)
          .reduce((sum, el) => sum + Math.max(44, Math.ceil(el.offsetHeight || 50)) + GAP, 0);

        for (const el of stack) {
          if (el === miniEl) {
            const availForMini = Math.max(76, rect.safeBottom - rect.safeTop - otherHeights - GAP);
            const h = Math.min(availForMini, Math.ceil(el.offsetHeight || 88));
            const topPx = Math.max(rect.safeTop, curBottom - h);
            el.setCssStyles({
              maxHeight: `${availForMini}px`,
              top: `${topPx}px`,
              bottom: "auto",
              left: `${rect.visLeft + 8}px`,
              right: "8px",
              width: "auto",
              transform: "none",
            });
            curBottom = topPx - GAP;
          } else {
            const h = Math.ceil(el.offsetHeight || 50);
            const topPx = Math.max(rect.safeTop, curBottom - h);
            el.setCssStyles({ top: `${topPx}px`, bottom: "auto" });
            curBottom = topPx - GAP;
          }
        }
      } else {
        let curBottom = 20;
        for (const el of stack) {
          el.setCssStyles({ top: "auto", bottom: `${curBottom}px` });
          const h = Math.ceil(el.getBoundingClientRect().height || el.offsetHeight || 52);
          curBottom += h + GAP;
        }
      }
    } catch { /* ignored */ }
  };

  if (bounds) {
    run();
  } else if (_avakFloatingStackRaf === null) {
    _avakFloatingStackRaf = window.requestAnimationFrame(run);
  }
}
