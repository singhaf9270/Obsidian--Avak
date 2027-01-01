import { FuzzySuggestModal, Menu, Modal, setIcon } from "obsidian";
import { MEDIA_EXTENSIONS_RE } from "../../constants/app.js";
import { getUiText } from "../../constants/i18n.js";
import { LANGUAGE_LABELS, LANGUAGE_OPTIONS, TINYASR_ASSETS } from "../../constants/languages.js";
import { hasAvakTimestamps, shiftAvakTimestamps, stripAvakTimestamps } from "../../core/timestamps.js";
import { createTargetFromNoteFile, insertAtCapturedTarget, insertIntoPinnedTarget } from "../../editor/target-manager.js";
import { getActiveApiProfile } from "../../engine/api-client.js";
import { createMediaFileItem } from "../components/media-file-item.js";
import { safeNormalizePath } from "../../utils/folder-filter.js";
import {
  copyMediaFileToVault,
  getMediaFileAcceptAttr,
  guessMediaMimeType,
  makeVisuallyHiddenFileInput,
  readFileAsArrayBuffer,
  resolveAudioPathInfo,
  writeAudioPathToNoteFrontmatter,
} from "../../utils/media.js";
import { avakNotice } from "../../utils/notice.js";
import { clearFileCheckpoint, loadFileCheckpoint, loadLastBenchmark } from "../../utils/perf.js";
import { attachMobileKeyboardWatcher, isMobilePlatform } from "../../utils/platform.js";
import { formatEstimateDuration, formatSecondsClock, parseTimeTokenToSeconds } from "../../utils/time.js";

/** @extends {FuzzySuggestModal<ObsidianTFile>} */
class NoteTargetSuggestModal extends FuzzySuggestModal {
  /** @param {ObsidianApp} app
   * @param {string} uiLanguage
   * @param {(file: ObsidianTFile) => void} onSelect */
  constructor(app, uiLanguage, onSelect) {
    super(app);
    this.uiLanguage = uiLanguage;
    this.onSelect = onSelect;
    const fa = uiLanguage === "fa";
    this.setPlaceholder(
      fa ? "نام یادداشت مقصد را جستجو کنید…" : "Search target note…"
    );
  }

  getItems() {
    return (this.app?.vault?.getMarkdownFiles?.() || [])
      .slice()
      .sort((a, b) => (b.stat?.mtime || 0) - (a.stat?.mtime || 0));
  }

  /** @param {ObsidianTFile} file */
  getItemText(file) {
    return file.path;
  }

  /** @param {ObsidianFuzzyMatch<ObsidianTFile>} match
   * @param {HTMLElement} el */
  renderSuggestion(match, el) {
    const file = match.item;
    el.createDiv({ text: file.basename, cls: "vt-note-suggest-title" });
    if (file.parent?.path && file.parent.path !== "/") {
      el.createDiv({ text: file.parent.path, cls: "vt-note-suggest-path" });
    }
  }

  /** @param {ObsidianTFile} file */
  onChooseItem(file) {
    this.onSelect?.(file);
  }
}

export class AudioFileTranscriptionModal extends Modal {
  /** @param {ObsidianApp} app
   * @param {AvakRecognitionManagerLike} recognition
   * @param {AvakEditorTarget | null} target
   * @param {string} language
   * @param {string} [uiLanguage]
   * @param {{ plugin?: AvakPluginLike; audioFolder?: string; autoInsertToNote?: boolean; preselectedFile?: File | null; preselectedFiles?: File[] | null; autoOpenPicker?: boolean; onStartBackground?: (file: File, lang: string, range: AvakFileRange | null, target: AvakEditorTarget | null, extraOpts: Record<string, unknown>) => void; onStartBatchBackground?: (files: File[], lang: string, target: AvakEditorTarget | null, extraOpts: Record<string, unknown>) => void }} [options] */
  constructor(app, recognition, target, language, uiLanguage = "fa", options = {}) {
    super(app);
    this.recognition = recognition;
    this.target = target;
    this.language = language;
    this.uiLanguage = uiLanguage;
    this.options = options;
    /** @type {File | null} */
    this.file = null;
    this.isBusy = false;
    /** @type {AvakFileRange | null} */
    this.selectedRange = null;
    this.fileDuration = 0;
    this.rangeStart = 0;
    this.rangeEnd = 0;
    /** @type {HTMLAudioElement | null} */
    this.previewAudio = null;
    /** @type {string | null} */
    this.previewUrl = null;
    this.isPreviewPlaying = false;
    /** @type {AvakQueueDragState | null} */
    this.dragState = null;
    /** @type {AvakFileCheckpoint | null} */
    this.activeCheckpoint = null;
    /** @type {number | null} */
    this.crashPositionSec = null;
    this.plugin = options.plugin || recognition?.plugin || null;
    /** @type {AvakFileRange | null} */
    this.pendingRestoredRange = null;
    this.includeTimestamps = (recognition?.settings?.timestampMode || "auto") !== "off";
    this.addAudioToFrontmatter = this.plugin?.settings?.addAudioPathToFrontmatter !== false;
    this.copyFileToVault = Boolean(this.plugin?.settings?.copyAudioToVaultByDefault);
    this.historyDrawerOpen = false;
    this.vaultPickerOpen = false;
    /** @type {AvakMobileKeyboardWatcher | null} */
    this.mobileKbWatcher = null;
    /** @type {AvakBatchQueueItem[]} */
    this.fileQueue = [];
    this.batchOutputMode = this.plugin?.settings?.batchOutputMode || "note-and-save";
    this.batchCancelled = false;
    this.appendModeOnPick = false;
    this.hasOnlyRestoredFile = false;
    this.vaultSearchQuery = "";
    this.vaultFilter = "all";
    /** @type {Set<string>} */
    this._pendingVaultPaths = new Set();
    /** @type {Set<string>} */
    this._pendingVaultFolders = new Set();
    /** @type {HTMLDivElement | null} */
    this._vaultItemsWrap = null;
    /** @type {HTMLSpanElement | null} */
    this._vaultCountBadge = null;
    /** @type {HTMLSpanElement | null} */
    this._vaultSelectedBadge = null;
    /** @type {HTMLButtonElement | null} */
    this._vaultFilterFolderBtn = null;
    /** @type {HTMLButtonElement | null} */
    this._vaultFilterFileBtn = null;
    /** @type {ObsidianTFile[]} */
    this._vaultAllMedia = [];
    this.activeTab = "main";
    this.queueSortBy = "manual";
    this.queueSortDir = "asc";
    /** @type {Map<string, number>} */
    this._durationCache = new Map();
    this._probeActiveCount = 0;
    this._modalClosed = false;
    this._lastProbeRenderAt = 0;
    /** @type {HTMLButtonElement | null} */
    this._mainTabBtn = null;
    /** @type {HTMLButtonElement | null} */
    this._queueTabBtn = null;
    /** @type {HTMLSpanElement | null} */
    this._queueTabBadge = null;
    /** @type {HTMLDivElement | null} */
    this._mainTabEl = null;
    /** @type {HTMLDivElement | null} */
    this._queueTabEl = null;
    /** @type {HTMLSpanElement | null} */
    this._singleEstimateEl = null;
  }

  onOpen() {
    const fa = this.uiLanguage === "fa";
    const { contentEl, modalEl } = this;
    if (modalEl) {
      modalEl.addClass("vt-file-shell");
      modalEl.setAttribute("dir", fa ? "rtl" : "ltr");
    }
    contentEl.empty();
    contentEl.addClass("vt-modal", "vt-file-modal");
    contentEl.setAttribute("dir", fa ? "rtl" : "ltr");

    const header = contentEl.createDiv({ cls: "vt-header vt-file-header vt-shrink-0" });
    const headerTop = header.createDiv({ cls: "vt-file-header-top" });
    const identity = headerTop.createDiv({ cls: "vt-identity" });
    identity.createEl("div", { text: fa ? "تبدیل فایل صوتی / ویدیویی" : "Transcribe audio / video", cls: "vt-title" });

    const headerCloseBtn = headerTop.createEl("button", {
      type: "button",
      cls: "vt-file-close-btn",
      attr: {
        title: fa ? "بستن" : "Close",
        "aria-label": fa ? "بستن" : "Close",
      },
    });
    setIcon(headerCloseBtn, "x");
    headerCloseBtn.addEventListener("click", () => {
      if (this.isBusy) this.recognition.cancelFileTranscription();
      this.close();
    });

    const badges = header.createDiv({ cls: "vt-badges vt-file-badges" });
    const langWrap = badges.createDiv({ cls: "vt-file-lang-wrap" });
    const langIcon = langWrap.createSpan({ cls: "vt-file-lang-icon" });
    setIcon(langIcon, "languages");
    this.langSelect = langWrap.createEl("select", {
      cls: "vt-file-lang-select",
      attr: {
        title: fa ? "زبان تبدیل این فایل" : "Transcription language for this file",
        "aria-label": fa ? "زبان تبدیل فایل" : "File transcription language",
      },
    });
    LANGUAGE_OPTIONS.forEach((code) => {
      const opt = this.langSelect.createEl("option", {
        value: code,
        text: LANGUAGE_LABELS[code]?.[fa ? 0 : 1] || code,
      });
      if (code === this.language) opt.selected = true;
    });
    this.langSelect.addEventListener("change", () => {
      this.language = this.langSelect.value || this.language;
    });

    badges.createSpan({
      text: this.options.autoInsertToNote
        ? (fa ? "درج مستقیم" : "Auto-insert")
        : (fa ? "با تأیید" : "Manual"),
      cls: "vt-badge",
    });
    const isApi = (this.recognition?.settings?.engineMode || "offline") === "api";
    const apiProf = isApi ? getActiveApiProfile(this.recognition?.settings) : null;
    badges.createSpan({
      text: isApi ? (`API: ${apiProf?.name || "Custom"}`) : (fa ? "آفلاین" : "Offline"),
      cls: isApi ? "vt-badge vt-badge-api" : "vt-badge vt-badge-offline",
    });

    const tabsBar = contentEl.createDiv({ cls: "vt-file-tabs vt-shrink-0", attr: { role: "tablist" } });

    this._mainTabBtn = tabsBar.createEl("button", {
      type: "button",
      cls: "vt-file-tab is-active",
      attr: { role: "tab", "aria-selected": "true" },
    });
    const mainTabIcon = this._mainTabBtn.createSpan({ cls: "vt-file-tab-icon" });
    setIcon(mainTabIcon, "file-audio");
    this._mainTabBtn.createSpan({ text: fa ? "فایل و تنظیمات" : "Files & Settings" });
    this._mainTabBtn.addEventListener("click", () => this.switchModalTab("main"));

    this._queueTabBtn = tabsBar.createEl("button", {
      type: "button",
      cls: "vt-file-tab",
      attr: { role: "tab", "aria-selected": "false" },
    });
    const queueTabIcon = this._queueTabBtn.createSpan({ cls: "vt-file-tab-icon" });
    setIcon(queueTabIcon, "list-ordered");
    this._queueTabBtn.createSpan({ text: fa ? "صف تبدیل" : "Queue" });
    this._queueTabBadge = this._queueTabBtn.createSpan({ text: "0", cls: "vt-file-tab-badge" });
    this._queueTabBtn.addEventListener("click", () => this.switchModalTab("queue"));

    const bodyContainer = contentEl.createDiv({ cls: "vt-file-body" });
    this._mainTabEl = bodyContainer.createDiv({ cls: "vt-file-tab-pane" });
    this._queueTabEl = bodyContainer.createDiv({ cls: "vt-file-tab-pane" });
    this._queueTabEl.hide();

    const bodyScroll = this._mainTabEl;

    const picker = bodyScroll.createDiv({ cls: "vt-file-picker vt-file-picker-compact" });
    this.fileInput = picker.createEl("input", {
      type: "file",
      attr: { accept: getMediaFileAcceptAttr(), multiple: "" },
    });
    this.fileInput.multiple = true;
    this.fileInput.addClass("vt-hidden-file-input");
    makeVisuallyHiddenFileInput(this.fileInput);

    const uiText = getUiText(this.uiLanguage);
    const pickerActions = picker.createDiv({ cls: "vt-picker-actions" });

    this.folderInput = picker.createEl("input", {
      type: "file",
      attr: { accept: getMediaFileAcceptAttr(), webkitdirectory: "", directory: "" },
    });
    this.folderInput.webkitdirectory = true;
    this.folderInput.multiple = true;
    this.folderInput.addClass("vt-hidden-file-input");
    makeVisuallyHiddenFileInput(this.folderInput);
    this.folderInput.addEventListener("change", () => {
      const picked = Array.from(this.folderInput.files || []);
      this.folderInput.value = "";
      const valid = picked.filter(
        (f) => f.type.startsWith("audio/") || f.type.startsWith("video/") || MEDIA_EXTENSIONS_RE.test(f.name || "")
      );
      if (!valid.length) {
        avakNotice(uiText.noMediaInFolder, { type: "warning" });
        return;
      }
      valid.sort((a, b) => String(a.webkitRelativePath || a.name || "").localeCompare(String(b.webkitRelativePath || b.name || "")));
      const replace = this.hasOnlyRestoredFile || !this.appendModeOnPick;
      this.appendModeOnPick = false;
      this.addFilesToQueue(valid, { replace });
      avakNotice(
        fa ? `${valid.length} فایل صوتی/ویدیویی از پوشه به صف اضافه شد.` : `Added ${valid.length} media file(s) from folder to queue.`,
        { type: "success", duration: 2500 }
      );
    });

    this.chooseBtn = pickerActions.createEl("button", {
      type: "button",
      text: fa ? "افزودن فایل / پوشه ▾" : "Add files / folder ▾",
      cls: "mod-cta vt-picker-browse",
      attr: { title: fa ? "انتخاب یک یا چند فایل یا کل یک پوشه از سیستم" : "Pick one or more files or a whole folder from device" },
    });
    this.chooseBtn.addEventListener("click", (e) => {
      const menu = new Menu();
      menu.addItem((item) => {
        item
          .setTitle(fa ? "انتخاب فایل‌ها (تکی یا چندتایی)" : "Choose file(s)")
          .setIcon("file-audio")
          .onClick(() => {
            this.appendModeOnPick = !this.hasOnlyRestoredFile;
            this.fileInput.click();
          });
      });
      menu.addItem((item) => {
        item
          .setTitle(fa ? "انتخاب کل یک پوشه" : "Choose a folder")
          .setIcon("folder-open")
          .onClick(() => {
            this.appendModeOnPick = !this.hasOnlyRestoredFile;
            this.folderInput.click();
          });
      });
      if (e && typeof e.clientX === "number" && (e.clientX > 0 || e.clientY > 0)) {
        menu.showAtMouseEvent(e);
      } else {
        const r = this.chooseBtn.getBoundingClientRect();
        menu.showAtPosition({ x: Math.round(r.left), y: Math.round(r.bottom + 4) });
      }
    });

    this.vaultPickBtn = pickerActions.createEl("button", {
      type: "button",
      text: fa ? "از والت" : "From Vault",
      cls: "vt-mini-btn",
      attr: { title: fa ? "انتخاب فایل صوتی/ویدیویی موجود در والت" : "Pick media file from Vault" },
    });
    this.vaultPickBtn.addEventListener("click", () => this.toggleVaultPicker());

    const histCount = Array.isArray(this.plugin?.settings?.fileHistory) ? this.plugin.settings.fileHistory.length : 0;
    this.historyBtn = pickerActions.createEl("button", {
      type: "button",
      text: fa ? `تاریخچه (${histCount})` : `History (${histCount})`,
      cls: "vt-mini-btn",
      attr: { title: fa ? "تاریخچه فایل‌های قبلی" : "Recent files history" },
    });
    this.historyBtn.addEventListener("click", () => this.toggleHistoryDrawer());

    this.fileNameEl = picker.createDiv({
      cls: "vt-file-name",
      text: fa ? "فایلی انتخاب نشده (یا اینجا رها کنید)" : "No file selected (or drop here)",
    });
    this.fileNameEl.addEventListener("click", () => {
      if (this.fileQueue.length > 0) this.switchModalTab("queue");
    });

    this.historyDrawerEl = bodyScroll.createDiv({ cls: "vt-history-drawer" });
    this.historyDrawerEl.hide();

    this.vaultPickerEl = bodyScroll.createDiv({ cls: "vt-history-drawer" });
    this.vaultPickerEl.hide();

    /** @param {boolean} on */
    const setDragover = (on) => picker.classList.toggle("is-dragover", on);
    picker.addEventListener("dragover", (e) => { e.preventDefault(); setDragover(true); });
    picker.addEventListener("dragleave", () => setDragover(false));
    picker.addEventListener("drop", (e) => {
      e.preventDefault();
      setDragover(false);
      const dropped = Array.from(e.dataTransfer?.files || []);
      if (!dropped.length) return;
      const valid = dropped.filter(
        (f) => f.type.startsWith("audio/") || f.type.startsWith("video/") || MEDIA_EXTENSIONS_RE.test(f.name || "")
      );
      if (!valid.length) {
        avakNotice(fa ? "فقط فایل صوتی یا ویدیویی قابل قبول است." : "Only audio or video files are accepted.", { type: "warning" });
        return;
      }
      if (valid.length < dropped.length) {
        avakNotice(
          fa
            ? `${dropped.length - valid.length} فایل غیرصوتی/غیر‌ویدیویی نادیده گرفته شد.`
            : `Skipped ${dropped.length - valid.length} unsupported file(s).`,
          { type: "warning" }
        );
      }
      const shouldReplace = this.fileQueue.length === 0 || this.hasOnlyRestoredFile;
      this.addFilesToQueue(valid, { replace: shouldReplace });
    });

    this.fileInput.addEventListener("change", () => {
      const picked = Array.from(this.fileInput.files || []);
      this.fileInput.value = "";
      const replace = this.hasOnlyRestoredFile || !this.appendModeOnPick;
      this.appendModeOnPick = false;
      if (picked.length) {
        this.addFilesToQueue(picked, { replace });
      }
    });

    // --- بنر گزارش کرش / بازیابی نقطه توقف ---
    this.checkpointBannerEl = bodyScroll.createDiv({ cls: "vt-crash-banner" });
    this.checkpointBannerEl.hide();

    // --- پنل صف تبدیل چندفایلی در تب جداگانه (Batch Queue Tab) ---
    this.batchPanelEl = this._queueTabEl.createDiv({ cls: "vt-batch-panel" });
    this.renderBatchQueuePanel();

    // --- پنل انتخاب بازه با نوار لغزان تعاملی ---
    this.rangeEl = bodyScroll.createDiv({ cls: "vt-range-panel" });
    this.rangeEl.hide();

    const rangeHeader = this.rangeEl.createDiv({ cls: "vt-range-header" });
    rangeHeader.createSpan({
      text: fa ? "بازه زمانی تبدیل" : "Time range",
      cls: "vt-section-label",
    });

    const rangeHeaderMeta = rangeHeader.createDiv({ cls: "vt-range-header-meta" });
    this._singleEstimateEl = rangeHeaderMeta.createSpan({ cls: "vt-range-est-chip" });
    this._singleEstimateEl.hide();
    this.rangeDurationBadge = rangeHeaderMeta.createSpan({ cls: "vt-range-badge" });
    this.rangeClearBtn = rangeHeaderMeta.createEl("button", {
      type: "button",
      text: fa ? "کل فایل" : "Full file",
      cls: "vt-mini-btn vt-range-clear",
    });
    this.rangeClearBtn.addEventListener("click", () => this.clearRange());

    // نوار لغزان دوطرفه با پشتیبانی از کشیدن دستگیره‌ها، کشیدن کل بازه و کلیک روی نوار
    this.sliderSection = this.rangeEl.createDiv({ cls: "vt-range-slider-section", attr: { dir: "ltr" } });
    this.sliderTrackWrap = this.sliderSection.createDiv({ cls: "vt-range-slider-wrap" });
    this.sliderTrack = this.sliderTrackWrap.createDiv({ cls: "vt-range-track" });
    this.sliderFill = this.sliderTrack.createDiv({
      cls: "vt-range-fill",
      attr: { title: fa ? "برای جابجایی کل بازه بکشید" : "Drag to shift range" },
    });
    this.sliderCrashMarker = this.sliderTrack.createDiv({
      cls: "vt-range-crash-marker",
      attr: { title: fa ? "نقطه آخرین توقف / کرش" : "Last crash/stop position" },
    });
    this.sliderCrashMarker.hide();
    this.sliderPlayhead = this.sliderTrack.createDiv({ cls: "vt-range-playhead" });
    this.sliderPlayhead.hide();

    this.startHandle = this.sliderTrackWrap.createDiv({
      cls: "vt-range-handle vt-range-handle-start",
      attr: { role: "slider", tabindex: "0", "aria-label": fa ? "شروع بازه" : "Range start" },
    });
    this.startTooltip = this.startHandle.createSpan({ cls: "vt-range-tooltip", text: "00:00" });

    this.endHandle = this.sliderTrackWrap.createDiv({
      cls: "vt-range-handle vt-range-handle-end",
      attr: { role: "slider", tabindex: "0", "aria-label": fa ? "پایان بازه" : "Range end" },
    });
    this.endTooltip = this.endHandle.createSpan({ cls: "vt-range-tooltip", text: "00:00" });

    const sliderScale = this.sliderSection.createDiv({ cls: "vt-range-scale" });
    this.scaleStartEl = sliderScale.createSpan({ text: "00:00" });
    this.scaleMidEl = sliderScale.createSpan({ cls: "vt-range-scale-mid" });
    this.scaleEndEl = sliderScale.createSpan({ text: "00:00" });

    this.bindSliderEvents();

    // ردیف پخش پیش‌نمایش و کادرهای شروع / پایان
    const rangeRow = this.rangeEl.createDiv({ cls: "vt-range-row" });

    this.previewPlayBtn = rangeRow.createEl("button", {
      type: "button",
      cls: "vt-range-play-btn",
      attr: { title: fa ? "پخش بازه انتخابی" : "Preview selected range" },
    });
    setIcon(this.previewPlayBtn, "play");
    this.previewPlayBtn.addEventListener("click", () => this.togglePreviewPlayback());

    const startGroup = rangeRow.createDiv({ cls: "vt-range-field" });
    startGroup.createSpan({ text: fa ? "از" : "From", cls: "vt-range-sep" });
    this.rangeStartInput = startGroup.createEl("input", {
      type: "text",
      cls: "vt-range-input",
      attr: { dir: "ltr", placeholder: "00:00" },
    });

    const endGroup = rangeRow.createDiv({ cls: "vt-range-field" });
    endGroup.createSpan({ text: fa ? "تا" : "To", cls: "vt-range-sep" });
    this.rangeEndInput = endGroup.createEl("input", {
      type: "text",
      cls: "vt-range-input",
      attr: { dir: "ltr", placeholder: "05:00" },
    });

    const onInputCommit = () => this.syncRangeFromInputs(false);
    /** @param {KeyboardEvent} e */
    const onInputKeydown = (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        this.syncRangeFromInputs(true);
      }
    };
    this.rangeStartInput.addEventListener("change", onInputCommit);
    this.rangeEndInput.addEventListener("change", onInputCommit);
    this.rangeStartInput.addEventListener("keydown", onInputKeydown);
    this.rangeEndInput.addEventListener("keydown", onInputKeydown);

    this.rangeInfoEl = this.rangeEl.createDiv({ cls: "vt-range-info" });

    // --- انتخاب یادداشت مقصد (باز یا بسته) ---
    const targetRow = bodyScroll.createDiv({ cls: "vt-target-note-row" });
    const targetInfo = targetRow.createDiv({ cls: "vt-target-note-info" });
    const targetIcon = targetInfo.createSpan({ cls: "vt-target-note-icon" });
    setIcon(targetIcon, "file-text");
    targetInfo.createSpan({
      text: fa ? "یادداشت مقصد:" : "Target note:",
      cls: "vt-target-note-label",
    });
    this.targetNoteNameEl = targetInfo.createSpan({ cls: "vt-target-note-name" });

    this.chooseTargetBtn = targetRow.createEl("button", {
      type: "button",
      text: fa ? "انتخاب یادداشت" : "Choose note",
      cls: "vt-mini-btn",
    });
    this.chooseTargetBtn.addEventListener("click", () => {
      if (this.isBusy) return;
      new NoteTargetSuggestModal(this.app, this.uiLanguage, (tfile) => {
        this.target = createTargetFromNoteFile(this.app, tfile);
        this.updateTargetNoteDisplay();
      }).open();
    });
    this.updateTargetNoteDisplay();

    const statusRow = bodyScroll.createDiv({ cls: "vt-status-row" });
    this.statusEl = statusRow.createDiv({ cls: "vt-status-pill", text: fa ? "آماده" : "Ready" });
    this.tsToggleBtn = statusRow.createEl("button", {
      type: "button",
      cls: "vt-ts-toggle-chip" + (this.includeTimestamps ? " is-active" : ""),
      text: this.includeTimestamps
        ? (fa ? "زمان‌دار (OneNote): روشن" : "Timestamps: ON")
        : (fa ? "زمان‌دار: خاموش" : "Timestamps: OFF"),
    });
    this.tsToggleBtn.addEventListener("click", () => {
      this.includeTimestamps = !this.includeTimestamps;
      this.tsToggleBtn.classList.toggle("is-active", this.includeTimestamps);
      this.tsToggleBtn.setText(
        this.includeTimestamps
          ? (fa ? "زمان‌دار (OneNote): روشن" : "Timestamps: ON")
          : (fa ? "زمان‌دار: خاموش" : "Timestamps: OFF")
      );
      if (this.file && this.plugin?.rememberAudioSession) {
        this.plugin.rememberAudioSession(this.file, this.selectedRange, this.includeTimestamps);
      }
    });
    this.savedNoteBadge = statusRow.createDiv({ cls: "vt-saved-badge" });
    this.savedNoteBadge.hide();

    const fmCheckRow = bodyScroll.createDiv({ cls: "vt-fm-audio-row" });
    const fmChecksWrap = fmCheckRow.createDiv({ cls: "vt-fm-checks-wrap" });

    const fmCheckLabel = fmChecksWrap.createEl("label", { cls: "vt-fm-audio-check" });
    this.fmAudioCheckbox = fmCheckLabel.createEl("input", { type: "checkbox" });
    this.fmAudioCheckbox.checked = this.addAudioToFrontmatter;
    fmCheckLabel.createSpan({
      text: fa ? "افزودن آدرس به فرانت‌متر" : "Add path to frontmatter",
    });

    const copyCheckLabel = fmChecksWrap.createEl("label", { cls: "vt-fm-audio-check" });
    this.copyVaultCheckbox = copyCheckLabel.createEl("input", { type: "checkbox" });
    this.copyVaultCheckbox.checked = this.copyFileToVault;
    this.copyVaultLabelSpan = copyCheckLabel.createSpan({
      text: fa ? "کپی کردن فایل در والت" : "Copy file to Vault",
    });

    this.fmAudioPathHint = fmCheckRow.createSpan({ cls: "vt-fm-audio-hint", attr: { dir: "ltr" } });

    this.fmAudioCheckbox.addEventListener("change", () => {
      this.addAudioToFrontmatter = Boolean(this.fmAudioCheckbox.checked);
      if (this.file && this.plugin?.rememberAudioSession) {
        this.plugin.rememberAudioSession(this.file, this.selectedRange, this.includeTimestamps, this.addAudioToFrontmatter, this.copyFileToVault);
      }
    });
    this.copyVaultCheckbox.addEventListener("change", () => {
      this.copyFileToVault = Boolean(this.copyVaultCheckbox.checked);
      if (this.file && this.plugin?.rememberAudioSession) {
        this.plugin.rememberAudioSession(this.file, this.selectedRange, this.includeTimestamps, this.addAudioToFrontmatter, this.copyFileToVault);
      }
      this.refreshFrontmatterHint();
    });



    const preview = bodyScroll.createDiv({ cls: "vt-live-preview" });
    this.previewSection = preview;
    const previewTop = preview.createDiv({ cls: "vt-preview-top" });
    previewTop.createSpan({ cls: "vt-section-label", text: fa ? "متن تبدیل‌شده" : "Transcript" });

    const inlineActions = previewTop.createDiv({ cls: "vt-inline-actions" });
    this.transferBtn = inlineActions.createEl("button", {
      type: "button",
      text: fa ? "انتقال به یادداشت" : "Insert to note",
      cls: "mod-cta vt-mini-btn",
    });
    this.transferBtn.disabled = true;
    this.transferBtn.addEventListener("click", () => this.transferTextToNote());

    this.stripTsBtn = inlineActions.createEl("button", {
      type: "button",
      text: fa ? "حذف زمان‌ها" : "Strip times",
      cls: "vt-mini-btn",
      attr: { title: fa ? "حذف همه برچسب‌های زمانی از متن" : "Remove all timestamps from transcript" },
    });
    this.stripTsBtn.disabled = true;
    this.stripTsBtn.addEventListener("click", () => this.stripTimestampsInPreview());

    this.copyBtn = inlineActions.createEl("button", {
      type: "button",
      text: fa ? "کپی" : "Copy",
      cls: "vt-mini-btn",
    });
    this.copyBtn.disabled = true;
    this.copyBtn.addEventListener("click", () => this.copyTranscript());

    this.previewTsRow = preview.createDiv({ cls: "vt-preview-ts-row" });
    this.previewTsRow.createSpan({
      text: fa ? "تنظیم زمان‌ها:" : "Shift times:",
      cls: "vt-preview-ts-label",
    });
    const previewShiftWrap = this.previewTsRow.createDiv({
      cls: "vt-mini-player-shift-group",
      attr: { dir: "ltr" },
    });
    /** @type {HTMLButtonElement[]} */
    this.previewShiftBtns = [];
    for (const [lbl, d] of [["-5s", -5], ["-1s", -1], ["+1s", 1], ["+5s", 5]]) {
      const b = previewShiftWrap.createEl("button", {
        type: "button",
        text: lbl,
        cls: "vt-mini-player-step",
      });
      b.disabled = true;
      b.addEventListener("click", () => this.shiftTimestampsInPreview(d));
      this.previewShiftBtns.push(b);
    }
    this.previewTsRow.hide();

    this.transcriptInput = preview.createEl("textarea", {
      cls: "vt-single-transcript-box",
      attr: {
        dir: "auto",
        placeholder: fa
          ? "متن تبدیل‌شده اینجا نمایش داده می‌شود و در پوشه یادداشت‌ها هم ذخیره می‌گردد…"
          : "Transcribed text appears here and is saved to your vault…",
      },
    });
    this.transcriptInput.addEventListener("input", () => this.syncPreviewActionButtons());

    const statusStrip = contentEl.createDiv({ cls: "vt-file-status-strip vt-shrink-0" });
    this.progressContainerEl = statusStrip.createDiv({ cls: "vt-progress-container" });
    this.progressLabelEl = this.progressContainerEl.createDiv();
    const bar = this.progressContainerEl.createDiv({ cls: "vt-progress-bar" });
    this.progressFillEl = bar.createDiv({ cls: "vt-progress-fill" });
    this.progressContainerEl.hide();

    this.errorEl = statusStrip.createDiv({ cls: "vt-error" });
    this.errorEl.hide();

    const footer = contentEl.createDiv({ cls: "vt-footer-actions vt-shrink-0" });
    this.closeBtn = footer.createEl("button", { type: "button", text: fa ? "بستن" : "Close" });
    this.closeBtn.addEventListener("click", () => {
      if (this.isBusy) this.recognition.cancelFileTranscription();
      this.close();
    });

    this.pauseBtn = footer.createEl("button", {
      type: "button",
      text: fa ? "توقف موقت" : "Pause",
    });
    this.pauseBtn.disabled = true;
    this.pauseBtn.addEventListener("click", () => this.togglePauseTranscription());

    this.stopBtn = footer.createEl("button", {
      type: "button",
      text: fa ? "توقف" : "Stop",
      cls: "mod-warning",
    });
    this.stopBtn.disabled = true;
    this.stopBtn.addEventListener("click", () => this.stopTranscriptionNow());

    this.transcribeBtn = footer.createEl("button", {
      type: "button",
      text: fa ? "تبدیل به متن" : "Transcribe",
      cls: "mod-cta",
    });
    this.transcribeBtn.disabled = true;
    this.transcribeBtn.addEventListener("click", () => this.transcribeSelectedFile());

    // در حالت درج مستقیم، کادر پیش‌نمایش و دکمه‌های توقف داخل مودال مخفی می‌شوند
    if (this.options.autoInsertToNote && typeof this.options.onStartBackground === "function") {
      this.previewSection.hide();
      this.pauseBtn.hide();
      this.stopBtn.hide();
    }

    // بررسی وجود تبدیل ناتمام یا کرش قبلی
    const existingCp = loadFileCheckpoint();
    if (existingCp) {
      this.activeCheckpoint = existingCp;
      this.renderCheckpointBanner(existingCp);
    }

    // اگر چند فایل یا یک فایل مستقیم پاس داده شده، همان‌ها را انتخاب کن
    if (Array.isArray(this.options?.preselectedFiles) && this.options.preselectedFiles.length) {
      this.addFilesToQueue(this.options.preselectedFiles, { replace: true });
      if (this.options.preselectedFiles.length > 1) this.switchModalTab("queue");
    } else if (this.options?.preselectedFile) {
      this.setSelectedFile(this.options.preselectedFile);
    } else if (this.options?.autoOpenPicker) {
      window.setTimeout(() => {
        if (this.fileInput && !this.isBusy) this.fileInput.click();
      }, 60);
    } else if (this.plugin?.lastAudioSession?.file) {
    const remembered = this.plugin.lastAudioSession;
      if (typeof remembered.includeTimestamps === "boolean") {
        this.includeTimestamps = remembered.includeTimestamps;
        this.tsToggleBtn.classList.toggle("is-active", this.includeTimestamps);
        this.tsToggleBtn.setText(
          this.includeTimestamps
            ? (fa ? "زمان‌دار (OneNote): روشن" : "Timestamps: ON")
            : (fa ? "زمان‌دار: خاموش" : "Timestamps: OFF")
        );
      }
      if (typeof remembered.addAudioToFrontmatter === "boolean" && this.fmAudioCheckbox) {
        this.addAudioToFrontmatter = remembered.addAudioToFrontmatter;
        this.fmAudioCheckbox.checked = this.addAudioToFrontmatter;
      }
      if (typeof remembered.copyFileToVault === "boolean" && this.copyVaultCheckbox) {
        this.copyFileToVault = remembered.copyFileToVault;
        this.copyVaultCheckbox.checked = this.copyFileToVault;
      }
      this.setSelectedFile(remembered.file, {
        restored: true,
        savedRange: remembered.selectedRange ? { ...remembered.selectedRange } : null,
      });
    }

    if (isMobilePlatform() && this.modalEl) {
      this.mobileKbWatcher = attachMobileKeyboardWatcher(this.app, (bounds) => {
        if (!this.modalEl) return;
        const availH = Math.max(220, bounds.safeBottom - bounds.visTop - 24);
        this.modalEl.setCssStyles({ maxHeight: `${availH}px` });
        if (this.contentEl) {
          this.contentEl.setCssStyles({ maxHeight: `${Math.max(200, availH - 12)}px` });
        }
        const container = /** @type {HTMLElement | null} */ (this.modalEl.closest?.(".modal-container") || null);
        if (container) {
          if (bounds.kbOpen) {
            container.setCssStyles({ alignItems: "flex-start" });
            container.setCssStyles({ paddingTop: `${bounds.visTop + 10}px` });
          } else {
            container.setCssStyles({ alignItems: "" });
            container.setCssStyles({ paddingTop: "" });
          }
        }
      });
    }
  }

  updateTargetNoteDisplay() {
    if (!this.targetNoteNameEl) return;
    const fa = this.uiLanguage === "fa";
    if (this.target?.filePath) {
      const leaves = this.app?.workspace?.getLeavesOfType?.("markdown") || [];
      const isOpen = leaves.some(
        (leaf) => /** @type {ObsidianMarkdownView} */ (leaf?.view)?.file?.path === this.target?.filePath
      );
      const stateTag = isOpen ? "" : (fa ? " (بسته)" : " (closed)");
      const displayName = this.target.fileName || this.target.filePath;
      this.targetNoteNameEl.setText(`${displayName}${stateTag}`);
      this.targetNoteNameEl.title = this.target.filePath;
      this.targetNoteNameEl.classList.remove("is-empty");
    } else {
      this.targetNoteNameEl.setText(
        fa ? "انتخاب نشده" : "None selected"
      );
      this.targetNoteNameEl.title = "";
      this.targetNoteNameEl.classList.add("is-empty");
    }
  }

  refreshFrontmatterHint() {
    const fa = this.uiLanguage === "fa";
    if (!this.file) {
      if (this.fmAudioPathHint) this.fmAudioPathHint.setText("");
      if (this.copyVaultCheckbox) this.copyVaultCheckbox.disabled = false;
      return;
    }
    const pathInfo = resolveAudioPathInfo(this.app, this.file);
    const alreadyInVault = Boolean(pathInfo.vaultPath && this.app?.vault?.getAbstractFileByPath?.(pathInfo.vaultPath));
    if (this.copyVaultCheckbox) {
      this.copyVaultCheckbox.disabled = alreadyInVault;
    }
    if (this.copyVaultLabelSpan) {
      this.copyVaultLabelSpan.setText(
        alreadyInVault
          ? (fa ? "کپی در والت (موجود در والت)" : "Copy to Vault (already in Vault)")
          : (fa ? "کپی کردن فایل در والت" : "Copy file to Vault")
      );
    }
    if (this.fmAudioPathHint) {
      const folder = safeNormalizePath(this.plugin?.settings?.audioSaveFolder || "Avak/Audio") || "Avak/Audio";
      const previewVal = (!alreadyInVault && this.copyFileToVault)
        ? `[[${folder}/${this.file.name}]]`
        : (pathInfo.frontmatterValue || "");
      this.fmAudioPathHint.setText(previewVal);
      this.fmAudioPathHint.title = previewVal;
    }
  }

  refreshHistoryButtonCount() {
    if (!this.historyBtn) return;
    const fa = this.uiLanguage === "fa";
    const count = Array.isArray(this.plugin?.settings?.fileHistory) ? this.plugin.settings.fileHistory.length : 0;
    this.historyBtn.setText(fa ? `تاریخچه (${count})` : `History (${count})`);
  }

  toggleHistoryDrawer() {
    this.historyDrawerOpen = !this.historyDrawerOpen;
    this.historyBtn?.classList.toggle("is-active", this.historyDrawerOpen);
    if (this.historyDrawerOpen) {
      this.vaultPickerOpen = false;
      this.vaultPickBtn?.classList.remove("is-active");
      this.vaultPickerEl?.hide();
      this.renderHistoryDrawer();
      this.historyDrawerEl?.show();
    } else {
      this.historyDrawerEl?.hide();
    }
  }

  renderHistoryDrawer() {
    if (!this.historyDrawerEl) return;
    const fa = this.uiLanguage === "fa";
    this.historyDrawerEl.empty();

    const list = Array.isArray(this.plugin?.settings?.fileHistory) ? this.plugin.settings.fileHistory : [];

    const head = this.historyDrawerEl.createDiv({ cls: "vt-history-head" });
    const headTitle = head.createDiv({ cls: "vt-history-head-title" });
    const hIcon = headTitle.createSpan({ cls: "vt-history-head-icon" });
    setIcon(hIcon, "history");
    headTitle.createSpan({
      text: fa ? "تاریخچه فایل‌های اخیر" : "Recent media history",
      cls: "vt-section-label",
    });
    if (list.length) {
      headTitle.createSpan({ text: String(list.length), cls: "vt-media-count-badge" });
    }

    if (list.length) {
      const clearBtn = head.createEl("button", {
        type: "button",
        text: fa ? "پاک کردن همه" : "Clear all",
        cls: "vt-mini-btn",
      });
      clearBtn.addEventListener("click", async () => {
        await this.plugin?.clearFileHistory?.();
        this.refreshHistoryButtonCount();
        this.renderHistoryDrawer();
      });
    }

    if (!list.length) {
      this.historyDrawerEl.createDiv({
        cls: "vt-history-empty",
        text: fa ? "هنوز فایلی در تاریخچه ثبت نشده است." : "No files in history yet.",
      });
      return;
    }

    const itemsWrap = this.historyDrawerEl.createDiv({ cls: "vt-media-list" });
    for (const entry of list) {
      const srcInfo = entry.vaultPath
        ? { label: fa ? "والت" : "Vault", tone: "vault" }
        : (entry.localPath && !isMobilePlatform()
            ? { label: fa ? "سیستم" : "Disk", tone: "disk" }
            : (this.plugin?.historyFileMap?.has(entry.id)
                ? { label: fa ? "آماده" : "Ready", tone: "ready" }
                : { label: "", tone: "" }));

      const row = createMediaFileItem({
        name: entry.name || entry.vaultPath || "audio",
        path: entry.vaultPath || entry.localPath || "",
        sizeBytes: entry.size || 0,
        durationSec: entry.duration || 0,
        sourceLabel: srcInfo.label,
        sourceTone: srcInfo.tone,
        compact: false,
        fa,
        onSelect: async () => {
          const loaded = await this.plugin?.loadFileFromHistoryEntry?.(entry);
          if (!loaded) {
            avakNotice(
              fa
                ? `فایل «${entry.name}» در دسترس نیست؛ لطفاً دوباره از دستگاه انتخاب کنید.`
                : `File "${entry.name}" is no longer accessible; please re-select it.`,
              { type: "warning" }
            );
            this.fileInput?.click();
            return;
          }
          this.historyDrawerOpen = false;
          this.historyDrawerEl.hide();
          this.setSelectedFile(loaded, {
            savedRange: entry.lastRange ? { ...entry.lastRange } : null,
          });
        },
        onDelete: async () => {
          await this.plugin?.removeFileHistoryItem?.(entry.id);
          this.refreshHistoryButtonCount();
          this.renderHistoryDrawer();
        },
      });
      itemsWrap.appendChild(row);
    }
  }

  /** @param {ObsidianTFile | null | undefined} tfile
   * @returns {AvakBatchQueueItem | null} */
  findVaultQueueItem(tfile) {
    if (!tfile) return null;
    const normPath = safeNormalizePath(tfile.path || "");
    return this.fileQueue.find((item) => {
      const f = item?.file;
      if (!f) return false;
      if (f._avakVaultPath && safeNormalizePath(f._avakVaultPath) === normPath) return true;
      return f.name === tfile.name && (!tfile.stat?.size || !f.size || f.size === tfile.stat.size);
    }) || null;
  }

  switchModalTab(tabId = "main") {
    const target = tabId === "queue" ? "queue" : "main";
    this.activeTab = target;
    const isQueue = target === "queue";
    this._mainTabBtn?.classList.toggle("is-active", !isQueue);
    this._mainTabBtn?.setAttribute("aria-selected", !isQueue ? "true" : "false");
    this._queueTabBtn?.classList.toggle("is-active", isQueue);
    this._queueTabBtn?.setAttribute("aria-selected", isQueue ? "true" : "false");
    if (isQueue) {
      this._mainTabEl?.hide();
      this._queueTabEl?.show();
      this.renderBatchQueuePanel();
    } else {
      this._queueTabEl?.hide();
      this._mainTabEl?.show();
    }
  }

  buildVaultFolderEntries() {
    /** @type {Map<string, AvakFolderEntry>} */
    const folderMap = new Map();
    for (const tfile of this._vaultAllMedia) {
      const parts = String(tfile.path || "").split("/");
      /** @type {string[]} */
      const folderKeys = [];
      if (parts.length <= 1) {
        folderKeys.push("/");
      } else {
        for (let i = 1; i < parts.length; i++) {
          folderKeys.push(parts.slice(0, i).join("/"));
        }
      }
      for (const fk of folderKeys) {
        if (!folderMap.has(fk)) {
          folderMap.set(fk, {
            path: fk,
            name: fk === "/" ? (this.uiLanguage === "fa" ? "ریشه والت" : "Vault root") : fk,
            files: [],
            totalSize: 0,
          });
        }
        const entry = folderMap.get(fk);
        entry.files.push(tfile);
        entry.totalSize += tfile.stat?.size || 0;
      }
    }
    const list = Array.from(folderMap.values());
    list.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true, sensitivity: "base" }));
    for (const entry of list) {
      entry.files.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true, sensitivity: "base" }));
    }
    return list;
  }

  toggleVaultPicker() {
    this.vaultPickerOpen = !this.vaultPickerOpen;
    this.vaultPickBtn?.classList.toggle("is-active", this.vaultPickerOpen);
    if (this.vaultPickerOpen) {
      this.historyDrawerOpen = false;
      this.historyBtn?.classList.remove("is-active");
      this.historyDrawerEl?.hide();
      this.renderVaultPicker();
      this.vaultPickerEl?.show();
    } else {
      this.vaultPickerEl?.hide();
    }
  }

  /** @param {AvakFolderEntry} folderEntry */
  async toggleVaultFolderSelection(folderEntry) {
    if (!folderEntry || this.isBusy || this._pendingVaultFolders.has(folderEntry.path)) return;
    const fa = this.uiLanguage === "fa";
    const files = folderEntry.files || [];
    if (!files.length) return;

    const existingItems = files.map((tf) => this.findVaultQueueItem(tf)).filter(Boolean);
    const allSelected = existingItems.length === files.length;

    if (allSelected) {
      const idsToRemove = new Set(existingItems.map((it) => it.id));
      this.fileQueue = this.fileQueue.filter((it) => !idsToRemove.has(it.id) || it.status === "active");
      this.hasOnlyRestoredFile = false;
      this.afterQueueMutated();
      avakNotice(
        fa ? `پوشه «${folderEntry.name}» از صف حذف شد.` : `Removed folder "${folderEntry.name}" from queue.`,
        { duration: 2000 }
      );
      return;
    }

    this._pendingVaultFolders.add(folderEntry.path);
    try {
      /** @type {File[]} */
      const toAdd = [];
      for (const tfile of files) {
        if (this.findVaultQueueItem(tfile)) continue;
        const buf = await this.app.vault.readBinary(tfile);
        const f = new File([buf], tfile.name, {
          type: guessMediaMimeType(tfile.name),
          lastModified: tfile.stat?.mtime || Date.now(),
        });
        f._avakVaultPath = tfile.path;
        toAdd.push(f);
      }
      if (toAdd.length) {
        const replace = this.hasOnlyRestoredFile;
        this.addFilesToQueue(toAdd, { replace });
        avakNotice(
          fa
            ? `${toAdd.length} فایل از پوشه «${folderEntry.name}» به صف اضافه شد.`
            : `Added ${toAdd.length} file(s) from "${folderEntry.name}".`,
          { type: "success", duration: 2200 }
        );
      }
    } catch {
      avakNotice(fa ? "خواندن فایل‌های پوشه از والت ناموفق بود." : "Could not read folder media from Vault.", { type: "error" });
    } finally {
      this._pendingVaultFolders.delete(folderEntry.path);
      this.refreshVaultPickerList();
    }
  }

  refreshVaultPickerList() {
    if (!this.vaultPickerOpen || !this._vaultItemsWrap) return;
    const fa = this.uiLanguage === "fa";
    const itemsWrap = this._vaultItemsWrap;
    const prevScroll = itemsWrap.scrollTop;
    const q = (this.vaultSearchQuery || "").trim().toLowerCase();

    const foldersAll = this.buildVaultFolderEntries();
    const filteredFiles = q
      ? this._vaultAllMedia.filter((f) => f.path.toLowerCase().includes(q))
      : this._vaultAllMedia;
    const filteredFolders = q
      ? foldersAll.filter((fe) =>
          fe.name.toLowerCase().includes(q) ||
          fe.files.some((f) => f.path.toLowerCase().includes(q))
        )
      : foldersAll;

    if (this._vaultCountBadge) {
      this._vaultCountBadge.setText(String(filteredFiles.length));
    }
    if (this._vaultSelectedBadge) {
      const selCount = this._vaultAllMedia.filter((f) => Boolean(this.findVaultQueueItem(f))).length;
      if (selCount > 0) {
        this._vaultSelectedBadge.setText(fa ? `${selCount} انتخاب‌شده` : `${selCount} selected`);
        this._vaultSelectedBadge.show();
      } else {
        this._vaultSelectedBadge.hide();
      }
    }

    if (this._vaultFilterFolderBtn) {
      this._vaultFilterFolderBtn.setText(fa ? `پوشه‌ها (${filteredFolders.length})` : `Folders (${filteredFolders.length})`);
    }
    if (this._vaultFilterFileBtn) {
      this._vaultFilterFileBtn.setText(fa ? `فایل‌ها (${filteredFiles.length})` : `Files (${filteredFiles.length})`);
    }

    itemsWrap.empty();
    const showFolders = this.vaultFilter === "all" || this.vaultFilter === "folders";
    const showFiles = this.vaultFilter === "all" || this.vaultFilter === "files";

    let renderedAny = false;

    if (showFolders && filteredFolders.length) {
      if (this.vaultFilter === "all") {
        itemsWrap.createDiv({
          cls: "vt-mini-picker-section-label",
          text: fa ? "پوشه‌ها (انتخاب کل پوشه)" : "Folders (add entire folder)",
        });
      }
      for (const fe of filteredFolders.slice(0, 40)) {
        renderedAny = true;
        const selectedCount = fe.files.filter((tf) => Boolean(this.findVaultQueueItem(tf))).length;
        const allSelected = selectedCount > 0 && selectedCount === fe.files.length;
        const partial = selectedCount > 0 && selectedCount < fe.files.length;
        const badgeText = allSelected
          ? (fa ? `${fe.files.length} فایل ✓` : `${fe.files.length} ✓`)
          : partial
            ? (fa ? `${selectedCount}/${fe.files.length} فایل` : `${selectedCount}/${fe.files.length}`)
            : (fa ? `${fe.files.length} فایل` : `${fe.files.length} files`);
        const fEl = createMediaFileItem({
          name: fe.name,
          path: fe.path === "/" ? "" : fe.path,
          sizeBytes: fe.totalSize,
          sourceLabel: fa ? "پوشه" : "Folder",
          sourceTone: "vault",
          iconName: allSelected ? "folder-check" : "folder",
          customBadge: badgeText,
          selected: allSelected,
          partial,
          compact: true,
          fa,
          onSelect: () => this.toggleVaultFolderSelection(fe),
        });
        itemsWrap.appendChild(fEl);
      }
    }

    if (showFiles && filteredFiles.length) {
      if (this.vaultFilter === "all") {
        itemsWrap.createDiv({
          cls: "vt-mini-picker-section-label",
          text: fa ? "فایل‌ها" : "Files",
        });
      }
      for (const tfile of filteredFiles.slice(0, 60)) {
        renderedAny = true;
        const existing = this.findVaultQueueItem(tfile);
        const itemEl = createMediaFileItem({
          name: tfile.name,
          path: tfile.path,
          sizeBytes: tfile.stat?.size || 0,
          sourceLabel: fa ? "والت" : "Vault",
          sourceTone: "vault",
          compact: false,
          selected: Boolean(existing),
          fa,
          onSelect: async () => {
            if (this.isBusy || this._pendingVaultPaths.has(tfile.path)) return;
            const current = this.findVaultQueueItem(tfile);
            if (current) {
              this.removeQueueItem(current.id);
              return;
            }
            this._pendingVaultPaths.add(tfile.path);
            try {
              const buf = await this.app.vault.readBinary(tfile);
              const f = new File([buf], tfile.name, {
                type: guessMediaMimeType(tfile.name),
                lastModified: tfile.stat?.mtime || Date.now(),
              });
              f._avakVaultPath = tfile.path;
              const replace = this.hasOnlyRestoredFile;
              this.addFilesToQueue([f], { replace });
            } catch {
              avakNotice(fa ? "خواندن فایل از والت ناموفق بود." : "Could not read file from Vault.", { type: "error" });
            } finally {
              this._pendingVaultPaths.delete(tfile.path);
            }
          },
        });
        itemsWrap.appendChild(itemEl);
      }
    }

    if (!renderedAny) {
      itemsWrap.createDiv({
        cls: "vt-history-empty",
        text: fa ? "موردی با این فیلتر پیدا نشد." : "No matching folders or files found.",
      });
    }
    itemsWrap.scrollTop = prevScroll;
  }

  renderVaultPicker() {
    if (!this.vaultPickerEl) return;
    const fa = this.uiLanguage === "fa";
    this.vaultPickerEl.empty();

    this._vaultAllMedia = (this.app?.vault?.getFiles?.() || [])
      .filter((f) => MEDIA_EXTENSIONS_RE.test(f.name || ""))
      .sort((a, b) => (b.stat?.mtime || 0) - (a.stat?.mtime || 0));

    const head = this.vaultPickerEl.createDiv({ cls: "vt-history-head" });
    const headTitle = head.createDiv({ cls: "vt-history-head-title" });
    const hIcon = headTitle.createSpan({ cls: "vt-history-head-icon" });
    setIcon(hIcon, "folder-open");
    headTitle.createSpan({
      text: fa ? "پوشه‌ها و فایل‌های صوتی والت" : "Vault media folders & files",
      cls: "vt-section-label",
    });
    this._vaultCountBadge = headTitle.createSpan({
      text: String(this._vaultAllMedia.length),
      cls: "vt-media-count-badge",
    });
    this._vaultSelectedBadge = headTitle.createSpan({ cls: "vt-vault-selected-badge" });
    this._vaultSelectedBadge.hide();

    const doneBtn = head.createEl("button", {
      type: "button",
      text: fa ? "بستن" : "Done",
      cls: "vt-mini-btn",
    });
    doneBtn.addEventListener("click", () => {
      this.vaultPickerOpen = false;
      this.vaultPickBtn?.classList.remove("is-active");
      this.vaultPickerEl?.hide();
    });

    if (!this._vaultAllMedia.length) {
      this._vaultItemsWrap = null;
      this.vaultPickerEl.createDiv({
        cls: "vt-history-empty",
        text: fa ? "هیچ فایل صوتی یا ویدیویی داخل والت پیدا نشد." : "No audio or video files found in Vault.",
      });
      return;
    }

    const searchWrap = this.vaultPickerEl.createDiv({ cls: "vt-media-search-wrap" });
    const searchIcon = searchWrap.createSpan({ cls: "vt-media-search-icon" });
    setIcon(searchIcon, "search");
    const searchInput = searchWrap.createEl("input", {
      type: "search",
      cls: "vt-media-search-input",
      attr: { placeholder: fa ? "جستجو بر اساس نام فایل یا پوشه…" : "Search filename or folder…" },
    });
    searchInput.value = this.vaultSearchQuery || "";

    const filterRow = this.vaultPickerEl.createDiv({ cls: "vt-vault-filter-row" });
    /** @param {string} id
     * @param {string} label
     * @returns {HTMLButtonElement} */
    const makeFilterBtn = (id, label) => {
      const b = filterRow.createEl("button", {
        type: "button",
        text: label,
        cls: "vt-vault-filter-chip" + (this.vaultFilter === id ? " is-active" : ""),
      });
      b.addEventListener("click", () => {
        this.vaultFilter = id;
        filterRow.querySelectorAll(".vt-vault-filter-chip").forEach((el) => el.classList.remove("is-active"));
        b.classList.add("is-active");
        this.refreshVaultPickerList();
      });
      return b;
    };
    makeFilterBtn("all", fa ? "همه" : "All");
    this._vaultFilterFolderBtn = makeFilterBtn("folders", fa ? "پوشه‌ها" : "Folders");
    this._vaultFilterFileBtn = makeFilterBtn("files", fa ? "فایل‌ها" : "Files");

    this._vaultItemsWrap = this.vaultPickerEl.createDiv({ cls: "vt-media-list" });
    searchInput.addEventListener("input", () => {
      this.vaultSearchQuery = searchInput.value;
      this.refreshVaultPickerList();
    });
    this.refreshVaultPickerList();
  }

  syncPreviewActionButtons() {
    const val = this.transcriptInput?.value || "";
    const hasText = Boolean(val.trim());
    const hasTs = hasAvakTimestamps(val);
    if (this.transferBtn) this.transferBtn.disabled = !hasText;
    if (this.copyBtn) this.copyBtn.disabled = !hasText;
    if (this.stripTsBtn) this.stripTsBtn.disabled = !hasTs;
    if (this.previewShiftBtns) {
      for (const b of this.previewShiftBtns) b.disabled = !hasTs;
    }
    if (this.previewTsRow) {
      if (hasTs) this.previewTsRow.show();
      else this.previewTsRow.hide();
    }
  }

  /** @param {number} deltaSec */
  shiftTimestampsInPreview(deltaSec) {
    const fa = this.uiLanguage === "fa";
    const val = this.transcriptInput?.value || "";
    const { text, updated } = shiftAvakTimestamps(val, deltaSec);
    if (!updated) return;
    this.transcriptInput.value = text;
    this.syncPreviewActionButtons();
    avakNotice(
      fa
        ? `${updated} زمان به اندازه ${deltaSec > 0 ? `+${deltaSec}` : deltaSec} ثانیه تنظیم شد.`
        : `Shifted ${updated} timestamp(s) by ${deltaSec > 0 ? `+${deltaSec}` : deltaSec}s.`,
      { duration: 2500 }
    );
  }

  /** @param {AvakFileCheckpoint | null} cp
   * @param {File | null} file
   * @returns {boolean} */
  isCheckpointMatchingFile(cp, file) {
    if (!cp || !file) return false;
    return cp.fileName === file.name && (!cp.fileSize || cp.fileSize === file.size);
  }

  /** @param {AvakFileCheckpoint | null} cp */
  renderCheckpointBanner(cp) {
    if (!this.checkpointBannerEl) return;
    if (!cp) {
      this.checkpointBannerEl.empty();
      this.checkpointBannerEl.hide();
      return;
    }

    const fa = this.uiLanguage === "fa";
    this.checkpointBannerEl.empty();

    const posSec = Math.max(0, Number(cp.lastPositionSec) || 0);
    const posClock = formatSecondsClock(posSec);
    const endSec = Number(cp.rangeEnd) || Number(cp.fileDuration) || 0;
    const endClock = endSec > 0 ? formatSecondsClock(endSec) : "";
    const pct = Number.isFinite(cp.percent) ? cp.percent : 0;

    let titleText;
    if (cp.status === "in_progress") {
      titleText = fa
        ? "تبدیل قبلی به‌طور ناگهانی کرش کرد"
        : "Previous transcription crashed unexpectedly";
    } else if (cp.status === "stopped") {
      titleText = fa ? "آخرین تبدیل متوقف شد" : "Last transcription was stopped";
    } else {
      titleText = fa ? "آخرین تبدیل با خطا متوقف شد" : "Last transcription failed";
    }

    let detailText;
    if (cp.stage === "decoding" || cp.stage === "loading") {
      detailText = fa
        ? `فایل «${cp.fileName || "—"}» در مرحله آماده‌سازی/دیکود متوقف شد (پیش از شروع تبدیل).`
        : `File "${cp.fileName || "—"}" stopped while decoding (before transcription started).`;
    } else {
      detailText = fa
        ? `فایل «${cp.fileName || "—"}» تا زمان ${posClock}${endClock ? ` از ${endClock}` : ""} (${pct}٪) تبدیل شده بود.`
        : `File "${cp.fileName || "—"}" was transcribed up to ${posClock}${endClock ? ` / ${endClock}` : ""} (${pct}%).`;
    }

    const top = this.checkpointBannerEl.createDiv({ cls: "vt-crash-banner-top" });
    top.createSpan({ text: titleText, cls: "vt-crash-banner-title" });
    const dismissBtn = top.createEl("button", {
      type: "button",
      cls: "vt-crash-dismiss",
      attr: { title: fa ? "پاک کردن این گزارش" : "Dismiss" },
    });
    setIcon(dismissBtn, "x");
    dismissBtn.addEventListener("click", () => {
      clearFileCheckpoint();
      this.activeCheckpoint = null;
      this.crashPositionSec = null;
      this.updateCrashMarker();
      this.renderCheckpointBanner(null);
    });

    this.checkpointBannerEl.createDiv({ text: detailText, cls: "vt-crash-banner-desc" });

    if (cp.savedNotePath) {
      this.checkpointBannerEl.createDiv({
        text: fa ? `ذخیره‌شده در: ${cp.savedNotePath}` : `Saved partial note: ${cp.savedNotePath}`,
        cls: "vt-crash-banner-note",
      });
    }

    const actions = this.checkpointBannerEl.createDiv({ cls: "vt-crash-banner-actions" });

    if (cp.transcript) {
      const loadTextBtn = actions.createEl("button", {
        type: "button",
        text: fa ? "بازیابی متن قبلی" : "Restore partial text",
        cls: "vt-mini-btn",
      });
      loadTextBtn.addEventListener("click", () => {
        if (this.previewSection) this.previewSection.show();
        this.transcriptInput.value = cp.transcript;
        this.syncPreviewActionButtons();
        avakNotice(fa ? "متن تبدیل‌شده تا نقطه توقف بازیابی شد." : "Partial transcript restored.");
      });
    }

    const canResumePos = posSec > 0 && cp.stage !== "decoding" && cp.stage !== "loading";
    if (canResumePos) {
      const matchesCurrent = this.isCheckpointMatchingFile(cp, this.file);
      const resumeBtn = actions.createEl("button", {
        type: "button",
        text: matchesCurrent
          ? (fa ? `ادامه از ${posClock}` : `Resume from ${posClock}`)
          : (fa ? `شروع از ${posClock} (پس از انتخاب فایل)` : `Resume at ${posClock} (select file)`),
        cls: "mod-cta vt-mini-btn",
      });
      resumeBtn.addEventListener("click", () => {
        if (!this.file) {
          this.fileInput.click();
          return;
        }
        this.applyResumeFromPosition(posSec, endSec);
      });
    }

    this.checkpointBannerEl.show();
  }

  /** @param {number} posSec
   * @param {number} [endSec] */
  applyResumeFromPosition(posSec, endSec = 0) {
    const fa = this.uiLanguage === "fa";
    const dur = this.fileDuration;
    if (dur > 0) {
      const nextStart = Math.max(0, Math.min(dur - 1, Math.floor(posSec)));
      const nextEnd = endSec > nextStart ? Math.min(dur, Math.floor(endSec)) : dur;
      this.rangeStart = nextStart;
      this.rangeEnd = Math.max(nextStart + 1, nextEnd);
      this.updateRangeUI(true);
    } else {
      this.rangeStartInput.value = formatSecondsClock(posSec);
      this.rangeEndInput.value = endSec > posSec ? formatSecondsClock(endSec) : "";
      this.syncRangeFromInputs(false);
    }
    avakNotice(
      fa
        ? `بازه از ${formatSecondsClock(posSec)} تنظیم شد. «تبدیل به متن» را بزن.`
        : `Range set from ${formatSecondsClock(posSec)}. Click Transcribe to continue.`
    );
  }

  updateCrashMarker() {
    if (!this.sliderCrashMarker) return;
    if (this.fileDuration > 0 && Number.isFinite(this.crashPositionSec) && this.crashPositionSec > 0) {
      const pct = Math.max(0, Math.min(100, (this.crashPositionSec / this.fileDuration) * 100));
      this.sliderCrashMarker.setCssStyles({ left: `${pct}%` });
      this.sliderCrashMarker.show();
    } else {
      this.sliderCrashMarker.hide();
    }
  }

  bindSliderEvents() {
    /** @param {number} clientX
     * @returns {number} */
    const clientXToSeconds = (clientX) => {
      const rect = this.sliderTrack.getBoundingClientRect();
      if (!rect.width || this.fileDuration <= 0) return 0;
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      return Math.round(ratio * this.fileDuration);
    };

    /** @param {string} mode
     * @param {PointerEvent} e */
    const startDrag = (mode, e) => {
      if (this.fileDuration <= 0 || this.isBusy) return;
      if (e.button !== undefined && e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();

      const pointerSec = clientXToSeconds(e.clientX);
      const minGap = this.fileDuration >= 2 ? 1 : 0;

      if (mode === "track") {
        const distStart = Math.abs(pointerSec - this.rangeStart);
        const distEnd = Math.abs(pointerSec - this.rangeEnd);
        mode = distStart <= distEnd ? "start" : "end";
      }

      this.dragState = {
        mode,
        pointerId: e.pointerId,
        originSec: pointerSec,
        initStart: this.rangeStart,
        initEnd: this.rangeEnd,
        minGap,
      };

      this.sliderTrackWrap.classList.add("is-dragging");
      this.startHandle.classList.toggle("is-active", mode === "start");
      this.endHandle.classList.toggle("is-active", mode === "end");

      try { this.sliderTrackWrap.setPointerCapture(e.pointerId); } catch { /* ignored */ }
      applyDrag(e.clientX);
    };

    /** @param {number} clientX */
    const applyDrag = (clientX) => {
      if (!this.dragState || this.fileDuration <= 0) return;
      const sec = clientXToSeconds(clientX);
      const { mode, originSec, initStart, initEnd, minGap } = this.dragState;

      if (mode === "start") {
        this.rangeStart = Math.max(0, Math.min(this.rangeEnd - minGap, sec));
        if (this.previewAudio && (this.previewAudio.currentTime < this.rangeStart || this.previewAudio.currentTime > this.rangeEnd)) {
          try { this.previewAudio.currentTime = this.rangeStart; } catch { /* ignored */ }
        }
      } else if (mode === "end") {
        this.rangeEnd = Math.min(this.fileDuration, Math.max(this.rangeStart + minGap, sec));
        if (this.previewAudio && this.isPreviewPlaying && this.previewAudio.currentTime >= this.rangeEnd) {
          this.stopPreviewPlayback();
        }
      } else if (mode === "window") {
        const span = initEnd - initStart;
        const delta = sec - originSec;
        const nextStart = Math.max(0, Math.min(this.fileDuration - span, initStart + delta));
        this.rangeStart = nextStart;
        this.rangeEnd = nextStart + span;
      }

      this.updateRangeUI(true);
    };

    /** @param {PointerEvent} e */
    const endDrag = (e) => {
      if (!this.dragState) return;
      try {
        if (e && e.pointerId !== undefined) this.sliderTrackWrap.releasePointerCapture(e.pointerId);
      } catch { /* ignored */ }
      this.dragState = null;
      this.sliderTrackWrap.classList.remove("is-dragging");
      this.startHandle.classList.remove("is-active");
      this.endHandle.classList.remove("is-active");
    };

    this.startHandle.addEventListener("pointerdown", (e) => startDrag("start", e));
    this.endHandle.addEventListener("pointerdown", (e) => startDrag("end", e));
    this.sliderFill.addEventListener("pointerdown", (e) => {
      const isFull = this.rangeStart <= 0 && this.rangeEnd >= this.fileDuration;
      startDrag(isFull ? "track" : "window", e);
    });
    this.sliderTrackWrap.addEventListener("pointerdown", (e) => {
      if (e.target === this.startHandle || e.target === this.endHandle || e.target === this.sliderFill) return;
      startDrag("track", e);
    });

    this.sliderTrackWrap.addEventListener("pointermove", (e) => {
      if (!this.dragState) return;
      applyDrag(e.clientX);
    });
    this.sliderTrackWrap.addEventListener("pointerup", endDrag);
    this.sliderTrackWrap.addEventListener("pointercancel", endDrag);

    // پشتیبانی از کلیدهای جهت‌نما برای تنظیم دقیق ثانیه‌به‌ثانیه
    /** @param {string} which
     * @param {KeyboardEvent} e */
    const onHandleKeydown = (which, e) => {
      if (this.fileDuration <= 0 || this.isBusy) return;
      const step = e.shiftKey ? 10 : 1;
      const minGap = this.fileDuration >= 2 ? 1 : 0;
      let delta = 0;
      if (e.key === "ArrowRight" || e.key === "ArrowUp") delta = step;
      else if (e.key === "ArrowLeft" || e.key === "ArrowDown") delta = -step;
      else return;
      e.preventDefault();
      if (which === "start") {
        this.rangeStart = Math.max(0, Math.min(this.rangeEnd - minGap, this.rangeStart + delta));
      } else {
        this.rangeEnd = Math.min(this.fileDuration, Math.max(this.rangeStart + minGap, this.rangeEnd + delta));
      }
      this.updateRangeUI(true);
    };
    this.startHandle.addEventListener("keydown", (e) => onHandleKeydown("start", e));
    this.endHandle.addEventListener("keydown", (e) => onHandleKeydown("end", e));
  }

  cleanupPreviewAudio() {
    this.stopPreviewPlayback();
    if (this.previewAudio) {
      try {
        this.previewAudio.pause();
        this.previewAudio.removeAttribute("src");
        this.previewAudio.load();
      } catch { /* ignored */ }
      this.previewAudio = null;
    }
    if (this.previewUrl) {
      try { URL.revokeObjectURL(this.previewUrl); } catch { /* ignored */ }
      this.previewUrl = null;
    }
  }

  stopPreviewPlayback() {
    this.isPreviewPlaying = false;
    if (this.previewAudio) {
      try { this.previewAudio.pause(); } catch { /* ignored */ }
    }
    if (this.previewPlayBtn) {
      this.previewPlayBtn.classList.remove("is-playing");
      this.previewPlayBtn.empty();
      setIcon(this.previewPlayBtn, "play");
    }
    if (this.sliderPlayhead) this.sliderPlayhead.hide();
  }

  togglePreviewPlayback() {
    if (!this.previewAudio || this.fileDuration <= 0) return;
    if (this.isPreviewPlaying) {
      this.stopPreviewPlayback();
      return;
    }
    this.syncRangeFromInputs(false);
    const cur = this.previewAudio.currentTime || 0;
    if (cur < this.rangeStart || cur >= this.rangeEnd - 0.15) {
      try { this.previewAudio.currentTime = this.rangeStart; } catch { /* ignored */ }
    }
    this.previewAudio.play().then(() => {
      this.isPreviewPlaying = true;
      if (this.previewPlayBtn) {
        this.previewPlayBtn.classList.add("is-playing");
        this.previewPlayBtn.empty();
        setIcon(this.previewPlayBtn, "pause");
      }
      if (this.sliderPlayhead) {
        const pct = Math.max(0, Math.min(100, ((this.previewAudio.currentTime || this.rangeStart) / this.fileDuration) * 100));
        this.sliderPlayhead.setCssStyles({ left: `${pct}%` });
        this.sliderPlayhead.show();
      }
    }).catch(() => {
      this.stopPreviewPlayback();
    });
  }

  /** @param {File} file */
  loadAudioMetadata(file) {
    this.cleanupPreviewAudio();
    this.fileDuration = 0;
    this.rangeStart = 0;
    this.rangeEnd = 0;
    this.selectedRange = null;

    if (!file) return;
    const fa = this.uiLanguage === "fa";

    this.sliderSection.hide();
    this.previewPlayBtn.disabled = true;
    this.rangeDurationBadge.setText(fa ? "در حال خواندن مدت فایل…" : "Reading duration…");

    const url = URL.createObjectURL(file);
    this.previewUrl = url;
    const isVideo = file.type.startsWith("video/") || /\.(mp4|mov|m4v|webm|mkv)$/i.test(file.name);
    const audio = document.createElement(isVideo ? "video" : "audio");
    audio.preload = "metadata";
    audio.src = url;
    this.previewAudio = audio;

    // On iOS/Android WebViews, loadedmetadata may never fire without user interaction — avoid hanging forever
    let metaResolved = false;
    const metaFallbackTimer = window.setTimeout(() => {
      if (metaResolved || this.previewAudio !== audio) return;
      metaResolved = true;
      this.sliderSection.hide();
      this.previewPlayBtn.disabled = true;
      this.rangeDurationBadge.setText(fa ? "ورود دستی بازه" : "Manual range");
      this.updateRangeUI(false);
    }, 2500);

    audio.addEventListener("loadedmetadata", () => {
      if (this.previewAudio !== audio) return;
      metaResolved = true;
      window.clearTimeout(metaFallbackTimer);
      const dur = audio.duration;
      if (!Number.isFinite(dur) || dur <= 0) {
        this.rangeDurationBadge.setText(fa ? "ورود دستی بازه" : "Manual range");
        this.updateRangeUI(false);
        return;
      }
      this.fileDuration = Math.max(1, Math.floor(dur));
      if (this.fileQueue.length === 1 && this.fileQueue[0]?.file === file) {
        this.fileQueue[0].durationSec = this.fileDuration;
        this.fileQueue[0]._durationProbed = true;
        this._durationCache.set(this.getQueueItemCacheKey(file), this.fileDuration);
      }
      this.updateSummaryAndFooterUI();
      if (this.file && this.plugin?.recordFileHistory) {
        this.plugin.recordFileHistory(this.file, { duration: this.fileDuration });
        this.refreshHistoryButtonCount();
      }
      if (this.pendingRestoredRange && Number.isFinite(this.pendingRestoredRange.start)) {
        const rs = Math.max(0, Math.min(this.fileDuration - 1, Math.floor(this.pendingRestoredRange.start)));
        const re = Number.isFinite(this.pendingRestoredRange.end) && this.pendingRestoredRange.end !== Infinity
          ? Math.max(rs + 1, Math.min(this.fileDuration, Math.floor(this.pendingRestoredRange.end)))
          : this.fileDuration;
        this.rangeStart = rs;
        this.rangeEnd = re;
      } else {
        this.rangeStart = 0;
        this.rangeEnd = this.fileDuration;
      }
      this.pendingRestoredRange = null;

      this.scaleStartEl.setText("00:00");
      this.scaleMidEl.setText(formatSecondsClock(Math.floor(this.fileDuration / 2)));
      this.scaleEndEl.setText(formatSecondsClock(this.fileDuration));

      this.sliderSection.show();
      this.previewPlayBtn.disabled = false;
      this.updateRangeUI(true);
      this.updateCrashMarker();
    });

    audio.addEventListener("timeupdate", () => {
      if (this.previewAudio !== audio || !this.isPreviewPlaying || this.fileDuration <= 0) return;
      const cur = audio.currentTime || 0;
      const pct = Math.max(0, Math.min(100, (cur / this.fileDuration) * 100));
      if (this.sliderPlayhead) this.sliderPlayhead.setCssStyles({ left: `${pct}%` });
      if (cur >= this.rangeEnd) {
        this.stopPreviewPlayback();
        try { audio.currentTime = this.rangeStart; } catch { /* ignored */ }
      }
    });

    audio.addEventListener("ended", () => {
      if (this.previewAudio === audio) this.stopPreviewPlayback();
    });

    audio.addEventListener("error", () => {
      if (this.previewAudio !== audio) return;
      this.sliderSection.hide();
      this.previewPlayBtn.disabled = true;
      this.rangeDurationBadge.setText(fa ? "ورود دستی بازه" : "Manual range");
      this.updateRangeUI(false);
    });
  }

  /** @param {boolean} [syncInputs] */
  updateRangeUI(syncInputs = true) {
    const fa = this.uiLanguage === "fa";
    const dur = this.fileDuration;

    if (dur > 0) {
      const start = Math.max(0, Math.min(dur, this.rangeStart));
      const end = Math.max(start, Math.min(dur, this.rangeEnd));
      const isFull = start <= 0 && end >= dur;

      this.selectedRange = isFull ? null : { start, end };
      if (this.file && this.plugin?.rememberAudioSession) {
        this.plugin.rememberAudioSession(this.file, this.selectedRange, this.includeTimestamps);
      }

      const leftPct = (start / dur) * 100;
      const rightPct = (end / dur) * 100;
      this.sliderFill.setCssStyles({ left: `${leftPct}%` });
      this.sliderFill.setCssStyles({ width: `${Math.max(0, rightPct - leftPct)}%` });
      this.sliderFill.classList.toggle("is-draggable", !isFull);

      this.startHandle.setCssStyles({ left: `${leftPct}%` });
      this.endHandle.setCssStyles({ left: `${rightPct}%` });
      this.startHandle.classList.toggle("is-top", start > dur * 0.85);

      const startClock = formatSecondsClock(start);
      const endClock = formatSecondsClock(end);
      this.startTooltip.setText(startClock);
      this.endTooltip.setText(endClock);
      this.startHandle.setAttribute("aria-valuenow", String(start));
      this.endHandle.setAttribute("aria-valuenow", String(end));

      if (syncInputs) {
        this.rangeStartInput.value = startClock;
        this.rangeEndInput.value = endClock;
      }

      const spanSec = Math.max(0, end - start);
      if (isFull) {
        this.rangeDurationBadge.setText(
          fa ? `کل فایل · ${formatSecondsClock(dur)}` : `Full · ${formatSecondsClock(dur)}`
        );
        this.rangeClearBtn.disabled = true;
      } else {
        this.rangeDurationBadge.setText(
          fa
            ? `${startClock} تا ${endClock} (مدت ${formatSecondsClock(spanSec)})`
            : `${startClock}–${endClock} (${formatSecondsClock(spanSec)})`
        );
        this.rangeClearBtn.disabled = false;
      }

      const largeWarning = this.file && this.file.size > 40 * 1024 * 1024
        ? (fa ? " · فایل حجیم است؛ انتخاب بازه کوتاه‌تر پیشنهاد می‌شود." : " · Large file; a shorter range is recommended.")
        : "";
      this.rangeInfoEl.setText(
        (fa
          ? "دستگیره‌ها یا بخش رنگی را بکشید، یا روی نوار کلیک کنید · ▶ فقط بازه انتخابی را پخش می‌کند."
          : "Drag handles or the highlighted bar, or click track · ▶ previews selected range.") + largeWarning
      );
      this.updateSummaryAndFooterUI();
    } else {
      const hasRange = Boolean(this.selectedRange);
      this.rangeClearBtn.disabled = !hasRange;
      this.rangeInfoEl.setText(
        hasRange
          ? (fa
              ? `بازه: ${formatSecondsClock(this.selectedRange.start)} تا ${formatSecondsClock(this.selectedRange.end)}`
              : `Range: ${formatSecondsClock(this.selectedRange.start)} to ${formatSecondsClock(this.selectedRange.end)}`)
          : (fa
              ? "زمان شروع و پایان را بنویسید (مثلاً 01:30 تا 04:00) — خالی = کل فایل"
              : "Type start and end (e.g., 01:30 to 04:00) — empty = full file")
      );
    }
  }

  /** @param {boolean} [showError] */
  syncRangeFromInputs(showError = false) {
    const fa = this.uiLanguage === "fa";
    const startRaw = this.rangeStartInput.value.trim();
    const endRaw = this.rangeEndInput.value.trim();

    if (!startRaw && !endRaw) {
      this.clearRange();
      return true;
    }

    let start = startRaw ? parseTimeTokenToSeconds(startRaw) : 0;
    let end = endRaw ? parseTimeTokenToSeconds(endRaw) : (this.fileDuration > 0 ? this.fileDuration : NaN);

    if (this.fileDuration > 0) {
      if (!Number.isFinite(start)) start = this.rangeStart;
      if (!Number.isFinite(end)) end = this.rangeEnd;
      start = Math.max(0, Math.min(this.fileDuration - 1, start));
      end = Math.max(start + 1, Math.min(this.fileDuration, end));
      this.rangeStart = start;
      this.rangeEnd = end;
      this.updateRangeUI(true);
      return true;
    }

    if (!Number.isFinite(start) || (endRaw && (!Number.isFinite(end) || end <= start))) {
      if (showError) {
        avakNotice(fa ? "بازه معتبر نیست (مثلاً 01:30 تا 04:00)." : "Invalid range (e.g., 01:30 to 04:00).");
      }
      return false;
    }

    this.selectedRange = Number.isFinite(end) ? { start, end } : { start, end: Infinity };
    this.updateRangeUI(false);
    return true;
  }

  clearRange() {
    this.stopPreviewPlayback();
    if (this.fileDuration > 0) {
      this.rangeStart = 0;
      this.rangeEnd = this.fileDuration;
      this.selectedRange = null;
      this.updateRangeUI(true);
    } else {
      this.selectedRange = null;
      this.rangeStartInput.value = "";
      this.rangeEndInput.value = "";
      this.updateRangeUI(false);
    }
  }

  /** @param {File} file
   * @param {{ restored?: boolean; savedRange?: AvakFileRange | null; restoredRange?: AvakFileRange | null; keepQueue?: boolean }} [opts] */
  setSelectedFile(file, opts = {}) {
    if (!file) {
      this.clearFileQueue();
      return;
    }
    this.addFilesToQueue([file], {
      replace: true,
      restored: Boolean(opts.restored),
      savedRange: opts.savedRange || null,
    });
  }

  /** @param {File | null | undefined} file
   * @returns {string} */
  getQueueItemCacheKey(file) {
    if (!file) return "";
    return `${file._avakVaultPath || file.webkitRelativePath || file.name || ""}|${file.size || 0}|${file.lastModified || 0}`;
  }

  /** @param {File | null | undefined} file
   * @returns {number} */
  lookupHistoryDuration(file) {
    const list = Array.isArray(this.plugin?.settings?.fileHistory) ? this.plugin.settings.fileHistory : [];
    const vp = file?._avakVaultPath ? safeNormalizePath(file._avakVaultPath) : "";
    const hit = list.find((it) =>
      (vp && it.vaultPath && safeNormalizePath(it.vaultPath) === vp) ||
      (it.name === file?.name && (!file?.size || !it.size || it.size === file.size))
    );
    return hit?.duration > 0 ? Math.floor(hit.duration) : 0;
  }

  getEstimatedRtfConfig() {
    const engineMode = this.recognition?.settings?.engineMode || "offline";
    const processingMode = this.recognition?.settings?.processingMode || "performance";
    const mobile = isMobilePlatform();
    const bench = loadLastBenchmark();
    const benchMatches =
      bench &&
      Number.isFinite(bench.rtf) &&
      bench.rtf > 0.03 &&
      bench.rtf <= 15 &&
      (bench.engineMode === engineMode || (!bench.engineMode && engineMode === "offline"));

    if (benchMatches) {
      return { rtf: bench.rtf, overheadSec: 0, fromBenchmark: true };
    }
    if (engineMode === "api") {
      return { rtf: 0.12, overheadSec: 1.5, fromBenchmark: false };
    }
    if (processingMode === "performance") {
      return { rtf: mobile ? 0.85 : 0.45, overheadSec: 2, fromBenchmark: false };
    }
    return { rtf: mobile ? 1.15 : 0.65, overheadSec: 2, fromBenchmark: false };
  }

  /** @param {File | null | undefined} file
   * @returns {number} */
  estimateDurationFallbackFromSize(file) {
    if (!file || !(file.size > 0)) return 0;
    const mb = file.size / 1048576;
    const name = String(file.name || "").toLowerCase();
    if (/\.(mp4|mov|m4v|webm|mkv|3gp|3gpp)$/i.test(name)) return Math.max(2, Math.round(mb * 8));
    if (/\.(wav|aif|aiff)$/i.test(name)) return Math.max(2, Math.round(mb * 15));
    if (/\.flac$/i.test(name)) return Math.max(2, Math.round(mb * 12));
    return Math.max(2, Math.round(mb * 60));
  }

  /** @param {AvakBatchQueueItem | null | undefined} item
   * @returns {{ durationSec: number; isApproxDur: boolean }} */
  getItemDurationInfo(item) {
    if (!item) return { durationSec: 0, isApproxDur: false };
    if (item.durationSec > 0) return { durationSec: item.durationSec, isApproxDur: false };
    const cached = this._durationCache.get(this.getQueueItemCacheKey(item.file));
    if (cached > 0) {
      item.durationSec = cached;
      return { durationSec: cached, isApproxDur: false };
    }
    const approx = this.estimateDurationFallbackFromSize(item.file);
    return { durationSec: approx, isApproxDur: true };
  }

  /** @param {AvakBatchQueueItem | null | undefined} item
   * @param {boolean} [useRangeIfSingle]
   * @returns {{ durSec: number; estSec: number; isApproxDur: boolean; fromBenchmark: boolean; rtf: number }} */
  getItemEstimateInfo(item, useRangeIfSingle = false) {
    const cfg = this.getEstimatedRtfConfig();
    let { durationSec, isApproxDur } = this.getItemDurationInfo(item);
    if (useRangeIfSingle && this.fileQueue.length === 1 && this.selectedRange) {
      const start = Math.max(0, Number(this.selectedRange.start) || 0);
      const end = Number.isFinite(this.selectedRange.end) && this.selectedRange.end !== Infinity
        ? Number(this.selectedRange.end)
        : (this.fileDuration || durationSec);
      if (end > start) {
        durationSec = Math.max(1, Math.round(end - start));
        isApproxDur = false;
      }
    }
    const estSec = durationSec > 0
      ? Math.max(1, Math.round(durationSec * cfg.rtf + cfg.overheadSec))
      : 0;
    return { durSec: durationSec, estSec, isApproxDur, fromBenchmark: cfg.fromBenchmark, rtf: cfg.rtf };
  }

  getQueueTotals() {
    const cfg = this.getEstimatedRtfConfig();
    let totalDurSec = 0;
    let totalEstSec = 0;
    let remainingEstSec = 0;
    let pendingCount = 0;
    let probingCount = 0;
    let hasApprox = false;

    for (let i = 0; i < this.fileQueue.length; i++) {
      const it = this.fileQueue[i];
      if (!it.durationSec && !it._durationProbed) probingCount++;
      const info = this.getItemEstimateInfo(it, i === 0 && this.fileQueue.length === 1);
      totalDurSec += info.durSec;
      totalEstSec += info.estSec;
      if (info.isApproxDur) hasApprox = true;
      if (it.status === "pending" || it.status === "active") {
        pendingCount++;
        remainingEstSec += info.estSec;
      }
    }

    return {
      count: this.fileQueue.length,
      totalDurSec,
      totalEstSec,
      pendingCount,
      remainingEstSec,
      probingCount,
      hasApprox,
      fromBenchmark: cfg.fromBenchmark,
      rtf: cfg.rtf,
    };
  }

  /** @param {File} file
   * @returns {Promise<number>} */
  probeSingleFileDuration(file) {
    return new Promise((resolve) => {
      if (!file || this._modalClosed) return resolve(0);
      let url = "";
      /** @type {HTMLMediaElement | null} */
      let el = null;
      let done = false;
      /** @param {number} sec */
      const finish = (sec) => {
        if (done) return;
        done = true;
        window.clearTimeout(timer);
        if (el) {
          try {
            el.removeAttribute("src");
            el.load();
          } catch { /* ignored */ }
        }
        if (url) {
          try { URL.revokeObjectURL(url); } catch { /* ignored */ }
        }
        resolve(sec > 0 ? Math.max(1, Math.floor(sec)) : 0);
      };
      const timer = window.setTimeout(() => finish(0), 3500);
      try {
        url = URL.createObjectURL(file);
        const isVideo = file.type?.startsWith("video/") || /\.(mp4|mov|m4v|webm|mkv|3gp|3gpp)$/i.test(file.name || "");
        el = document.createElement(isVideo ? "video" : "audio");
        el.preload = "metadata";
        const mediaEl = el;
        mediaEl.addEventListener("loadedmetadata", () => finish(Number.isFinite(mediaEl.duration) ? mediaEl.duration : 0));
        el.addEventListener("error", () => finish(0));
        el.src = url;
      } catch {
        finish(0);
      }
    });
  }

  scheduleDurationProbing() {
    if (this._modalClosed || this.fileQueue.length <= 1) return;
    const maxConcurrent = 3;
    const pump = () => {
      if (this._modalClosed) return;
      while (this._probeActiveCount < maxConcurrent) {
        const nextItem = this.fileQueue.find((it) => !it.durationSec && !it._durationProbed && !it._probing);
        if (!nextItem) break;
        const key = this.getQueueItemCacheKey(nextItem.file);
        if (this._durationCache.has(key)) {
          nextItem.durationSec = this._durationCache.get(key);
          nextItem._durationProbed = true;
          continue;
        }
        nextItem._probing = true;
        this._probeActiveCount++;
        this.probeSingleFileDuration(nextItem.file).then((dur) => {
          this._probeActiveCount--;
          nextItem._probing = false;
          nextItem._durationProbed = true;
          if (dur > 0) {
            nextItem.durationSec = dur;
            this._durationCache.set(key, dur);
          }
          if (this._modalClosed) return;
          const now = Date.now();
          const anyLeft = this.fileQueue.some((it) => !it.durationSec && !it._durationProbed);
          if (!anyLeft && this.queueSortBy === "duration" && !this.isBusy) {
            this.sortQueueItems(false);
          }
          if (!anyLeft || now - this._lastProbeRenderAt > 250) {
            this._lastProbeRenderAt = now;
            this.updateSummaryAndFooterUI();
            if (this.activeTab === "queue") this.renderBatchQueuePanel();
          }
          pump();
        });
      }
    };
    pump();
  }

  /** @param {File | null | undefined} file
   * @returns {string} */
  getFileSortPath(file) {
    return String(file?._avakVaultPath || file?.webkitRelativePath || file?.name || "");
  }

  /** @param {boolean} [rerender] */
  sortQueueItems(rerender = true) {
    if (this.queueSortBy === "manual" || this.fileQueue.length < 2) {
      if (rerender) this.renderBatchQueuePanel();
      return;
    }
    const dir = this.queueSortDir === "desc" ? -1 : 1;
    const by = this.queueSortBy;

    this.fileQueue.sort((a, b) => {
      if (by === "duration") {
        const da = a.durationSec || 0;
        const db = b.durationSec || 0;
        if (da <= 0 && db <= 0) return 0;
        if (da <= 0) return 1;
        if (db <= 0) return -1;
        return (da - db) * dir;
      }
      if (by === "size") {
        return ((a.file?.size || 0) - (b.file?.size || 0)) * dir;
      }
      if (by === "date") {
        return ((a.file?.lastModified || 0) - (b.file?.lastModified || 0)) * dir;
      }
      if (by === "path") {
        return this.getFileSortPath(a.file).localeCompare(this.getFileSortPath(b.file), undefined, {
          numeric: true,
          sensitivity: "base",
        }) * dir;
      }
      return String(a.file?.name || "").localeCompare(String(b.file?.name || ""), undefined, {
        numeric: true,
        sensitivity: "base",
      }) * dir;
    });

    this.file = this.fileQueue[0]?.file || null;
    if (rerender) {
      this.updateSummaryAndFooterUI();
      this.renderBatchQueuePanel();
    }
  }

  updateSummaryAndFooterUI() {
    const fa = this.uiLanguage === "fa";
    const totals = this.getQueueTotals();

    if (this._queueTabBadge) {
      this._queueTabBadge.setText(String(totals.count));
      this._queueTabBadge.classList.toggle("is-nonzero", totals.count > 0);
    }

    if (totals.count === 0) {
      this.fileNameEl?.setText(fa ? "فایلی انتخاب نشده (یا اینجا رها کنید)" : "No file selected (or drop here)");
      this.fileNameEl?.classList.remove("is-selected", "is-clickable");
      this._singleEstimateEl?.hide();
      if (this.transcribeBtn) {
        this.transcribeBtn.disabled = true;
        this.transcribeBtn.setText(fa ? "تبدیل به متن" : "Transcribe");
      }
      return;
    }

    this.fileNameEl?.classList.add("is-selected", "is-clickable");
    const estText = totals.totalEstSec > 0 ? formatEstimateDuration(totals.totalEstSec, fa) : "";

    if (totals.count === 1) {
      const f = this.fileQueue[0].file;
      const sizeMb = (f.size / 1048576).toFixed(1);
      const restoredTag = this.hasOnlyRestoredFile ? (fa ? " · قبلی" : " · prev") : "";
      const estTag = estText ? (fa ? ` · تخمین ${estText}` : ` · est ${estText}`) : "";
      this.fileNameEl?.setText(`${f.name} · ${sizeMb} MB${restoredTag}${estTag}`);
      if (this._singleEstimateEl) {
        if (estText) {
          this._singleEstimateEl.setText(fa ? `تخمین: ${estText}` : `Est: ${estText}`);
          this._singleEstimateEl.title = totals.fromBenchmark
            ? (fa ? `بر اساس سرعت قبلی (${totals.rtf}x)` : `Based on last benchmark (${totals.rtf}x)`)
            : (fa ? "بر اساس میانگین تخمینی" : "Based on average speed estimate");
          this._singleEstimateEl.show();
        } else {
          this._singleEstimateEl.hide();
        }
      }
      if (this.transcribeBtn) {
        this.transcribeBtn.disabled = this.isBusy;
        this.transcribeBtn.setText(
          estText
            ? (fa ? `تبدیل به متن (${estText})` : `Transcribe (${estText})`)
            : (fa ? "تبدیل به متن" : "Transcribe")
        );
      }
      return;
    }

    this._singleEstimateEl?.hide();
    const totalMb = (this.fileQueue.reduce((sum, it) => sum + (it.file?.size || 0), 0) / 1048576).toFixed(1);
    const durTag = totals.totalDurSec > 0 ? ` · ${totals.hasApprox ? "~" : ""}${formatSecondsClock(totals.totalDurSec)}` : "";
    const estTag = estText ? (fa ? ` · تخمین ${estText}` : ` · est ${estText}`) : "";
    this.fileNameEl?.setText(
      fa
        ? `${totals.count} فایل${durTag}${estTag} (${totalMb} MB) · دیدن صف`
        : `${totals.count} files${durTag}${estTag} (${totalMb} MB) · View queue`
    );
    if (this.transcribeBtn) {
      this.transcribeBtn.disabled = this.isBusy;
      this.transcribeBtn.setText(
        estText
          ? (fa ? `تبدیل ${totals.count} فایل (${estText})` : `Transcribe ${totals.count} files (${estText})`)
          : (fa ? `تبدیل ${totals.count} فایل به متن` : `Transcribe ${totals.count} files`)
      );
    }
  }

  afterQueueMutated() {
    if (!this.fileQueue.length) {
      this.clearFileQueue();
      return;
    }
    this.file = this.fileQueue[0].file;
    if (this.fileQueue.length === 1) {
      this.refreshFrontmatterHint();
      this.rangeEl?.show();
      this.loadAudioMetadata(this.file);
    } else {
      this.cleanupPreviewAudio();
      this.selectedRange = null;
      this.pendingRestoredRange = null;
      this.rangeEl?.hide();
      if (this.fmAudioPathHint) {
        this.fmAudioPathHint.setText(
          this.uiLanguage === "fa"
            ? "برای هر فایل به‌صورت جداگانه اعمال می‌شود"
            : "Applied per file automatically"
        );
      }
      if (this.copyVaultCheckbox) this.copyVaultCheckbox.disabled = false;
    }
    this.updateSummaryAndFooterUI();
    this.renderBatchQueuePanel();
    this.refreshVaultPickerList();
    this.scheduleDurationProbing();
  }

  clearFileQueue() {
    this.cleanupPreviewAudio();
    this.fileQueue = [];
    this.file = null;
    this.selectedRange = null;
    this.pendingRestoredRange = null;
    this.hasOnlyRestoredFile = false;
    this.rangeEl?.hide();
    this.refreshFrontmatterHint();
    this.updateSummaryAndFooterUI();
    this.renderBatchQueuePanel();
    this.refreshVaultPickerList();
  }

  /** @param {Iterable<File>} files
   * @param {{ append?: boolean; replace?: boolean; restored?: boolean; savedRange?: AvakFileRange | null; autoTab?: boolean; skipSingleCheck?: boolean }} [opts] */
  addFilesToQueue(files, opts = {}) {
    const incoming = Array.from(files || []).filter(Boolean);
    if (opts.replace) {
      this.fileQueue = [];
    }
    this.hasOnlyRestoredFile = Boolean(opts.restored && opts.replace);

    let added = 0;
    for (const f of incoming) {
      const exists = this.fileQueue.some(
        (item) =>
          item.file &&
          item.file.name === f.name &&
          item.file.size === f.size &&
          item.file.lastModified === f.lastModified
      );
      if (exists) continue;
      const cacheKey = this.getQueueItemCacheKey(f);
      const cachedDur = this._durationCache.get(cacheKey) || this.lookupHistoryDuration(f) || 0;
      if (cachedDur > 0) this._durationCache.set(cacheKey, cachedDur);
      this.fileQueue.push({
        id: `q-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        file: f,
        status: "pending",
        error: "",
        savedNotePath: "",
        transcript: "",
        wordTimings: null,
        durationSec: cachedDur,
        _durationProbed: cachedDur > 0,
        _probing: false,
        selectedForBulk: false,
      });
      added++;
      const pathInfo = resolveAudioPathInfo(this.app, f);
      if (!opts.restored && this.plugin?.recordFileHistory) {
        this.plugin.recordFileHistory(f, {
          vaultPath: pathInfo.vaultPath,
          localPath: pathInfo.localPath,
          lastRange: opts.savedRange ? { ...opts.savedRange } : null,
        });
      }
    }
    if (added > 0) this.refreshHistoryButtonCount();

    if (!this.fileQueue.length) {
      this.clearFileQueue();
      return;
    }

    if (this.queueSortBy !== "manual" && !this.isBusy) {
      this.sortQueueItems(false);
    }

    if (this.fileQueue.length === 1) {
      const file = this.fileQueue[0].file;
      this.file = file;
      this.selectedRange = opts.savedRange ? { ...opts.savedRange } : null;
      this.pendingRestoredRange = opts.savedRange ? { ...opts.savedRange } : null;
      if (this.plugin?.rememberAudioSession) {
        this.plugin.rememberAudioSession(file, this.selectedRange, this.includeTimestamps, this.addAudioToFrontmatter, this.copyFileToVault);
      }
      this.refreshFrontmatterHint();
      this.rangeEl?.show();
      this.rangeStartInput.value = this.selectedRange ? formatSecondsClock(this.selectedRange.start) : "";
      this.rangeEndInput.value = (this.selectedRange && Number.isFinite(this.selectedRange.end) && this.selectedRange.end !== Infinity)
        ? formatSecondsClock(this.selectedRange.end)
        : "";

      if (this.activeCheckpoint && this.isCheckpointMatchingFile(this.activeCheckpoint, file)) {
        this.crashPositionSec = Number(this.activeCheckpoint.lastPositionSec) || null;
        this.renderCheckpointBanner(this.activeCheckpoint);
      } else {
        this.crashPositionSec = null;
      }

      this.loadAudioMetadata(file);
      this.updateSummaryAndFooterUI();
      this.renderBatchQueuePanel();
      this.refreshVaultPickerList();
      return;
    }

    this.afterQueueMutated();
  }

  /** @param {number} index
   * @param {number} delta */
  moveQueueItem(index, delta) {
    if (this.isBusy) return;
    const nextIdx = index + delta;
    if (nextIdx < 0 || nextIdx >= this.fileQueue.length) return;
    this.queueSortBy = "manual";
    const [moved] = this.fileQueue.splice(index, 1);
    this.fileQueue.splice(nextIdx, 0, moved);
    this.file = this.fileQueue[0]?.file || null;
    this.renderBatchQueuePanel();
  }

  /** @param {string} id */
  removeQueueItem(id) {
    const targetItem = this.fileQueue.find((it) => it.id === id);
    if (!targetItem) return;
    if (targetItem.status === "active") return;
    this.hasOnlyRestoredFile = false;
    this.fileQueue = this.fileQueue.filter((item) => item.id !== id);
    this.afterQueueMutated();
  }

  removeSelectedQueueItems() {
    const before = this.fileQueue.length;
    this.fileQueue = this.fileQueue.filter((item) => !(item.selectedForBulk && item.status !== "active"));
    if (this.fileQueue.length === before) return;
    this.hasOnlyRestoredFile = false;
    this.afterQueueMutated();
  }

  renderBatchQueuePanel() {
    if (!this.batchPanelEl) return;
    const fa = this.uiLanguage === "fa";
    const prevListScroll = this.batchPanelEl.querySelector?.(".vt-batch-list")?.scrollTop || 0;
    this.batchPanelEl.empty();

    if (this.fileQueue.length < 1) {
      const emptyBox = this.batchPanelEl.createDiv({ cls: "vt-queue-empty" });
      emptyBox.createDiv({
        text: fa ? "هنوز فایلی در صف تبدیل قرار ندارد." : "No files in the transcription queue yet.",
      });
      const goBtn = emptyBox.createEl("button", {
        type: "button",
        text: fa ? "انتخاب فایل یا پوشه" : "Pick files or folder",
        cls: "mod-cta vt-mini-btn",
      });
      goBtn.addEventListener("click", () => this.switchModalTab("main"));
      return;
    }

    const totals = this.getQueueTotals();

    const summaryCard = this.batchPanelEl.createDiv({ cls: "vt-queue-summary-card" });
    const statsWrap = summaryCard.createDiv({ cls: "vt-queue-stats" });

    /** @param {string} label
     * @param {string} val
     * @param {string} [title] */
    const addStat = (label, val, title = "") => {
      const s = statsWrap.createDiv({ cls: "vt-queue-stat", attr: title ? { title } : {} });
      s.createSpan({ text: label, cls: "vt-queue-stat-label" });
      s.createSpan({ text: val, cls: "vt-queue-stat-val", attr: { dir: "auto" } });
    };

    addStat(fa ? "تعداد" : "Files", fa ? `${totals.count} فایل` : `${totals.count}`);
    addStat(
      fa ? "مدت کل" : "Duration",
      totals.totalDurSec > 0 ? `${totals.hasApprox ? "~" : ""}${formatSecondsClock(totals.totalDurSec)}` : "—"
    );
    const estLabel = this.isBusy ? (fa ? "تخمین باقی‌مانده" : "Remaining") : (fa ? "تخمین کل" : "Est. time");
    const estValSec = this.isBusy ? totals.remainingEstSec : totals.totalEstSec;
    const estTitle = totals.fromBenchmark
      ? (fa ? `محاسبه‌شده با سرعت قبلی (${totals.rtf}x)` : `Based on last benchmark (${totals.rtf}x)`)
      : (fa ? "تخمین اولیه بر اساس سرعت میانگین" : "Initial estimate based on average speed");
    addStat(
      estLabel,
      estValSec > 0 ? formatEstimateDuration(estValSec, fa) : (totals.probingCount > 0 ? (fa ? "در حال خواندن…" : "Reading…") : "—"),
      estTitle
    );

    const clearQueueBtn = summaryCard.createEl("button", {
      type: "button",
      text: fa ? "پاک کردن صف" : "Clear",
      cls: "vt-mini-btn",
    });
    clearQueueBtn.disabled = this.isBusy;
    clearQueueBtn.addEventListener("click", () => this.clearFileQueue());

    const outRow = this.batchPanelEl.createDiv({ cls: "vt-batch-output-row" });
    outRow.createSpan({
      text: fa ? "خروجی فایل‌ها:" : "Output mode:",
      cls: "vt-batch-output-label",
    });
    const outSelect = outRow.createEl("select", { cls: "vt-batch-output-select" });
    const optCombined = outSelect.createEl("option", {
      value: "note-and-save",
      text: fa
        ? "درج پشت‌سرهم در انتهای یادداشت فعلی (با عنوان هر فایل) + ذخیره مجزا"
        : "Append sequentially to end of active note (with headings) + auto-save",
    });
    const optSeparate = outSelect.createEl("option", {
      value: "separate-only",
      text: fa
        ? "فقط ذخیره هر فایل در یادداشت جداگانه (پوشه Avak)"
        : "Save each file as its own separate note only (Avak folder)",
    });
    if (this.batchOutputMode === "separate-only") optSeparate.selected = true;
    else optCombined.selected = true;
    outSelect.disabled = this.isBusy;
    outSelect.addEventListener("change", () => {
      this.batchOutputMode = outSelect.value || "note-and-save";
      if (this.plugin?.settings) {
        this.plugin.settings.batchOutputMode = this.batchOutputMode;
        this.plugin.saveData?.(this.plugin.settings)?.catch?.(() => {});
      }
    });

    if (this.fileQueue.length > 1) {
      const sortBar = this.batchPanelEl.createDiv({ cls: "vt-queue-toolbar" });
      sortBar.createSpan({ text: fa ? "ترتیب:" : "Sort:", cls: "vt-batch-output-label" });

      const sortSelect = sortBar.createEl("select", { cls: "vt-queue-sort-select" });
      const sortOpts = [
        ["manual", fa ? "دستی (ترتیب افزوده)" : "Manual"],
        ["duration", fa ? "مدت زمان" : "Duration"],
        ["name", fa ? "نام فایل" : "Name"],
        ["size", fa ? "حجم فایل" : "Size"],
        ["date", fa ? "تاریخ فایل" : "Date modified"],
        ["path", fa ? "مسیر پوشه" : "Folder path"],
      ];
      for (const [val, lbl] of sortOpts) {
        const o = sortSelect.createEl("option", { value: val, text: lbl });
        if (val === this.queueSortBy) o.selected = true;
      }
      sortSelect.disabled = this.isBusy;
      sortSelect.addEventListener("change", () => {
        this.queueSortBy = sortSelect.value || "manual";
        this.sortQueueItems(true);
      });

      const dirBtn = sortBar.createEl("button", {
        type: "button",
        cls: "vt-mini-btn vt-queue-sort-dir-btn",
        attr: {
          title: this.queueSortDir === "asc"
            ? (fa ? "صعودی (کلیک برای نزولی)" : "Ascending (click for descending)")
            : (fa ? "نزولی (کلیک برای صعودی)" : "Descending (click for ascending)"),
        },
      });
      setIcon(dirBtn, this.queueSortDir === "asc" ? "arrow-up-narrow-wide" : "arrow-down-wide-narrow");
      dirBtn.disabled = this.isBusy || this.queueSortBy === "manual";
      dirBtn.addEventListener("click", () => {
        this.queueSortDir = this.queueSortDir === "asc" ? "desc" : "asc";
        this.sortQueueItems(true);
      });

      const selectable = this.fileQueue.filter((it) => it.status !== "active");
      const selectedCount = selectable.filter((it) => it.selectedForBulk).length;
      const bulkBar = this.batchPanelEl.createDiv({ cls: "vt-queue-bulk-bar" });

      const toggleAllBtn = bulkBar.createEl("button", {
        type: "button",
        text: selectedCount === selectable.length && selectable.length > 0
          ? (fa ? "لغو انتخاب همه" : "Unselect all")
          : (fa ? "انتخاب همه" : "Select all"),
        cls: "vt-mini-btn",
      });
      toggleAllBtn.addEventListener("click", () => {
        const nextVal = !(selectedCount === selectable.length && selectable.length > 0);
        for (const it of selectable) it.selectedForBulk = nextVal;
        this.renderBatchQueuePanel();
      });

      if (selectedCount > 0) {
        const bulkDelBtn = bulkBar.createEl("button", {
          type: "button",
          text: fa ? `حذف انتخاب‌شده‌ها (${selectedCount})` : `Remove selected (${selectedCount})`,
          cls: "vt-mini-btn vt-queue-bulk-del",
        });
        bulkDelBtn.addEventListener("click", () => this.removeSelectedQueueItems());
      }
    }

    const listEl = this.batchPanelEl.createDiv({ cls: "vt-media-list is-compact vt-batch-list" });
    /** @type {Record<string, string>} */
    const statusLabels = {
      pending: fa ? "در انتظار" : "Pending",
      active: fa ? "در حال تبدیل…" : "Transcribing…",
      done: fa ? "تکمیل شد" : "Done",
      error: fa ? "خطا" : "Failed",
      cancelled: fa ? "متوقف" : "Stopped",
    };

    this.fileQueue.forEach((item, idx) => {
      const f = item.file;
      const isVideo = Boolean(f?.type?.startsWith("video/") || /\.(mp4|mov|m4v|webm|mkv|3gp|3gpp)$/i.test(f?.name || ""));
      const isActive = item.status === "active";
      const estInfo = this.getItemEstimateInfo(item, this.fileQueue.length === 1);
      const row = listEl.createDiv({ cls: `vt-batch-item is-${item.status}` });

      if (this.fileQueue.length > 1) {
        const cb = row.createEl("input", {
          type: "checkbox",
          cls: "vt-batch-checkbox",
          attr: { "aria-label": fa ? `انتخاب ${f?.name || ""}` : `Select ${f?.name || ""}` },
        });
        cb.checked = Boolean(item.selectedForBulk);
        cb.disabled = isActive;
        cb.addEventListener("change", () => {
          item.selectedForBulk = Boolean(cb.checked);
          this.renderBatchQueuePanel();
        });
      }

      row.createSpan({ text: String(idx + 1), cls: "vt-batch-index", attr: { dir: "ltr" } });

      const iconBox = row.createSpan({ cls: "vt-media-item-icon" + (isVideo ? " is-video" : "") });
      setIcon(iconBox, isVideo ? "file-video" : "file-audio");

      const info = row.createDiv({ cls: "vt-batch-item-info" });
      info.createSpan({
        text: f?.name || "audio",
        cls: "vt-media-item-name",
        attr: { dir: "auto", title: f?.name || "" },
      });
      const meta = info.createDiv({ cls: "vt-batch-item-meta" });
      if (estInfo.durSec > 0) {
        meta.createSpan({
          text: `${estInfo.isApproxDur ? "~" : ""}${formatSecondsClock(estInfo.durSec)}`,
          cls: "vt-media-meta-chip",
          attr: { dir: "ltr", title: fa ? "مدت فایل" : "Media duration" },
        });
      }
      if (estInfo.estSec > 0) {
        meta.createSpan({
          text: fa ? `⏱ ${formatEstimateDuration(estInfo.estSec, true)}` : `⏱ ${formatEstimateDuration(estInfo.estSec, false)}`,
          cls: "vt-batch-est-chip",
          attr: { dir: "auto", title: fa ? "زمان تقریبی تبدیل" : "Estimated transcription time" },
        });
      }
      if (f?.size > 0) {
        meta.createSpan({
          text: `${(f.size / 1048576).toFixed(1)} MB`,
          cls: "vt-media-meta-chip",
          attr: { dir: "ltr" },
        });
      }
      meta.createSpan({
        text: statusLabels[item.status] || item.status,
        cls: `vt-batch-status is-${item.status}`,
      });
      if (item.error) {
        meta.createSpan({ text: item.error.slice(0, 60), cls: "vt-batch-err-hint" });
      }

      const ctrls = row.createDiv({ cls: "vt-batch-item-ctrls" });
      if (!this.isBusy && idx > 0) {
        const upBtn = ctrls.createEl("button", {
          type: "button",
          cls: "vt-batch-ctrl-btn",
          attr: { title: fa ? "بالا بردن" : "Move up", "aria-label": fa ? "بالا بردن" : "Move up" },
        });
        setIcon(upBtn, "chevron-up");
        upBtn.addEventListener("click", () => this.moveQueueItem(idx, -1));
      }
      if (!this.isBusy && idx < this.fileQueue.length - 1) {
        const downBtn = ctrls.createEl("button", {
          type: "button",
          cls: "vt-batch-ctrl-btn",
          attr: { title: fa ? "پایین آوردن" : "Move down", "aria-label": fa ? "پایین آوردن" : "Move down" },
        });
        setIcon(downBtn, "chevron-down");
        downBtn.addEventListener("click", () => this.moveQueueItem(idx, 1));
      }
      if (!isActive) {
        const rmBtn = ctrls.createEl("button", {
          type: "button",
          cls: "vt-batch-ctrl-btn is-del",
          attr: { title: fa ? "حذف از صف" : "Remove from queue", "aria-label": fa ? "حذف از صف" : "Remove from queue" },
        });
        setIcon(rmBtn, "trash-2");
        rmBtn.addEventListener("click", () => this.removeQueueItem(item.id));
      }
    });

    listEl.scrollTop = prevListScroll;
  }

  async transferTextToNote() {
    const fa = this.uiLanguage === "fa";
    const value = this.transcriptInput.value.replace(/\\n/g, "\n").trim();
    if (!value) return;
    const appendTarget = this.target ? { ...this.target, appendToEnd: true } : null;
    let inserted = false;
    if (appendTarget?.filePath) {
      const res = await insertIntoPinnedTarget(this.app, appendTarget, value, { appendToEnd: true, newBlock: true });
      inserted = Boolean(res?.inserted);
    } else if (appendTarget) {
      inserted = insertAtCapturedTarget(appendTarget, value, this.uiLanguage, this.app, { appendToEnd: true, newBlock: true });
    }
    if (!inserted) {
      try {
        await navigator.clipboard.writeText(value);
        avakNotice(fa ? "یادداشت فعالی باز نبود؛ متن کپی شد." : "No active note; transcript copied.");
      } catch {
        avakNotice(fa ? "یادداشت فعالی وجود ندارد." : "No active note.");
      }
      return;
    }
    const targetPath = this.target?.filePath || this.app?.workspace?.getActiveFile?.()?.path || "";
    if (targetPath && this.file) {
      let copiedVaultPath = "";
      if (this.copyFileToVault) {
        const copyRes = await copyMediaFileToVault(this.app, this.file, this.plugin?.settings?.audioSaveFolder || "Avak/Audio");
        if (copyRes.vaultPath) copiedVaultPath = copyRes.vaultPath;
      }
      const pathInfo = resolveAudioPathInfo(this.app, this.file, copiedVaultPath);
      if (this.plugin?.rememberAudioSession && this.plugin?.bindAudioToNote) {
        const rem = this.plugin.rememberAudioSession(this.file, this.selectedRange, this.includeTimestamps, this.addAudioToFrontmatter, this.copyFileToVault);
        this.plugin.bindAudioToNote(targetPath, {
          vaultPath: pathInfo.vaultPath,
          localPath: pathInfo.localPath,
          sessionId: rem?.sessionId || "",
          title: this.file.name || "audio",
        });
      }
      if (this.addAudioToFrontmatter && pathInfo.frontmatterValue) {
        await writeAudioPathToNoteFrontmatter(
          this.app,
          targetPath,
          pathInfo.frontmatterValue,
          this.plugin?.settings?.frontmatterAudioKey || "audio"
        );
      }
      if (this.fileQueue.length <= 1 && this.lastWordTimings?.length && this.plugin?.saveWordTimingsForNote) {
        await this.plugin.saveWordTimingsForNote(targetPath, this.lastWordTimings, { merge: Boolean(this.selectedRange) });
      }
      if (this.fileQueue.length > 1 && this.plugin?.bindSectionAudioToNote) {
        for (const qItem of this.fileQueue) {
          const qf = qItem?.file;
          if (!qf) continue;
          const qBase = String(qf.name || "").replace(/\.[^.]+$/, "");
          const qInfo = resolveAudioPathInfo(this.app, qf);
          const qSid = this.plugin.registerSessionMedia?.(qf) || "";
          this.plugin.bindSectionAudioToNote(targetPath, qBase, {
            vaultPath: qInfo.vaultPath,
            localPath: qInfo.localPath,
            sessionId: qSid,
            title: qf.name || qBase,
          });
          if (qItem.wordTimings?.length && this.plugin?.saveWordTimingsForNote) {
            await this.plugin.saveWordTimingsForNote(targetPath, qItem.wordTimings, {
              sectionKey: qBase,
              merge: false,
            });
          }
        }
      }
    }
    avakNotice(fa ? "متن به یادداشت منتقل شد." : "Transferred to note.");
  }

  stripTimestampsInPreview() {
    const fa = this.uiLanguage === "fa";
    const val = this.transcriptInput?.value || "";
    const { text, removed } = stripAvakTimestamps(val);
    if (!removed) {
      avakNotice(fa ? "برچسب زمانی‌ای در متن پیدا نشد." : "No timestamps found in text.");
      return;
    }
    this.transcriptInput.value = text;
    this.syncPreviewActionButtons();
    avakNotice(
      fa ? `${removed} برچسب زمانی از متن حذف شد.` : `Removed ${removed} timestamp(s) from text.`,
      { type: "success" }
    );
  }

  async copyTranscript() {
    const fa = this.uiLanguage === "fa";
    const value = this.transcriptInput.value.trim();
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      avakNotice(fa ? "متن کپی شد." : "Copied.");
    } catch {
      avakNotice(fa ? "خطا در کپی کردن." : "Clipboard unavailable.");
    }
  }

  togglePauseTranscription() {
    if (!this.isBusy) return;
    const fa = this.uiLanguage === "fa";
    const paused = this.recognition.toggleFilePause();
    if (this.pauseBtn) {
      this.pauseBtn.setText(paused ? (fa ? "ادامه" : "Resume") : (fa ? "توقف موقت" : "Pause"));
    }
    if (this.statusEl) {
      this.statusEl.setText(paused ? (fa ? "متوقف موقت" : "Paused") : (fa ? "در حال تبدیل…" : "Transcribing…"));
    }
  }

  stopTranscriptionNow() {
    const fa = this.uiLanguage === "fa";
    this.batchCancelled = true;
    this.recognition.cancelFileTranscription();
    if (this.pauseBtn) {
      this.pauseBtn.disabled = true;
      this.pauseBtn.setText(fa ? "توقف موقت" : "Pause");
    }
    this.stopBtn.disabled = true;
    this.isBusy = false;
    this.chooseBtn.disabled = false;
    if (this.langSelect) this.langSelect.disabled = false;
    this.transcribeBtn.disabled = !this.file;
    this.progressFillEl.removeClass("is-indeterminate");
    this.statusEl.setText(fa ? "متوقف شد" : "Stopped");
    this.syncPreviewActionButtons();
  }

  async transcribeBatchQueue() {
    if (this.fileQueue.length < 1 || this.isBusy) return;
    const fa = this.uiLanguage === "fa";
    const total = this.fileQueue.length;

    // حالت درج مستقیم / پس‌زمینه: بستن مودال و اجرای صف در نوار شناور
    if (this.options.autoInsertToNote && typeof this.options.onStartBatchBackground === "function") {
      const filesToRun = this.fileQueue.map((item) => item.file);
      const langToRun = this.language;
      const targetToRun = this.target;
      const includeTs = this.includeTimestamps;
      const addAudioFm = this.addAudioToFrontmatter;
      const copyToVault = this.copyFileToVault;
      const outputMode = this.batchOutputMode || "note-and-save";
      const onStartBatchBg = this.options.onStartBatchBackground;

      // در موبایل اگر مجموع حجم فایل‌ها <= 150MB باشد، بافرها پیش‌خوانی می‌شوند تا URIها پس از بستن مودال منقضی نشوند
      let preloadedBuffers = null;
      const totalBytes = filesToRun.reduce((s, f) => s + (f?.size || 0), 0);
      if (isMobilePlatform() && totalBytes <= 150 * 1024 * 1024) {
        try {
          this.isBusy = true;
          this.transcribeBtn.disabled = true;
          if (this.statusEl) this.statusEl.setText(fa ? `در حال آماده‌سازی ${total} فایل…` : `Reading ${total} files…`);
          preloadedBuffers = [];
          for (const f of filesToRun) {
            preloadedBuffers.push(await readFileAsArrayBuffer(f));
          }
        } catch {
          preloadedBuffers = null;
        } finally {
          this.isBusy = false;
          this.transcribeBtn.disabled = false;
        }
      }

      this.close();
      onStartBatchBg(filesToRun, langToRun, targetToRun, {
        includeTimestamps: includeTs,
        addAudioToFrontmatter: addAudioFm,
        copyFileToVault: copyToVault,
        batchOutputMode: outputMode,
        preloadedBuffers,
      });
      return;
    }

    // حالت با تأیید / پیش‌نمایش درون مودال
    this.isBusy = true;
    this.batchCancelled = false;
    this.transcribeBtn.disabled = true;
    this.chooseBtn.disabled = true;
    if (this.langSelect) this.langSelect.disabled = true;
    if (this.pauseBtn) {
      this.pauseBtn.disabled = false;
      this.pauseBtn.setText(fa ? "توقف موقت" : "Pause");
    }
    this.stopBtn.disabled = false;
    this.transferBtn.disabled = true;
    this.copyBtn.disabled = true;
    if (this.stripTsBtn) this.stripTsBtn.disabled = true;
    this.errorEl.hide();
    this.savedNoteBadge.hide();
    this.transcriptInput.value = "";
    this.progressFillEl.addClass("is-indeterminate");
    this.progressFillEl.setCssStyles({ width: "0%" });
    this.progressContainerEl.show();

    for (const it of this.fileQueue) {
      it.status = "pending";
      it.error = "";
      it.savedNotePath = "";
      it.transcript = "";
      it.wordTimings = null;
    }
    if (this.activeTab !== "queue") this.switchModalTab("queue");
    this.renderBatchQueuePanel();

    let succeeded = 0;
    let failed = 0;
    /** @type {Array<{ title: string; text: string }>} */
    const completedSections = [];

    try {
      let processedIdx = 0;
      while (!this.batchCancelled) {
        const nextIdx = this.fileQueue.findIndex((it) => it.status === "pending");
        if (nextIdx === -1) break;
        const item = this.fileQueue[nextIdx];
        const totalNow = processedIdx + this.fileQueue.filter((it) => it.status === "pending").length;
        const f = item.file;
        const baseName = String(f?.name || `audio-${processedIdx + 1}`).replace(/\.[^.]+$/, "");
        item.status = "active";
        this.renderBatchQueuePanel();
        if (this.statusEl) {
          this.statusEl.setText(fa ? `فایل ${processedIdx + 1} از ${totalNow}: ${f.name}` : `File ${processedIdx + 1}/${totalNow}: ${f.name}`);
        }
        this.progressLabelEl.setText(fa ? `[${processedIdx + 1}/${totalNow}] آماده‌سازی ${f.name}…` : `[${processedIdx + 1}/${totalNow}] Preparing ${f.name}…`);

        try {
          let fileText = "";
          await this.recognition.transcribeFile(f, this.language, null, {
            includeTimestamps: this.includeTimestamps,
            addAudioToFrontmatter: this.addAudioToFrontmatter,
            copyFileToVault: this.copyFileToVault,
            targetNotePath: "",
            onStatus: (status) => {
              if (this.statusEl) this.statusEl.setText(`[${processedIdx + 1}/${totalNow}] ${status}`);
            },
            onDownloadProgress: (progress) => {
              if (!progress) return;
              this.progressFillEl.removeClass("is-indeterminate");
              this.progressLabelEl.setText(`${progress.assetLabel} (${progress.percent}%)`);
              this.progressFillEl.setCssStyles({ width: `${progress.percent}%` });
            },
            onFileProgress: (progress) => {
              this.progressFillEl.removeClass("is-indeterminate");
              const curTotal = Math.max(1, processedIdx + this.fileQueue.filter((it) => it.status === "pending" || it.status === "active").length);
              const overallPct = Math.min(100, Math.round(((processedIdx + (progress.percent || 0) / 100) / curTotal) * 100));
              this.progressLabelEl.setText(
                fa
                  ? `[${processedIdx + 1}/${curTotal}] ${f.name} · ${progress.percent}٪ (کل ${overallPct}٪)`
                  : `[${processedIdx + 1}/${curTotal}] ${f.name} · ${progress.percent}% (overall ${overallPct}%)`
              );
              this.progressFillEl.setCssStyles({ width: `${overallPct}%` });
            },
            onTranscriptUpdate: (committed, partial) => {
              const liveText = [committed, partial].filter(Boolean).join(" ").trim();
              const prefix = completedSections.join("\n\n");
              const curBlock = liveText ? `### ${baseName}\n\n${liveText}` : "";
              this.transcriptInput.value = [prefix, curBlock].filter(Boolean).join("\n\n");
              this.transcriptInput.scrollTop = this.transcriptInput.scrollHeight;
            },
            onError: (msg, info) => {
              if (info?.isCancelled) this.batchCancelled = true;
              item.error = msg || "";
            },
            onComplete: (text, savedNotePath, wordTimings) => {
              fileText = String(text || "").trim();
              item.transcript = fileText;
              item.savedNotePath = savedNotePath || "";
              item.wordTimings = Array.isArray(wordTimings) ? wordTimings : null;
            },
          });

          item.status = "done";
          succeeded++;
          processedIdx++;
          if (fileText) {
            completedSections.push(`### ${baseName}\n\n${fileText}`);
            this.transcriptInput.value = completedSections.join("\n\n");
            this.transcriptInput.scrollTop = this.transcriptInput.scrollHeight;
          }
          this.renderBatchQueuePanel();
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg === "cancelled" || this.batchCancelled) {
            this.batchCancelled = true;
            item.status = "cancelled";
            for (const rem of this.fileQueue) {
              if (rem.status === "pending") rem.status = "cancelled";
            }
            break;
          }
          failed++;
          processedIdx++;
          item.status = "error";
          item.error = msg;
          this.renderBatchQueuePanel();
          avakNotice(
            fa ? `خطا در تبدیل «${f.name}» (ادامه با فایل بعدی): ${msg}` : `Failed "${f.name}" (continuing): ${msg}`,
            { type: "warning", duration: 4500 }
          );
        }
      }

      if (this.batchCancelled) {
        for (const rem of this.fileQueue) {
          if (rem.status === "pending") rem.status = "cancelled";
        }
      }

      this.updateSummaryAndFooterUI();
      this.renderBatchQueuePanel();
      this.syncPreviewActionButtons();
      const totalDone = succeeded + failed;
      const summaryText = this.batchCancelled
        ? (fa ? `متوقف شد (${succeeded} از ${totalDone} فایل تکمیل شد)` : `Stopped (${succeeded}/${totalDone} completed)`)
        : (fa
            ? `تکمیل شد: ${succeeded} از ${totalDone} فایل${failed ? ` (${failed} خطا)` : ""}`
            : `Complete: ${succeeded}/${totalDone} files${failed ? ` (${failed} failed)` : ""}`);
      if (this.statusEl) this.statusEl.setText(summaryText);
      avakNotice(summaryText, { type: failed ? "warning" : "success" });
    } finally {
      this.isBusy = false;
      if (this.chooseBtn) this.chooseBtn.disabled = false;
      if (this.langSelect) this.langSelect.disabled = false;
      if (this.transcribeBtn) this.transcribeBtn.disabled = this.fileQueue.length === 0;
      if (this.pauseBtn) {
        this.pauseBtn.disabled = true;
        this.pauseBtn.setText(fa ? "توقف موقت" : "Pause");
      }
      if (this.stopBtn) this.stopBtn.disabled = true;
      if (this.progressFillEl) this.progressFillEl.removeClass("is-indeterminate");
      this.progressContainerEl?.hide();
      this.renderBatchQueuePanel();
    }
  }

  async transcribeSelectedFile() {
    if (this.fileQueue.length > 1) {
      await this.transcribeBatchQueue();
      return;
    }
    if (!this.file || this.isBusy) return;
    this.stopPreviewPlayback();
    if (!this.syncRangeFromInputs(true)) return;

    // در حالت درج مستقیم: ابتدا بایت‌های فایل خوانده می‌شوند (برای جلوگیری از خطای Android WebView پس از بستن مودال) و سپس تبدیل در پس‌زمینه ادامه می‌یابد
    if (this.options.autoInsertToNote && typeof this.options.onStartBackground === "function") {
      const fa = this.uiLanguage === "fa";
      const fileToRun = this.file;
      const rangeToRun = this.selectedRange ? { ...this.selectedRange } : null;
      const langToRun = this.language;
      const targetToRun = this.target;
      const includeTs = this.includeTimestamps;
      const addAudioFm = this.addAudioToFrontmatter;
      const copyToVault = this.copyFileToVault;
      const onStartBg = this.options.onStartBackground;

      let preloadedBuffer = null;
      try {
        this.isBusy = true;
        this.transcribeBtn.disabled = true;
        if (this.statusEl) this.statusEl.setText(fa ? "در حال خواندن فایل…" : "Reading file…");
        preloadedBuffer = await readFileAsArrayBuffer(fileToRun);
      } catch (readErr) {
        this.isBusy = false;
        this.transcribeBtn.disabled = false;
        const msg = readErr instanceof Error ? readErr.message : String(readErr || "");
        avakNotice(fa ? `خواندن فایل ناموفق بود: ${msg}` : `Failed to read file: ${msg}`, { type: "error", duration: 6000 });
        return;
      }
      this.isBusy = false;
      this.close();
      onStartBg(fileToRun, langToRun, rangeToRun, targetToRun, {
        includeTimestamps: includeTs,
        addAudioToFrontmatter: addAudioFm,
        copyFileToVault: copyToVault,
        preloadedBuffer,
      });
      return;
    }

    this.isBusy = true;
    this.transcribeBtn.disabled = true;
    this.chooseBtn.disabled = true;
    if (this.langSelect) this.langSelect.disabled = true;
    if (this.pauseBtn) {
      this.pauseBtn.disabled = false;
      this.pauseBtn.setText(this.uiLanguage === "fa" ? "توقف موقت" : "Pause");
    }
    this.stopBtn.disabled = false;
    this.transferBtn.disabled = true;
    this.copyBtn.disabled = true;
    if (this.stripTsBtn) this.stripTsBtn.disabled = true;
    this.errorEl.hide();
    this.savedNoteBadge.hide();
    this.renderCheckpointBanner(null);
    this.crashPositionSec = null;
    this.updateCrashMarker();
    this.transcriptInput.value = "";
    const fa = this.uiLanguage === "fa";

    this.progressLabelEl.setText(fa ? "آماده‌سازی…" : "Preparing…");
    this.progressFillEl.addClass("is-indeterminate");
    this.progressFillEl.setCssStyles({ width: "0%" });
    this.progressContainerEl.show();

    let failedWithCrash = false;
    let completedSavedPath = null;

    try {
      await this.recognition.transcribeFile(this.file, this.language, this.selectedRange, {
        includeTimestamps: this.includeTimestamps,
        addAudioToFrontmatter: this.addAudioToFrontmatter,
        copyFileToVault: this.copyFileToVault,
        targetNotePath: this.options.autoInsertToNote
          ? (this.target?.filePath || this.app?.workspace?.getActiveFile?.()?.path || "")
          : "",
        targetRef: this.options.autoInsertToNote ? this.target : null,
        onStatus: (status) => { if (this.statusEl) this.statusEl.setText(status); },
        onDownloadProgress: (progress) => {
          if (!progress) { this.progressContainerEl.hide(); return; }
          this.progressFillEl.removeClass("is-indeterminate");
          const loaded = (progress.loadedBytes / 1048576).toFixed(1);
          const total = (progress.totalBytes / 1048576).toFixed(1);
          const asset = Object.values(TINYASR_ASSETS).find((item) => item.label === progress.assetLabel);
          const label = fa && asset?.labelFa ? asset.labelFa : progress.assetLabel;
          this.progressLabelEl.setText(`${label}: ${loaded}/${total} MB (${progress.percent}%)`);
          this.progressFillEl.setCssStyles({ width: `${progress.percent}%` });
          this.progressContainerEl.show();
        },
        onFileProgress: (progress) => {
          this.progressFillEl.removeClass("is-indeterminate");
          const curClock = formatSecondsClock(progress.currentPositionSec ?? progress.processedSeconds);
          const endClock = formatSecondsClock(progress.rangeEndSec ?? progress.totalSeconds);
          this.progressLabelEl.setText(
            fa
              ? `تبدیل تا ${curClock} از ${endClock} (${progress.percent}٪)`
              : `Transcribed to ${curClock} / ${endClock} (${progress.percent}%)`
          );
          this.progressFillEl.setCssStyles({ width: `${progress.percent}%` });
          this.progressContainerEl.show();
        },
        onTranscriptUpdate: (committed, partial) => {
          const text = [committed, partial].filter(Boolean).join(" ").trim();
          this.transcriptInput.value = text;
          this.transcriptInput.scrollTop = this.transcriptInput.scrollHeight;
        },
        onError: (message, crashInfo) => {
          failedWithCrash = true;
          if (this.errorEl) {
            this.errorEl.setText(message);
            this.errorEl.show();
          }
          if (crashInfo) {
            this.activeCheckpoint = crashInfo;
            this.crashPositionSec = Number(crashInfo.lastPositionSec) || null;
            this.updateCrashMarker();
            this.renderCheckpointBanner(crashInfo);
            if (crashInfo.savedNotePath && this.savedNoteBadge) {
              this.savedNoteBadge.setText(
                fa ? `متن ناقص ذخیره شد: ${crashInfo.savedNotePath}` : `Partial saved: ${crashInfo.savedNotePath}`
              );
              this.savedNoteBadge.show();
            }
          }
        },
        onComplete: (text, savedNotePath, wordTimings) => {
          this.transcriptInput.value = text;
          this.lastWordTimings = Array.isArray(wordTimings) ? wordTimings : null;
          completedSavedPath = savedNotePath || null;
          this.activeCheckpoint = null;
          this.crashPositionSec = null;
          this.updateCrashMarker();
          this.renderCheckpointBanner(null);
          if (savedNotePath) {
            this.savedNoteBadge.setText(fa ? `ذخیره شد: ${savedNotePath}` : `Saved: ${savedNotePath}`);
            this.savedNoteBadge.show();
          }
        },
      });
      const finalValue = this.transcriptInput.value.trim();
      const hasText = Boolean(finalValue);
      this.syncPreviewActionButtons();
      this.statusEl.setText(hasText ? (fa ? "تکمیل شد" : "Complete") : (fa ? "متنی یافت نشد" : "No speech detected"));
      if (hasText && this.options.autoInsertToNote) {
        let inserted = false;
        if (this.target?.filePath) {
          const res = await insertIntoPinnedTarget(this.app, this.target, finalValue, { appendToEnd: true, newBlock: true });
          inserted = Boolean(res?.inserted);
        } else {
          inserted = insertAtCapturedTarget(this.target, finalValue, this.uiLanguage, this.app, { appendToEnd: true, newBlock: true });
        }
        if (inserted) {
          const notes = [fa ? "متن مستقیم به یادداشت منتقل شد" : "Transcript inserted into note"];
          if (completedSavedPath) {
            notes.push(fa ? `ذخیره در ${completedSavedPath}` : `Saved to ${completedSavedPath}`);
          }
          avakNotice(notes.join(" · "));
          this.close();
          return;
        } else {
          avakNotice(
            fa
              ? "یادداشت فعالی باز نبود؛ متن در کادر پیش‌نمایش باقی ماند."
              : "No active note found; transcript kept in preview box."
          );
        }
      }
    } catch (error) {
      failedWithCrash = true;
      const message = error instanceof Error ? error.message : String(error);
      if (message !== "cancelled" && this.errorEl && !this.errorEl.textContent) {
        this.errorEl.setText(message);
        this.errorEl.show();
      }
      const posClock = Number.isFinite(this.crashPositionSec) ? formatSecondsClock(this.crashPositionSec) : "";
      this.statusEl.setText(
        posClock
          ? (fa ? `متوقف در ${posClock}` : `Stopped at ${posClock}`)
          : (fa ? "متوقف / خطا" : "Stopped / Failed")
      );
      this.syncPreviewActionButtons();
    } finally {
      this.isBusy = false;
      if (this.chooseBtn) this.chooseBtn.disabled = false;
      if (this.langSelect) this.langSelect.disabled = false;
      if (this.transcribeBtn) this.transcribeBtn.disabled = !this.file;
      if (this.pauseBtn) {
        this.pauseBtn.disabled = true;
        this.pauseBtn.setText(this.uiLanguage === "fa" ? "توقف موقت" : "Pause");
      }
      if (this.stopBtn) this.stopBtn.disabled = true;
      if (this.progressFillEl) this.progressFillEl.removeClass("is-indeterminate");
      if (this.progressContainerEl && !failedWithCrash) this.progressContainerEl.hide();
    }
  }

  onClose() {
    this._modalClosed = true;
    if (this.mobileKbWatcher) {
      this.mobileKbWatcher.dispose();
      this.mobileKbWatcher = null;
    }
    const container = /** @type {HTMLElement | null} */ (this.modalEl?.closest?.(".modal-container") || null);
    if (container) {
      container.setCssStyles({ alignItems: "" });
      container.setCssStyles({ paddingTop: "" });
    }
    this.cleanupPreviewAudio();
    this.batchCancelled = true;
    if (this.isBusy) this.recognition.cancelFileTranscription();
    if (this.transcriptInput) this.transcriptInput.value = "";
    this.fileQueue = [];
    this.file = null;
    this.contentEl.empty();
  }
}
