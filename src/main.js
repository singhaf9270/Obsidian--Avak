import {
  MarkdownView,
  Menu,
  Plugin,
  normalizePath,
  setIcon,
} from "obsidian";
import { buildAvakApi } from "./api/build-api.js";
import { MEDIA_EXTENSIONS_RE } from "./constants/app.js";
import { DEFAULT_API_PROFILES, DEFAULT_SETTINGS } from "./constants/defaults.js";
import { getUiText } from "./constants/i18n.js";
import { CrossVaultCoordinator } from "./core/coordinator.js";
import {
  buildTimestampMarkdown,
  hasAvakTimestamps,
  shiftAvakTimestamps,
  stripAvakTimestamps,
} from "./core/timestamps.js";
import { clampEditorPos, editorPosToOffset, safeAtomicReplaceAndCursor } from "./editor/cursor-utils.js";
import { isEditableDomElement } from "./editor/dom-input-integration.js";
import { getAvakLivePartialExtension } from "./editor/live-partial-extension.js";
import { captureEditorTarget, clampRangeAfterEditorFrontmatter, insertIntoPinnedTarget } from "./editor/target-manager.js";
import { createAvakTimestampEditorExtension } from "./editor/timestamp-extension.js";
import { ModelManager } from "./engine/model-manager.js";
import { RecognitionManager } from "./engine/recognition-manager.js";
import { TinyAsrEngine } from "./engine/tinyasr-engine.js";
import { alignTimedWordsToTokens, buildAlignedFromMarkdownTimestamps, tokenizeMarkdownForSync } from "./sync/alignment.js";
import { AvakPlaybackHighlighter, applyAvakHighlightColorToDom, getAvakSyncHighlightExtension } from "./sync/playback-highlighter.js";
import { parseAnySyncFileContent } from "./sync/subtitle-formats.js";
import { AvakWordTimingStore } from "./sync/timing-store.js";
import { AvakConfirmModal } from "./ui/modals/confirm-modal.js";
import { AudioFileTranscriptionModal } from "./ui/modals/file-transcribe-modal.js";
import { AvakWhatsNewModal } from "./ui/modals/whats-new-modal.js";
import { AvakEmbeddedAudioManager } from "./ui/player/embedded-audio.js";
import { AvakMiniPlayer } from "./ui/player/mini-player.js";
import { InlineRecorderUI } from "./ui/recorder/inline-recorder.js";
import { AvakSettingTab } from "./ui/settings/settings-tab.js";
import { isNotePathAllowedByFolderFilter, safeNormalizePath } from "./utils/folder-filter.js";
import {
  guessMediaMimeType,
  isVaultMediaFile,
  loadDesktopFileBuffer,
  makeVisuallyHiddenFileInput,
  readAudioPathFromNoteFrontmatter,
  readVaultMediaFile,
  resolveAudioPathInfo,
} from "./utils/media.js";
import { avakNotice } from "./utils/notice.js";
import { attachMobileKeyboardWatcher, isMobilePlatform, syncAvakFloatingStack } from "./utils/platform.js";
import { preserveScrollPositions, resolveActiveMarkdownEditor, resolveActiveMarkdownView } from "./utils/scroll.js";
import { stripFeedTrailingPeriods } from "./utils/text.js";
import { formatSecondsClock, parseTimeTokenToSeconds } from "./utils/time.js";

export default class AvakPlugin extends Plugin {
  /** @type {AvakSettings} */
  settings;

  /** @param {ObsidianApp} app
   * @param {import("obsidian").PluginManifest} manifest */
  constructor(app, manifest) {
    super(app, manifest);
    /** @type {AvakSettings} */
    this.settings = { ...DEFAULT_SETTINGS };
    /** @type {number} */
    this._folderFilterVersion = 0;
    /** @type {string} */
    this.mobileToolbarCommandId = "";
    /** @type {string} */
    this.mobileToolbarCommandName = "";
  }

  async onload() {
    await this.loadSettings();
    applyAvakHighlightColorToDom(this.settings?.playbackHighlightColor || "accent");

    this.apiSessionCount = 0;
    /** @type {WeakSet<Element>} */
    this.apiManagedContainers = new WeakSet();
    /** @type {Map<string, AvakMediaMeta>} */
    this.noteMediaMap = new Map();
    /** @type {Map<string, Map<string, AvakMediaMeta>>} */
    this.noteSectionMediaMap = new Map();
    /** @type {Map<string, AvakMediaMeta>} */
    this.manualNoteMediaMap = new Map();
    /** @type {Map<string, File>} */
    this.historyFileMap = new Map();
    /** @type {MutationObserver | null} */
    this.mobileToolbarObserver = null;
    /** @type {number | null} */
    this.mobileToolbarTimer = null;
    /** @type {MutationObserver | null} */
    this.mobileOverlayGuardObserver = null;
    /** @type {number | null} */
    this.mobileOverlayGuardTimer = null;
    /** @type {AvakMobileKeyboardWatcher | null} */
    this.fileProgressKbWatcher = null;
    /** @type {{ filePath: string; from: ObsidianEditorPos; to: ObsidianEditorPos } | null} */
    this.lastActiveEditorCursor = null;
    /** @type {AvakLastAudioSession | null} */
    this.lastAudioSession = null;
    /** @type {HTMLElement | null} */
    this.lastFocusedDomEl = null;
    /** @type {AvakInlineRecorderLike | null} */
    this.inlineRecorder = null;
    /** @type {HTMLDivElement | null} */
    this.fileProgressBarEl = null;
    this._folderFilterVersion = 0;

    this.registerDomEvent(document, "focusin", (e) => {
      if (this.settings?.workEverywhere === false) return;
      const el = e.target instanceof HTMLElement ? e.target : null;
      if (this.isElementInApiManagedContext(el)) {
        // Never annoy user with floating mic inside other plugins using Avak API
        if (this.inlineRecorder && !this.inlineRecorder.isListening) {
          this.inlineRecorder.setSuppressed(true);
        }
        return;
      }
      if (this.inlineRecorder && this.inlineRecorder.suppressed && this.apiSessionCount === 0) {
        this.inlineRecorder.setSuppressed(false);
      }
      if (isEditableDomElement(el)) {
        this.lastFocusedDomEl = el;
        if (
          this.settings?.autoShowMicOnFocus !== false &&
          this.apiSessionCount === 0 &&
          !this.inlineRecorder &&
          this.isCoreObsidianInput(el)
        ) {
          this.openFloatingMicForTarget({
            type: "dom",
            domEl: el,
            editor: null,
            from: null,
            to: null,
          });
        }
      } else if (el && el.closest?.(".cm-content")) {
        this.lastFocusedDomEl = null;
      }
    });

    /** @type {Map<string, AvakSessionMedia>} */
    this.sessionMediaMap = new Map();
    this.timingStore = new AvakWordTimingStore(this.app, this);
    this.playbackHighlighter = new AvakPlaybackHighlighter(this.app, this);
    this.miniPlayer = new AvakMiniPlayer(this.app, this);
    this.embeddedAudioManager = new AvakEmbeddedAudioManager(this.app, this);
    this.modelManager = new ModelManager();
    this.engine = new TinyAsrEngine();
    this.recognition = new RecognitionManager(this.engine, this.modelManager, this.app);
    this.recognition.plugin = this;
    this.coordinator = new CrossVaultCoordinator(this.app, (fromVault) => {
      this.handleRemoteStopRequest(fromVault);
    });
    this.recognition.coordinator = this.coordinator;
    this.syncRecognitionConfig();

    // Protocol handler for legacy clickable OneNote-style timestamps: obsidian://avak-play?t=84&file=...
    this.registerAvakPlayProtocolHandler();

    // Render clean [01:20] timestamps cleanly with LTR isolation & click-to-play in Reading View
    this.registerMarkdownPostProcessor((el, ctx) => {
      if (ctx?.sourcePath && !this.isPathAllowed(ctx.sourcePath)) return;
      if (this.embeddedAudioManager?.isEnabled?.()) {
        this.embeddedAudioManager.scanContainer(el, ctx?.sourcePath || "");
      }
      const links = el.querySelectorAll('a[href^="obsidian://avak-play"]');
      links.forEach((a) => {
        a.classList.add("vt-ts-link");
        a.setAttribute("dir", "ltr");
      });

      const sourcePath = ctx?.sourcePath || "";
      const tsRe = /(^|[^[])(\u200F?\u2066?\[\u2066?(?:▶\s*)?(\d{1,2}:\d{2}(?::\d{2})?)\u2069?\]\u2069?)(?!\]|\()/g;
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      /** @type {Text[]} */
      const textNodes = [];
      let n;
      while ((n = walker.nextNode())) {
        if (!n.nodeValue || !n.nodeValue.includes(":") || !n.nodeValue.includes("[")) continue;
        const p = n.parentElement;
        if (!p || p.closest("code, pre, a, script, style, .vt-ts-pill")) continue;
        textNodes.push(n);
      }

      for (const node of textNodes) {
        const raw = node.nodeValue;
        tsRe.lastIndex = 0;
        let lastIdx = 0;
        let m;
        let frag = null;
        while ((m = tsRe.exec(raw)) !== null) {
          const lead = m[1] || "";
          const fullToken = m[2];
          const clockStr = m[3];
          const sec = parseTimeTokenToSeconds(clockStr);
          if (!Number.isFinite(sec)) continue;
          if (!frag) frag = document.createDocumentFragment();
          const tokenStart = m.index + lead.length;
          if (tokenStart > lastIdx) {
            frag.appendChild(document.createTextNode(raw.slice(lastIdx, tokenStart)));
          }
          const pill = document.createElement("span");
          pill.className = "vt-ts-pill";
          pill.setAttribute("dir", "ltr");
          pill.dataset.avakSec = String(sec);
          if (sourcePath) pill.dataset.avakNote = sourcePath;
          pill.textContent = clockStr;
          pill.title = this.settings.uiLanguage === "fa"
            ? `پخش از ${clockStr} (آواک)`
            : `Play from ${clockStr} (Avak)`;
          frag.appendChild(pill);
          lastIdx = tokenStart + fullToken.length;
        }
        if (frag) {
          if (lastIdx < raw.length) {
            frag.appendChild(document.createTextNode(raw.slice(lastIdx)));
          }
          node.parentNode?.replaceChild(frag, node);
        }
      }
    });

    // Live Preview / Editor: isolate [01:20] as LTR pill without adding URL clutter to the note
    const cmExt = createAvakTimestampEditorExtension(this);
    if (cmExt) {
      this.registerEditorExtension(cmExt);
    }
    // Zero-reflow inline live partial widget for instant mobile & desktop dictation
    const livePartialExt = getAvakLivePartialExtension();
    if (livePartialExt && livePartialExt.field) {
      this.registerEditorExtension(livePartialExt.field);
    }
    // Zero-reflow Telegram-style audio-synced word/sentence highlight decoration
    const syncHlExt = getAvakSyncHighlightExtension();
    if (syncHlExt && syncHlExt.field) {
      this.registerEditorExtension(syncHlExt.field);
    }

    // Keep word timing cache and audio bindings aligned when notes are renamed or deleted
    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        if (file?.path && oldPath) {
          const oldKey = safeNormalizePath(oldPath);
          const newKey = safeNormalizePath(file.path);
          this.timingStore?.renameNote?.(oldPath, file.path).catch(() => {});
          this.playbackHighlighter?.invalidateNote?.(oldPath);
          if (oldKey && newKey && oldKey !== newKey) {
            if (this.noteMediaMap?.has(oldKey)) {
              this.noteMediaMap.set(newKey, this.noteMediaMap.get(oldKey));
              this.noteMediaMap.delete(oldKey);
            }
            if (this.manualNoteMediaMap?.has(oldKey)) {
              this.manualNoteMediaMap.set(newKey, this.manualNoteMediaMap.get(oldKey));
              this.manualNoteMediaMap.delete(oldKey);
            }
            if (this.noteSectionMediaMap?.has(oldKey)) {
              this.noteSectionMediaMap.set(newKey, this.noteSectionMediaMap.get(oldKey));
              this.noteSectionMediaMap.delete(oldKey);
            }
            if (this.settings?.noteSectionAudioBindings?.[oldKey]) {
              this.settings.noteSectionAudioBindings[newKey] = this.settings.noteSectionAudioBindings[oldKey];
              delete this.settings.noteSectionAudioBindings[oldKey];
              this.saveData(this.settings).catch(() => {});
            }
            if (this.settings?.noteAudioBindings?.[oldKey]) {
              this.settings.noteAudioBindings[newKey] = this.settings.noteAudioBindings[oldKey];
              delete this.settings.noteAudioBindings[oldKey];
              this.saveData(this.settings).catch(() => {});
            }

          }
        }
      })
    );
    this.registerEvent(
      this.app.vault.on("delete", (file) => {
        if (file?.path) {
          const key = safeNormalizePath(file.path);
          this.timingStore?.deleteNote?.(file.path).catch(() => {});
          this.playbackHighlighter?.invalidateNote?.(file.path);
          if (key) {
            this.noteMediaMap?.delete(key);
            this.noteSectionMediaMap?.delete(key);
            this.manualNoteMediaMap?.delete(key);
            if (this.settings?.noteSectionAudioBindings?.[key]) {
              delete this.settings.noteSectionAudioBindings[key];
              this.saveData(this.settings).catch(() => {});
            }
            if (this.settings?.noteAudioBindings?.[key]) {
              delete this.settings.noteAudioBindings[key];
              this.saveData(this.settings).catch(() => {});
            }
          }
        }
      })
    );

    // Track latest active editor cursor so mobile MiniPlayer stamp button always inserts at exact spot
    /** @param {Event} ev */
    const trackEditorCursor = (ev) => {
      const t = ev?.target instanceof Element ? ev.target : null;
      if (t && t.closest?.(".vt-mini-player, .vt-ts-pill, .vt-ts-link")) return;
      const view = this.app?.workspace?.getActiveViewOfType?.(MarkdownView);
      if (!view?.editor || !view?.file?.path) return;
      const activeEl = document.activeElement;
      const editorFocused = Boolean(activeEl && activeEl.closest?.(".cm-content"));
      try {
        const from = clampEditorPos(view.editor, view.editor.getCursor("from"));
        const to = clampEditorPos(view.editor, view.editor.getCursor("to"));
        // Never overwrite a real saved cursor with {0,0} when editor isn't focused
        if (
          !editorFocused &&
          from.line === 0 &&
          from.ch === 0 &&
          this.lastActiveEditorCursor &&
          this.lastActiveEditorCursor.filePath === view.file.path &&
          (this.lastActiveEditorCursor.from.line > 0 || this.lastActiveEditorCursor.from.ch > 0)
        ) {
          return;
        }
        this.lastActiveEditorCursor = { filePath: view.file.path, from, to };
      } catch { /* ignored */ }
    };
    this.registerDomEvent(document, "selectionchange", trackEditorCursor);
    this.registerDomEvent(document, "keyup", trackEditorCursor);
    this.registerDomEvent(document, "mouseup", trackEditorCursor);
    this.registerDomEvent(document, "touchend", trackEditorCursor);

    // Delegated touch & click handler for clean [01:20] timestamps in Reading View (zero scroll jump on mobile)
    /** @type {{ pill: HTMLElement; x: number; y: number } | null} */
    let rvPillTouchStart = null;
    let rvPillLastTouchAt = 0;

    this.registerDomEvent(document, "touchstart", (e) => {
      const targetEl = e.target instanceof Element ? e.target : null;
      const pill = /** @type {HTMLElement | null} */ (targetEl?.closest?.(".vt-ts-pill:not(.vt-ts-widget)") || null);
      if (!pill) {
        rvPillTouchStart = null;
        return;
      }
      const t = e.touches?.[0];
      rvPillTouchStart = t ? { pill, x: t.clientX, y: t.clientY } : null;
    }, { passive: true });

    this.registerDomEvent(document, "touchmove", (e) => {
      if (!rvPillTouchStart) return;
      const t = e.touches?.[0];
      if (!t) return;
      const dx = t.clientX - rvPillTouchStart.x;
      const dy = t.clientY - rvPillTouchStart.y;
      if (dx * dx + dy * dy > 144) rvPillTouchStart = null;
    }, { passive: true });

    this.registerDomEvent(document, "touchend", (e) => {
      if (!rvPillTouchStart) return;
      const { pill } = rvPillTouchStart;
      rvPillTouchStart = null;
      const sec = parseFloat(pill.dataset.avakSec || "");
      if (!Number.isFinite(sec)) return;
      rvPillLastTouchAt = Date.now();
      e.preventDefault();
      e.stopPropagation();
      preserveScrollPositions(this.app, pill);
      const notePath = pill.dataset.avakNote || this.app?.workspace?.getActiveFile?.()?.path || "";
      this.playTimestampFromNote(sec, notePath, this.extractReadingViewSectionContext(pill));
    });

    this.registerDomEvent(document, "click", (e) => {
      const targetEl = e.target instanceof Element ? e.target : null;
      const pill = /** @type {HTMLElement | null} */ (targetEl?.closest?.(".vt-ts-pill:not(.vt-ts-widget)") || null);
      if (!pill) return;
      if (Date.now() - rvPillLastTouchAt < 450) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      const sel = window.getSelection?.();
      if (sel && !sel.isCollapsed) return;
      const sec = parseFloat(pill.dataset.avakSec || "");
      if (!Number.isFinite(sec)) return;
      e.preventDefault();
      e.stopPropagation();
      preserveScrollPositions(this.app, pill);
      const notePath = pill.dataset.avakNote || this.app?.workspace?.getActiveFile?.()?.path || "";
      this.playTimestampFromNote(sec, notePath, this.extractReadingViewSectionContext(pill));
    });

    // Legacy obsidian://avak-play links in Reading View — prevent mobile scroll jump
    this.registerDomEvent(document, "click", (e) => {
      const targetEl = e.target instanceof Element ? e.target : null;
      const link = /** @type {HTMLElement | null} */ (targetEl?.closest?.('a.vt-ts-link[href^="obsidian://avak-play"]') || null);
      if (!link) return;
      e.preventDefault();
      e.stopPropagation();
      const notePath = this.app?.workspace?.getActiveFile?.()?.path || "";
      if (notePath && !this.guardFolderAllowed(notePath, true)) return;
      preserveScrollPositions(this.app, link);
      try {
        const href = link.getAttribute("href") || "";
        const qIdx = href.indexOf("?");
        const sp = new URLSearchParams(qIdx >= 0 ? href.slice(qIdx + 1) : "");
        const sec = Math.max(0, parseFloat(sp.get("t") || "0") || 0);
        this.miniPlayer?.openAndPlay({
          file: sp.get("file") || "",
          sid: sp.get("sid") || "",
          time: sec,
          title: sp.get("title") || "",
          notePath,
          autoPlay: true,
        });
      } catch { /* ignored */ }
    });

    this.api = this.buildApi();
    window.AvakAPI = this.api;
    if (!window.AvakPlugins) window.AvakPlugins = {};
    window.AvakPlugins["avak"] = this.api;
    if (!window.VoiceTypePlugins) window.VoiceTypePlugins = {};
    window.VoiceTypePlugins["voice-type"] = this.api;

    const ui = getUiText(this.settings.uiLanguage);
    this.addRibbonIcon("mic", "Avak — " + (this.settings.uiLanguage === "fa" ? "ضبط گفتار" : "Record speech"), () => {
      this.toggleOrOpenRecorder();
    });
    this.addRibbonIcon("file-audio", this.settings.uiLanguage === "fa" ? "Avak — تبدیل فایل صوتی و ویدیویی" : "Avak — Transcribe audio/video file", () => {
      this.openFileTranscriber();
    });

    const avakRecCmd = this.addCommand({
      id: "open-recorder",
      name: ui.command,
      icon: "mic",
      editorCallback: () => this.toggleOrOpenRecorder(),
    });
    this.mobileToolbarCommandId =
      avakRecCmd?.id ||
      (this.manifest?.id ? `${this.manifest.id}:open-recorder` : "avak:open-recorder");
    this.mobileToolbarCommandName = avakRecCmd?.name || ui.command;
    this.addCommand({
      id: "transcribe-audio-file",
      name: this.settings.uiLanguage === "fa" ? "تبدیل فایل صوتی / ویدیویی به متن" : "Transcribe audio / video file",
      icon: "file-audio",
      callback: () => this.openFileTranscriber(),
    });

    this.addCommand({
      id: "batch-transcribe-audio-files",
      name: this.settings.uiLanguage === "fa"
        ? "تبدیل چند فایل صوتی / ویدیویی به متن (دسته‌ای)"
        : "Batch transcribe multiple audio / video files",
      icon: "files",
      callback: () => this.openFileTranscriber({ autoOpenPicker: true }),
    });

    this.addCommand({
      id: "open-avak-review-player",
      name: this.settings.uiLanguage === "fa"
        ? "باز کردن پخش‌کننده مرور صوتی"
        : "Open audio review player",
      icon: "headphones",
      editorCallback: () => this.openAudioReviewPlayer(),
    });

    this.addCommand({
      id: "stamp-avak-current-time",
      name: this.settings.uiLanguage === "fa"
        ? "درج زمان فعلی پخش‌کننده در متن"
        : "Stamp current audio player time at cursor",
      icon: "bookmark-plus",
      editorCallback: () => this.stampCurrentPlayerTime(),
    });

    this.addCommand({
      id: "link-avak-audio-to-frontmatter",
      name: this.settings.uiLanguage === "fa"
        ? "اتصال / تغییر فایل صوتی یادداشت (فرانت‌متر)"
        : "Attach / change note audio file (frontmatter)",
      icon: "link",
      callback: () => this.openAudioReviewPlayer({ openChooser: true }),
    });

    this.addCommand({
      id: "resync-avak-timings",
      name: this.settings.uiLanguage === "fa"
        ? "همگام‌سازی مجدد تایم‌سینک با متن ویرایش‌شده یادداشت"
        : "Re-sync audio timings to edited note text",
      icon: "refresh-cw",
      callback: () => this.resyncTimingsForNote(),
    });

    this.addCommand({
      id: "export-avak-sync-srt",
      name: this.settings.uiLanguage === "fa"
        ? "استخراج فایل تایم‌سینک زیرنویس (SRT) برای یادداشت فعال"
        : "Export time-sync subtitle file (SRT) for active note",
      icon: "file-down",
      callback: () => this.exportSyncFileForNote("", "srt"),
    });

    this.addCommand({
      id: "export-avak-sync-json",
      name: this.settings.uiLanguage === "fa"
        ? "استخراج فایل تایم‌سینک دقیق (JSON) برای یادداشت فعال"
        : "Export word-level time-sync file (JSON) for active note",
      icon: "file-code",
      callback: () => this.exportSyncFileForNote("", "json"),
    });

    this.addCommand({
      id: "import-avak-sync-file",
      name: this.settings.uiLanguage === "fa"
        ? "وارد کردن فایل تایم‌سینک (SRT / VTT / JSON) برای یادداشت فعال"
        : "Import time-sync file (SRT / VTT / JSON) for active note",
      icon: "file-up",
      callback: () => this.importSyncFileForNote(),
    });

    this.addCommand({
      id: "remove-avak-timestamps",
      name: this.settings.uiLanguage === "fa"
        ? "حذف همه برچسب‌های زمانی آواک از یادداشت فعال"
        : "Remove all Avak timestamps from active note",
      icon: "eraser",
      callback: () => this.stripTimestampsInActiveNote(),
    });

    for (const delta of [-5, -1, 1, 5]) {
      const signLabel = delta > 0 ? `+${delta}` : `${delta}`;
      this.addCommand({
        id: `shift-avak-timestamps-${delta > 0 ? "plus" : "minus"}-${Math.abs(delta)}`,
        name: this.settings.uiLanguage === "fa"
          ? `تنظیم برچسب‌های زمانی آواک (${signLabel} ثانیه)`
          : `Shift Avak timestamps (${signLabel}s)`,
        icon: "clock",
        callback: () => this.shiftTimestampsInActiveNote(delta),
      });
    }

    if (this.settings.enableSystemAudioCapture !== false) {
    this.addCommand({
      id: "transcribe-system-audio",
      name: this.settings.uiLanguage === "fa" ? "تبدیل صدای تب، پنجره یا کل سیستم به متن" : "Transcribe tab, window, or system audio",
      icon: "monitor-speaker",
      callback: async () => {
        if (!navigator.mediaDevices?.getDisplayMedia) {
          avakNotice(this.settings.uiLanguage === "fa"
            ? "این محیط از دریافت صدای سیستم پشتیبانی نمی‌کند."
            : "System audio capture is not supported in this environment.", { type: "error" });
          return;
        }
        let stream = null;
        try {
          // Browser/Electron picker must open directly from this user command.
          stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
          if (!stream.getAudioTracks().length) {
            stream.getTracks().forEach((track) => track.stop());
            avakNotice(this.settings.uiLanguage === "fa"
              ? "منبع انتخاب‌شده صدای قابل دریافت ندارد. در پنجره اشتراک‌گذاری، اشتراک صدا را فعال کنید."
              : "The selected source has no audio track. Enable audio sharing in the capture picker.", { type: "warning", duration: 7000 });
            return;
          }
          avakNotice(this.settings.uiLanguage === "fa"
            ? "دریافت صدا آغاز شد؛ در صورت امکان، گزینه اشتراک صدای سیستم را در پنجره انتخاب منبع فعال کنید."
            : "Audio capture started. Enable system audio in the source picker when available.");
          await this.toggleOrOpenRecorder({ sourceStream: stream, autoStart: true });
          if (!this.inlineRecorder?.isListening && !this.inlineRecorder?.isBusy) {
            stream.getTracks().forEach((track) => track.stop());
          }
        } catch (error) {
          stream?.getTracks?.().forEach((track) => track.stop());
          const message = error instanceof Error ? error.message : String(error);
          avakNotice(this.settings.uiLanguage === "fa" ? `دریافت صدای سیستم ناموفق بود: ${message}` : `System audio capture failed: ${message}`, { type: "error", duration: 7000 });
        }
      },
    });
    }

    this.addCommand({
      id: "show-avak-whats-new",
      name: this.settings.uiLanguage === "fa" ? "مشاهده تازه‌ها و آپدیت‌های Avak" : "Show Avak What's New & Updates",
      icon: "sparkles",
      callback: () => this.openWhatsNewModal({ isAutoPopup: false }),
    });

    window.setTimeout(() => this.checkTinyAsrUpdates(true), 6500);
    this.registerInterval(window.setInterval(() => this.checkTinyAsrUpdates(true), 6 * 60 * 60 * 1000));
    this.registerDomEvent(window, "online", () => this.checkTinyAsrUpdates(true));

    // Update folder-filtered UI whenever user switches active note
    this.registerEvent(
      this.app.workspace.on("active-leaf-change", () => {
        this.refreshFolderFilterState(false);
      })
    );

    // File menu: Markdown note actions (untouched) + audio/video context-menu transcription
    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, file) => {
        if (!file) return;
        if (file.extension === "md") {
          if (!this.isPathAllowed(file.path)) return;
          const fa = this.settings.uiLanguage === "fa";
          menu.addItem((item) => {
            item
              .setTitle(fa ? "Avak: باز کردن پخش‌کننده مرور صوتی" : "Avak: Open audio review player")
              .setIcon("headphones")
              .onClick(() => this.openAudioReviewPlayer({ notePath: file.path }));
          });
          menu.addItem((item) => {
            item
              .setTitle(fa ? "Avak: اتصال / تغییر فایل صوتی (فرانت‌متر)" : "Avak: Attach / change audio file (frontmatter)")
              .setIcon("link")
              .onClick(() => this.openAudioReviewPlayer({ notePath: file.path, openChooser: true }));
          });
          menu.addItem((item) => {
            item
              .setTitle(fa ? "Avak: همگام‌سازی مجدد تایم‌سینک با متن فعلی" : "Avak: Re-sync timings to edited text")
              .setIcon("refresh-cw")
              .onClick(() => this.resyncTimingsForNote(file.path));
          });
          menu.addItem((item) => {
            item
              .setTitle(fa ? "Avak: استخراج فایل تایم‌سینک (SRT)" : "Avak: Export time-sync file (SRT)")
              .setIcon("file-down")
              .onClick(() => this.exportSyncFileForNote(file.path, "srt"));
          });
          return;
        }
        if (this.settings?.showTranscribeInContextMenu !== false && isVaultMediaFile(file)) {
          const uiText = getUiText(this.settings.uiLanguage);
          menu.addItem((item) => {
            item
              .setTitle(uiText.transcribeWithAvak)
              .setIcon("file-audio")
              .onClick(() => this.openVaultFileInTranscriber(file));
          });
          return;
        }
        if (this.settings?.showTranscribeInContextMenu !== false && "children" in file && Array.isArray(/** @type {ObsidianTFolder} */ (file).children)) {
          const folderMedia = this.collectMediaFilesFromFolder(/** @type {ObsidianTFolder} */ (file), true);
          if (folderMedia.length > 0) {
            const fa = this.settings.uiLanguage === "fa";
            menu.addItem((item) => {
              item
                .setTitle(
                  fa
                    ? `تبدیل همه فایل‌های صوتی پوشه با آواک (${folderMedia.length})`
                    : `Transcribe folder audio with Avak (${folderMedia.length})`
                )
                .setIcon("folder-audio")
                .onClick(() => this.openVaultFolderInTranscriber(/** @type {ObsidianTFolder} */ (file), true));
            });
          }
        }
      })
    );

    // Quick right-click options in editor
    this.registerEvent(
      this.app.workspace.on("editor-menu", (menu, editor) => {
        if (!editor) return;
        const activeNotePath = this.app?.workspace?.getActiveFile?.()?.path || "";
        if (activeNotePath && !this.isPathAllowed(activeNotePath)) return;
        const fa = this.settings.uiLanguage === "fa";

        if (this.miniPlayer?.isOpen && this.miniPlayer?.hasLoadedMedia?.()) {
          menu.addItem((item) => {
            item
              .setTitle(fa ? "Avak: درج زمان فعلی پخش‌کننده" : "Avak: Stamp current player time")
              .setIcon("bookmark-plus")
              .onClick(() => this.stampCurrentPlayerTime(editor));
          });
        }
        menu.addItem((item) => {
          item
            .setTitle(fa ? "Avak: باز کردن پخش‌کننده مرور صوتی" : "Avak: Open audio review player")
            .setIcon("headphones")
            .onClick(() => this.openAudioReviewPlayer());
        });
        menu.addItem((item) => {
          item
            .setTitle(fa ? "Avak: اتصال / تغییر فایل صوتی (فرانت‌متر)" : "Avak: Attach / change audio file (frontmatter)")
            .setIcon("link")
            .onClick(() => this.openAudioReviewPlayer({ openChooser: true }));
        });

        const selected = editor.getSelection?.() || "";
        const sourceText = selected || editor.getValue?.() || "";
        if (!hasAvakTimestamps(sourceText)) return;
        for (const delta of [-5, -1, 1, 5]) {
          const sign = delta > 0 ? `+${delta}` : `${delta}`;
          menu.addItem((item) => {
            item
              .setTitle(
                fa
                  ? `Avak: تنظیم زمان‌ها (${sign} ثانیه)`
                  : `Avak: Shift timestamps (${sign}s)`
              )
              .setIcon("clock")
              .onClick(() => this.shiftTimestampsInActiveNote(delta, editor));
          });
        }
        menu.addItem((item) => {
          item
            .setTitle(
              selected
                ? (fa ? "Avak: حذف برچسب‌های زمانی از بخش انتخاب‌شده" : "Avak: Remove timestamps from selection")
                : (fa ? "Avak: حذف همه برچسب‌های زمانی از یادداشت" : "Avak: Remove all timestamps from note")
            )
            .setIcon("eraser")
            .onClick(() => this.stripTimestampsInActiveNote(editor));
        });
      })
    );

    this.addSettingTab(new AvakSettingTab(this.app, this));

    this.registerEvent(
      this.app.workspace.on("active-leaf-change", () => {
        if (this.embeddedAudioManager?.isEnabled?.()) {
          this.embeddedAudioManager.scheduleScan(document);
        }
      })
    );
    this.registerEvent(
      this.app.workspace.on("layout-change", () => {
        if (this.embeddedAudioManager?.isEnabled?.()) {
          this.embeddedAudioManager.scheduleScan(document);
        }
      })
    );

    this.app.workspace.onLayoutReady(() => {
      this.checkAndShowWhatsNewOnUpdate();
      this.setupMobileOverlayVisibilityGuard();
      this.setupMobileToolbarIntegration();
      this.syncEmbeddedAudioPlayerState();
    });
  }


  registerAvakPlayProtocolHandler() {
    const action = "avak-play";
    /** @param {Record<string, string>} params */
    const handler = (params) => {
      const notePath = this.app?.workspace?.getActiveFile?.()?.path || "";
      if (notePath && !this.guardFolderAllowed(notePath, true)) return;
      const sec = Math.max(0, parseFloat(params?.t || "0") || 0);
      this.miniPlayer?.openAndPlay({
        file: params?.file || "",
        sid: params?.sid || "",
        time: sec,
        title: params?.title || "",
        notePath,
      });
    };
    this.avakPlayProtocolHandler = handler;
    this.avakPlayProtocolHandlerRegistered = false;
    try {
      this.registerObsidianProtocolHandler(action, handler);
      this.avakPlayProtocolHandlerRegistered = true;
      return;
    } catch (error) {
      // Obsidian's protocol registry throws when an action name is already registered.
      // An earlier load of this plugin can leave "avak-play" behind (an interrupted
      // onload or a hot reload), which would otherwise abort every later onload.
      console.warn("Avak: avak-play protocol handler was already registered; replacing the stale handler.", error);
    }
    this.unregisterAvakPlayProtocolHandler();
    try {
      this.registerObsidianProtocolHandler(action, handler);
      this.avakPlayProtocolHandlerRegistered = true;
    } catch (error) {
      console.warn("Avak: failed to register the avak-play protocol handler.", error);
    }
  }

  unregisterAvakPlayProtocolHandler() {
    const action = "avak-play";
    const workspace = this.app?.workspace;
    const protocolHandler = workspace?.protocolHandler;
    try {
      if (typeof protocolHandler?.unregister === "function") {
        protocolHandler.unregister(action);
        return;
      }
    } catch { /* ignored */ }
    try {
      if (typeof workspace?.unregisterObsidianProtocolHandler === "function") {
        workspace.unregisterObsidianProtocolHandler(action);
        return;
      }
    } catch { /* ignored */ }
    try {
      const handlers = protocolHandler?.handlers || workspace?.protocolHandlers;
      if (handlers && typeof handlers.delete === "function") {
        handlers.delete(action);
      }
    } catch { /* ignored */ }
  }

  setupMobileOverlayVisibilityGuard() {
    if (!isMobilePlatform()) return;

    /** @param {number} [delay] */
    const scheduleCheck = (delay = 35) => {
      if (this.mobileOverlayGuardTimer !== null) {
        window.clearTimeout(this.mobileOverlayGuardTimer);
      }
      this.mobileOverlayGuardTimer = window.setTimeout(() => {
        this.mobileOverlayGuardTimer = null;
        this.syncMobileOverlayVisibility();
      }, delay);
    };

    const syncNow = () => {
      this.syncMobileOverlayVisibility();
      scheduleCheck(180);
    };

    this.registerEvent(this.app.workspace.on("layout-change", syncNow));
    this.registerEvent(this.app.workspace.on("active-leaf-change", syncNow));
    this.registerEvent(this.app.workspace.on("resize", () => scheduleCheck(50)));
    this.registerDomEvent(document, "click", () => scheduleCheck(40), true);
    this.registerDomEvent(document, "touchend", () => scheduleCheck(80), true);
    this.registerDomEvent(document, "transitionend", (e) => {
      const t = e?.target instanceof Element ? e.target : null;
      if (t && t.closest?.(".workspace-drawer, .workspace-drawer-backdrop, .modal-container")) {
        scheduleCheck(20);
      }
    }, true);

    if (typeof MutationObserver !== "undefined" && document.body) {
      this.mobileOverlayGuardObserver = new MutationObserver(() => {
        scheduleCheck(30);
      });
      // Watch direct children of body (Settings modal, Command Palette, Prompts, Tab Switcher, Menus)
      this.mobileOverlayGuardObserver.observe(document.body, {
        childList: true,
        subtree: false,
        attributes: true,
        attributeFilter: ["class"],
      });
      // Also watch mobile sidebar drawers & backdrops for open/close class/style changes
      const drawers = document.querySelectorAll(".workspace-drawer, .workspace-drawer-backdrop");
      drawers.forEach((el) => {
        try {
          this.mobileOverlayGuardObserver.observe(el, {
            attributes: true,
            attributeFilter: ["class", "style"],
          });
        } catch { /* ignored */ }
      });
    }

    this.syncMobileOverlayVisibility();
  }

  shouldHideMobileOverlays() {
    if (!isMobilePlatform()) return false;

    /** @param {Element | null} el
     * @returns {boolean} */
    const isVisibleEl = (el) => {
      if (!el || !el.isConnected) return false;
      const st = window.getComputedStyle(el);
      if (st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity) <= 0.02) return false;
      const r = el.getBoundingClientRect();
      return r.width > 12 && r.height > 12;
    };

    try {
      // 1) Any modal (Settings, Community Plugins, File Modal, Confirm, What's New), Command Palette, Quick Switcher, Tab Switcher, or Menu
      const blockers = document.querySelectorAll(
        ".modal-container, .prompt, .mobile-tab-switcher, .workspace-tab-switcher, .menu"
      );
      for (const el of blockers) {
        if (isVisibleEl(el)) return true;
      }

      // 2) Mobile Left or Right Sidebar Drawer open (via Obsidian API)
      const leftSplit = this.app?.workspace?.leftSplit;
      const rightSplit = this.app?.workspace?.rightSplit;
      if ((leftSplit && leftSplit.collapsed === false) || (rightSplit && rightSplit.collapsed === false)) {
        return true;
      }

      // 3) Mobile Sidebar Drawer / Backdrop open (via DOM fallback during swipe/animation)
      const backdrops = document.querySelectorAll(".workspace-drawer-backdrop");
      for (const bd of backdrops) {
        if (isVisibleEl(bd)) return true;
      }
      const drawers = document.querySelectorAll(".workspace-drawer");
      for (const dr of drawers) {
        if (dr.classList.contains("is-collapsed")) continue;
        if (!isVisibleEl(dr)) continue;
        const r = dr.getBoundingClientRect();
        if (r.right > 8 && r.left < (window.innerWidth || 400) - 8) return true;
      }

      // 4) Non-markdown active view (e.g., Graph view, Empty tab, Canvas, etc.)
      const activeLeaf = this.app?.workspace?.getMostRecentLeaf?.() || this.app?.workspace?.activeLeaf;
      const viewType = activeLeaf?.view?.getViewType?.() || "";
      if (viewType && viewType !== "markdown") return true;
    } catch { /* ignored */ }

    return false;
  }

  syncMobileOverlayVisibility() {
    if (!isMobilePlatform() || !document.body) return;
    const hide = this.shouldHideMobileOverlays();
    document.body.classList.toggle("avak-mobile-overlays-hidden", hide);
  }

  getAvakMobileToolbarCommandId() {
    return (
      this.mobileToolbarCommandId ||
      (this.manifest?.id ? `${this.manifest.id}:open-recorder` : "avak:open-recorder")
    );
  }

  getExistingMobileToolbarOptions() {
    const vaultCfg = this.app?.vault?.getConfig?.("mobileToolbarOptions");
    if (Array.isArray(vaultCfg) && vaultCfg.length > 0) {
      return /** @type {string[]} */ (vaultCfg).slice();
    }
    const commandsMap = this.app?.commands?.commands || {};
    const candidates = [this.app?.mobileToolbar, this.app?.workspace?.mobileToolbar];
    for (const obj of candidates) {
      if (!obj || typeof obj !== "object") continue;
      for (const val of Object.values(obj)) {
        if (Array.isArray(val) && val.length >= 3) {
          const arr = /** @type {unknown[]} */ (val);
          if (typeof arr[0] === "string") {
            const strIds = arr.filter((id) => typeof id === "string");
            if (strIds.filter((id) => Boolean(commandsMap[id])).length >= 3) {
              return strIds;
            }
          }
          if (arr[0] && typeof arr[0] === "object") {
            const mapped = arr
              .map((item) => {
                const rec = /** @type {{ id?: string; commandId?: string; cmd?: string } | null} */ (item);
                return rec?.id || rec?.commandId || rec?.cmd || "";
              })
              .filter((id) => Boolean(id) && Boolean(commandsMap[id]));
            if (mapped.length >= 3) return mapped;
          }
        }
      }
    }
    /** @type {Map<string, string>} */
    const nameToId = new Map();
    for (const [id, cmd] of Object.entries(commandsMap)) {
      if (cmd?.name) nameToId.set(String(cmd.name).trim(), id);
    }
    const domOpts = document.querySelectorAll(".mobile-toolbar .mobile-toolbar-option, .mobile-toolbar .clickable-icon");
    if (domOpts.length >= 3) {
      /** @type {string[]} */
      const matched = [];
      domOpts.forEach((el) => {
        const lbl = (el.getAttribute("aria-label") || el.querySelector?.("[aria-label]")?.getAttribute("aria-label") || "").trim();
        if (lbl && nameToId.has(lbl)) {
          const cid = nameToId.get(lbl);
          if (!matched.includes(cid)) matched.push(cid);
        }
      });
      if (matched.length >= 3) return matched;
    }
    const defaults = [
      "editor:undo",
      "editor:redo",
      "editor:insert-wikilink",
      "editor:insert-embed",
      "editor:insert-tag",
      "editor:attach-file",
      "editor:set-heading",
      "editor:toggle-heading",
      "editor:toggle-bold",
      "editor:toggle-italics",
      "editor:toggle-strikethrough",
      "editor:toggle-highlight",
      "editor:toggle-code",
      "editor:toggle-blockquote",
      "editor:toggle-bullet-list",
      "editor:toggle-numbered-list",
      "editor:toggle-checklist-status",
      "editor:indent-list",
      "editor:unindent-list",
      "editor:swap-line-up",
      "editor:swap-line-down",
      "editor:insert-link",
    ].filter((id) => Boolean(commandsMap[id]));
    return defaults.length >= 3 ? defaults : null;
  }

  refreshNativeMobileToolbar() {
    try {
      this.app?.vault?.trigger?.("config-changed");
    } catch { /* ignored */ }
    const mt = this.app?.mobileToolbar || this.app?.workspace?.mobileToolbar;
    if (mt && typeof mt === "object") {
      for (const fnName of ["update", "render", "refresh", "loadOptions", "onConfigChange", "rebuild"]) {
        const fn = mt[fnName];
        if (typeof fn === "function") {
          try { /** @type {() => void} */ (fn).call(mt); } catch { /* ignored */ }
        }
      }
    }
  }

  /** @param {boolean} enable
   * @returns {boolean} */
  syncNativeMobileToolbarOption(enable) {
    if (!this.app?.vault?.setConfig || !this.app?.vault?.getConfig) return false;
    const cmdId = this.getAvakMobileToolbarCommandId();
    if (!cmdId) return false;
    try {
      const current = this.app.vault.getConfig("mobileToolbarOptions");
      const curList = Array.isArray(current) ? /** @type {string[]} */ (current) : null;
      if (enable) {
        if (curList && curList.includes(cmdId)) {
          return true;
        }
        const baseList = this.getExistingMobileToolbarOptions();
        if (!baseList || !baseList.length) return false;
        const next = baseList.includes(cmdId) ? baseList : [cmdId, ...baseList];
        this.app.vault.setConfig("mobileToolbarOptions", next);
        this.refreshNativeMobileToolbar();
        return true;
      } else {
        if (curList && curList.includes(cmdId)) {
          const next = curList.filter((id) => id !== cmdId);
          this.app.vault.setConfig("mobileToolbarOptions", next);
          this.refreshNativeMobileToolbar();
        }
        return true;
      }
    } catch {
      return false;
    }
  }

  isAvakInNativeMobileToolbar() {
    try {
      const cfg = this.app?.vault?.getConfig?.("mobileToolbarOptions");
      const cmdId = this.getAvakMobileToolbarCommandId();
      return Boolean(Array.isArray(cfg) && cmdId && /** @type {string[]} */ (cfg).includes(cmdId));
    } catch {
      return false;
    }
  }

  setupMobileToolbarIntegration() {
    if (!isMobilePlatform()) return;
    // Clean up any stale navbar buttons from earlier builds
    document.querySelectorAll(".vt-mobile-navbar-btn").forEach((el) => el.remove());

    this.syncMobileToolbarButton(true);
    const schedule = () => {
      if (this.mobileToolbarTimer !== null) window.clearTimeout(this.mobileToolbarTimer);
      this.mobileToolbarTimer = window.setTimeout(() => {
        this.mobileToolbarTimer = null;
        this.syncMobileToolbarButton(false);
      }, 90);
    };
    this.registerEvent(this.app.workspace.on("layout-change", schedule));
    this.registerEvent(this.app.workspace.on("active-leaf-change", schedule));
    this.registerEvent(this.app.workspace.on("resize", schedule));
    this.registerDomEvent(document, "focusin", schedule, true);
    if (typeof MutationObserver !== "undefined" && document.body) {
      this.mobileToolbarObserver = new MutationObserver(() => {
        if (this.settings?.showInMobileToolbar === false) return;
        if (this.isAvakInNativeMobileToolbar()) return;
        const toolbar = document.querySelector(".mobile-toolbar");
        if (toolbar && !toolbar.querySelector(".vt-mobile-toolbar-btn")) {
          schedule();
        }
      });
      this.mobileToolbarObserver.observe(document.body, {
        childList: true,
        subtree: true,
      });
    }
  }

  removeMobileToolbarButtons() {
    try {
      document.querySelectorAll(".vt-mobile-toolbar-btn, .vt-mobile-navbar-btn").forEach((el) => el.remove());
    } catch { /* ignored */ }
  }

  /** @param {boolean} isRecording */
  updateMobileToolbarRecordingVisual(isRecording) {
    try {
      const rec = Boolean(isRecording);
      document.querySelectorAll(".vt-mobile-toolbar-btn").forEach((el) => {
        el.classList.toggle("is-recording", rec);
        const iconHost = el.querySelector(".clickable-icon") || el;
        iconHost.empty();
        setIcon(iconHost, rec ? "square" : "mic");
      });
      // Also highlight Obsidian's native Mobile Toolbar button for Avak while recording
      const cmdName = this.mobileToolbarCommandName || getUiText(this.settings?.uiLanguage || "fa").command;
      if (cmdName) {
        document.querySelectorAll(".mobile-toolbar .mobile-toolbar-option, .mobile-toolbar .clickable-icon").forEach((el) => {
          const lbl = el.getAttribute("aria-label") || "";
          if (lbl === cmdName || lbl.endsWith(`: ${cmdName}`)) {
            el.classList.toggle("vt-native-toolbar-recording", rec);
          }
        });
      }
    } catch { /* ignored */ }
  }

  /** @param {string} [notePath]
   * @returns {boolean} */
  isPathAllowed(notePath = "") {
    return isNotePathAllowedByFolderFilter(notePath, this.settings);
  }

  isActiveNoteAllowed() {
    const activePath = this.app?.workspace?.getActiveFile?.()?.path || "";
    if (!activePath) return true;
    return this.isPathAllowed(activePath);
  }

  /** @param {string} [notePath]
   * @param {boolean} [notify]
   * @returns {boolean} */
  guardFolderAllowed(notePath = "", notify = true) {
    const targetPath = notePath || this.app?.workspace?.getActiveFile?.()?.path || "";
    if (!targetPath || this.isPathAllowed(targetPath)) return true;
    if (notify) {
      const fa = (this.settings?.uiLanguage || "fa") === "fa";
      const mode = this.settings?.folderFilterMode || "all";
      avakNotice(
        mode === "include"
          ? (fa ? "پخش صدا در آواک فقط برای پوشه‌های انتخاب‌شده فعال است (تنظیمات فیلتر پوشه‌ها)." : "Avak audio playback is restricted to selected folders (check Folder Filter settings).")
          : (fa ? "پخش صدا در این پوشه غیرفعال شده است (تنظیمات فیلتر پوشه‌ها)." : "Avak audio playback is excluded for this folder (check Folder Filter settings)."),
        { type: "warning", duration: 3500 }
      );
    }
    return false;
  }

  syncEmbeddedAudioPlayerState() {
    this.embeddedAudioManager?.syncState?.();
  }

  /** @param {boolean} [forceRebuildMedia] */
  refreshFolderFilterState(forceRebuildMedia = false) {
    this._folderFilterVersion = (this._folderFilterVersion || 0) + 1;
    if (forceRebuildMedia) {
      this.embeddedAudioManager?.refresh?.();
    } else if (this.embeddedAudioManager?.isEnabled?.()) {
      this.embeddedAudioManager.scheduleScan(document);
    }
    const allowed = this.isActiveNoteAllowed();

    if (!allowed) {
      this.playbackHighlighter?.clear?.();
    }

    // Refresh timestamp pills in both Live Preview editors and Reading View leaves
    try {
      const leaves = this.app?.workspace?.getLeavesOfType?.("markdown") || [];
      for (const leaf of leaves) {
        const v = /** @type {ObsidianMarkdownView} */ (leaf?.view);
        const cm = v?.editor?.cm;
        if (cm && typeof cm.dispatch === "function") {
          cm.dispatch({});
        }
        if (v?.getMode?.() === "preview" && typeof v?.previewMode?.rerender === "function") {
          v.previewMode.rerender(true);
        }
      }
    } catch { /* ignored */ }
  }

  /** @param {boolean} [syncNativeConfig] */
  syncMobileToolbarButton(syncNativeConfig = false) {
    if (!isMobilePlatform()) return;
    // Always ensure stale navbar buttons are removed
    document.querySelectorAll(".vt-mobile-navbar-btn").forEach((el) => el.remove());

    const enabled = this.settings?.showInMobileToolbar !== false;
    const isRec = Boolean(this.inlineRecorder?.isListening || this.recognition?.isRecording);

    if (!enabled) {
      if (syncNativeConfig) this.syncNativeMobileToolbarOption(false);
      this.removeMobileToolbarButtons();
      return;
    }

    // 1) Primary: register Avak natively in Obsidian's Mobile Toolbar (mobileToolbarOptions)
    let nativeHandled = this.isAvakInNativeMobileToolbar();
    if (!nativeHandled && syncNativeConfig) {
      nativeHandled = this.syncNativeMobileToolbarOption(true);
    }

    if (nativeHandled) {
      // Obsidian renders the native icon inside the keyboard toolbar — remove any custom DOM duplicate
      this.removeMobileToolbarButtons();
      this.updateMobileToolbarRecordingVisual(isRec);
      return;
    }

    // 2) Fallback: inject directly into .mobile-toolbar only if native config wasn't writable
    const toolbars = document.querySelectorAll(".mobile-toolbar");
    for (const toolbar of toolbars) {
      const list =
        toolbar.querySelector(".mobile-toolbar-options-list") ||
        toolbar.querySelector(".mobile-toolbar-options-container") ||
        toolbar.querySelector(".mobile-toolbar-options") ||
        toolbar;

      const existing = toolbar.querySelectorAll(".vt-mobile-toolbar-btn");
      if (existing.length > 0) {
        for (let i = 1; i < existing.length; i++) existing[i].remove();
        continue;
      }

      const fa = (this.settings?.uiLanguage || "fa") === "fa";
      const wrapper = document.createElement("div");
      wrapper.className = "mobile-toolbar-option vt-mobile-toolbar-btn";
      wrapper.setAttribute("aria-label", fa ? "آواک — تایپ صوتی" : "Avak — Voice typing");

      const iconBtn = document.createElement("div");
      iconBtn.className = "clickable-icon mobile-toolbar-option-icon";
      setIcon(iconBtn, isRec ? "square" : "mic");

      wrapper.appendChild(iconBtn);
      wrapper.addEventListener("mousedown", (e) => e.preventDefault());
      wrapper.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.toggleOrOpenRecorder();
      });

      if (list.firstChild) {
        list.insertBefore(wrapper, list.firstChild);
      } else {
        list.appendChild(wrapper);
      }
    }

    this.updateMobileToolbarRecordingVisual(isRec);
  }

  /** @param {boolean} [showNotice]
   * @returns {Promise<AvakUpdateCheckResult>} */
  async checkTinyAsrUpdates(showNotice = true) {
    if ((this.settings?.engineMode || "offline") !== "offline") return { available: false };
    try {
      const result = await this.modelManager.checkForUpdates(this.settings?.language || "fa");
      if (result.available && showNotice) {
        const signature = result.updates.map((item) => item.remoteSha).join(":");
        if (this.settings.tinyAsrLastNotified !== signature) {
          this.settings.tinyAsrLastNotified = signature;
          await this.saveSettings();
          avakNotice(this.settings.uiLanguage === "fa"
            ? "نسخه جدید موتور یا مدل گفتار TinyASR موجود است. برای نصب به تنظیمات ← موتور و مدل‌ها بروید."
            : "A TinyASR engine or language-model update is available. Open Settings → Engine & Models to install it.",
            { type: "info", duration: 9000 });
        }
      }
      return result;
    } catch (error) {
      return { available: false, error };
    }
  }

  async checkAndShowWhatsNewOnUpdate() {
    const currentVersion = this.manifest?.version || "";
    if (!currentVersion) return;
    const lastSeen = this.settings?.lastSeenVersion || "";
    if (lastSeen === currentVersion) return;

    const isFreshInstall = !lastSeen;
    this.settings.lastSeenVersion = currentVersion;
    await this.saveSettings();

    window.setTimeout(() => {
      this.openWhatsNewModal({ isAutoPopup: true, isFreshInstall });
    }, 900);
  }

  /** @param {Element | null | undefined} el
   * @returns {boolean} */
  isCoreObsidianInput(el) {
    if (!el || el.nodeType !== 1) return false;
    return Boolean(
      el.closest?.(
        ".inline-title, .metadata-container, .search-input-container, .prompt-input-container, .document-search-container"
      )
    );
  }

  /** @param {Element | null | undefined} el */
  markApiContainer(el) {
    if (!el || el.nodeType !== 1) return;
    const container = el.closest?.(".modal, .workspace-leaf-content");
    if (container) this.apiManagedContainers.add(container);
  }

  /** @param {Element | null | undefined} el
   * @returns {boolean} */
  isElementInApiManagedContext(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el instanceof HTMLElement && el.dataset?.avakApiInput === "1") return true;
    if (el.closest?.("[data-avak-no-mic], [data-avak-api-managed]")) return true;
    const container = el.closest?.(".modal, .workspace-leaf-content");
    if (container) {
      if (this.apiManagedContainers.has(container)) return true;
      if (container.querySelector?.(".vt-api-mic-btn")) {
        this.apiManagedContainers.add(container);
        return true;
      }
    }
    return false;
  }

  beginApiSession() {
    this.apiSessionCount++;
    const activeEl = document.activeElement;
    if (activeEl && activeEl.nodeType === 1 && !activeEl.closest?.(".cm-content")) {
      this.markApiContainer(activeEl);
    }
    if (this.inlineRecorder && !this.inlineRecorder.isListening) {
      this.inlineRecorder.setSuppressed(true);
    }
  }

  endApiSession() {
    this.apiSessionCount = Math.max(0, this.apiSessionCount - 1);
    if (this.apiSessionCount === 0 && this.inlineRecorder && this.inlineRecorder.suppressed) {
      const activeEl = document.activeElement;
      if (!this.isElementInApiManagedContext(activeEl)) {
        this.inlineRecorder.setSuppressed(false);
      }
    }
  }

  /** @param {File | null} file
   * @param {AvakFileRange | null} [selectedRange]
   * @param {boolean} [includeTimestamps]
   * @param {boolean} [addAudioToFrontmatter]
   * @param {boolean} [copyFileToVault]
   * @returns {AvakLastAudioSession | null} */
  rememberAudioSession(file, selectedRange = undefined, includeTimestamps = undefined, addAudioToFrontmatter = undefined, copyFileToVault = undefined) {
    if (!file) return this.lastAudioSession;
    const sameFile =
      this.lastAudioSession &&
      this.lastAudioSession.file &&
      (this.lastAudioSession.file === file ||
        (this.lastAudioSession.file.name === file.name &&
          this.lastAudioSession.file.size === file.size &&
          this.lastAudioSession.file.lastModified === file.lastModified));

    if (sameFile) {
      if (selectedRange !== undefined) {
        this.lastAudioSession.selectedRange = selectedRange ? { ...selectedRange } : null;
      }
      if (typeof includeTimestamps === "boolean") {
        this.lastAudioSession.includeTimestamps = includeTimestamps;
      }
      if (typeof addAudioToFrontmatter === "boolean") {
        this.lastAudioSession.addAudioToFrontmatter = addAudioToFrontmatter;
      }
      if (typeof copyFileToVault === "boolean") {
        this.lastAudioSession.copyFileToVault = copyFileToVault;
      }
      return this.lastAudioSession;
    }

    const sessionId = this.registerSessionMedia(file);
    this.lastAudioSession = {
      file,
      sessionId,
      selectedRange: selectedRange ? { ...selectedRange } : null,
      includeTimestamps: typeof includeTimestamps === "boolean"
        ? includeTimestamps
        : (this.settings?.timestampMode || "auto") !== "off",
      addAudioToFrontmatter: typeof addAudioToFrontmatter === "boolean"
        ? addAudioToFrontmatter
        : (this.settings?.addAudioPathToFrontmatter !== false),
      copyFileToVault: typeof copyFileToVault === "boolean"
        ? copyFileToVault
        : Boolean(this.settings?.copyAudioToVaultByDefault),
    };
    return this.lastAudioSession;
  }

  /** @param {File | null} file
   * @param {{ vaultPath?: string; localPath?: string; duration?: number; lastRange?: AvakFileRange | null; notePath?: string }} [extra]
   * @returns {AvakHistoryEntry | null} */
  recordFileHistory(file, extra = {}) {
    if (!file) return null;
    if (!Array.isArray(this.settings.fileHistory)) {
      this.settings.fileHistory = [];
    }
    const info = resolveAudioPathInfo(this.app, file, extra.vaultPath || "");
    const vaultPath = info.vaultPath || "";
    const localPath = extra.localPath || info.localPath || "";
    const name = file.name || vaultPath.split("/").pop() || localPath.split(/[\\/]/).pop() || "audio";
    const size = Number(file.size) || 0;

    const list = this.settings.fileHistory;
    const existingIdx = list.findIndex((item) =>
      (vaultPath && item.vaultPath === vaultPath) ||
      (localPath && item.localPath === localPath) ||
      (item.name === name && (!size || !item.size || item.size === size))
    );

    const prev = existingIdx >= 0 ? list[existingIdx] : null;
    const id = prev?.id || `fh-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const entry = {
      id,
      name,
      vaultPath: vaultPath || prev?.vaultPath || "",
      localPath: localPath || prev?.localPath || "",
      size: size || prev?.size || 0,
      duration: Number(extra.duration) > 0 ? Math.floor(extra.duration) : (prev?.duration || 0),
      lastRange: extra.lastRange !== undefined ? extra.lastRange : (prev?.lastRange || null),
      notePath: extra.notePath || prev?.notePath || "",
      lastUsedAt: Date.now(),
    };

    if (existingIdx >= 0) list.splice(existingIdx, 1);
    list.unshift(entry);
    if (list.length > 30) list.length = 30;

    this.historyFileMap.set(id, file);
    if (this.historyFileMap.size > 15) {
      const oldest = Array.from(this.historyFileMap.keys())[0];
      if (oldest !== undefined) this.historyFileMap.delete(oldest);
    }

    this.saveData(this.settings).catch(() => {});
    return entry;
  }

  /** @param {AvakHistoryEntry | null | undefined} entry
   * @returns {Promise<File | null>} */
  async loadFileFromHistoryEntry(entry) {
    if (!entry) return null;
    // 1) Instant in-memory File object from current session
    if (entry.id && this.historyFileMap.has(entry.id)) {
      return this.historyFileMap.get(entry.id);
    }
    // 2) Vault file (works across restarts on both Desktop and Mobile)
    let vaultTFile = /** @type {ObsidianTFile | null} */ (entry.vaultPath ? this.app?.vault?.getAbstractFileByPath?.(normalizePath(entry.vaultPath)) : null);
    if (!vaultTFile && entry.name && this.app?.vault?.getFiles) {
      const lower = entry.name.toLowerCase();
      const matches = this.app.vault.getFiles().filter((f) => (f.name || "").toLowerCase() === lower);
      if (matches.length === 1) vaultTFile = matches[0];
      else if (matches.length > 1 && entry.size) vaultTFile = matches.find((f) => f.stat?.size === entry.size) || matches[0];
    }
    if (vaultTFile) {
      try {
        const f = await readVaultMediaFile(this.app, vaultTFile);
        if (f) {
          if (entry.id) this.historyFileMap.set(entry.id, f);
          return f;
        }
      } catch { /* ignored */ }
    }
    // 3) Desktop local OS path via Node fs
    if (entry.localPath) {
      const buf = loadDesktopFileBuffer(entry.localPath);
      if (buf) {
        const baseName = entry.name || entry.localPath.split(/[\\/]/).pop() || "audio";
        const f = new File([buf], baseName, { type: guessMediaMimeType(baseName) });
        f._avakLocalPath = entry.localPath;
        if (entry.id) this.historyFileMap.set(entry.id, f);
        return f;
      }
    }
    return null;
  }

  /** @param {string} id */
  async removeFileHistoryItem(id) {
    if (!Array.isArray(this.settings.fileHistory)) return;
    this.settings.fileHistory = this.settings.fileHistory.filter((item) => item.id !== id);
    this.historyFileMap.delete(id);
    await this.saveData(this.settings);
  }

  async clearFileHistory() {
    this.settings.fileHistory = [];
    this.historyFileMap.clear();
    await this.saveData(this.settings);
  }

  /** @param {string} notePath
   * @param {AvakMediaMeta} [meta] */
  setManualAudioForNote(notePath, meta = {}) {
    const cleanPath = safeNormalizePath(notePath || "");
    if (!cleanPath) return;
    this.manualNoteMediaMap.set(cleanPath, {
      vaultPath: meta.vaultPath || "",
      localPath: meta.localPath || "",
      sessionId: meta.sessionId || "",
      title: meta.title || "",
    });
    this.bindAudioToNote(cleanPath, meta);
  }

  /** @param {string} notePath
   * @param {AvakWordTuple[]} tuples
   * @param {{ merge?: boolean; sectionKey?: string; writeExternal?: boolean; updateExistingExternal?: boolean }} [options] */
  async saveWordTimingsForNote(notePath, tuples, options = {}) {
    if (!notePath || !Array.isArray(tuples) || !tuples.length || !this.timingStore) return;
    await this.timingStore.saveForNote(notePath, tuples, options);
    this.playbackHighlighter?.invalidateNote?.(notePath);
  }

  /** @param {string} [notePath]
   * @returns {Promise<{ notePath: string; text: string }>} */
  async readNoteMarkdownText(notePath) {
    const cleanPath = safeNormalizePath(notePath || this.app?.workspace?.getActiveFile?.()?.path || "");
    if (!cleanPath) return { notePath: "", text: "" };

    const leaves = this.app?.workspace?.getLeavesOfType?.("markdown") || [];
    for (const leaf of leaves) {
      const v = /** @type {ObsidianMarkdownView} */ (leaf?.view);
      if (v?.file?.path && safeNormalizePath(v.file.path) === cleanPath && v?.editor) {
        return { notePath: cleanPath, text: v.editor.getValue() || "" };
      }
    }
    const tfile = /** @type {ObsidianTFile | null} */ (this.app?.vault?.getAbstractFileByPath?.(cleanPath) || null);
    if (tfile && typeof this.app.vault.read === "function") {
      try {
        const text = await this.app.vault.read(tfile);
        return { notePath: cleanPath, text: text || "" };
      } catch { /* ignored */ }
    }
    return { notePath: cleanPath, text: "" };
  }

  /** @param {string} [notePath]
   * @param {number} [mediaDurationSec]
   * @returns {Promise<{ notePath: string; tuples: AvakWordTuple[] }>} */
  async computeAlignedTuplesForNote(notePath = "", mediaDurationSec = 0) {
    const { notePath: cleanPath, text: docText } = await this.readNoteMarkdownText(notePath);
    if (!cleanPath || !docText.trim()) return { notePath: cleanPath, tuples: [] };

    const docTokens = tokenizeMarkdownForSync(docText);
    if (!docTokens.length) return { notePath: cleanPath, tuples: [] };

    const existing = await this.timingStore?.getForNote?.(cleanPath);
    let aligned = existing && existing.length ? alignTimedWordsToTokens(existing, docTokens) : [];
    if (!aligned.length) {
      aligned = buildAlignedFromMarkdownTimestamps(docText, docTokens, mediaDurationSec);
    }
    if (!aligned.length) return { notePath: cleanPath, tuples: [] };

    const freshTuples = aligned
      .map((item) => {
        const rawWord = docText.slice(item.from, item.to).trim();
        if (!rawWord) return null;
        return [
          rawWord,
          Math.max(0, Math.round(item.s * 100)),
          Math.max(5, Math.round(item.e * 100)),
          Math.max(0, Math.round(item.sid || 0)),
        ];
      })
      .filter(Boolean);

    return { notePath: cleanPath, tuples: freshTuples };
  }

  /** @param {string} [notePath]
   * @param {number} [mediaDurationSec]
   * @returns {Promise<boolean>} */
  async resyncTimingsForNote(notePath = "", mediaDurationSec = 0) {
    const fa = (this.settings?.uiLanguage || "fa") === "fa";
    const dur = mediaDurationSec || (this.miniPlayer?.mediaEl && Number.isFinite(this.miniPlayer.mediaEl.duration) ? this.miniPlayer.mediaEl.duration : 0);
    const { notePath: cleanPath, tuples } = await this.computeAlignedTuplesForNote(notePath, dur);
    if (!cleanPath) {
      avakNotice(fa ? "یادداشت فعالی باز نیست." : "No active note found.", { type: "warning" });
      return false;
    }
    if (!tuples.length) {
      avakNotice(
        fa
          ? "تایم‌سینک یا برچسب زمانی [MM:SS] برای این یادداشت پیدا نشد."
          : "No saved timings or [MM:SS] timestamps found for this note.",
        { type: "warning" }
      );
      return false;
    }

    await this.saveWordTimingsForNote(cleanPath, tuples, { updateExistingExternal: true });
    if (this.miniPlayer?.mediaEl && safeNormalizePath(this.miniPlayer.currentNotePath) === cleanPath) {
      this.playbackHighlighter?.update?.(cleanPath, this.miniPlayer.mediaEl.currentTime || 0, this.miniPlayer.mediaEl.duration || 0);
    }
    avakNotice(
      fa
        ? `تایم‌سینک با متن ویرایش‌شده همگام شد (${tuples.length} کلمه).`
        : `Time-sync re-aligned to edited note (${tuples.length} words).`,
      { type: "success" }
    );
    return true;
  }

  /** @param {string} [notePath]
   * @param {string} [format]
   * @param {number} [mediaDurationSec]
   * @returns {Promise<string>} */
  async exportSyncFileForNote(notePath = "", format = "srt", mediaDurationSec = 0) {
    const fa = (this.settings?.uiLanguage || "fa") === "fa";
    const dur = mediaDurationSec || (this.miniPlayer?.mediaEl && Number.isFinite(this.miniPlayer.mediaEl.duration) ? this.miniPlayer.mediaEl.duration : 0);
    const { notePath: cleanPath, tuples } = await this.computeAlignedTuplesForNote(notePath, dur);
    if (!cleanPath) {
      avakNotice(fa ? "یادداشت فعالی باز نیست." : "No active note found.", { type: "warning" });
      return "";
    }
    if (!tuples.length) {
      avakNotice(
        fa
          ? "تایم‌سینک یا برچسب زمانی [MM:SS] برای استخراج در این یادداشت وجود ندارد."
          : "No timing data or [MM:SS] markers found in this note to export.",
        { type: "warning" }
      );
      return "";
    }

    const fmt = String(format || this.settings?.syncFileFormat || "srt").toLowerCase() === "json" ? "json" : "srt";
    try {
      const outPath = await this.timingStore.writeExternalSyncFile(cleanPath, tuples, fmt);
      if (outPath) {
        await this.timingStore.saveForNote(cleanPath, tuples, { updateExistingExternal: false });
        this.playbackHighlighter?.invalidateNote?.(cleanPath);
        avakNotice(
          fa ? `فایل تایم‌سینک ذخیره شد: ${outPath}` : `Time-sync file saved: ${outPath}`,
          { type: "success", duration: 5000 }
        );
        return outPath;
      }
    } catch {
      avakNotice(fa ? "خطا در ذخیره فایل تایم‌سینک." : "Failed to save time-sync file.", { type: "error" });
    }
    return "";
  }

  /** @param {string} [notePath] */
  importSyncFileForNote(notePath = "") {
    const fa = (this.settings?.uiLanguage || "fa") === "fa";
    const cleanPath = safeNormalizePath(notePath || this.app?.workspace?.getActiveFile?.()?.path || "");
    if (!cleanPath) {
      avakNotice(fa ? "یادداشت فعالی باز نیست." : "No active note found.", { type: "warning" });
      return;
    }

    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".srt,.vtt,.json,text/plain,application/json";
    makeVisuallyHiddenFileInput(input);
    document.body.appendChild(input);

    const cleanup = () => {
      try { input.remove(); } catch { /* ignored */ }
    };

    input.addEventListener("change", async () => {
      const f = input.files?.[0];
      cleanup();
      if (!f) return;
      try {
        const raw = await f.text();
        const tuples = parseAnySyncFileContent(raw, f.name);
        if (!tuples.length) {
          avakNotice(
            fa ? "فایل انتخابی ساختار معتبر SRT، VTT یا JSON آواک ندارد." : "Selected file does not contain valid SRT, VTT, or Avak JSON timings.",
            { type: "error" }
          );
          return;
        }
        await this.saveWordTimingsForNote(cleanPath, tuples, { updateExistingExternal: true });
        if (this.miniPlayer?.mediaEl && safeNormalizePath(this.miniPlayer.currentNotePath) === cleanPath) {
          this.playbackHighlighter?.update?.(cleanPath, this.miniPlayer.mediaEl.currentTime || 0, this.miniPlayer.mediaEl.duration || 0);
        }
        avakNotice(
          fa ? `فایل تایم‌سینک «${f.name}» وارد شد (${tuples.length} کلمه).` : `Imported time-sync "${f.name}" (${tuples.length} words).`,
          { type: "success" }
        );
      } catch {
        avakNotice(fa ? "خواندن فایل تایم‌سینک ناموفق بود." : "Failed to read time-sync file.", { type: "error" });
      }
    });

    input.click();
  }

  /** @param {MouseEvent | Event | null} evt
   * @param {string} [notePath]
   * @param {number} [mediaDurationSec] */
  openSyncFileMenu(evt, notePath = "", mediaDurationSec = 0) {
    const fa = (this.settings?.uiLanguage || "fa") === "fa";
    const cleanPath = safeNormalizePath(notePath || this.app?.workspace?.getActiveFile?.()?.path || "");
    const existingExt = cleanPath ? this.timingStore?.findExistingExternalSyncFile?.(cleanPath) : null;

    const menu = new Menu();

    menu.addItem((item) => {
      item
        .setTitle(fa ? "به‌روزرسانی تایم‌سینک با متن ویرایش‌شده" : "Re-sync timings to edited note text")
        .setIcon("refresh-cw")
        .onClick(() => this.resyncTimingsForNote(cleanPath, mediaDurationSec));
    });

    menu.addSeparator();

    menu.addItem((item) => {
      item
        .setTitle(fa ? "استخراج فایل زیرنویس (SRT)" : "Export subtitle file (.srt)")
        .setIcon("file-down")
        .onClick(() => this.exportSyncFileForNote(cleanPath, "srt", mediaDurationSec));
    });

    menu.addItem((item) => {
      item
        .setTitle(fa ? "استخراج فایل تایم‌سینک دقیق (JSON)" : "Export word-level sync (.json)")
        .setIcon("file-code")
        .onClick(() => this.exportSyncFileForNote(cleanPath, "json", mediaDurationSec));
    });

    menu.addItem((item) => {
      item
        .setTitle(fa ? "وارد کردن فایل تایم‌سینک (SRT / VTT / JSON)" : "Import sync file (.srt / .vtt / .json)")
        .setIcon("file-up")
        .onClick(() => this.importSyncFileForNote(cleanPath));
    });

    if (existingExt) {
      menu.addSeparator();
      menu.addItem((item) => {
        item
          .setTitle(fa ? `باز کردن فایل تایم‌سینک (${existingExt.name})` : `Open sync file (${existingExt.name})`)
          .setIcon("external-link")
          .onClick(() => {
            this.app.workspace.openLinkText(existingExt.path, cleanPath, true);
          });
      });
    }

    if (evt && typeof evt.clientX === "number" && (evt.clientX > 0 || evt.clientY > 0)) {
      menu.showAtMouseEvent(evt);
    } else if (evt?.currentTarget instanceof Element) {
      const r = evt.currentTarget.getBoundingClientRect();
      menu.showAtPosition({ x: Math.round(r.left), y: Math.round(r.top) });
    } else {
      menu.showAtPosition({ x: Math.round(window.innerWidth / 2), y: Math.round(window.innerHeight / 2) });
    }
  }


  /** @param {string} notePath
   * @param {AvakMediaMeta} [meta] */
  bindAudioToNote(notePath, meta = {}) {
    const cleanPath = safeNormalizePath(notePath || "");
    if (!cleanPath) return;
    const entry = {
      vaultPath: meta.vaultPath || "",
      localPath: meta.localPath || "",
      sessionId: meta.sessionId || "",
      title: meta.title || "",
    };
    if (!entry.vaultPath && !entry.localPath && !entry.sessionId) return;
    this.noteMediaMap.set(cleanPath, entry);

    if (entry.vaultPath || entry.localPath) {
      if (!this.settings.noteAudioBindings || typeof this.settings.noteAudioBindings !== "object") {
        this.settings.noteAudioBindings = {};
      }
      this.settings.noteAudioBindings[cleanPath] = {
        vaultPath: entry.vaultPath,
        localPath: entry.localPath,
        title: entry.title || "",
      };
      const keys = Object.keys(this.settings.noteAudioBindings);
      if (keys.length > 80) {
        for (const oldKey of keys.slice(0, keys.length - 80)) {
          delete this.settings.noteAudioBindings[oldKey];
        }
      }
      this.saveData(this.settings).catch(() => {});
    }
  }

  /** @param {string} notePath
   * @returns {AvakMediaMeta | null} */
  resolveFrontmatterAudioForNote(notePath) {
    const rawTarget = readAudioPathFromNoteFrontmatter(
      this.app,
      notePath,
      this.settings?.frontmatterAudioKey || "audio"
    );
    if (!rawTarget) return null;

    // 1) Resolve as Obsidian wikilink / vault path
    if (this.app?.metadataCache?.getFirstLinkpathDest) {
      const linked = this.app.metadataCache.getFirstLinkpathDest(rawTarget, notePath);
      if (linked) {
        return { vaultPath: linked.path, title: linked.name, fromFrontmatter: true };
      }
    }
    const cleanRawVault = safeNormalizePath(rawTarget);
    const directVault = /** @type {ObsidianTFile | null} */ (cleanRawVault ? this.app?.vault?.getAbstractFileByPath?.(cleanRawVault) : null);
    if (directVault) {
      return { vaultPath: directVault.path, title: directVault.name, fromFrontmatter: true };
    }

    // 2) Match by filename inside Vault
    const targetBase = rawTarget.split(/[\\/]/).pop() || rawTarget;
    if (targetBase && this.app?.vault?.getFiles) {
      const lower = targetBase.toLowerCase();
      const found = this.app.vault.getFiles().find((f) => (f.name || "").toLowerCase() === lower);
      if (found) {
        return { vaultPath: found.path, title: found.name, fromFrontmatter: true };
      }
    }

    // 3) Desktop absolute OS path
    if (!isMobilePlatform() && (/^\//.test(rawTarget) || /^[A-Za-z]:[\\/]/.test(rawTarget))) {
      return { localPath: rawTarget, title: targetBase, fromFrontmatter: true };
    }

    // 4) Match in current session media cache
    for (const [sid, val] of this.sessionMediaMap.entries()) {
      if ((val?.name || "").toLowerCase() === targetBase.toLowerCase()) {
        return { sessionId: sid, title: val.name, fromFrontmatter: true };
      }
    }

    // 5) Return title hint so missing-file prompt shows the exact frontmatter file name
    return { vaultPath: rawTarget, title: targetBase, fromFrontmatter: true };
  }

  /** @param {string} [notePath]
   * @returns {AvakMediaMeta | null} */
  resolveMediaForNote(notePath = "") {
    const cleanPath = safeNormalizePath(notePath || "");

    // 1) Explicit manual override chosen by user inside the mini-player for this note
    if (cleanPath && this.manualNoteMediaMap.has(cleanPath)) {
      return this.manualNoteMediaMap.get(cleanPath);
    }

    // 2) Default: read audio file path from note frontmatter (when enabled in settings)
    if (cleanPath && this.settings?.readAudioFromFrontmatter !== false) {
      const fmMedia = this.resolveFrontmatterAudioForNote(cleanPath);
      if (fmMedia) return fmMedia;
    }

    // 3) Fallbacks: in-memory note binding, persisted binding, or recent session media
    if (cleanPath && this.noteMediaMap.has(cleanPath)) {
      return this.noteMediaMap.get(cleanPath);
    }
    if (cleanPath && this.settings?.noteAudioBindings?.[cleanPath]) {
      return this.settings.noteAudioBindings[cleanPath];
    }
    if (this.lastAudioSession?.sessionId && this.sessionMediaMap.has(this.lastAudioSession.sessionId)) {
      return {
        sessionId: this.lastAudioSession.sessionId,
        title: this.lastAudioSession.file?.name || "audio",
      };
    }
    if (this.sessionMediaMap.size > 0) {
      let lastKey = "";
      let lastVal = null;
      for (const [k, v] of this.sessionMediaMap.entries()) {
        lastKey = k;
        lastVal = v;
      }
      if (lastKey) return { sessionId: lastKey, title: lastVal?.name || "audio" };
    }
    return null;
  }

  /** @param {string} [title]
   * @returns {string} */
  normalizeSectionKey(title = "") {
    let s = String(title || "").trim();
    if (!s) return "";
    const wiki = s.match(/^\[\[([^\]|]+)(?:\|[^\]]*)?\]\]$/);
    if (wiki) s = wiki[1].trim();
    return s.replace(/[*_`~]/g, "").trim().toLowerCase();
  }

  /** @param {HTMLElement | null} pillEl
   * @returns {AvakSectionContext | null} */
  extractReadingViewSectionContext(pillEl) {
    try {
      if (!pillEl) return null;
      const sizer = pillEl.closest?.(".markdown-preview-sizer");
      if (!sizer) return null;
      let block = pillEl;
      while (block && block.parentElement && block.parentElement !== sizer) {
        block = block.parentElement;
      }
      if (!block || block.parentElement !== sizer) return null;

      let sectionTitle = "";
      let sectionMediaLink = "";
      let cur = block.previousElementSibling;
      while (cur) {
        if (!sectionMediaLink) {
          const embed = cur.matches?.(".internal-embed") ? cur : cur.querySelector?.(".internal-embed");
          const rawSrc = String(embed?.getAttribute?.("src") || embed?.getAttribute?.("alt") || "").trim();
          const cleanSrc = rawSrc.split("#")[0].split("|")[0].trim();
          if (cleanSrc && MEDIA_EXTENSIONS_RE.test(cleanSrc)) {
            sectionMediaLink = cleanSrc;
          }
        }
        const heading = cur.matches?.("h1, h2, h3, h4, h5, h6")
          ? cur
          : cur.querySelector?.("h1, h2, h3, h4, h5, h6");
        if (heading) {
          sectionTitle = String(heading.textContent || "").trim();
          break;
        }
        cur = cur.previousElementSibling;
      }
      if (!sectionTitle && !sectionMediaLink) return null;
      return { sectionTitle, sectionMediaLink };
    } catch {
      return null;
    }
  }

  /** @param {string} notePath
   * @param {string} sectionTitle
   * @param {AvakMediaMeta} [meta] */
  bindSectionAudioToNote(notePath, sectionTitle, meta = {}) {
    const cleanPath = safeNormalizePath(notePath || "");
    const key = this.normalizeSectionKey(sectionTitle);
    if (!cleanPath || !key) return;
    const entry = {
      vaultPath: meta.vaultPath || "",
      localPath: meta.localPath || "",
      sessionId: meta.sessionId || "",
      title: meta.title || sectionTitle || "",
    };
    if (!entry.vaultPath && !entry.localPath && !entry.sessionId) return;

    if (!this.noteSectionMediaMap.has(cleanPath)) {
      this.noteSectionMediaMap.set(cleanPath, new Map());
    }
    this.noteSectionMediaMap.get(cleanPath).set(key, entry);

    if (entry.vaultPath || entry.localPath) {
      if (!this.settings.noteSectionAudioBindings || typeof this.settings.noteSectionAudioBindings !== "object") {
        this.settings.noteSectionAudioBindings = {};
      }
      if (!this.settings.noteSectionAudioBindings[cleanPath] || typeof this.settings.noteSectionAudioBindings[cleanPath] !== "object") {
        this.settings.noteSectionAudioBindings[cleanPath] = {};
      }
      this.settings.noteSectionAudioBindings[cleanPath][key] = {
        vaultPath: entry.vaultPath,
        localPath: entry.localPath,
        title: entry.title || "",
      };
      const noteKeys = Object.keys(this.settings.noteSectionAudioBindings);
      if (noteKeys.length > 50) {
        for (const oldKey of noteKeys.slice(0, noteKeys.length - 50)) {
          delete this.settings.noteSectionAudioBindings[oldKey];
        }
      }
      this.saveData(this.settings).catch(() => {});
    }
  }

  /** @param {string} [notePath]
   * @param {AvakSectionContext | null} [context]
   * @returns {AvakMediaMeta | null} */
  resolveSectionMediaForNote(notePath = "", context = null) {
    if (!context) return null;
    const cleanPath = safeNormalizePath(notePath || "");

    const rawLink = String(context.sectionMediaLink || "").trim();
    if (rawLink) {
      if (this.app?.metadataCache?.getFirstLinkpathDest) {
        const linked = this.app.metadataCache.getFirstLinkpathDest(rawLink, cleanPath);
        if (linked) return { vaultPath: linked.path, title: linked.name };
      }
      const normLink = safeNormalizePath(rawLink);
      const direct = /** @type {ObsidianTFile | null} */ (normLink ? this.app?.vault?.getAbstractFileByPath?.(normLink) : null);
      if (direct) return { vaultPath: direct.path, title: direct.name };
      const base = rawLink.split(/[\\/]/).pop()?.toLowerCase() || "";
      if (base && this.app?.vault?.getFiles) {
        const found = this.app.vault.getFiles().find((f) => (f.name || "").toLowerCase() === base);
        if (found) return { vaultPath: found.path, title: found.name };
      }
    }

    const key = this.normalizeSectionKey(context.sectionTitle || "");
    if (!key) return null;
    const baseKey = key.replace(MEDIA_EXTENSIONS_RE, "").trim();

    if (cleanPath && this.noteSectionMediaMap?.has(cleanPath)) {
      const secMap = this.noteSectionMediaMap.get(cleanPath);
      const hit = secMap.get(key) || (baseKey && secMap.get(baseKey));
      if (hit) return hit;
    }

    const persisted = cleanPath ? this.settings?.noteSectionAudioBindings?.[cleanPath] : null;
    if (persisted && typeof persisted === "object") {
      const hit = persisted[key] || (baseKey && persisted[baseKey]);
      if (hit) return hit;
    }

    if (this.app?.vault?.getFiles) {
      const matches = this.app.vault.getFiles().filter((f) => {
        if (!isVaultMediaFile(f)) return false;
        const fName = String(f.name || "").toLowerCase();
        const fBase = String(f.basename || fName.replace(/\.[^.]+$/, "")).toLowerCase();
        return fName === key || fBase === key || (baseKey && fBase === baseKey);
      });
      if (matches.length === 1) {
        return { vaultPath: matches[0].path, title: matches[0].name };
      }
      if (matches.length > 1) {
        const noteFolder = cleanPath.includes("/") ? cleanPath.slice(0, cleanPath.lastIndexOf("/")) : "";
        const sameFolder = noteFolder ? matches.find((f) => f.path.startsWith(`${noteFolder}/`)) : null;
        const chosen = sameFolder || matches[0];
        return { vaultPath: chosen.path, title: chosen.name };
      }
    }

    for (const [sid, val] of this.sessionMediaMap.entries()) {
      const n = String(val?.name || "").toLowerCase();
      const b = n.replace(/\.[^.]+$/, "");
      if (n === key || b === key || (baseKey && b === baseKey)) {
        return { sessionId: sid, title: val.name };
      }
    }
    if (Array.isArray(this.settings?.fileHistory)) {
      const hHit = this.settings.fileHistory.find((it) => {
        const n = String(it?.name || "").toLowerCase();
        const b = n.replace(/\.[^.]+$/, "");
        return n === key || b === key || (baseKey && b === baseKey);
      });
      if (hHit && (hHit.vaultPath || hHit.localPath)) {
        return { vaultPath: hHit.vaultPath || "", localPath: hHit.localPath || "", title: hHit.name || "" };
      }
    }

    return null;
  }

  /** @param {number} seconds
   * @param {string} [notePath]
   * @param {AvakSectionContext | null} [context] */
  playTimestampFromNote(seconds, notePath = "", context = null) {
    if (notePath && !this.guardFolderAllowed(notePath, true)) return;
    preserveScrollPositions(this.app);
    const sectionMedia = context ? this.resolveSectionMediaForNote(notePath, context) : null;
    const media = sectionMedia || this.resolveMediaForNote(notePath);
    const sectionKey = sectionMedia
      ? this.normalizeSectionKey(
          context?.sectionTitle || String(sectionMedia.title || "").replace(MEDIA_EXTENSIONS_RE, "")
        )
      : "";
    this.miniPlayer?.openAndPlay({
      file: media?.vaultPath || "",
      localPath: media?.localPath || "",
      sid: media?.sessionId || "",
      time: Math.max(0, Number(seconds) || 0),
      title: media?.title || "",
      notePath,
      sectionKey,
      fromFrontmatter: Boolean(media?.fromFrontmatter),
      autoPlay: true,
    });
  }

  /** @param {{ notePath?: string; time?: number; autoPlay?: boolean; openChooser?: boolean }} [options] */
  openAudioReviewPlayer(options = {}) {
    const notePath = options.notePath || this.app?.workspace?.getActiveFile?.()?.path || "";
    if (notePath && !this.guardFolderAllowed(notePath, true)) return;
    preserveScrollPositions(this.app);
    const media = this.resolveMediaForNote(notePath);
    this.miniPlayer?.openAndPlay({
      file: media?.vaultPath || "",
      localPath: media?.localPath || "",
      sid: media?.sessionId || "",
      time: Math.max(0, Number(options.time) || 0),
      title: media?.title || "",
      notePath,
      fromFrontmatter: Boolean(media?.fromFrontmatter),
      autoPlay: Boolean(options.autoPlay),
      openChooser: Boolean(options.openChooser) || !media,
      reviewMode: true,
    });
  }

  /** @param {number} seconds
   * @param {ObsidianEditor | null} [explicitEditor]
   * @param {string} [optionalLabel]
   * @returns {boolean} */
  insertTimestampAtCursor(seconds, explicitEditor = null, optionalLabel = "") {
    const fa = (this.settings?.uiLanguage || "fa") === "fa";
    const view = resolveActiveMarkdownView(this.app);
    const editor = explicitEditor || view?.editor || null;
    if (!editor) {
      avakNotice(fa ? "ابتدا وارد یک یادداشت قابل ویرایش شوید." : "Open an editable note first.", { type: "warning" });
      return false;
    }

    const activePath = view?.file?.path || "";
    let fromPos = clampEditorPos(editor, editor.getCursor("from"));
    let toPos = clampEditorPos(editor, editor.getCursor("to"));
    if (
      !explicitEditor &&
      fromPos.line === 0 &&
      fromPos.ch === 0 &&
      this.lastActiveEditorCursor &&
      this.lastActiveEditorCursor.filePath === activePath &&
      (this.lastActiveEditorCursor.from.line > 0 || this.lastActiveEditorCursor.from.ch > 0)
    ) {
      fromPos = clampEditorPos(editor, this.lastActiveEditorCursor.from);
      toPos = clampEditorPos(editor, this.lastActiveEditorCursor.to);
    }

    const { from, to, forceLeadingNewline } = clampRangeAfterEditorFrontmatter(editor, fromPos, toPos);
    const tsTag = buildTimestampMarkdown(seconds);
    const cleanLbl = String(optionalLabel || "").trim();
    const stampedContent = cleanLbl ? `${tsTag} ${cleanLbl}` : tsTag;
    const samePos = from.line === to.line && from.ch === to.ch;

    let prefix = forceLeadingNewline ? "\n" : "";
    let suffix = "";
    if (samePos && !forceLeadingNewline) {
      const line = editor.getLine(from.line) || "";
      const prev = from.ch > 0 ? line.charAt(from.ch - 1) : "";
      const next = line.charAt(from.ch) || "";
      if (prev && !/\s/.test(prev) && !/[([{«“‘]/.test(prev)) prefix = " ";
      if (next && !/\s/.test(next) && !/[.,!?;:،؛؟)}\]»”’]/.test(next)) suffix = " ";
      else if (!next) suffix = " ";
    }

    const scrollGuard = preserveScrollPositions(this.app);
    const insertion = `${prefix}${stampedContent}${suffix}`;
    const nextCur = safeAtomicReplaceAndCursor(editor, insertion, from, to, false, false);
    scrollGuard.restore();
    if (!nextCur) return false;
    if (activePath) {
      this.lastActiveEditorCursor = { filePath: activePath, from: nextCur, to: nextCur };
    }
    avakNotice(fa ? `زمان ${tsTag} درج شد` : `Stamped ${tsTag}`, { type: "success", duration: 1600 });
    return true;
  }

  /** @param {ObsidianEditor | null} [explicitEditor]
   * @returns {boolean} */
  stampCurrentPlayerTime(explicitEditor = null) {
    const fa = (this.settings?.uiLanguage || "fa") === "fa";
    if (!this.miniPlayer?.isOpen || !this.miniPlayer?.hasLoadedMedia?.()) {
      avakNotice(fa ? "پخش‌کننده مرور صوتی باز نیست؛ ابتدا فایل صوتی را باز کنید." : "Audio review player is not active; opening it now.", { type: "warning" });
      this.openAudioReviewPlayer();
      return false;
    }
    return this.insertTimestampAtCursor(this.miniPlayer.getCurrentSeconds(), explicitEditor);
  }

  /** @param {number} deltaSec
   * @param {ObsidianEditor | null} [explicitEditor]
   * @returns {number} */
  shiftTimestampsInActiveNote(deltaSec, explicitEditor = null) {
    const fa = (this.settings?.uiLanguage || "fa") === "fa";
    const editor = explicitEditor || resolveActiveMarkdownEditor(this.app);
    if (!editor) {
      avakNotice(fa ? "یادداشت فعالی برای ویرایش باز نیست." : "No active note open.", { type: "warning" });
      return 0;
    }

    const signLabel = deltaSec > 0 ? `+${deltaSec}` : `${deltaSec}`;
    const selection = editor.getSelection?.() || "";
    if (selection) {
      const { text, updated } = shiftAvakTimestamps(selection, deltaSec);
      if (!updated) {
        avakNotice(fa ? "برچسب زمانی‌ای در بخش انتخاب‌شده پیدا نشد." : "No Avak timestamps found in selection.");
        return 0;
      }
      editor.replaceSelection(text);
      avakNotice(
        fa
          ? `${updated} زمان در بخش انتخاب‌شده ${signLabel} ثانیه جابجا شد.`
          : `Shifted ${updated} timestamp(s) in selection by ${signLabel}s.`,
        { type: "success", duration: 2500 }
      );
      return updated;
    }

    const fullVal = editor.getValue?.() || "";
    const { text, updated } = shiftAvakTimestamps(fullVal, deltaSec);
    if (!updated) {
      avakNotice(fa ? "برچسب زمانی‌ای در این یادداشت پیدا نشد." : "No Avak timestamps found in this note.");
      return 0;
    }

    const scrollGuard = preserveScrollPositions(this.app);
    const lastLine = Math.max(0, editor.lineCount() - 1);
    const lastCh = (editor.getLine(lastLine) || "").length;
    const savedCursor = clampEditorPos(editor, editor.getCursor());
    const cm = editor.cm;
    if (cm && cm.state && cm.state.doc && typeof cm.dispatch === "function") {
      try {
        const oldOffset = editorPosToOffset(cm, savedCursor);
        const safeAnchor = Math.max(0, Math.min(text.length, oldOffset));
        cm.dispatch({
          changes: { from: 0, to: cm.state.doc.length, insert: text },
          selection: { anchor: safeAnchor },
          scrollIntoView: false,
        });
      } catch {
        editor.replaceRange(text, { line: 0, ch: 0 }, { line: lastLine, ch: lastCh });
      }
    } else {
      editor.replaceRange(text, { line: 0, ch: 0 }, { line: lastLine, ch: lastCh });
      try { editor.setCursor(clampEditorPos(editor, savedCursor)); } catch { /* ignored */ }
    }
    scrollGuard.restore();
    const activeNotePath = this.app?.workspace?.getActiveFile?.()?.path || "";
    if (activeNotePath && this.timingStore) {
      this.timingStore.shiftForNote(activeNotePath, deltaSec).then(() => {
        this.playbackHighlighter?.invalidateNote?.(activeNotePath);
      }).catch(() => {});
    }
    avakNotice(
      fa
        ? `${updated} زمان در یادداشت ${signLabel} ثانیه جابجا شد.`
        : `Shifted ${updated} timestamp(s) in note by ${signLabel}s.`,
      { type: "success", duration: 2500 }
    );
    return updated;
  }

  /** @param {File | null} file
   * @returns {string} */
  registerSessionMedia(file) {
    if (!file) return "";
    const sid = `m-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    try {
      const url = URL.createObjectURL(file);
      const isVideo = Boolean(file.type?.startsWith("video/") || /\.(mp4|mov|m4v|webm|mkv)$/i.test(file.name || ""));
      this.sessionMediaMap.set(sid, { url, name: file.name || "audio", isVideo });
      if (this.sessionMediaMap.size > 50) {
        const oldestKey = Array.from(this.sessionMediaMap.keys())[0];
        if (oldestKey !== undefined) {
          const oldest = this.sessionMediaMap.get(oldestKey);
          if (oldest?.url) {
            try { URL.revokeObjectURL(oldest.url); } catch { /* ignored */ }
          }
          this.sessionMediaMap.delete(oldestKey);
        }
      }
      return sid;
    } catch {
      return "";
    }
  }

  /** @param {string} filePath
   * @param {number} [seconds]
   * @param {string} [title] */
  openAudioPlayerAt(filePath, seconds = 0, title = "") {
    this.miniPlayer?.openAndPlay({ file: filePath, time: seconds, title });
  }

  /** @param {ObsidianEditor | null} [explicitEditor]
   * @returns {number} */
  stripTimestampsInActiveNote(explicitEditor = null) {
    const fa = (this.settings?.uiLanguage || "fa") === "fa";
    const editor = explicitEditor || resolveActiveMarkdownEditor(this.app);
    if (!editor) {
      avakNotice(fa ? "یادداشت فعالی برای ویرایش باز نیست." : "No active note open.", { type: "warning" });
      return 0;
    }

    const selection = editor.getSelection?.() || "";
    if (selection) {
      const { text, removed } = stripAvakTimestamps(selection);
      if (!removed) {
        avakNotice(fa ? "برچسب زمانی‌ای در بخش انتخاب‌شده پیدا نشد." : "No Avak timestamps found in selection.");
        return 0;
      }
      editor.replaceSelection(text);
      avakNotice(
        fa ? `${removed} برچسب زمانی از بخش انتخاب‌شده حذف شد.` : `Removed ${removed} timestamp(s) from selection.`,
        { type: "success" }
      );
      return removed;
    }

    const fullVal = editor.getValue?.() || "";
    const { text, removed } = stripAvakTimestamps(fullVal);
    if (!removed) {
      avakNotice(fa ? "برچسب زمانی‌ای در این یادداشت پیدا نشد." : "No Avak timestamps found in this note.");
      return 0;
    }

    const scrollGuard = preserveScrollPositions(this.app);
    const lastLine = Math.max(0, editor.lineCount() - 1);
    const lastCh = (editor.getLine(lastLine) || "").length;
    const savedCursor = clampEditorPos(editor, editor.getCursor());
    const cm = editor.cm;
    if (cm && cm.state && cm.state.doc && typeof cm.dispatch === "function") {
      try {
        const oldOffset = editorPosToOffset(cm, savedCursor);
        const safeAnchor = Math.max(0, Math.min(text.length, oldOffset));
        cm.dispatch({
          changes: { from: 0, to: cm.state.doc.length, insert: text },
          selection: { anchor: safeAnchor },
          scrollIntoView: false,
        });
      } catch {
        editor.replaceRange(text, { line: 0, ch: 0 }, { line: lastLine, ch: lastCh });
      }
    } else {
      editor.replaceRange(text, { line: 0, ch: 0 }, { line: lastLine, ch: lastCh });
      try { editor.setCursor(clampEditorPos(editor, savedCursor)); } catch { /* ignored */ }
    }
    scrollGuard.restore();
    avakNotice(
      fa ? `${removed} برچسب زمانی از یادداشت حذف شد.` : `Removed ${removed} timestamp(s) from note.`,
      { type: "success" }
    );
    return removed;
  }

  /** @param {AvakWhatsNewOptions} [options] */
  openWhatsNewModal(options = {}) {
    new AvakWhatsNewModal(this.app, this, options).open();
  }

  syncRecognitionConfig() {
    if (this.recognition) {
      this.recognition.settings = this.settings;
      this.recognition.uiLanguage = this.settings.uiLanguage;
      this.recognition.autoUnloadOnIdleMobile = this.settings.autoUnloadOnIdleMobile;
      this.recognition.idleDisposeMinutes = this.settings.idleUnloadMinutes ?? 2;
      this.recognition.autoSaveTranscripts = this.settings.autoSaveTranscripts !== false;
      this.recognition.transcriptSaveFolder = this.settings.transcriptSaveFolder || "Avak";
      if (!this.recognition.isRecording) {
        this.recognition.recordAudioEnabled = Boolean(this.settings.recordMeetingAudio);
      }
    }
    if (this.inlineRecorder) {
      this.inlineRecorder.recordAudio = Boolean(this.settings.recordMeetingAudio);
      this.inlineRecorder.language = this.settings.language;
      this.inlineRecorder.uiLanguage = this.settings.uiLanguage;
      this.inlineRecorder.fa = this.settings.uiLanguage === "fa";
      this.inlineRecorder.t = getUiText(this.settings.uiLanguage);
      this.inlineRecorder.directMode = this.settings.directInsertMode !== false;
      this.inlineRecorder.workEverywhere = this.settings.workEverywhere !== false;
      this.inlineRecorder.micPosition = this.settings.micButtonPosition || "cursor";
      if (this.inlineRecorder.options) {
        this.inlineRecorder.options.recordAudio = Boolean(this.settings.recordMeetingAudio);
        this.inlineRecorder.options.audioFolder = this.settings.audioSaveFolder || "Avak/Audio";
      }
    }
  }

  /** @returns {AvakPublicApi} */
  buildApi() {
    return buildAvakApi(this);
  }

  getActiveTaskKind() {
    if (this.recognition?.isRecording || this.inlineRecorder?.isListening) return "live";
    if (this.recognition?.transcribeAbort || this.fileProgressBarEl) return "file";
    return null;
  }

  /** @param {string} [fromVault] */
  async handleRemoteStopRequest(fromVault = "") {
    const active = this.getActiveTaskKind();
    if (!active) {
      this.coordinator?.markIdle();
      return;
    }
    const fa = this.settings.uiLanguage === "fa";
    if (active === "live") {
      if (this.inlineRecorder?.isListening) {
        await this.inlineRecorder.confirmRecording().catch(() => {});
      } else if (this.recognition?.isRecording) {
        await this.recognition.stop().catch(() => {});
      }
    } else if (active === "file") {
      this.recognition.cancelFileTranscription();
    }
    this.coordinator?.markIdle();
    avakNotice(
      fromVault
        ? (fa ? `ضبط/تبدیل به درخواست والت «${fromVault}» متوقف شد.` : `Stopped at the request of vault "${fromVault}".`)
        : (fa ? "ضبط/تبدیل از والت دیگری متوقف شد." : "Stopped from another vault."),
      { type: "warning", duration: 5000 }
    );
  }

  /** @param {string} [nextKind]
   * @returns {Promise<boolean>} */
  async confirmStopActiveTask(nextKind = "live") {
    const localActive = this.getActiveTaskKind();
    const remoteLock = !localActive ? this.coordinator?.readRemoteLock() : null;
    if (!localActive && !remoteLock) return true;

    const fa = this.settings.uiLanguage === "fa";
    const activeKind = localActive || remoteLock.kind || "live";
    const activeLabel = activeKind === "live"
      ? (fa ? "ضبط صوتی زنده" : "live dictation")
      : (fa ? "تبدیل فایل صوتی" : "audio file transcription");
    const nextLabel = nextKind === "live"
      ? (fa ? "ضبط جدید" : "a new recording")
      : (fa ? "تبدیل فایل جدید" : "a new file transcription");

    const isRemote = Boolean(remoteLock);
    const remoteVaultName = remoteLock?.vaultName || (fa ? "والت دیگر" : "another vault");

    const confirmed = await /** @type {Promise<boolean>} */ (new Promise((resolve) => {
      new AvakConfirmModal(
        this.app,
        {
          fa,
          icon: isRemote ? "layers" : "alert-triangle",
          title: isRemote
            ? (fa ? "ضبط در والت دیگری فعال است" : "Active session in another vault")
            : (fa ? "فرآیند قبلی هنوز فعال است" : "Another session is active"),
          badge: isRemote
            ? (fa ? `والت فعال: ${remoteVaultName}` : `Vault: ${remoteVaultName}`)
            : (fa ? `فعال: ${activeLabel}` : `Active: ${activeLabel}`),
          message: isRemote
            ? (fa
                ? `در حال حاضر در والت «${remoteVaultName}» یک «${activeLabel}» در حال اجراست. آیا می‌خواهید آن را متوقف کنید و «${nextLabel}» را در این والت شروع کنید؟`
                : `A ${activeLabel} is currently running in vault "${remoteVaultName}". Do you want to stop it and start ${nextLabel} here?`)
            : (fa
                ? `در حال حاضر یک «${activeLabel}» فعال است. آیا می‌خواهید آن را متوقف کنید و «${nextLabel}» را شروع کنید؟`
                : `A ${activeLabel} is currently running. Do you want to stop it and start ${nextLabel}?`),
          confirmText: isRemote
            ? (fa ? "توقف در والت دیگر و شروع اینجا" : "Stop other vault & start here")
            : (fa ? "توقف قبلی و شروع جدید" : "Stop current & start new"),
          cancelText: fa ? "ادامه قبلی" : "Keep current",
        },
        resolve
      ).open();
    }));

    if (!confirmed) return false;

    if (isRemote) {
      await this.coordinator.requestRemoteStop(remoteLock);
      return true;
    }

    if (localActive === "live") {
      if (this.inlineRecorder?.isListening) {
        await this.inlineRecorder.confirmRecording().catch(() => {});
      } else if (this.recognition?.isRecording) {
        await this.recognition.stop().catch(() => {});
      }
    } else if (localActive === "file") {
      this.recognition.cancelFileTranscription();
      await new Promise((r) => window.setTimeout(r, 180));
    }
    return true;
  }

  /** @param {AvakEditorTarget | null} a
   * @param {AvakEditorTarget | null} b
   * @returns {boolean} */
  isDifferentTarget(a, b) {
    if (!a || !b) return false;
    if (a.type !== b.type) return true;
    if (a.type === "dom") return a.domEl !== b.domEl;
    if (a.type === "editor") {
      if (a.filePath && b.filePath && a.filePath !== b.filePath) return true;
      return a.editor !== b.editor;
    }
    return false;
  }

  /** @param {AvakEditorTarget} target */
  openFloatingMicForTarget(target) {
    this.syncRecognitionConfig();
    if (this.inlineRecorder) return;
    const directMode = this.settings.directInsertMode !== false;
    this.inlineRecorder = new InlineRecorderUI(
      this.app,
      this.recognition,
      target,
      this.settings.language,
      this.settings.uiLanguage,
      {
        recordAudio: this.settings.recordMeetingAudio,
        audioFolder: this.settings.audioSaveFolder,
        directMode,
        workEverywhere: this.settings.workEverywhere !== false,
        micPosition: this.settings.micButtonPosition || "cursor",
        isElementApiManaged: (el) => this.isElementInApiManagedContext(el),
        isApiBusy: () => this.apiSessionCount > 0,
        onBeforeStart: () => this.confirmStopActiveTask("live"),
        onRecordingStateChange: (listening) => this.updateMobileToolbarRecordingVisual(listening),
        onDismiss: () => {
          this.inlineRecorder = null;
          this.updateMobileToolbarRecordingVisual(false);
        },
      }
    );
    if (this.inlineRecorder.open() === false) {
      this.inlineRecorder = null;
    }
  }

  /** @param {{ directMode?: boolean; language?: string; recordAudio?: boolean; sourceStream?: MediaStream | null; micPosition?: string; autoStart?: boolean }} [options] */
  async toggleOrOpenRecorder(options = {}) {
    this.syncRecognitionConfig();
    const workEverywhere = this.settings.workEverywhere !== false;
    const target = captureEditorTarget(this.app, {
      workEverywhere,
      fallbackDomEl: this.lastFocusedDomEl,
    });

    // اگر ضبط زنده در جای دیگری فعال است، از کاربر بپرس که آیا قبلی را متوقف کند یا نه
    if (this.inlineRecorder?.isListening) {
      if (this.isDifferentTarget(this.inlineRecorder.target, target)) {
        const ok = await this.confirmStopActiveTask("live");
        if (!ok) return;
      } else {
        await this.inlineRecorder.confirmRecording();
        return;
      }
    } else if (this.getActiveTaskKind() || this.coordinator?.readRemoteLock()) {
      const ok = await this.confirmStopActiveTask("live");
      if (!ok) return;
    }

    this.inlineRecorder?.close();
    const directMode = options.directMode ?? (this.settings.directInsertMode !== false);
    this.inlineRecorder = new InlineRecorderUI(
      this.app,
      this.recognition,
      target,
      options.language || this.settings.language,
      this.settings.uiLanguage,
      {
        recordAudio: options.recordAudio ?? this.settings.recordMeetingAudio,
        sourceStream: options.sourceStream || null,
        audioFolder: this.settings.audioSaveFolder,
        directMode,
        workEverywhere,
        micPosition: options.micPosition || this.settings.micButtonPosition || "cursor",
        isElementApiManaged: (el) => this.isElementInApiManagedContext(el),
        isApiBusy: () => this.apiSessionCount > 0,
        onBeforeStart: () => this.confirmStopActiveTask("live"),
        onRecordingStateChange: (listening) => this.updateMobileToolbarRecordingVisual(listening),
        onDismiss: () => {
          this.inlineRecorder = null;
          this.updateMobileToolbarRecordingVisual(false);
        },
      }
    );
    if (this.inlineRecorder.open() === false) {
      this.inlineRecorder = null;
      return;
    }
    if ((options.autoStart ?? directMode) && (target.editor || target.domEl)) {
      await this.inlineRecorder.startRecording();
    }
  }

  /** @param {ObsidianTFolder | null | undefined} folder
   * @param {boolean} [recursive]
   * @returns {ObsidianTFile[]} */
  collectMediaFilesFromFolder(folder, recursive = true) {
    if (!folder || !Array.isArray(folder.children)) return [];
    /** @type {ObsidianTFile[]} */
    const out = [];
    /** @param {ObsidianTAbstractFile | null | undefined} node */
    const visit = (node) => {
      if (!node) return;
      if ("children" in node && Array.isArray(/** @type {ObsidianTFolder} */ (node).children)) {
        if (!recursive && node !== folder) return;
        const sorted = /** @type {ObsidianTFolder} */ (node).children.slice().sort((a, b) => String(a.name || "").localeCompare(String(b.name || "")));
        for (const child of sorted) visit(child);
      } else if (isVaultMediaFile(node)) {
        out.push(/** @type {ObsidianTFile} */ (node));
      }
    };
    visit(folder);
    return out;
  }

  /** @param {ObsidianTFolder} folder
   * @param {boolean} [recursive]
   * @param {Record<string, unknown>} [options] */
  async openVaultFolderInTranscriber(folder, recursive = true, options = {}) {
    const uiText = getUiText(this.settings.uiLanguage);
    const mediaFiles = this.collectMediaFilesFromFolder(folder, recursive);
    if (!mediaFiles.length) {
      avakNotice(uiText.noMediaInFolder, { type: "warning" });
      return;
    }
    /** @type {File[]} */
    const loaded = [];
    for (const tfile of mediaFiles) {
      try {
        const f = await readVaultMediaFile(this.app, tfile);
        if (f) loaded.push(f);
      } catch { /* ignored */ }
    }
    if (!loaded.length) {
      avakNotice(uiText.vaultMediaReadError, { type: "error" });
      return;
    }
    await this.openFileTranscriber({ ...options, preselectedFiles: loaded });
  }

  /** @param {ObsidianTFile | null} tfile
   * @param {Record<string, unknown>} [options] */
  async openVaultFileInTranscriber(tfile, options = {}) {
    if (!tfile) return;
    const uiText = getUiText(this.settings.uiLanguage);
    try {
      const mediaFile = await readVaultMediaFile(this.app, tfile);
      if (!mediaFile) {
        avakNotice(uiText.vaultMediaReadError, { type: "error" });
        return;
      }
      await this.openFileTranscriber({ ...options, preselectedFile: mediaFile });
    } catch {
      avakNotice(uiText.vaultMediaReadError, { type: "error" });
    }
  }

  /** @param {{ language?: string; preselectedFile?: File | null; preselectedFiles?: File[] | null; autoOpenPicker?: boolean }} [options] */
  async openFileTranscriber(options = {}) {
    this.syncRecognitionConfig();
    if (this.getActiveTaskKind() || this.coordinator?.readRemoteLock()) {
      const ok = await this.confirmStopActiveTask("file");
      if (!ok) return;
    }

    // File transcription is a separate workflow: never leave the floating live mic
    // visible over the file-conversion modal or its progress UI.
    if (this.inlineRecorder && !this.inlineRecorder.isListening && !this.inlineRecorder.isBusy) {
      this.inlineRecorder.close();
      this.inlineRecorder = null;
      this.updateMobileToolbarRecordingVisual(false);
    }

    const target = captureEditorTarget(this.app, {
      workEverywhere: false,
      fallbackDomEl: null,
    });
    if (target && (target.type === "editor" || target.type === "file")) {
      target.appendToEnd = true;
    }
    new AudioFileTranscriptionModal(
      this.app,
      this.recognition,
      target,
      options.language || this.settings.language,
      this.settings.uiLanguage,
      {
        plugin: this,
        audioFolder: this.settings.audioSaveFolder,
        autoInsertToNote: this.settings.fileDirectInsertMode !== false,
        preselectedFile: options.preselectedFile || null,
        preselectedFiles: options.preselectedFiles || null,
        autoOpenPicker: Boolean(options.autoOpenPicker),
        onStartBackground: (file, lang, range, capturedTarget, extraOpts) => {
          this.startBackgroundFileTranscription(file, lang, range, capturedTarget, extraOpts);
        },
        onStartBatchBackground: (files, lang, capturedTarget, extraOpts) => {
          this.startBackgroundBatchTranscription(files, lang, capturedTarget, extraOpts);
        },
      }
    ).open();
  }

  removeFileProgressBar() {
    if (this.fileProgressKbWatcher) {
      this.fileProgressKbWatcher.dispose();
      this.fileProgressKbWatcher = null;
    }
    if (this.fileProgressBarEl) {
      this.fileProgressBarEl.remove();
      this.fileProgressBarEl = null;
    }
    syncAvakFloatingStack();
  }

  /** @param {File} file
   * @param {string} language
   * @param {AvakFileRange | null} range
   * @param {AvakEditorTarget | null} target
   * @param {{ includeTimestamps?: boolean; addAudioToFrontmatter?: boolean; copyFileToVault?: boolean; preloadedBuffer?: ArrayBuffer | null }} [extraOpts] */
  async startBackgroundFileTranscription(file, language, range, target, extraOpts = {}) {
    this.removeFileProgressBar();
    const fa = this.settings.uiLanguage === "fa";
    const pinnedNoteName = target?.fileName || "";

    const bar = document.createElement("div");
    bar.className = "vt-file-quickbar";
    bar.setAttribute("dir", fa ? "rtl" : "ltr");

    const info = document.createElement("div");
    info.className = "vt-file-quickbar-info";

    const topLine = document.createElement("div");
    topLine.className = "vt-file-quickbar-top";

    const statusEl = document.createElement("div");
    statusEl.className = "vt-file-quickbar-status";
    statusEl.textContent = fa ? "آماده‌سازی فایل…" : "Preparing media file…";
    topLine.appendChild(statusEl);

    if (pinnedNoteName) {
      const targetPill = document.createElement("span");
      targetPill.className = "vt-file-quickbar-target";
      targetPill.textContent = `→ ${pinnedNoteName}`;
      targetPill.title = fa ? `متن هم‌زمان در یادداشت «${pinnedNoteName}» درج می‌شود` : `Inserting live into "${pinnedNoteName}"`;
      topLine.appendChild(targetPill);
    }

    const track = document.createElement("div");
    track.className = "vt-file-quickbar-track";
    const fill = document.createElement("div");
    fill.className = "vt-file-quickbar-fill is-indeterminate";
    track.appendChild(fill);

    info.append(topLine, track);

    const actionsWrap = document.createElement("div");
    actionsWrap.className = "vt-file-quickbar-actions";

    const pauseBtn = document.createElement("button");
    pauseBtn.type = "button";
    pauseBtn.className = "vt-file-quickbar-pause";
    pauseBtn.title = fa ? "توقف موقت (Pause)" : "Pause transcription";
    pauseBtn.setAttribute("aria-label", pauseBtn.title);
    setIcon(pauseBtn, "pause");
    pauseBtn.addEventListener("click", () => {
      const paused = this.recognition.toggleFilePause();
      pauseBtn.classList.toggle("is-paused", paused);
      pauseBtn.empty();
      setIcon(pauseBtn, paused ? "play" : "pause");
      pauseBtn.title = paused
        ? (fa ? "ادامه تبدیل" : "Resume transcription")
        : (fa ? "توقف موقت (Pause)" : "Pause transcription");
      pauseBtn.setAttribute("aria-label", pauseBtn.title);
      bar.classList.toggle("is-paused", paused);
      if (paused) {
        statusEl.textContent = fa ? "متوقف موقت (Pause)" : "Paused";
      }
    });

    const stopBtn = document.createElement("button");
    stopBtn.type = "button";
    stopBtn.className = "vt-file-quickbar-stop";
    stopBtn.title = fa ? "توقف تبدیل" : "Stop transcription";
    stopBtn.setAttribute("aria-label", stopBtn.title);
    setIcon(stopBtn, "square");
    stopBtn.addEventListener("click", () => {
      stopBtn.disabled = true;
      pauseBtn.disabled = true;
      statusEl.textContent = fa ? "در حال توقف…" : "Stopping…";
      this.recognition.cancelFileTranscription();
    });

    actionsWrap.append(pauseBtn, stopBtn);
    bar.append(info, actionsWrap);
    document.body.appendChild(bar);
    this.fileProgressBarEl = bar;
    if (isMobilePlatform()) {
      this.fileProgressKbWatcher = attachMobileKeyboardWatcher(this.app, (bounds) => {
        if (!this.fileProgressBarEl) return;
        syncAvakFloatingStack(bounds);
      });
    } else {
      syncAvakFloatingStack();
    }

    let completedSavedPath = null;
    let finalTranscript = "";
    /** @type {AvakCrashInfo | null} */
    let lastCrashInfo = null;
    let liveInsertedAny = false;
    let lastInsertedTargetName = pinnedNoteName;
    let insertQueue = Promise.resolve();

    if (target) target.appendToEnd = true;
    let queuedAnyInsert = false;

    /** @param {string} chunkText */
    const enqueueLiveInsert = (chunkText) => {
      const clean = stripFeedTrailingPeriods(chunkText);
      if (!clean) return;
      const isNewBlock = !queuedAnyInsert;
      queuedAnyInsert = true;
      insertQueue = insertQueue
        .then(async () => {
          const res = await insertIntoPinnedTarget(this.app, target, clean, {
            appendToEnd: true,
            newBlock: isNewBlock,
          });
          if (res.inserted) {
            liveInsertedAny = true;
            if (res.targetName) lastInsertedTargetName = res.targetName;
          }
        })
        .catch(() => {});
    };

    try {
      finalTranscript = await this.recognition.transcribeFile(file, language, range, {
        includeTimestamps: extraOpts?.includeTimestamps,
        addAudioToFrontmatter: extraOpts?.addAudioToFrontmatter,
        copyFileToVault: extraOpts?.copyFileToVault,
        preloadedBuffer: extraOpts?.preloadedBuffer || null,
        targetNotePath: target?.filePath || this.app?.workspace?.getActiveFile?.()?.path || "",
        targetRef: target,
        onStatus: (status) => {
          if (statusEl && !this.recognition.isFilePaused) statusEl.textContent = status;
        },
        onDownloadProgress: (progress) => {
          if (!progress) return;
          fill.classList.remove("is-indeterminate");
          fill.setCssStyles({ width: `${progress.percent}%` });
          const label = fa ? "دریافت مدل" : "Downloading";
          statusEl.textContent = `${label} (${progress.percent}%)`;
        },
        onFileProgress: (progress) => {
          fill.classList.remove("is-indeterminate");
          fill.setCssStyles({ width: `${progress.percent}%` });
          if (this.recognition.isFilePaused) return;
          const curClock = formatSecondsClock(progress.currentPositionSec ?? progress.processedSeconds);
          const endClock = formatSecondsClock(progress.rangeEndSec ?? progress.totalSeconds);
          const segPrefix = progress.totalSegments > 1
            ? (fa ? `بخش ${progress.segmentIndex}/${progress.totalSegments} · ` : `Part ${progress.segmentIndex}/${progress.totalSegments} · `)
            : "";
          statusEl.textContent = fa
            ? `${segPrefix}${curClock} از ${endClock} (${progress.percent}٪)`
            : `${segPrefix}${curClock} / ${endClock} (${progress.percent}%)`;
        },
        onCommitChunk: (chunkText) => {
          enqueueLiveInsert(chunkText);
        },
        onTranscriptUpdate: () => {},
        onError: (msg, crashInfo) => {
          lastCrashInfo = crashInfo || null;
          if (!crashInfo?.isCancelled) {
            avakNotice(msg, 7000);
          }
        },
        onComplete: (text, savedNotePath) => {
          finalTranscript = text || "";
          completedSavedPath = savedNotePath || null;
        },
      });

      await insertQueue;
      const cleanText = String(finalTranscript || "").trim();
      if (!cleanText && !liveInsertedAny) {
        avakNotice(fa ? "متنی در فایل صوتی تشخیص داده نشد." : "No speech detected in audio file.");
      } else {
        const notes = [];
        if (liveInsertedAny) {
          notes.push(
            lastInsertedTargetName
              ? (fa ? `تبدیل کامل شد و در «${lastInsertedTargetName}» درج گردید` : `Finished & inserted into "${lastInsertedTargetName}"`)
              : (fa ? "تبدیل فایل کامل شد" : "File transcription complete")
          );
        } else {
          const res = await insertIntoPinnedTarget(this.app, target, cleanText, { appendToEnd: true, newBlock: true });
          if (res.inserted) {
            notes.push(
              res.targetName
                ? (fa ? `متن در «${res.targetName}» درج شد` : `Inserted into "${res.targetName}"`)
                : (fa ? "متن فایل به یادداشت منتقل شد" : "Transcript inserted into note")
            );
          } else {
            try {
              await navigator.clipboard.writeText(cleanText);
              notes.push(fa ? "یادداشتی برای درج انتخاب نبود؛ متن کپی شد" : "No target note; copied to clipboard");
            } catch {
              notes.push(fa ? "یادداشتی برای درج متن پیدا نشد" : "No target note found");
            }
          }
        }
        if (completedSavedPath) {
          notes.push(fa ? `بکاپ: ${completedSavedPath}` : `Backup: ${completedSavedPath}`);
        }
        avakNotice(notes.join(" · "), 6000);
      }
    } catch {
      await insertQueue;
      const partialText = String(lastCrashInfo?.transcript || "").trim();
      const posClock = formatSecondsClock(/** @type {AvakCrashInfo | null} */ (lastCrashInfo)?.lastPositionSec || 0);
      if (liveInsertedAny) {
        const notes = [
          lastInsertedTargetName
            ? (fa ? `تبدیل در ${posClock} متوقف شد (متن تا اینجا در «${lastInsertedTargetName}» درج شده است)` : `Stopped at ${posClock} (transcribed text inserted into "${lastInsertedTargetName}")`)
            : (fa ? `تبدیل در ${posClock} متوقف شد` : `Stopped at ${posClock}`),
        ];
        if (lastCrashInfo?.savedNotePath) {
          notes.push(fa ? `بکاپ: ${lastCrashInfo.savedNotePath}` : `Backup: ${lastCrashInfo.savedNotePath}`);
        }
        avakNotice(notes.join(" · "), 7000);
      } else if (partialText) {
        const res = await insertIntoPinnedTarget(this.app, target, partialText, { appendToEnd: true, newBlock: true });
        const notes = [];
        if (res.inserted) {
          notes.push(
            res.targetName
              ? (fa ? `متن تا ${posClock} در «${res.targetName}» درج شد` : `Partial up to ${posClock} inserted into "${res.targetName}"`)
              : (fa ? `متن تا ${posClock} به یادداشت منتقل شد` : `Partial transcript up to ${posClock} inserted`)
          );
        }
        if (lastCrashInfo?.savedNotePath) {
          notes.push(fa ? `ذخیره در ${lastCrashInfo.savedNotePath}` : `Saved to ${lastCrashInfo.savedNotePath}`);
        }
        if (notes.length) avakNotice(notes.join(" · "), 7000);
      } else if (lastCrashInfo?.isCancelled) {
        avakNotice(fa ? `تبدیل در ${posClock} متوقف شد.` : `Transcription stopped at ${posClock}.`);
      }
    } finally {
      this.removeFileProgressBar();
    }
  }

  /** @param {Iterable<File>} files
   * @param {string} language
   * @param {AvakEditorTarget | null} target
   * @param {{ batchOutputMode?: string; includeTimestamps?: boolean; addAudioToFrontmatter?: boolean; copyFileToVault?: boolean; preloadedBuffers?: Array<ArrayBuffer | null> }} [extraOpts] */
  async startBackgroundBatchTranscription(files, language, target, extraOpts = {}) {
    const fileList = Array.from(files || []).filter(Boolean);
    if (!fileList.length) return;
    if (fileList.length === 1) {
      return this.startBackgroundFileTranscription(fileList[0], language, null, target, {
        ...extraOpts,
        preloadedBuffer: extraOpts?.preloadedBuffers?.[0] || null,
      });
    }

    this.removeFileProgressBar();
    const fa = this.settings.uiLanguage === "fa";
    const total = fileList.length;
    const outputMode = extraOpts?.batchOutputMode || this.settings?.batchOutputMode || "note-and-save";
    const insertIntoActiveNote = outputMode !== "separate-only";
    const pinnedNoteName = insertIntoActiveNote ? (target?.fileName || "") : "";

    const bar = document.createElement("div");
    bar.className = "vt-file-quickbar";
    bar.setAttribute("dir", fa ? "rtl" : "ltr");

    const info = document.createElement("div");
    info.className = "vt-file-quickbar-info";

    const topLine = document.createElement("div");
    topLine.className = "vt-file-quickbar-top";

    const statusEl = document.createElement("div");
    statusEl.className = "vt-file-quickbar-status";
    statusEl.textContent = fa
      ? `آماده‌سازی تبدیل دسته‌ای (${total} فایل)…`
      : `Preparing batch transcription (${total} files)…`;
    topLine.appendChild(statusEl);

    if (pinnedNoteName) {
      const targetPill = document.createElement("span");
      targetPill.className = "vt-file-quickbar-target";
      targetPill.textContent = `→ ${pinnedNoteName}`;
      targetPill.title = fa
        ? `متن فایل‌ها هم‌زمان در یادداشت «${pinnedNoteName}» درج می‌شود`
        : `Inserting batch output into "${pinnedNoteName}"`;
      topLine.appendChild(targetPill);
    } else if (!insertIntoActiveNote) {
      const targetPill = document.createElement("span");
      targetPill.className = "vt-file-quickbar-target";
      targetPill.textContent = fa ? `→ ${this.settings?.transcriptSaveFolder || "Avak"}/` : `→ ${this.settings?.transcriptSaveFolder || "Avak"}/`;
      topLine.appendChild(targetPill);
    }

    const track = document.createElement("div");
    track.className = "vt-file-quickbar-track";
    const fill = document.createElement("div");
    fill.className = "vt-file-quickbar-fill is-indeterminate";
    track.appendChild(fill);

    info.append(topLine, track);

    const actionsWrap = document.createElement("div");
    actionsWrap.className = "vt-file-quickbar-actions";

    let batchCancelled = false;

    const pauseBtn = document.createElement("button");
    pauseBtn.type = "button";
    pauseBtn.className = "vt-file-quickbar-pause";
    pauseBtn.title = fa ? "توقف موقت (Pause)" : "Pause batch transcription";
    pauseBtn.setAttribute("aria-label", pauseBtn.title);
    setIcon(pauseBtn, "pause");
    pauseBtn.addEventListener("click", () => {
      const paused = this.recognition.toggleFilePause();
      pauseBtn.classList.toggle("is-paused", paused);
      pauseBtn.empty();
      setIcon(pauseBtn, paused ? "play" : "pause");
      bar.classList.toggle("is-paused", paused);
      if (paused) statusEl.textContent = fa ? "متوقف موقت (Pause)" : "Paused";
    });

    const stopBtn = document.createElement("button");
    stopBtn.type = "button";
    stopBtn.className = "vt-file-quickbar-stop";
    stopBtn.title = fa ? "توقف صف تبدیل" : "Stop batch transcription";
    stopBtn.setAttribute("aria-label", stopBtn.title);
    setIcon(stopBtn, "square");
    stopBtn.addEventListener("click", () => {
      batchCancelled = true;
      stopBtn.disabled = true;
      pauseBtn.disabled = true;
      statusEl.textContent = fa ? "در حال توقف صف…" : "Stopping batch…";
      this.recognition.cancelFileTranscription();
    });

    actionsWrap.append(pauseBtn, stopBtn);
    bar.append(info, actionsWrap);
    document.body.appendChild(bar);
    this.fileProgressBarEl = bar;

    if (isMobilePlatform()) {
      this.fileProgressKbWatcher = attachMobileKeyboardWatcher(this.app, (bounds) => {
        if (!this.fileProgressBarEl) return;
        syncAvakFloatingStack(bounds);
      });
    } else {
      syncAvakFloatingStack();
    }

    let succeeded = 0;
    let failed = 0;
    let savedNotesCount = 0;
    let insertQueue = Promise.resolve();

    if (target) target.appendToEnd = true;

    /** @param {string} chunkText
     * @param {boolean} [isNewBlock] */
    const enqueueInsert = (chunkText, isNewBlock = false) => {
      if (!insertIntoActiveNote || !chunkText) return;
      insertQueue = insertQueue
        .then(async () => {
          await insertIntoPinnedTarget(this.app, target, chunkText, {
            appendToEnd: true,
            newBlock: isNewBlock,
          });
        })
        .catch(() => {});
    };

    const prevAutoSave = this.recognition.autoSaveTranscripts;
    if (!insertIntoActiveNote) {
      // در حالت ذخیره یادداشت جداگانه، ذخیره خودکار در پوشه Avak را تضمین کن
      this.recognition.autoSaveTranscripts = true;
    }

    try {
      for (let idx = 0; idx < total; idx++) {
        if (batchCancelled) break;
        const file = fileList[idx];
        const baseName = String(file.name || `audio-${idx + 1}`).replace(/\.[^.]+$/, "");
        const targetNotePath = insertIntoActiveNote
          ? (target?.filePath || this.app?.workspace?.getActiveFile?.()?.path || "")
          : "";
        const batchSid = insertIntoActiveNote ? this.registerSessionMedia(file) : "";
        if (insertIntoActiveNote && targetNotePath) {
          const preInfo = resolveAudioPathInfo(this.app, file);
          this.bindSectionAudioToNote(targetNotePath, baseName, {
            vaultPath: preInfo.vaultPath,
            localPath: preInfo.localPath,
            sessionId: batchSid,
            title: file.name || baseName,
          });
        }
        const preloaded = Array.isArray(extraOpts?.preloadedBuffers) ? extraOpts.preloadedBuffers[idx] : null;
        let headingQueued = false;
        let fileLiveInserted = false;
        let fileFinalText = "";
        let fileSavedPath = null;
        let fileWordTimings = null;

        statusEl.textContent = fa
          ? `[${idx + 1}/${total}] آماده‌سازی ${file.name}…`
          : `[${idx + 1}/${total}] Preparing ${file.name}…`;

        const ensureFileHeading = () => {
          if (!insertIntoActiveNote || headingQueued) return;
          headingQueued = true;
          enqueueInsert(`### ${baseName}\n\n`, true);
        };

        try {
          fileFinalText = await this.recognition.transcribeFile(file, language, null, {
            includeTimestamps: extraOpts?.includeTimestamps,
            addAudioToFrontmatter: extraOpts?.addAudioToFrontmatter,
            copyFileToVault: extraOpts?.copyFileToVault,
            preloadedBuffer: preloaded,
            targetNotePath: insertIntoActiveNote && idx === 0
              ? (target?.filePath || this.app?.workspace?.getActiveFile?.()?.path || "")
              : "",
            targetRef: insertIntoActiveNote && idx === 0 ? target : null,
            onStatus: (status) => {
              if (statusEl && !this.recognition.isFilePaused) {
                statusEl.textContent = `[${idx + 1}/${total}] ${status}`;
              }
            },
            onDownloadProgress: (progress) => {
              if (!progress) return;
              fill.classList.remove("is-indeterminate");
              fill.setCssStyles({ width: `${progress.percent}%` });
              statusEl.textContent = `${fa ? "دریافت مدل" : "Downloading"} (${progress.percent}%)`;
            },
            onFileProgress: (progress) => {
              fill.classList.remove("is-indeterminate");
              const overallPct = Math.min(100, Math.round(((idx + (progress.percent || 0) / 100) / total) * 100));
              fill.setCssStyles({ width: `${overallPct}%` });
              if (this.recognition.isFilePaused) return;
              statusEl.textContent = fa
                ? `[${idx + 1}/${total}] ${file.name} · ${progress.percent}٪ (کل ${overallPct}٪)`
                : `[${idx + 1}/${total}] ${file.name} · ${progress.percent}% (overall ${overallPct}%)`;
            },
            onCommitChunk: (chunkText) => {
              const clean = stripFeedTrailingPeriods(chunkText);
              if (!clean || !insertIntoActiveNote) return;
              ensureFileHeading();
              fileLiveInserted = true;
              enqueueInsert(clean);
            },
            onTranscriptUpdate: () => {},
            onError: (msg, crashInfo) => {
              if (crashInfo?.isCancelled) batchCancelled = true;
            },
            onComplete: (text, savedPath, wordTimings) => {
              fileFinalText = text || "";
              fileSavedPath = savedPath || null;
              fileWordTimings = Array.isArray(wordTimings) ? wordTimings : null;
            },
          });

          if (insertIntoActiveNote && !fileLiveInserted && String(fileFinalText || "").trim()) {
            ensureFileHeading();
            enqueueInsert(String(fileFinalText).trim());
          }
          if (insertIntoActiveNote && targetNotePath) {
            const postInfo = resolveAudioPathInfo(this.app, file);
            this.bindSectionAudioToNote(targetNotePath, baseName, {
              vaultPath: postInfo.vaultPath,
              localPath: postInfo.localPath,
              sessionId: batchSid,
              title: file.name || baseName,
            });
            if (fileWordTimings?.length && this.saveWordTimingsForNote) {
              await this.saveWordTimingsForNote(targetNotePath, fileWordTimings, {
                sectionKey: baseName,
                merge: false,
              });
            }
          }
          if (fileSavedPath) savedNotesCount++;
          succeeded++;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg === "cancelled" || batchCancelled) {
            batchCancelled = true;
            break;
          }
          failed++;
          avakNotice(
            fa
              ? `خطا در فایل «${file.name}» (ادامه با فایل بعدی): ${msg}`
              : `Failed "${file.name}" (continuing): ${msg}`,
            { type: "warning", duration: 5000 }
          );
        }
      }

      await insertQueue;
      /** @type {string[]} */
      const summaryParts = [];
      if (batchCancelled) {
        summaryParts.push(
          fa
            ? `تبدیل دسته‌ای متوقف شد (${succeeded} از ${total} فایل تکمیل گردید)`
            : `Batch transcription stopped (${succeeded} of ${total} files completed)`
        );
      } else {
        summaryParts.push(
          fa
            ? `تبدیل دسته‌ای کامل شد: ${succeeded} از ${total} فایل`
            : `Batch transcription complete: ${succeeded} of ${total} files`
        );
      }
      if (failed > 0) {
        summaryParts.push(fa ? `${failed} فایل با خطا` : `${failed} failed`);
      }
      if (savedNotesCount > 0) {
        summaryParts.push(fa ? `${savedNotesCount} یادداشت ذخیره شد` : `${savedNotesCount} notes saved`);
      }
      avakNotice(summaryParts.join(" · "), { type: failed > 0 ? "warning" : "success", duration: 6500 });
    } finally {
      this.recognition.autoSaveTranscripts = prevAutoSave;
      this.removeFileProgressBar();
    }
  }

  async loadSettings() {
    const rawSaved = /** @type {unknown} */ (await this.loadData());
    const saved = rawSaved && typeof rawSaved === "object"
      ? /** @type {Partial<AvakSettings>} */ (rawSaved)
      : {};
    this.settings = { ...DEFAULT_SETTINGS, ...saved };
    if (!Array.isArray(this.settings.apiProfiles) || !this.settings.apiProfiles.length) {
      this.settings.apiProfiles = DEFAULT_API_PROFILES.map((p) => ({ ...p }));
    }
    if (typeof saved.directInsertMode !== "boolean" && typeof saved.confirmBeforeInsert === "boolean") {
      this.settings.directInsertMode = !saved.confirmBeforeInsert;
    }
    let needsSave = false;
    // One-time migration: keep the floating mic hidden until the user explicitly
    // starts dictation from the ribbon. The setting can still be re-enabled manually.
    if (!saved.migratedAutoShowMicDefault) {
      this.settings.autoShowMicOnFocus = false;
      this.settings.migratedAutoShowMicDefault = true;
      needsSave = true;
    }
    if (!saved.migratedAvakFolder) {
      if (!saved.transcriptSaveFolder || saved.transcriptSaveFolder === "Voice Transcripts") {
        this.settings.transcriptSaveFolder = "Avak";
        needsSave = true;
      }
      if (!saved.audioSaveFolder || saved.audioSaveFolder === "Voice Recordings") {
        this.settings.audioSaveFolder = "Avak/Audio";
        needsSave = true;
      }
      this.settings.migratedAvakFolder = true;
      needsSave = true;
    }
    if (needsSave) {
      await this.saveData(this.settings);
    }
  }

  async saveSettings() {
    this.syncRecognitionConfig();
    applyAvakHighlightColorToDom(this.settings?.playbackHighlightColor || "accent");
    await this.saveData(this.settings);
  }

  async onunload() {
    if (this.avakPlayProtocolHandlerRegistered) {
      this.unregisterAvakPlayProtocolHandler();
      this.avakPlayProtocolHandlerRegistered = false;
    }
    if (this.mobileToolbarTimer !== null) {
      window.clearTimeout(this.mobileToolbarTimer);
      this.mobileToolbarTimer = null;
    }
    if (this.mobileToolbarObserver) {
      try { this.mobileToolbarObserver.disconnect(); } catch { /* ignored */ }
      this.mobileToolbarObserver = null;
    }
    if (this.mobileOverlayGuardTimer !== null) {
      window.clearTimeout(this.mobileOverlayGuardTimer);
      this.mobileOverlayGuardTimer = null;
    }
    if (this.mobileOverlayGuardObserver) {
      try { this.mobileOverlayGuardObserver.disconnect(); } catch { /* ignored */ }
      this.mobileOverlayGuardObserver = null;
    }
    try {
      document.body?.classList?.remove("avak-mobile-overlays-hidden");
      if (document.body?.dataset?.avakHlColor) delete document.body.dataset.avakHlColor;
    } catch { /* ignored */ }
    this.removeMobileToolbarButtons();
    this.historyFileMap?.clear();
    this.manualNoteMediaMap?.clear();
    this.coordinator?.dispose();
    this.inlineRecorder?.close();
    this.embeddedAudioManager?.dispose?.();
    this.playbackHighlighter?.clear?.();
    this.miniPlayer?.close();
    if (this.sessionMediaMap) {
      for (const entry of this.sessionMediaMap.values()) {
        if (entry?.url) {
          try { URL.revokeObjectURL(entry.url); } catch { /* ignored */ }
        }
      }
      this.sessionMediaMap.clear();
    }
    this.lastAudioSession = null;
    if (this.noteMediaMap) this.noteMediaMap.clear();
    if (this.noteSectionMediaMap) this.noteSectionMediaMap.clear();
    this.removeFileProgressBar();
    if (this.recognition) {
      this.recognition.cancelFileTranscription();
      if (this.recognition.isRecording) {
        await this.recognition.stop().catch(() => {});
      }
    }
    if (this.engine) await this.engine.dispose();
    if (window.AvakAPI === this.api) delete window.AvakAPI;
    if (window.AvakPlugins) delete window.AvakPlugins["avak"];
    if (window.VoiceTypePlugins) delete window.VoiceTypePlugins["voice-type"];
  }
}
