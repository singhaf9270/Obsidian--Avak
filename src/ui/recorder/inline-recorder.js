import { Modal, setIcon } from "obsidian";
import { getUiText } from "../../constants/i18n.js";
import { TINYASR_ASSETS } from "../../constants/languages.js";
import { clampEditorPos } from "../../editor/cursor-utils.js";
import { isEditableDomElement } from "../../editor/dom-input-integration.js";
import { insertAtCapturedTarget, refreshEditorTarget } from "../../editor/target-manager.js";
import { avakNotice } from "../../utils/notice.js";
import { getMobileSafeRect, isMobilePlatform, syncAvakFloatingStack } from "../../utils/platform.js";
import { stripFeedTrailingPeriods } from "../../utils/text.js";
import { isRtlText } from "../../utils/time.js";

class ConfirmDiscardModal extends Modal {
  /** @param {ObsidianApp} app
   * @param {boolean} fa
   * @param {() => void} onConfirm
   * @param {() => void} onClosed */
  constructor(app, fa, onConfirm, onClosed) {
    super(app);
    this.fa = fa;
    this.onConfirm = onConfirm;
    this.onClosed = onClosed;
  }

  onOpen() {
    const fa = this.fa;
    const { contentEl, modalEl } = this;
    modalEl.addClass("vt-confirm-shell");
    modalEl.setAttribute("dir", fa ? "rtl" : "ltr");
    contentEl.empty();
    contentEl.addClass("vt-confirm-container");
    contentEl.setAttribute("dir", fa ? "rtl" : "ltr");

    const top = contentEl.createDiv({ cls: "vt-confirm-top" });
    const iconBadge = top.createDiv({ cls: "vt-confirm-icon" });
    setIcon(iconBadge, "alert-triangle");
    const headText = top.createDiv({ cls: "vt-confirm-head-text" });
    headText.createEl("div", {
      text: fa ? "لغو و پاک کردن این ضبط؟" : "Discard this recording?",
      cls: "vt-confirm-title",
    });

    contentEl.createEl("p", {
      text: fa
        ? "متن و صدای این ضبط پاک می‌شود و قابل بازگردانی نیست."
        : "The recorded audio and text from this session will be discarded.",
      cls: "vt-confirm-desc",
    });

    const footer = contentEl.createDiv({ cls: "vt-confirm-footer" });
    const keepBtn = footer.createEl("button", {
      type: "button",
      text: fa ? "ادامه ضبط" : "Keep recording",
      cls: "mod-cta vt-confirm-btn-keep",
    });
    keepBtn.addEventListener("click", () => this.close());

    const discardBtn = footer.createEl("button", {
      type: "button",
      text: fa ? "لغو و پاک کردن" : "Discard",
      cls: "mod-warning vt-confirm-btn-discard",
    });
    discardBtn.addEventListener("click", () => {
      this.close();
      this.onConfirm();
    });
  }

  onClose() {
    this.modalEl.removeClass("vt-confirm-shell");
    this.contentEl.empty();
    this.onClosed();
  }
}

export class InlineRecorderUI {
  /** @param {ObsidianApp} app
   * @param {AvakRecognitionManagerLike} recognition
   * @param {AvakEditorTarget} target
   * @param {string} language
   * @param {string} [uiLanguage]
   * @param {{ recordAudio?: boolean; sourceStream?: MediaStream | null; audioFolder?: string; directMode?: boolean; workEverywhere?: boolean; micPosition?: string; isElementApiManaged?: (el: Element | null) => boolean; isApiBusy?: () => boolean; onBeforeStart?: () => Promise<boolean>; onRecordingStateChange?: (listening: boolean) => void; onDismiss?: () => void }} [options] */
  constructor(app, recognition, target, language, uiLanguage = "fa", options = {}) {
    this.app = app;
    this.recognition = recognition;
    this.target = target;
    this.language = language;
    this.uiLanguage = uiLanguage;
    this.options = options;
    this.directMode = options.directMode !== false;
    this.micPosition = options.micPosition || "cursor";
    this.fa = uiLanguage === "fa";
    this.t = getUiText(uiLanguage);
    this.currentTranscript = "";
    this.isBusy = false;
    this.isListening = false;
    this.recordAudio = Boolean(options.recordAudio);
    /** @type {HTMLButtonElement | null} */
    this.micButton = null;
    /** @type {HTMLButtonElement | null} */
    this.pauseButton = null;
    /** @type {HTMLDivElement | null} */
    this.directBar = null;
    /** @type {HTMLSpanElement | null} */
    this.directTimerEl = null;
    /** @type {HTMLButtonElement | null} */
    this.directPauseBtn = null;
    /** @type {HTMLButtonElement | null} */
    this.directStopBtn = null;
    /** @type {HTMLDivElement | null} */
    this.toolbar = null;
    /** @type {HTMLButtonElement | null} */
    this.toolbarPauseBtn = null;
    this.isPaused = false;
    /** @type {HTMLDivElement | null} */
    this.previewPanel = null;
    /** @type {HTMLDivElement | null} */
    this.previewTextEl = null;
    /** @type {HTMLSpanElement | null} */
    this.timerEl = null;
    /** @type {HTMLSpanElement | null} */
    this.statusEl = null;
    /** @type {HTMLDivElement | null} */
    this.downloadBar = null;
    /** @type {ConfirmDiscardModal | null} */
    this.discardModal = null;
    this.discardModalOpen = false;
    this.didDownloadAssets = false;
    /** @type {number | null} */
    this.rafId = null;
    this._lastRepositionAt = 0;
    this.isMobile = isMobilePlatform();
    /** @type {number[]} */
    this.mobileSyncTimers = [];
    /** @type {MutationObserver | null} */
    this.mobileBodyObserver = null;
    this.suppressed = false;
    this.isCloseMode = false;
    /** @type {number | null} */
    this.longPressTimer = null;
    /** @type {number | null} */
    this.closeModeRevertTimer = null;
    this.suppressNextClick = false;
    /** @type {{ x: number; y: number } | null} */
    this.pointerStartPos = null;
    this.workEverywhere = options.workEverywhere !== false;
    this.boundReposition = () => this.scheduleReposition();
    /** @param {FocusEvent} e */
    this.boundFocusIn = (e) => {
      // On mobile: ALWAYS sync mic/bar height above the keyboard on focusin, regardless of workEverywhere!
      if (this.isMobile) {
        this.scheduleMobileKeyboardSync(true);
      }
      if ((this.isListening && !this.isPaused) || !this.workEverywhere) return;
      const el = e.target instanceof HTMLElement ? e.target : null;
      if (this.options.isElementApiManaged?.(el)) {
        this.setSuppressed(true);
        return;
      }
      if (this.suppressed && !this.options.isApiBusy?.()) {
        this.setSuppressed(false);
      }
      if (isEditableDomElement(el)) {
        this.target.type = "dom";
        this.target.domEl = el;
        this.target.editor = null;
        if (!this.isMobile) this.scheduleReposition();
      } else if (el && el.closest?.(".cm-content")) {
        this.refreshTargetPosition();
        if (!this.isMobile) this.scheduleReposition();
      }
    };
    this.boundFocusOut = () => {
      if (this.isMobile) this.scheduleMobileKeyboardSync(true);
    };
    this.viewportResizeListener = () => this.scheduleMobileKeyboardSync(false);
    this.orientationListener = () => {
      this.scheduleMobileKeyboardSync(true);
    };
    /** @param {PointerEvent} e */
    this.boundOutsidePointerDown = (e) => {
      if (this.isCloseMode && this.micButton && !this.micButton.contains(e.target)) {
        this.exitCloseMode();
      }
    };
  }

  /** @param {boolean} hidden */
  setSuppressed(hidden) {
    const next = Boolean(hidden);
    if (this.suppressed === next) return;
    this.suppressed = next;
    const disp = next ? "none" : "";
    if (this.micButton) this.micButton.setCssStyles({ display: disp });
    if (this.pauseButton) this.pauseButton.setCssStyles({ display: disp });
    if (this.directBar) this.directBar.setCssStyles({ display: disp });
  }

  open() {
    refreshEditorTarget(this.target, this.app, { workEverywhere: this.workEverywhere });
    if (!this.target?.editor && !this.target?.domEl) {
      avakNotice(
        this.fa
          ? "ابتدا روی یک یادداشت، فرانت‌متر یا کادر متنی کلیک کنید."
          : "Click inside a note, frontmatter property, or text input first."
      );
      return false;
    }
    this.refreshTargetPosition();
    this.createMicButton();

    document.addEventListener("focusin", this.boundFocusIn, true);
    document.addEventListener("pointerdown", this.boundOutsidePointerDown, true);

    if (this.isMobile) {
      document.addEventListener("focusout", this.boundFocusOut, true);
      window.addEventListener("orientationchange", this.orientationListener);
      window.addEventListener("resize", this.viewportResizeListener);
      this.workspaceResizeRef = this.app.workspace.on("resize", this.viewportResizeListener);
      if (window.visualViewport) {
        window.visualViewport.addEventListener("resize", this.viewportResizeListener);
        window.visualViewport.addEventListener("scroll", this.viewportResizeListener);
      }
      // Watch both <body> and <html> for Obsidian Mobile keyboard CSS var / class updates
      if (typeof MutationObserver !== "undefined" && document.body) {
        this._lastBodyKbVal = "";
        this.mobileBodyObserver = new MutationObserver(() => {
          const bKb = document.body.style.getPropertyValue("--keyboard-height") || "";
          const rKb = document.documentElement?.style?.getPropertyValue("--keyboard-height") || "";
          const bCls = document.body.className || "";
          const sig = `${bKb}|${rKb}|${bCls.includes("keyboard") ? "1" : "0"}`;
          if (sig === this._lastBodyKbVal) return;
          this._lastBodyKbVal = sig;
          this.scheduleMobileKeyboardSync(true);
        });
        this.mobileBodyObserver.observe(document.body, { attributes: true, attributeFilter: ["class", "style"] });
        if (document.documentElement) {
          this.mobileBodyObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "style"] });
        }
      }
      this.scheduleMobileKeyboardSync(true);
    } else {
      document.addEventListener("selectionchange", this.boundReposition);
      document.addEventListener("keyup", this.boundReposition);
      document.addEventListener("mouseup", this.boundReposition);
      window.addEventListener("scroll", this.boundReposition, true);
      window.addEventListener("resize", this.boundReposition);
      this.workspaceResizeRef = this.app.workspace.on("resize", this.boundReposition);
    }
    return true;
  }

  clearMobileSyncTimers() {
    for (const id of this.mobileSyncTimers) {
      window.clearTimeout(id);
    }
    this.mobileSyncTimers.length = 0;
  }

  /** @param {boolean} [multiPass] */
  scheduleMobileKeyboardSync(multiPass = false) {
    if (!this.isMobile) return;
    this.clearMobileSyncTimers();
    const delays = multiPass ? [30, 120, 260, 460] : [40, 180, 360];
    for (const ms of delays) {
      const id = window.setTimeout(() => {
        this.syncMobilePosition();
      }, ms);
      this.mobileSyncTimers.push(id);
    }
  }

  dismissMobileEditorKeyboard() {
    if (!this.isMobile) return;
    // Close soft keyboard when dictating into Markdown editor so the full note & controls stay visible
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (active && active.closest?.(".cm-content") && typeof active.blur === "function") {
      try { active.blur(); } catch { /* ignored */ }
      this.scheduleMobileKeyboardSync(true);
    }
  }

  scheduleReposition() {
    if (this.isMobile) return;
    const now = performance.now();
    if (this.isListening && this._lastRepositionAt && (now - this._lastRepositionAt < 220)) {
      return;
    }
    if (this.rafId !== null) return;
    this.rafId = window.requestAnimationFrame(() => {
      this.rafId = null;
      this._lastRepositionAt = performance.now();
      if (!this.isListening || this.isPaused) this.refreshTargetPosition();
      this.positionMicButton();
    });
  }

  refreshTargetPosition() {
    refreshEditorTarget(this.target, this.app, { workEverywhere: this.workEverywhere });
    if (this.target?.type === "dom" && this.target.domEl) return;
    if (!this.target?.editor) return;
    const cursor = clampEditorPos(this.target.editor, this.target.editor.getCursor());
    this.target.from = { line: cursor.line, ch: cursor.ch };
    this.target.to = { line: cursor.line, ch: cursor.ch };
  }

  detectRtlDirection() {
    if (this.target?.type === "dom" && this.target.domEl) {
      const el = this.target.domEl;
      const val = ("value" in el ? String(/** @type {HTMLInputElement} */ (el).value || "") : (el.textContent || ""));
      if (val.trim()) return isRtlText(val, this.fa);
      const dirAttr = el.getAttribute("dir");
      if (dirAttr === "rtl") return true;
      if (dirAttr === "ltr") return false;
      const computed = window.getComputedStyle(el).direction;
      if (computed === "rtl") return true;
      if (computed === "ltr") return false;
      return this.fa;
    }
    const editor = this.target?.editor;
    const cursor = this.target?.from || (editor ? clampEditorPos(editor, editor.getCursor()) : { line: 0, ch: 0 });
    const lineText = editor?.getLine ? (editor.getLine(cursor.line) || "") : "";
    if (lineText.trim()) return isRtlText(lineText, this.fa);
    const cmContent = document.querySelector(".workspace-leaf.mod-active .markdown-source-view .cm-content");
    if (cmContent) {
      const dirAttr = cmContent.getAttribute("dir");
      if (dirAttr === "rtl") return true;
      if (dirAttr === "ltr") return false;
      const computedDir = window.getComputedStyle(cmContent).direction;
      if (computedDir === "rtl") return true;
      if (computedDir === "ltr") return false;
    }
    return this.fa;
  }

  createMicButton() {
    this.removeMicButton();
    this.isCloseMode = false;
    this.suppressNextClick = false;
    this.pointerStartPos = null;

    const button = document.createElement("button");
    button.className = "vt-inline-mic";
    button.type = "button";
    this.updateMicButtonVisual(button, "idle");

    const cancelLongPress = () => {
      this.pointerStartPos = null;
      if (this.longPressTimer !== null) {
        window.clearTimeout(this.longPressTimer);
        this.longPressTimer = null;
      }
    };

    button.addEventListener("mousedown", (e) => {
      if (!this.isCloseMode) e.preventDefault();
    });

    button.addEventListener("pointerdown", (e) => {
      e.stopPropagation();
      if (e.button !== undefined && e.button !== 0) return;
      if (this.isCloseMode) return;

      cancelLongPress();
      this.pointerStartPos = { x: e.clientX, y: e.clientY };
      this.longPressTimer = window.setTimeout(() => {
        this.longPressTimer = null;
        this.pointerStartPos = null;
        this.suppressNextClick = true;
        try { navigator.vibrate?.(15); } catch { /* ignored */ }
        this.enterCloseMode();
      }, 550);
    });

    button.addEventListener("pointermove", (e) => {
      if (!this.pointerStartPos) return;
      const dx = e.clientX - this.pointerStartPos.x;
      const dy = e.clientY - this.pointerStartPos.y;
      if (dx * dx + dy * dy > 100) {
        cancelLongPress();
      }
    });

    button.addEventListener("pointerup", cancelLongPress);
    button.addEventListener("pointercancel", cancelLongPress);
    button.addEventListener("pointerleave", cancelLongPress);
    button.addEventListener("contextmenu", (e) => e.preventDefault());

    button.addEventListener("click", () => {
      if (this.suppressNextClick) {
        this.suppressNextClick = false;
        return;
      }
      if (this.isCloseMode) {
        this.dismiss();
        return;
      }
      if (this.directMode && this.isListening) {
        this.confirmRecording();
        return;
      }
      this.refreshTargetPosition();
      this.startRecording();
    });

    document.body.appendChild(button);
    this.micButton = button;
    if (this.suppressed) button.setCssStyles({ display: "none" });
    this.positionMicButton();
  }

  enterCloseMode() {
    if (!this.micButton) return;
    this.isCloseMode = true;
    this.updateMicButtonVisual(this.micButton, "close");

    if (this.closeModeRevertTimer !== null) {
      window.clearTimeout(this.closeModeRevertTimer);
    }
    this.closeModeRevertTimer = window.setTimeout(() => {
      this.exitCloseMode();
    }, 4000);
  }

  exitCloseMode() {
    if (this.closeModeRevertTimer !== null) {
      window.clearTimeout(this.closeModeRevertTimer);
      this.closeModeRevertTimer = null;
    }
    if (!this.isCloseMode) return;
    this.isCloseMode = false;
    if (this.micButton) {
      this.updateMicButtonVisual(this.micButton, this.isListening ? "recording" : "idle");
    }
  }

  async dismiss() {
    this.exitCloseMode();
    if (this.isListening || this.recognition.isRecording) {
      await this.recognition.cancel().catch(() => {});
    }
    this.isListening = false;
    this.isBusy = false;
    this.close();
    this.options.onDismiss?.();
  }

  /** @param {HTMLButtonElement | null} button
   * @param {string} state
   * @param {string} [statusText] */
  updateMicButtonVisual(button, state, statusText = "") {
    if (!button) return;
    button.classList.toggle("is-recording", state === "recording");
    button.classList.toggle("is-preparing", state === "preparing");
    button.classList.toggle("is-close-mode", state === "close");
    button.empty();
    if (state === "close") {
      setIcon(button, "x");
      button.title = this.fa ? "بستن دکمه تایپ صوتی" : "Close voice typing button";
    } else if (state === "recording") {
      setIcon(button, "square");
      button.title = statusText || (this.fa ? "توقف ضبط (نگه‌دارید برای بستن)" : "Stop recording (hold to close)");
    } else if (state === "preparing") {
      setIcon(button, "loader");
      button.title = statusText || (this.fa ? "آماده‌سازی…" : "Preparing…");
    } else {
      setIcon(button, "mic");
      button.title = this.fa ? "شروع تایپ صوتی (نگه‌دارید برای بستن)" : "Start voice typing (hold to close)";
    }
    button.setAttribute("aria-label", button.title);
  }

  positionMicButton() {
    if (!this.micButton) return;

    // On mobile: ALWAYS anchor via exact visual viewport + Obsidian mobile-toolbar geometry (top-based)
    // so it NEVER falls behind the keyboard and NEVER escapes off the top of the screen.
    if (this.isMobile) {
      const bounds = getMobileSafeRect();
      const btnSize = 46;
      const sideLeft = this.micPosition === "bottom-left";
      const topPx = Math.max(bounds.safeTop, bounds.safeBottom - btnSize - 14);

      this.micButton.classList.add("is-mobile-fixed");
      this.micButton.classList.remove("is-fixed-br", "is-fixed-bl");
      this.micButton.setCssStyles({ top: `${topPx}px` });
      this.micButton.setCssStyles({ bottom: "auto" });
      this.micButton.setCssStyles({ transform: "none" });
      this.micButton.setCssStyles({ left: sideLeft ? `${bounds.visLeft + 16}px` : "auto" });
      this.micButton.setCssStyles({ right: sideLeft ? "auto" : "16px" });
      if (this.suppressed || this.directBar) {
        this.micButton.setCssStyles({ display: "none" });
      } else {
        this.micButton.setCssStyles({ display: "" });
      }
      this.positionDirectPauseButton();
      return;
    }

    if (this.micPosition === "bottom-right" || this.micPosition === "bottom-left") {
      this.micButton.classList.remove("is-mobile-fixed");
      this.micButton.classList.toggle("is-fixed-br", this.micPosition === "bottom-right");
      this.micButton.classList.toggle("is-fixed-bl", this.micPosition === "bottom-left");
      const noteEl =
        document.querySelector(".workspace-leaf.mod-active .markdown-source-view") ||
        document.querySelector(".workspace-leaf.mod-active .view-content");
      const rect = noteEl?.getBoundingClientRect();
      if (rect && rect.width > 0 && rect.height > 0) {
        const size = 44;
        const padX = 18;
        const padBottom = 18;
        const x = this.micPosition === "bottom-right"
          ? rect.right - size - padX
          : rect.left + padX;
        const y = rect.bottom - size - padBottom;
        this.micButton.setCssStyles({ left: `${Math.max(8, Math.min(window.innerWidth - size - 8, x))}px` });
        this.micButton.setCssStyles({ top: `${Math.max(8, Math.min(window.innerHeight - size - 8, y))}px` });
        this.micButton.setCssStyles({ right: "auto" });
        this.micButton.setCssStyles({ bottom: "auto" });
        this.micButton.setCssStyles({ transform: "none" });
      } else {
        this.micButton.setCssStyles({ left: "" });
        this.micButton.setCssStyles({ top: "" });
        this.micButton.setCssStyles({ right: "" });
        this.micButton.setCssStyles({ bottom: "" });
        this.micButton.setCssStyles({ transform: "" });
      }
      this.positionDirectPauseButton();
      return;
    }

    this.micButton.classList.remove("is-mobile-fixed", "is-fixed-br", "is-fixed-bl");
    this.micButton.setCssStyles({ right: "" });
    this.micButton.setCssStyles({ bottom: "" });

    const isRtl = this.detectRtlDirection();
    this.micButton.classList.toggle("is-rtl", isRtl);

    let rect = null;
    if (this.target?.type === "dom" && this.target.domEl && this.target.domEl.isConnected) {
      const el = this.target.domEl;
      const elRect = el.getBoundingClientRect();
      if (elRect && (elRect.width > 0 || elRect.height > 0)) {
        rect = elRect;
      }
    }

    const editor = this.target?.editor;
    const cm = editor?.cm;
    if (!rect) try {
      if (cm?.coordsAtPos && cm?.state?.doc) {
        const cursor = clampEditorPos(editor, editor.getCursor());
        const line = editor.getLine(cursor.line) || "";
        const lineNumber = Math.min(cursor.line + 1, cm.state.doc.lines);
        const pos = cm.state.doc.line(lineNumber).from + Math.min(cursor.ch, line.length);
        rect = cm.coordsAtPos(pos);
      }
    } catch { rect = null; }

    if (!rect) {
      const active = document.querySelector(".workspace-leaf.mod-active .markdown-source-view .cm-content");
      const fallback = active?.getBoundingClientRect();
      if (fallback) {
        rect = isRtl
          ? { left: fallback.right - 36, top: fallback.top + 18, bottom: fallback.top + 42, right: fallback.right - 12 }
          : { left: fallback.left + 18, top: fallback.top + 18, bottom: fallback.top + 42, right: fallback.left + 42 };
      }
    }

    if (!rect) {
      this.micButton.setCssStyles({ left: "50%" });
      this.micButton.setCssStyles({ top: "50%" });
      this.micButton.setCssStyles({ transform: "translate(-50%, -50%)" });
      return;
    }

    const btnSize = 34;
    const vv = window.visualViewport;
    const vpWidth = vv ? vv.width : window.innerWidth;
    const vpHeight = vv ? vv.height : window.innerHeight;
    const vpTop = vv ? vv.offsetTop : 0;
    const vpLeft = vv ? vv.offsetLeft : 0;
    const rawX = isRtl ? (rect.left - btnSize - 8) : (rect.right + 8);
    const x = Math.min(vpLeft + vpWidth - btnSize - 8, Math.max(vpLeft + 8, rawX));
    const y = Math.min(vpTop + vpHeight - btnSize - 8, Math.max(vpTop + 8, rect.top - 5));
    this.micButton.setCssStyles({ left: `${x}px` });
    this.micButton.setCssStyles({ top: `${y}px` });
    this.micButton.setCssStyles({ transform: "none" });
    this.positionDirectPauseButton();
  }

  syncMobilePosition() {
    this.positionMicButton();
    if (this.isMobile) {
      const bounds = getMobileSafeRect();

      if (this.directBar) {
        const barH = this.directBar.offsetHeight || 48;
        const barTop = Math.max(bounds.safeTop, bounds.safeBottom - barH - 12);
        this.directBar.setCssStyles({ top: `${barTop}px` });
        this.directBar.setCssStyles({ bottom: "auto" });
        this.directBar.setCssStyles({ left: "50%" });
        this.directBar.setCssStyles({ transform: "translateX(-50%)" });
      }

      if (this.toolbar && this.previewPanel) {
        const barH = this.toolbar.offsetHeight || 50;
        const barTop = Math.max(bounds.safeTop + 76, bounds.safeBottom - barH - 10);
        this.toolbar.setCssStyles({ top: `${barTop}px` });
        this.toolbar.setCssStyles({ bottom: "auto" });
        this.toolbar.setCssStyles({ left: `${bounds.visLeft + 10}px` });
        this.toolbar.setCssStyles({ right: "10px" });
        this.toolbar.setCssStyles({ transform: "none" });

        const availAbove = Math.max(76, barTop - bounds.safeTop - 10);
        const maxPanelH = Math.min(220, availAbove);
        this.previewPanel.setCssStyles({ maxHeight: `${maxPanelH}px` });
        const panelH = Math.min(maxPanelH, this.previewPanel.offsetHeight || maxPanelH);
        const panelTop = Math.max(bounds.safeTop, barTop - panelH - 8);
        this.previewPanel.setCssStyles({ top: `${panelTop}px` });
        this.previewPanel.setCssStyles({ bottom: "auto" });
        this.previewPanel.setCssStyles({ left: `${bounds.visLeft + 10}px` });
        this.previewPanel.setCssStyles({ right: "10px" });
        this.previewPanel.setCssStyles({ transform: "none" });
      }

      if (this.downloadBar) {
        const dlH = this.downloadBar.offsetHeight || 56;
        const dlTop = Math.max(bounds.safeTop, bounds.safeBottom - dlH - 12);
        this.downloadBar.setCssStyles({ top: `${dlTop}px` });
        this.downloadBar.setCssStyles({ bottom: "auto" });
      }
      return;
    }

    if (!this.toolbar || !this.previewPanel) return;
    if (window.innerWidth > 520) {
      this.toolbar.setCssStyles({ top: "" });
      this.toolbar.setCssStyles({ bottom: "" });
      this.previewPanel.setCssStyles({ top: "" });
      this.previewPanel.setCssStyles({ bottom: "" });
      this.previewPanel.setCssStyles({ maxHeight: "" });
      return;
    }
    const bounds = getMobileSafeRect();
    const barH = this.toolbar.offsetHeight || 50;
    const barTop = Math.max(bounds.safeTop + 76, bounds.safeBottom - barH - 10);
    this.toolbar.setCssStyles({ top: `${barTop}px` });
    this.toolbar.setCssStyles({ bottom: "auto" });
    const maxPanelH = Math.min(220, Math.max(76, barTop - bounds.safeTop - 10));
    this.previewPanel.setCssStyles({ maxHeight: `${maxPanelH}px` });
    const panelH = Math.min(maxPanelH, this.previewPanel.offsetHeight || maxPanelH);
    this.previewPanel.setCssStyles({ top: `${Math.max(bounds.safeTop, barTop - panelH - 8)}px` });
    this.previewPanel.setCssStyles({ bottom: "auto" });
  }

  createMobileDirectBar() {
    this.removeMobileDirectBar();
    if (!this.isMobile || !this.directMode) return;
    if (this.micButton) this.micButton.setCssStyles({ display: "none" });
    this.removeDirectPauseButton();

    const bar = document.createElement("div");
    bar.className = "vt-direct-bar is-recording";
    bar.setAttribute("dir", this.fa ? "rtl" : "ltr");
    bar.addEventListener("pointerdown", (e) => e.stopPropagation());
    bar.addEventListener("mousedown", (e) => e.preventDefault());

    const dot = document.createElement("span");
    dot.className = "vt-direct-dot";

    const timer = document.createElement("span");
    timer.className = "vt-direct-timer";
    timer.setAttribute("dir", "ltr");
    timer.textContent = "00:00";

    const pauseBtn = document.createElement("button");
    pauseBtn.type = "button";
    pauseBtn.className = "vt-quickbar-action vt-quickbar-pause";
    pauseBtn.title = this.fa ? "توقف موقت" : "Pause";
    pauseBtn.setAttribute("aria-label", pauseBtn.title);
    setIcon(pauseBtn, "pause");
    pauseBtn.addEventListener("mousedown", (e) => e.preventDefault());
    pauseBtn.addEventListener("click", (e) => { e.stopPropagation(); this.togglePause(); });

    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "vt-quickbar-action vt-quickbar-cancel";
    cancelBtn.title = this.fa ? "لغو و پاک کردن متن این ضبط" : "Cancel and discard";
    cancelBtn.setAttribute("aria-label", cancelBtn.title);
    setIcon(cancelBtn, "x");
    cancelBtn.addEventListener("mousedown", (e) => e.preventDefault());
    cancelBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.promptCancelRecording();
    });

    const stopBtn = document.createElement("button");
    stopBtn.type = "button";
    stopBtn.className = "vt-quickbar-action vt-direct-stop";
    stopBtn.title = this.fa ? "توقف و ذخیره" : "Stop and keep text";
    stopBtn.setAttribute("aria-label", stopBtn.title);
    setIcon(stopBtn, "square");
    stopBtn.addEventListener("mousedown", (e) => e.preventDefault());
    stopBtn.addEventListener("click", (e) => { e.stopPropagation(); this.confirmRecording(); });

    // Keep the destructive cancel button on the opposite end of the bar from
    // pause/stop so an accidental tap on stop never discards a recording.
    bar.append(cancelBtn, dot, timer, pauseBtn, stopBtn);
    document.body.appendChild(bar);

    this.directBar = bar;
    this.directTimerEl = timer;
    this.directPauseBtn = pauseBtn;
    this.directStopBtn = stopBtn;
    this.syncMobilePosition();
    this.scheduleMobileKeyboardSync(true);
  }

  removeMobileDirectBar() {
    this.directBar?.remove();
    this.directBar = null;
    this.directTimerEl = null;
    this.directPauseBtn = null;
    this.directStopBtn = null;
    if (this.micButton && !this.suppressed) {
      this.micButton.setCssStyles({ display: "" });
      this.positionMicButton();
    }
  }

  /** @param {string} label
   * @param {number | null} [percent]
   * @param {number} [loadedBytes]
   * @param {number} [totalBytes] */
  showDownloadBar(label, percent = null, loadedBytes = 0, totalBytes = 0) {
    if (!this.downloadBar) {
      const bar = document.createElement("div");
      bar.className = "vt-download-bar";
      bar.setAttribute("dir", this.fa ? "rtl" : "ltr");

      const top = document.createElement("div");
      top.className = "vt-download-bar-top";

      const title = document.createElement("span");
      title.className = "vt-download-bar-title";

      const meta = document.createElement("span");
      meta.className = "vt-download-bar-meta";

      top.append(title, meta);

      const track = document.createElement("div");
      track.className = "vt-download-bar-track";
      const fill = document.createElement("div");
      fill.className = "vt-download-bar-fill";
      track.appendChild(fill);

      bar.append(top, track);
      document.body.appendChild(bar);
      this.downloadBar = bar;
      syncAvakFloatingStack();
    }

    const titleEl = this.downloadBar.querySelector(".vt-download-bar-title");
    const metaEl = this.downloadBar.querySelector(".vt-download-bar-meta");
    const fillEl = /** @type {HTMLElement | null} */ (this.downloadBar.querySelector(".vt-download-bar-fill"));

    if (titleEl) titleEl.textContent = label;
    if (percent === null) {
      if (metaEl) metaEl.textContent = "";
      if (fillEl) {
        fillEl.classList.add("is-indeterminate");
        fillEl.setCssStyles({ width: "30%" });
      }
    } else {
      const loadedMb = (loadedBytes / 1048576).toFixed(1);
      const totalMb = (totalBytes / 1048576).toFixed(1);
      if (metaEl) {
        metaEl.textContent = totalBytes > 0 ? `${loadedMb}/${totalMb} MB (${percent}%)` : `${percent}%`;
      }
      if (fillEl) {
        fillEl.classList.remove("is-indeterminate");
        fillEl.setCssStyles({ width: `${Math.max(0, Math.min(100, percent))}%` });
      }
    }
  }

  hideDownloadBar() {
    if (this.downloadBar) {
      this.downloadBar.remove();
      this.downloadBar = null;
      syncAvakFloatingStack();
    }
  }

  createDirectPauseButton() {
    this.removeDirectPauseButton();
    if (!this.micButton || !this.directMode) return;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "vt-inline-pause";
    this.updateDirectPauseVisual(btn, false);
    btn.addEventListener("mousedown", (e) => e.preventDefault());
    btn.addEventListener("click", () => this.togglePause());
    document.body.appendChild(btn);
    this.pauseButton = btn;
    this.positionDirectPauseButton();
  }

  /** @param {HTMLButtonElement | null} btn
   * @param {boolean} paused */
  updateDirectPauseVisual(btn, paused) {
    if (!btn) return;
    btn.classList.toggle("is-paused", paused);
    btn.empty();
    setIcon(btn, paused ? "play" : "pause");
    btn.title = paused
      ? (this.fa ? "ادامه ضبط" : "Resume recording")
      : (this.fa ? "توقف موقت (Pause)" : "Pause recording");
    btn.setAttribute("aria-label", btn.title);
  }

  positionDirectPauseButton() {
    if (!this.pauseButton || !this.micButton) return;
    if (this.suppressed) {
      this.pauseButton.setCssStyles({ display: "none" });
      return;
    }
    if (this.isMobile) {
      if (this.directBar) {
        this.pauseButton.setCssStyles({ display: "none" });
        return;
      }
      const bounds = getMobileSafeRect();
      const sideLeft = this.micPosition === "bottom-left";
      const topPx = Math.max(bounds.safeTop, bounds.safeBottom - 46 - 14 + 7);
      this.pauseButton.classList.add("is-mobile-fixed");
      this.pauseButton.setCssStyles({ top: `${topPx}px` });
      this.pauseButton.setCssStyles({ bottom: "auto" });
      this.pauseButton.setCssStyles({ left: sideLeft ? `${bounds.visLeft + 70}px` : "auto" });
      this.pauseButton.setCssStyles({ right: sideLeft ? "auto" : "70px" });
      return;
    }
    this.pauseButton.classList.remove("is-mobile-fixed");
    this.pauseButton.setCssStyles({ right: "" });
    this.pauseButton.setCssStyles({ bottom: "" });
    const r = this.micButton.getBoundingClientRect();
    if (!r || (r.width === 0 && r.height === 0)) return;
    const size = 32;
    const gap = 8;
    const preferLeft = r.left > size + gap + 12;
    const x = preferLeft ? (r.left - size - gap) : (r.right + gap);
    const y = r.top + (r.height - size) / 2;
    this.pauseButton.setCssStyles({ left: `${Math.max(8, Math.min(window.innerWidth - size - 8, x))}px` });
    this.pauseButton.setCssStyles({ top: `${Math.max(8, Math.min(window.innerHeight - size - 8, y))}px` });
  }

  removeDirectPauseButton() {
    this.pauseButton?.remove();
    this.pauseButton = null;
  }

  async togglePause() {
    if (!this.isListening || this.isBusy) return;
    if (this.isPaused) {
      // Refresh target right before resuming so Avak writes at the user's NEW cursor position
      this.refreshTargetPosition();
    }
    const paused = await this.recognition.togglePauseRecording(this.isPaused ? this.target : null);
    this.isPaused = paused;
    if (!paused) {
      this.positionMicButton();
    }
    this.updateDirectPauseVisual(this.pauseButton, paused);
    if (this.micButton && this.directMode) {
      this.micButton.classList.toggle("is-paused", paused);
    }
    if (this.toolbarPauseBtn) {
      this.toolbarPauseBtn.classList.toggle("is-paused", paused);
      this.toolbarPauseBtn.empty();
      setIcon(this.toolbarPauseBtn, paused ? "play" : "pause");
      this.toolbarPauseBtn.title = paused
        ? (this.fa ? "ادامه ضبط" : "Resume recording")
        : (this.fa ? "توقف موقت" : "Pause recording");
      this.toolbarPauseBtn.setAttribute("aria-label", this.toolbarPauseBtn.title);
    }
    if (this.toolbar) {
      this.toolbar.classList.toggle("is-paused", paused);
    }
    if (this.directPauseBtn) {
      this.directPauseBtn.classList.toggle("is-paused", paused);
      this.directPauseBtn.empty();
      setIcon(this.directPauseBtn, paused ? "play" : "pause");
    }
    if (this.directBar) {
      this.directBar.classList.toggle("is-paused", paused);
    }
  }

  removeMicButton() {
    this.removeDirectPauseButton();
    this.micButton?.remove();
    this.micButton = null;
  }

  createToolbar() {
    this.removeMicButton();
    this.removeToolbar();

    const previewPanel = document.createElement("div");
    previewPanel.className = "vt-quickbar-preview-panel is-empty";
    previewPanel.setAttribute("dir", this.fa ? "rtl" : "ltr");

    const previewHeader = document.createElement("div");
    previewHeader.className = "vt-quickbar-preview-header";

    const previewLabel = document.createElement("div");
    previewLabel.className = "vt-quickbar-preview-label";
    previewLabel.textContent = this.fa ? "متن در حال تشخیص" : "Live transcript";

    const audioToggleBtn = document.createElement("button");
    audioToggleBtn.type = "button";
    audioToggleBtn.className = "vt-rec-audio-chip";
    if (this.recordAudio) audioToggleBtn.classList.add("is-active");
    audioToggleBtn.textContent = this.recordAudio
      ? (this.fa ? "ضبط صدا: روشن" : "Audio rec: ON")
      : (this.fa ? "ذخیره صدا" : "Save audio");
    audioToggleBtn.addEventListener("click", () => {
      this.recordAudio = !this.recordAudio;
      this.recognition.setRecordAudioEnabled(this.recordAudio, this.options.audioFolder);
      audioToggleBtn.classList.toggle("is-active", this.recordAudio);
      audioToggleBtn.textContent = this.recordAudio
        ? (this.fa ? "ضبط صدا: روشن" : "Audio rec: ON")
        : (this.fa ? "ذخیره صدا" : "Save audio");
    });

    previewHeader.append(previewLabel, audioToggleBtn);

    const previewText = document.createElement("div");
    previewText.className = "vt-quickbar-preview-text";
    previewText.setAttribute("dir", "auto");
    previewText.textContent = this.fa ? "در حال شنیدن…" : "Listening…";

    previewPanel.append(previewHeader, previewText);
    document.body.appendChild(previewPanel);

    const bar = document.createElement("div");
    bar.className = "vt-quickbar";
    bar.setAttribute("dir", this.fa ? "rtl" : "ltr");

    const status = document.createElement("span");
    status.className = "vt-quickbar-status";
    status.textContent = this.fa ? "در حال ضبط" : "Recording";

    const timer = document.createElement("span");
    timer.className = "vt-quickbar-timer";
    timer.textContent = "00:00";

    const pauseBtn = document.createElement("button");
    pauseBtn.className = "vt-quickbar-action vt-quickbar-pause";
    pauseBtn.type = "button";
    pauseBtn.title = this.fa ? "توقف موقت" : "Pause recording";
    pauseBtn.setAttribute("aria-label", pauseBtn.title);
    setIcon(pauseBtn, "pause");

    const cancel = document.createElement("button");
    cancel.className = "vt-quickbar-action vt-quickbar-cancel";
    cancel.type = "button";
    cancel.title = this.fa ? "لغو و حذف" : "Cancel and discard";
    cancel.setAttribute("aria-label", cancel.title);
    setIcon(cancel, "x");

    const confirm = document.createElement("button");
    confirm.className = "vt-quickbar-action vt-quickbar-confirm";
    confirm.type = "button";
    confirm.title = this.fa ? "توقف، ذخیره و انتقال متن به یادداشت" : "Stop, save & transfer to note";
    confirm.setAttribute("aria-label", confirm.title);
    setIcon(confirm, "check");

    pauseBtn.addEventListener("mousedown", (e) => e.preventDefault());
    cancel.addEventListener("mousedown", (e) => e.preventDefault());
    confirm.addEventListener("mousedown", (e) => e.preventDefault());
    pauseBtn.addEventListener("click", () => this.togglePause());
    cancel.addEventListener("click", () => this.promptCancelRecording());
    confirm.addEventListener("click", () => this.confirmRecording());

    bar.append(cancel, status, timer, pauseBtn, confirm);
    document.body.appendChild(bar);

    this.toolbar = bar;
    this.toolbarPauseBtn = pauseBtn;
    this.previewPanel = previewPanel;
    this.previewTextEl = previewText;
    this.timerEl = timer;
    this.statusEl = status;
    this.syncMobilePosition();
  }

  async startRecording() {
    if (this.isBusy || this.isListening) return;
    if (typeof this.options.onBeforeStart === "function") {
      const ok = await this.options.onBeforeStart();
      if (!ok) {
        this.options.sourceStream?.getTracks?.().forEach((track) => track.stop());
        this.options.sourceStream = null;
        return;
      }
    }
    this.isBusy = true;
    this.isPaused = false;
    this.currentTranscript = "";

    // On mobile, close editor soft keyboard when starting dictation so controls & text stay clear
    this.dismissMobileEditorKeyboard();

    if (this.directMode) {
      if (!this.micButton) this.createMicButton();
      if (this.isMobile) {
        this.createMobileDirectBar();
        if (this.directBar) this.directBar.classList.add("is-preparing");
      } else {
        this.updateMicButtonVisual(this.micButton, "preparing");
      }
    } else {
      this.createToolbar();
      this.statusEl.textContent = this.fa ? "آماده‌سازی…" : "Preparing…";
      this.toolbar.classList.add("is-preparing");
      if (this.isMobile) this.scheduleMobileKeyboardSync(true);
    }

    try {
      this.recognition.uiLanguage = this.uiLanguage;
      await this.recognition.start(
        this.target,
        this.language,
        this.directMode,
        {
          onStatus: (status) => {
            if (this.directMode) {
              this.updateMicButtonVisual(this.micButton, this.isListening ? "recording" : "preparing", status);
            } else if (this.statusEl) {
              this.statusEl.textContent = status;
            }
          },
          onDownloadProgress: (progress) => {
            if (!progress) {
              if (this.didDownloadAssets) {
                this.showDownloadBar(
                  this.fa ? "در حال بارگذاری موتور تشخیص…" : "Loading recognition engine…",
                  null
                );
              }
              return;
            }
            this.didDownloadAssets = true;
            const asset = Object.values(TINYASR_ASSETS).find((item) => item.label === progress.assetLabel);
            const assetLabel = this.fa && asset?.labelFa ? asset.labelFa : progress.assetLabel;
            const title = this.fa
              ? `در حال دانلود فایل‌های تبدیل متن: ${assetLabel}`
              : `Downloading speech files: ${assetLabel}`;
            this.showDownloadBar(title, progress.percent, progress.loadedBytes, progress.totalBytes);
            if (!this.directMode && this.statusEl) {
              this.statusEl.textContent = `${this.fa ? "دریافت مدل" : "Downloading"} ${progress.percent}%`;
            }
          },
          onStateChange: (listening) => {
            this.isListening = listening;
            this.options.onRecordingStateChange?.(listening);
            if (listening) {
              this.hideDownloadBar();
              if (this.didDownloadAssets) {
                this.didDownloadAssets = false;
                avakNotice(
                  this.fa
                    ? "فایل‌های تبدیل متن با موفقیت نصب شدند و آماده استفاده آفلاین هستند."
                    : "Speech files installed and ready for offline use."
                );
              }
            }
            if (this.directMode) {
              if (this.isMobile) {
                if (listening) {
                  if (!this.directBar) this.createMobileDirectBar();
                  this.directBar?.classList.remove("is-preparing");
                  this.directBar?.classList.add("is-recording");
                } else {
                  this.removeMobileDirectBar();
                }
              } else {
                this.updateMicButtonVisual(this.micButton, listening ? "recording" : "idle");
                if (listening) this.createDirectPauseButton();
                else this.removeDirectPauseButton();
              }
            } else if (this.toolbar) {
              this.toolbar.classList.toggle("is-recording", listening);
              if (this.isMobile) this.syncMobilePosition();
            }
          },
          onVolume: () => {},
          onDurationTick: (seconds) => {
            const m = String(Math.floor(seconds / 60)).padStart(2, "0");
            const s = String(seconds % 60).padStart(2, "0");
            const clock = `${m}:${s}`;
            if (this.timerEl) this.timerEl.textContent = clock;
            if (this.directTimerEl) this.directTimerEl.textContent = clock;
          },
          onTranscriptUpdate: (committed, partial) => {
            if (this.directMode) {
              // Fast path in Direct Mode: skip O(N) full-string rebuild on every partial tick
              if (!this.isMobile && this.micPosition === "cursor") this.scheduleReposition();
              return;
            }
            this.currentTranscript = stripFeedTrailingPeriods([committed, partial].filter(Boolean).join(" ").trim());
            if (this.previewTextEl) {
              const text = this.currentTranscript;
              this.previewTextEl.textContent = text || (this.fa ? "در حال شنیدن…" : "Listening…");
              this.previewPanel.classList.toggle("is-empty", !text);
              this.previewTextEl.scrollTop = this.previewTextEl.scrollHeight;
            }
          },
          onError: (message) => avakNotice(message),
        },
        { recordAudio: this.recordAudio, audioFolder: this.options.audioFolder, sourceStream: this.options.sourceStream || null }
      );
      if (this.directMode) {
        this.updateMicButtonVisual(this.micButton, "recording");
      } else if (this.statusEl) {
        this.statusEl.textContent = this.fa ? "در حال ضبط" : "Recording";
      }
    } catch (error) {
      this.hideDownloadBar();
      this.didDownloadAssets = false;
      const message = error instanceof Error ? error.message : String(error);
      avakNotice(message);
      this.removeToolbar();
      this.removeMobileDirectBar();
      this.createMicButton();
    } finally {
      this.isBusy = false;
      this.toolbar?.classList.remove("is-preparing");
      this.directBar?.classList.remove("is-preparing");
    }
  }

  async confirmRecording() {
    if (this.isBusy) return;
    this.isBusy = true;
    const confirm = this.toolbar?.querySelector(".vt-quickbar-confirm");
    if (confirm) confirm.disabled = true;
    if (this.directMode && this.micButton) {
      this.updateMicButtonVisual(this.micButton, "preparing", this.fa ? "در حال نهایی‌سازی…" : "Finalizing…");
    }
    try {
      let stoppedResult = null;
      if (this.isListening || this.recognition.isRecording) {
        stoppedResult = await this.recognition.stop({ audioFolder: this.options.audioFolder });
      }
      const textToInsert = (stoppedResult?.text || this.currentTranscript || "").trim();
      const inserted = this.directMode
        ? Boolean(textToInsert)
        : insertAtCapturedTarget(this.target, textToInsert, this.uiLanguage, this.app);

      /** @type {string[]} */
      const notes = [];
      if (inserted && !this.directMode) {
        notes.push(this.fa ? "متن به یادداشت منتقل شد" : "Transferred to note");
      } else if (!textToInsert) {
        notes.push(this.fa ? "متنی تشخیص داده نشد" : "No speech recognized");
      }
      if (stoppedResult?.savedNotePath) {
        notes.push(this.fa ? `ذخیره در ${stoppedResult.savedNotePath}` : `Saved to ${stoppedResult.savedNotePath}`);
      }
      if (stoppedResult?.savedAudio) {
        notes.push(this.fa ? `فایل صوتی: ${stoppedResult.savedAudio.path}` : `Audio: ${stoppedResult.savedAudio.path}`);
      }
      if (notes.length) avakNotice(notes.join(" · "));

      this.removeToolbar();
      this.removeMobileDirectBar();
      this.currentTranscript = "";
      this.isListening = false;

      if (this.target?.editor || this.target?.domEl) {
        this.refreshTargetPosition();
        if (this.directMode && this.micButton) {
          this.updateMicButtonVisual(this.micButton, "idle");
          this.positionMicButton();
        } else {
          this.createMicButton();
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      avakNotice(message);
      this.removeToolbar();
      this.removeMobileDirectBar();
      this.createMicButton();
    } finally {
      this.isBusy = false;
      this.isListening = false;
    }
  }

  /** @returns {boolean} */
  promptCancelRecording() {
    if (this.discardModalOpen) return false;
    this.discardModalOpen = true;
    this.discardModal = new ConfirmDiscardModal(
      this.app,
      this.fa,
      () => { void this.cancelRecording(); },
      () => {
        this.discardModalOpen = false;
        this.discardModal = null;
      }
    );
    this.discardModal.open();
    return true;
  }

  async cancelRecording() {
    if (this.isBusy) return;
    this.isBusy = true;
    try {
      if (this.isListening || this.recognition.isRecording) await this.recognition.cancel();
      this.currentTranscript = "";
      this.removeToolbar();
      this.removeMobileDirectBar();
      this.createMicButton();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      avakNotice(message);
    } finally {
      this.isBusy = false;
      this.isListening = false;
    }
  }

  removeToolbar() {
    this.toolbar?.remove();
    this.toolbar = null;
    this.toolbarPauseBtn = null;
    this.previewPanel?.remove();
    this.previewPanel = null;
    this.previewTextEl = null;
    this.timerEl = null;
    this.statusEl = null;
  }

  close() {
    if (this.discardModal) {
      this.discardModal.close();
      this.discardModal = null;
    }
    this.discardModalOpen = false;
    if (this.longPressTimer !== null) {
      window.clearTimeout(this.longPressTimer);
      this.longPressTimer = null;
    }
    if (this.closeModeRevertTimer !== null) {
      window.clearTimeout(this.closeModeRevertTimer);
      this.closeModeRevertTimer = null;
    }
    this.isCloseMode = false;
    if (this.rafId !== null) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.clearMobileSyncTimers();
    if (this.mobileBodyObserver) {
      try { this.mobileBodyObserver.disconnect(); } catch { /* ignored */ }
      this.mobileBodyObserver = null;
    }
    document.removeEventListener("focusin", this.boundFocusIn, true);
    document.removeEventListener("focusout", this.boundFocusOut, true);
    document.removeEventListener("selectionchange", this.boundReposition);
    document.removeEventListener("keyup", this.boundReposition);
    document.removeEventListener("mouseup", this.boundReposition);
    document.removeEventListener("pointerdown", this.boundOutsidePointerDown, true);
    window.removeEventListener("scroll", this.boundReposition, true);
    window.removeEventListener("resize", this.boundReposition);
    window.removeEventListener("resize", this.viewportResizeListener);
    window.removeEventListener("orientationchange", this.orientationListener);
    if (this.workspaceResizeRef) {
      this.app.workspace.offref(this.workspaceResizeRef);
      this.workspaceResizeRef = null;
    }
    if (window.visualViewport) {
      window.visualViewport.removeEventListener("resize", this.viewportResizeListener);
      window.visualViewport.removeEventListener("scroll", this.viewportResizeListener);
    }
    this.hideDownloadBar();
    this.removeMobileDirectBar();
    this.removeMicButton();
    this.removeToolbar();
  }
}
