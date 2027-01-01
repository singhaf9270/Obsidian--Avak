import { setIcon } from "obsidian";
import { AVAK_HIGHLIGHT_COLORS, MEDIA_EXTENSIONS_RE } from "../../constants/app.js";
import { applyAvakHighlightColorToDom } from "../../sync/playback-highlighter.js";
import { createMediaFileItem } from "../components/media-file-item.js";
import { createAvakInteractiveSeekbar } from "../components/seekbar.js";
import { createAvakVolumeControl } from "../components/volume-control.js";
import { safeNormalizePath } from "../../utils/folder-filter.js";
import {
  copyMediaFileToVault,
  getMediaFileAcceptAttr,
  guessMediaMimeType,
  loadDesktopFileBuffer,
  makeVisuallyHiddenFileInput,
  resolveAudioPathInfo,
  writeAudioPathToNoteFrontmatter,
} from "../../utils/media.js";
import { avakNotice } from "../../utils/notice.js";
import {
  attachMobileKeyboardWatcher,
  getMobileSafeRect,
  isMobilePlatform,
  syncAvakFloatingStack,
} from "../../utils/platform.js";
import { formatSecondsClock } from "../../utils/time.js";

export class AvakMiniPlayer {
  /** @param {ObsidianApp} app
   * @param {AvakPluginLike} plugin */
  constructor(app, plugin) {
    this.app = app;
    this.plugin = plugin;
    /** @type {HTMLDivElement | null} */
    this.barEl = null;
    /** @type {HTMLMediaElement | null} */
    this.mediaEl = null;
    /** @type {string | null} */
    this.objectUrl = null;
    this.currentKey = "";
    this.currentNotePath = "";
    this.currentSectionKey = "";
    this.currentTargetSec = 0;
    this.playbackRates = [1, 1.25, 1.5, 2, 0.75];
    this.rateIndex = 0;
    this.currentIsVideo = false;
    this.miniVideoVisible = true;
    /** @type {HTMLDivElement | null} */
    this.videoStageEl = null;
    /** @type {HTMLButtonElement | null} */
    this.videoToggleBtn = null;
    /** @type {AvakSeekbarController | null} */
    this.seekbarCtrl = null;
    this.pendingSeekSec = 0;
    this.shouldAutoPlay = true;
    /** @type {HTMLDivElement | null} */
    this.pickerDrawer = null;
    /** @type {HTMLInputElement | null} */
    this.switcherInput = null;
    /** @type {HTMLDivElement | null} */
    this.syncRow = null;
    this.syncRowExpanded = false;
    this.collapsed = false;
    this.vaultPickerOpen = false;
    this.isMobile = isMobilePlatform();
    this.boundDesktopResize = () => syncAvakFloatingStack();
    /** @type {AvakMobileKeyboardWatcher | null} */
    this.mobileKbWatcher = null;
    /** @type {number | null} */
    this.hlTickerRaf = null;
    this.hlLastTickAt = 0;
    this.saveToFrontmatterChecked = true;
    this.copyToVaultChecked = false;
  }

  get fa() {
    return (this.plugin?.settings?.uiLanguage || "fa") === "fa";
  }

  get isOpen() {
    return Boolean(this.barEl && this.barEl.isConnected);
  }

  getCurrentSeconds() {
    if (this.mediaEl && Number.isFinite(this.mediaEl.currentTime)) {
      return Math.max(0, Math.floor(this.mediaEl.currentTime));
    }
    return Math.max(0, Math.floor(this.currentTargetSec || 0));
  }

  hasLoadedMedia() {
    return Boolean(this.mediaEl && this.mediaEl.src);
  }

  /** @param {AvakMobileBounds | null} [bounds] */
  syncMobileLayout(bounds = null) {
    if (!this.barEl) return;
    if (!this.isMobile) {
      syncAvakFloatingStack();
      return;
    }
    const rect = bounds || getMobileSafeRect();
    const kbOpen = Boolean(rect.kbOpen);
    this.barEl.classList.add("is-mobile");
    this.barEl.classList.toggle("is-mobile-kb-open", kbOpen);

    if (this.syncRow) {
      const showSync = !this.collapsed && this.hasLoadedMedia() && (!kbOpen || this.syncRowExpanded);
      this.syncRow.setCssStyles({ display: showSync ? "flex" : "none" });
    }
    syncAvakFloatingStack(rect);
  }

  /** @param {boolean | null} [forceState] */
  toggleCollapsed(forceState = null) {
    if (!this.barEl) return;
    this.collapsed = forceState !== null ? Boolean(forceState) : !this.collapsed;
    this.barEl.classList.toggle("is-collapsed", this.collapsed);
    if (this.collapseBtn) {
      this.collapseBtn.empty();
      setIcon(this.collapseBtn, this.collapsed ? "chevron-up" : "chevron-down");
      this.collapseBtn.title = this.collapsed
        ? (this.fa ? "گسترش پخش‌کننده" : "Expand player")
        : (this.fa ? "جمع کردن پخش‌کننده (حالت فشرده)" : "Collapse player (compact strip)");
      this.collapseBtn.setAttribute("aria-label", this.collapseBtn.title);
    }
    if (this.collapsed && this.pickerDrawer) {
      this.pickerDrawer.setCssStyles({ display: "none" });
    }
    if (this.videoStageEl) {
      this.videoStageEl.setCssStyles({ display: (!this.collapsed && this.currentIsVideo && this.miniVideoVisible) ? "flex" : "none" });
    }
    if (this.syncRow) {
      const showSync = !this.collapsed && this.hasLoadedMedia() && (!this.isMobile || this.syncRowExpanded);
      this.syncRow.setCssStyles({ display: showSync ? "flex" : "none" });
    }
    if (this.isMobile) this.mobileKbWatcher?.sync();
    else syncAvakFloatingStack();
  }

  /** @param {AvakMiniPlayerOpenOptions} [opts] */
  async openAndPlay({
    file = "",
    localPath = "",
    sid = "",
    directUrl = "",
    time = 0,
    title = "",
    notePath = "",
    sectionKey = "",
    fromFrontmatter = false,
    autoPlay = true,
    openChooser = false,
    reviewMode = false,
  } = {}) {
    const fa = this.fa;
    const targetSec = Math.max(0, Number(time) || 0);
    this.currentTargetSec = targetSec;
    this.shouldAutoPlay = Boolean(autoPlay);
    this.currentNotePath = notePath || this.app?.workspace?.getActiveFile?.()?.path || "";
    this.currentSectionKey = sectionKey ? String(sectionKey) : "";
    this.saveToFrontmatterChecked = this.plugin?.settings?.addAudioPathToFrontmatter !== false;
    this.copyToVaultChecked = Boolean(this.plugin?.settings?.copyAudioToVaultByDefault);

    let srcUrl = "";
    let displayTitle = title || "";
    let isVideo = false;
    let resolvedKey = "";

    if (file) {
      const normalized = safeNormalizePath(file);
      const tfile = normalized ? this.app?.vault?.getAbstractFileByPath?.(normalized) : null;
      if (tfile && typeof this.app.vault.getResourcePath === "function") {
        srcUrl = this.app.vault.getResourcePath(tfile);
        displayTitle = displayTitle || tfile.name || normalized;
        isVideo = /\.(mp4|mov|m4v|webm|mkv)$/i.test(tfile.name || normalized);
        resolvedKey = `vault:${normalized}`;
      }
    }

    if (!srcUrl && localPath) {
      const localKey = `local:${localPath}`;
      if (this.currentKey === localKey && this.mediaEl?.src && this.objectUrl) {
        const baseName = localPath.split(/[\\/]/).pop() || "audio";
        srcUrl = this.objectUrl;
        displayTitle = displayTitle || baseName;
        isVideo = /\.(mp4|mov|m4v|webm|mkv)$/i.test(baseName);
        resolvedKey = localKey;
      } else {
        const buf = loadDesktopFileBuffer(localPath);
        if (buf) {
          const baseName = localPath.split(/[\\/]/).pop() || "audio";
          const mime = guessMediaMimeType(baseName);
          if (this.objectUrl) {
            try { URL.revokeObjectURL(this.objectUrl); } catch { /* ignored */ }
            this.objectUrl = null;
          }
          this.objectUrl = URL.createObjectURL(new Blob([buf], { type: mime }));
          srcUrl = this.objectUrl;
          displayTitle = displayTitle || baseName;
          isVideo = /\.(mp4|mov|m4v|webm|mkv)$/i.test(baseName);
          resolvedKey = localKey;
        }
      }
    }

    if (!srcUrl && sid && this.plugin?.sessionMediaMap?.has(sid)) {
      const entry = this.plugin.sessionMediaMap.get(sid);
      srcUrl = entry.url;
      displayTitle = displayTitle || entry.name || "Media";
      isVideo = Boolean(entry.isVideo);
      resolvedKey = `sid:${sid}`;
    }

    if (!srcUrl && directUrl) {
      srcUrl = directUrl;
      displayTitle = displayTitle || "Audio";
      isVideo = /\.(mp4|mov|m4v|webm|mkv)(\?|$)/i.test(displayTitle || directUrl);
      resolvedKey = `direct:${directUrl}`;
    }

    this.ensureBarUI();
    if (this.pickerDrawer) this.pickerDrawer.setCssStyles({ display: "none" });

    if (!srcUrl) {
      if (reviewMode || openChooser) {
        this.showEmptyReviewState(displayTitle || (fa ? "فایلی برای این یادداشت انتخاب نشده" : "No audio linked to this note"));
        this.openFileChooser();
      } else {
        this.showMissingSourceState(displayTitle || file || localPath || (fa ? "فایل صوتی" : "Audio file"), targetSec, sid);
      }
      this.mobileKbWatcher?.sync();
      return;
    }

    const titleBadge = fromFrontmatter ? `${displayTitle} · FM` : displayTitle;
    this.mountMediaAndSeek(srcUrl, titleBadge, isVideo, targetSec, resolvedKey, this.shouldAutoPlay);
    if (openChooser) {
      this.openFileChooser();
    }
    this.mobileKbWatcher?.sync();
  }

  ensureBarUI() {
    if (this.barEl) return;
    const fa = this.fa;
    this.isMobile = isMobilePlatform();

    const bar = document.createElement("div");
    bar.className = "vt-mini-player";
    bar.setAttribute("dir", fa ? "rtl" : "ltr");

    /** @param {HTMLElement} btn */
    const keepEditorFocus = (btn) => {
      btn.addEventListener("mousedown", (e) => e.preventDefault());
      btn.addEventListener("pointerdown", (e) => {
        if (e.pointerType !== "mouse") return;
        e.preventDefault();
      });
    };

    const topRow = document.createElement("div");
    topRow.className = "vt-mini-player-top";

    const miniPlayBtn = document.createElement("button");
    miniPlayBtn.type = "button";
    miniPlayBtn.className = "vt-mini-player-icon-btn vt-mini-compact-play";
    miniPlayBtn.title = fa ? "پخش / توقف" : "Play / Pause";
    setIcon(miniPlayBtn, "play");
    keepEditorFocus(miniPlayBtn);
    miniPlayBtn.addEventListener("click", () => this.togglePlay());

    const titleWrap = document.createElement("div");
    titleWrap.className = "vt-mini-player-title";

    const timeEl = document.createElement("span");
    timeEl.className = "vt-mini-player-time";
    timeEl.setAttribute("dir", "ltr");
    timeEl.textContent = "00:00 / 00:00";

    const stampBtn = document.createElement("button");
    stampBtn.type = "button";
    stampBtn.className = "vt-mini-player-stamp-btn";
    stampBtn.title = fa ? "درج زمان همین لحظه در مکان‌نما" : "Stamp current playback time at cursor";
    stampBtn.setAttribute("aria-label", stampBtn.title);
    const stampIcon = document.createElement("span");
    stampIcon.className = "vt-mini-stamp-icon";
    setIcon(stampIcon, "bookmark-plus");
    const stampLabel = document.createElement("span");
    stampLabel.className = "vt-mini-stamp-label";
    stampLabel.textContent = fa ? "زمان" : "Stamp";
    stampBtn.append(stampIcon, stampLabel);
    keepEditorFocus(stampBtn);
    stampBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.stampCurrentTime();
    });

    const videoToggleBtn = document.createElement("button");
    videoToggleBtn.type = "button";
    videoToggleBtn.className = "vt-mini-player-icon-btn vt-mini-video-toggle";
    videoToggleBtn.title = fa ? "نمایش / مخفی کردن تصویر ویدیو" : "Toggle video preview";
    videoToggleBtn.setCssStyles({ display: "none" });
    setIcon(videoToggleBtn, "video");
    keepEditorFocus(videoToggleBtn);
    videoToggleBtn.addEventListener("click", () => {
      this.miniVideoVisible = !this.miniVideoVisible;
      if (this.videoStageEl) {
        this.videoStageEl.setCssStyles({ display: (this.currentIsVideo && this.miniVideoVisible && !this.collapsed) ? "flex" : "none" });
      }
      videoToggleBtn.classList.toggle("is-active", this.miniVideoVisible);
      if (this.isMobile) this.mobileKbWatcher?.sync();
      else syncAvakFloatingStack();
    });

    const switcherInput = document.createElement("input");
    switcherInput.type = "file";
    switcherInput.accept = getMediaFileAcceptAttr();
    makeVisuallyHiddenFileInput(switcherInput);
    switcherInput.addEventListener("change", () => {
      const f = switcherInput.files?.[0];
      switcherInput.value = "";
      if (!f) return;
      this.applyManualSelectedFile(f);
    });
    this.switcherInput = switcherInput;

    const pickFileBtn = document.createElement("button");
    pickFileBtn.type = "button";
    pickFileBtn.className = "vt-mini-player-icon-btn";
    pickFileBtn.title = fa ? "اتصال / تغییر فایل صوتی" : "Attach / switch audio file";
    pickFileBtn.setAttribute("aria-label", pickFileBtn.title);
    setIcon(pickFileBtn, "folder-open");
    keepEditorFocus(pickFileBtn);
    pickFileBtn.addEventListener("click", () => this.toggleFileChooser());

    const syncToggleBtn = document.createElement("button");
    syncToggleBtn.type = "button";
    syncToggleBtn.className = "vt-mini-player-icon-btn vt-mini-sync-toggle";
    syncToggleBtn.title = fa ? "ابزارهای هایلایت و تایم‌سینک" : "Toggle highlight & sync tools";
    syncToggleBtn.setAttribute("aria-label", syncToggleBtn.title);
    setIcon(syncToggleBtn, "sliders-horizontal");
    keepEditorFocus(syncToggleBtn);
    syncToggleBtn.addEventListener("click", () => {
      this.syncRowExpanded = !this.syncRowExpanded;
      syncToggleBtn.classList.toggle("is-active", this.syncRowExpanded);
      if (this.syncRow) {
        this.syncRow.setCssStyles({ display: this.syncRowExpanded ? "flex" : "none" });
      }
      this.mobileKbWatcher?.sync();
    });

    const collapseBtn = document.createElement("button");
    collapseBtn.type = "button";
    collapseBtn.className = "vt-mini-player-icon-btn";
    collapseBtn.title = fa ? "جمع کردن پخش‌کننده (حالت فشرده)" : "Collapse player (compact strip)";
    collapseBtn.setAttribute("aria-label", collapseBtn.title);
    setIcon(collapseBtn, "chevron-down");
    keepEditorFocus(collapseBtn);
    collapseBtn.addEventListener("click", () => this.toggleCollapsed());

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "vt-mini-player-icon-btn";
    closeBtn.title = fa ? "بستن پخش‌کننده" : "Close player";
    setIcon(closeBtn, "x");
    keepEditorFocus(closeBtn);
    closeBtn.addEventListener("click", () => this.close());

    topRow.append(miniPlayBtn, titleWrap, timeEl, videoToggleBtn, pickFileBtn, syncToggleBtn, collapseBtn, closeBtn);

    const videoStageEl = document.createElement("div");
    videoStageEl.className = "vt-mini-video-stage";
    videoStageEl.setCssStyles({ display: "none" });

    const seekbarCtrl = createAvakInteractiveSeekbar({
      getMedia: () => this.mediaEl,
      fa,
      showEdgeTimes: false,
      onSeek: (sec, dur) => {
        if (this.timeEl) this.timeEl.textContent = `${formatSecondsClock(sec)} / ${formatSecondsClock(dur)}`;
        this.plugin?.playbackHighlighter?.update?.(this.currentNotePath, sec, dur, this.currentSectionKey);
      },
    });
    this.seekbarCtrl = seekbarCtrl;

    const controlsRow = document.createElement("div");
    controlsRow.className = "vt-mini-player-controls vt-player-bar-grid";
    controlsRow.setAttribute("dir", "ltr");

    const leftZone = document.createElement("div");
    leftZone.className = "vt-player-zone is-left";
    leftZone.appendChild(stampBtn);

    const centerZone = document.createElement("div");
    centerZone.className = "vt-player-zone is-center";

    const backBtn = document.createElement("button");
    backBtn.type = "button";
    backBtn.className = "vt-ghost-step-btn";
    backBtn.textContent = "-5s";
    backBtn.title = fa ? "۵ ثانیه به عقب" : "Back 5 seconds";
    keepEditorFocus(backBtn);
    backBtn.addEventListener("click", () => this.seekRelative(-5));

    const playBtn = document.createElement("button");
    playBtn.type = "button";
    playBtn.className = "vt-mini-player-play";
    setIcon(playBtn, "play");
    keepEditorFocus(playBtn);
    playBtn.addEventListener("click", () => this.togglePlay());

    const fwdBtn = document.createElement("button");
    fwdBtn.type = "button";
    fwdBtn.className = "vt-ghost-step-btn";
    fwdBtn.textContent = "+5s";
    fwdBtn.title = fa ? "۵ ثانیه به جلو" : "Forward 5 seconds";
    keepEditorFocus(fwdBtn);
    fwdBtn.addEventListener("click", () => this.seekRelative(5));

    centerZone.append(backBtn, playBtn, fwdBtn);

    const rightZone = document.createElement("div");
    rightZone.className = "vt-player-zone is-right";

    const speedBtn = document.createElement("button");
    speedBtn.type = "button";
    speedBtn.className = "vt-ghost-step-btn";
    speedBtn.textContent = "1×";
    speedBtn.title = fa ? "سرعت پخش" : "Playback speed";
    keepEditorFocus(speedBtn);
    speedBtn.addEventListener("click", () => {
      this.rateIndex = (this.rateIndex + 1) % this.playbackRates.length;
      const rate = this.playbackRates[this.rateIndex];
      speedBtn.textContent = `${rate}×`;
      if (this.mediaEl) this.mediaEl.playbackRate = rate;
    });

    const volCtrl = createAvakVolumeControl({
      getMedia: () => this.mediaEl,
      plugin: this.plugin,
      fa,
      keepFocus: keepEditorFocus,
    });
    this.volCtrl = volCtrl;

    rightZone.append(speedBtn, volCtrl.el);
    controlsRow.append(leftZone, centerZone, rightZone);

    const syncRow = document.createElement("div");
    syncRow.className = "vt-mini-player-sync";
    this.syncRowExpanded = !this.isMobile;
    if (this.isMobile) {
      syncRow.setCssStyles({ display: "none" });
    } else {
      syncToggleBtn.classList.add("is-active");
    }

    const hlGroup = document.createElement("div");
    hlGroup.className = "vt-mini-hl-group";

    const hlModeBtn = document.createElement("button");
    hlModeBtn.type = "button";
    hlModeBtn.className = "vt-mini-player-step vt-mini-hl-btn";

    const hlColorBtn = document.createElement("button");
    hlColorBtn.type = "button";
    hlColorBtn.className = "vt-mini-hl-color-btn";
    const hlColorDot = document.createElement("span");
    hlColorDot.className = "vt-mini-hl-color-dot";
    hlColorBtn.appendChild(hlColorDot);

    const syncHlBtnLabel = () => {
      const m = this.plugin?.settings?.playbackHighlightMode || "word";
      const cId = this.plugin?.settings?.playbackHighlightColor || "accent";
      const cObj = AVAK_HIGHLIGHT_COLORS.find((c) => c.id === cId) || AVAK_HIGHLIGHT_COLORS[0];
      hlModeBtn.classList.toggle("is-active", m !== "off");
      if (m === "word") hlModeBtn.textContent = fa ? "هایلایت: کلمه" : "HL: Word";
      else if (m === "sentence") hlModeBtn.textContent = fa ? "هایلایت: جمله" : "HL: Sentence";
      else hlModeBtn.textContent = fa ? "هایلایت: خاموش" : "HL: Off";

      hlColorBtn.setCssStyles({ display: m === "off" ? "none" : "inline-flex" });
      hlColorDot.setCssStyles({ backgroundColor: cObj.swatch });
      hlColorBtn.title = fa
        ? `رنگ هایلایت: ${cObj.labelFa} (کلیک برای تغییر)`
        : `Highlight color: ${cObj.labelEn} (click to cycle)`;
      hlColorBtn.setAttribute("aria-label", hlColorBtn.title);
    };
    hlModeBtn.title = fa ? "تغییر حالت هایلایت هم‌زمان (کلمه / جمله / خاموش)" : "Cycle live highlight mode (Word / Sentence / Off)";
    syncHlBtnLabel();
    keepEditorFocus(hlModeBtn);
    keepEditorFocus(hlColorBtn);

    hlModeBtn.addEventListener("click", async () => {
      const order = ["word", "sentence", "off"];
      const cur = this.plugin?.settings?.playbackHighlightMode || "word";
      const next = order[(order.indexOf(cur) + 1) % order.length];
      if (this.plugin?.settings) {
        this.plugin.settings.playbackHighlightMode = next;
        await this.plugin.saveSettings?.();
      }
      syncHlBtnLabel();
      if (next === "off") {
        this.plugin?.playbackHighlighter?.clear?.();
      } else if (this.mediaEl) {
        this.plugin?.playbackHighlighter?.update?.(this.currentNotePath, this.mediaEl.currentTime || 0, this.mediaEl.duration || 0, this.currentSectionKey);
      }
    });

    hlColorBtn.addEventListener("click", async () => {
      const curId = this.plugin?.settings?.playbackHighlightColor || "accent";
      const curIdx = AVAK_HIGHLIGHT_COLORS.findIndex((c) => c.id === curId);
      const nextColor = AVAK_HIGHLIGHT_COLORS[(curIdx + 1) % AVAK_HIGHLIGHT_COLORS.length];
      if (this.plugin?.settings) {
        this.plugin.settings.playbackHighlightColor = nextColor.id;
        await this.plugin.saveSettings?.();
      }
      applyAvakHighlightColorToDom(nextColor.id);
      syncHlBtnLabel();
    });

    hlGroup.append(hlModeBtn, hlColorBtn);
    this.hlModeBtn = hlModeBtn;
    this.syncHlBtnLabel = syncHlBtnLabel;

    const syncFileBtn = document.createElement("button");
    syncFileBtn.type = "button";
    syncFileBtn.className = "vt-mini-player-step vt-mini-sync-file-btn";
    syncFileBtn.textContent = fa ? "تایم‌سینک ▾" : "Sync file ▾";
    syncFileBtn.title = fa
      ? "به‌روزرسانی تایم‌سینک با متن ویرایش‌شده، استخراج یا وارد کردن فایل SRT / JSON"
      : "Re-sync to edited text, export or import SRT / JSON timing file";
    keepEditorFocus(syncFileBtn);
    syncFileBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const dur = this.mediaEl && Number.isFinite(this.mediaEl.duration) ? this.mediaEl.duration : 0;
      this.plugin?.openSyncFileMenu?.(e, this.currentNotePath, dur);
    });

    const clearAllBtn = document.createElement("button");
    clearAllBtn.type = "button";
    clearAllBtn.className = "vt-mini-player-step vt-mini-player-clear";
    clearAllBtn.textContent = fa ? "حذف همه زمان‌ها" : "Remove all";
    clearAllBtn.title = fa ? "حذف همه برچسب‌های زمانی پس از بازبینی" : "Remove all timestamps after review";
    keepEditorFocus(clearAllBtn);
    clearAllBtn.addEventListener("click", () => this.plugin?.stripTimestampsInActiveNote?.());

    syncRow.append(hlGroup, syncFileBtn, clearAllBtn);

    const missingRow = document.createElement("div");
    missingRow.className = "vt-mini-player-missing";
    missingRow.setCssStyles({ display: "none" });

    const pickerDrawer = document.createElement("div");
    pickerDrawer.className = "vt-mini-player-picker";
    pickerDrawer.setCssStyles({ display: "none" });
    this.pickerDrawer = pickerDrawer;

    bar.append(switcherInput, videoStageEl, topRow, seekbarCtrl.el, controlsRow, syncRow, missingRow, pickerDrawer);
    document.body.appendChild(bar);

    this.barEl = bar;
    this.videoStageEl = videoStageEl;
    this.videoToggleBtn = videoToggleBtn;
    this.titleEl = titleWrap;
    this.timeEl = timeEl;
    this.stampBtn = stampBtn;
    this.syncToggleBtn = syncToggleBtn;
    this.collapseBtn = collapseBtn;
    this.miniPlayBtn = miniPlayBtn;
    this.playBtn = playBtn;
    this.speedBtn = speedBtn;
    this.controlsRow = controlsRow;
    this.syncRow = syncRow;
    this.missingRow = missingRow;

    if (this.isMobile) {
      this.mobileKbWatcher = attachMobileKeyboardWatcher(this.app, (bounds) => {
        this.syncMobileLayout(bounds);
      });
    } else {
      window.addEventListener("resize", this.boundDesktopResize);
      syncAvakFloatingStack();
    }
  }

  stampCurrentTime() {
    const fa = this.fa;
    if (!this.hasLoadedMedia()) {
      avakNotice(fa ? "ابتدا یک فایل صوتی برای پخش انتخاب کنید." : "Choose an audio file first.", { type: "warning" });
      this.openFileChooser();
      return false;
    }
    const sec = this.getCurrentSeconds();
    const ok = this.plugin?.insertTimestampAtCursor?.(sec);
    if (ok && this.stampBtn) {
      this.stampBtn.classList.add("is-stamped");
      window.setTimeout(() => this.stampBtn?.classList.remove("is-stamped"), 450);
    }
    return Boolean(ok);
  }

  /** @param {string} title */
  showEmptyReviewState(title) {
    this.disposeMedia();
    if (this.titleEl) this.titleEl.textContent = title;
    if (this.timeEl) this.timeEl.textContent = "00:00 / 00:00";
    if (this.seekbarCtrl?.el) this.seekbarCtrl.el.setCssStyles({ display: "none" });
    if (this.controlsRow) this.controlsRow.setCssStyles({ display: "none" });
    if (this.syncRow) this.syncRow.setCssStyles({ display: "none" });
    if (this.missingRow) this.missingRow.setCssStyles({ display: "none" });
    if (this.stampBtn) this.stampBtn.disabled = true;
  }

  /** @param {File} f
   * @param {{ vaultPath?: string; localPath?: string; autoPlay?: boolean }} [opts] */
  async applyManualSelectedFile(f, opts = {}) {
    if (!f) return;
    const fa = this.fa;
    const seekTo = this.mediaEl && Number.isFinite(this.mediaEl.currentTime)
      ? this.mediaEl.currentTime
      : this.currentTargetSec;
    const isVideo = f.type.startsWith("video/") || /\.(mp4|mov|m4v|webm|mkv)$/i.test(f.name);
    const shouldCopy = opts.copyToVault !== undefined ? Boolean(opts.copyToVault) : Boolean(this.copyToVaultChecked);
    const shouldSaveFm = opts.saveToFrontmatter !== undefined ? Boolean(opts.saveToFrontmatter) : Boolean(this.saveToFrontmatterChecked);

    let copiedVaultPath = "";
    if (shouldCopy) {
      const copyRes = await copyMediaFileToVault(this.app, f, this.plugin?.settings?.audioSaveFolder || "Avak/Audio");
      if (copyRes.vaultPath) {
        copiedVaultPath = copyRes.vaultPath;
        if (copyRes.copied) {
          avakNotice(fa ? `فایل در والت کپی شد: ${copiedVaultPath}` : `Copied to Vault: ${copiedVaultPath}`, { type: "success", duration: 3000 });
        }
      }
    }

    const reg = this.plugin?.rememberAudioSession?.(f);
    const regSid = reg?.sessionId || "";
    const entry = regSid ? this.plugin?.sessionMediaMap?.get(regSid) : null;
    const pathInfo = resolveAudioPathInfo(this.app, f, copiedVaultPath);

    let url = "";
    let resolvedKey = "";
    if (pathInfo.vaultPath) {
      const tfile = this.app?.vault?.getAbstractFileByPath?.(pathInfo.vaultPath);
      if (tfile && typeof this.app.vault.getResourcePath === "function") {
        url = this.app.vault.getResourcePath(tfile);
        resolvedKey = `vault:${pathInfo.vaultPath}`;
      }
    }
    if (!url) {
      url = entry?.url || "";
      resolvedKey = regSid ? `sid:${regSid}` : `manual:${f.name}`;
    }
    if (!url) {
      if (this.objectUrl) {
        try { URL.revokeObjectURL(this.objectUrl); } catch { /* ignored */ }
      }
      this.objectUrl = URL.createObjectURL(f);
      url = this.objectUrl;
    }

    this.plugin?.recordFileHistory?.(f, { vaultPath: pathInfo.vaultPath, localPath: pathInfo.localPath });
    const notePath = this.currentNotePath || this.app?.workspace?.getActiveFile?.()?.path || "";

    let savedToFm = false;
    if (notePath) {
      if (shouldSaveFm && pathInfo.frontmatterValue) {
        savedToFm = await writeAudioPathToNoteFrontmatter(
          this.app,
          notePath,
          pathInfo.frontmatterValue,
          this.plugin?.settings?.frontmatterAudioKey || "audio"
        );
        if (savedToFm) {
          this.plugin?.manualNoteMediaMap?.delete(safeNormalizePath(notePath));
          avakNotice(fa ? "لینک فایل صوتی در فرانت‌متر ثبت شد." : "Audio link saved to frontmatter.", { type: "success", duration: 2800 });
        }
      }
      if (!savedToFm) {
        this.plugin?.setManualAudioForNote?.(notePath, {
          vaultPath: pathInfo.vaultPath,
          localPath: pathInfo.localPath,
          sessionId: regSid,
          title: f.name,
        });
      } else {
        this.plugin?.bindAudioToNote?.(notePath, {
          vaultPath: pathInfo.vaultPath,
          localPath: pathInfo.localPath,
          sessionId: regSid,
          title: f.name,
        });
      }
    }

    if (this.pickerDrawer) this.pickerDrawer.setCssStyles({ display: "none" });
    const titleLabel = savedToFm ? `${f.name} · FM` : f.name;
    this.mountMediaAndSeek(url, titleLabel, isVideo, seekTo, resolvedKey, true);
    this.mobileKbWatcher?.sync();
  }

  openFileChooser() {
    if (!this.pickerDrawer) return;
    this.pickerDrawer.setCssStyles({ display: "none" });
    this.toggleFileChooser();
  }

  toggleFileChooser() {
    if (!this.pickerDrawer) return;
    if (this.pickerDrawer.style.display !== "none") {
      this.pickerDrawer.setCssStyles({ display: "none" });
      this.vaultPickerOpen = false;
      if (this.isMobile) this.mobileKbWatcher?.sync();
      else syncAvakFloatingStack();
      return;
    }
    const fa = this.fa;
    const drawer = this.pickerDrawer;
    drawer.empty();

    // Checkboxes: Save to Frontmatter & Copy to Vault
    const optsRow = document.createElement("div");
    optsRow.className = "vt-mini-picker-checks";

    const fmLabel = document.createElement("label");
    fmLabel.className = "vt-fm-audio-check";
    const fmCb = document.createElement("input");
    fmCb.type = "checkbox";
    fmCb.checked = this.saveToFrontmatterChecked;
    fmCb.addEventListener("change", () => {
      this.saveToFrontmatterChecked = Boolean(fmCb.checked);
    });
    const fmSpan = document.createElement("span");
    fmSpan.textContent = fa ? "ثبت لینک در فرانت‌متر" : "Save link to frontmatter";
    fmLabel.append(fmCb, fmSpan);

    const copyLabel = document.createElement("label");
    copyLabel.className = "vt-fm-audio-check";
    const copyCb = document.createElement("input");
    copyCb.type = "checkbox";
    copyCb.checked = this.copyToVaultChecked;
    copyCb.addEventListener("change", () => {
      this.copyToVaultChecked = Boolean(copyCb.checked);
    });
    const copySpan = document.createElement("span");
    copySpan.textContent = fa ? "کپی در والت" : "Copy to Vault";
    copyLabel.append(copyCb, copySpan);

    optsRow.append(fmLabel, copyLabel);
    drawer.appendChild(optsRow);

    const actions = document.createElement("div");
    actions.className = "vt-mini-picker-actions";

    const diskBtn = document.createElement("button");
    diskBtn.type = "button";
    diskBtn.className = "mod-cta vt-mini-btn";
    diskBtn.textContent = fa ? "از دستگاه / سیستم" : "From device";
    diskBtn.addEventListener("click", () => this.switcherInput?.click());
    actions.appendChild(diskBtn);

    const vaultBtn = document.createElement("button");
    vaultBtn.type = "button";
    vaultBtn.className = "vt-mini-btn";
    vaultBtn.textContent = fa ? "از والت" : "From Vault";
    actions.appendChild(vaultBtn);

    const notePath = this.currentNotePath || this.app?.workspace?.getActiveFile?.()?.path || "";
    const cleanNote = safeNormalizePath(notePath);
    if (cleanNote && this.plugin?.manualNoteMediaMap?.has(cleanNote)) {
      const resetFmBtn = document.createElement("button");
      resetFmBtn.type = "button";
      resetFmBtn.className = "vt-mini-btn";
      resetFmBtn.textContent = fa ? "بازگشت به فرانت‌متر" : "Use frontmatter";
      resetFmBtn.addEventListener("click", () => {
        this.plugin.manualNoteMediaMap.delete(cleanNote);
        drawer.setCssStyles({ display: "none" });
        const curSec = this.mediaEl && Number.isFinite(this.mediaEl.currentTime) ? this.mediaEl.currentTime : this.currentTargetSec;
        this.plugin.playTimestampFromNote(curSec, notePath);
      });
      actions.appendChild(resetFmBtn);
    }

    drawer.appendChild(actions);

    // Inline Vault Media Picker section
    const vaultWrap = document.createElement("div");
    vaultWrap.className = "vt-mini-vault-wrap";
    vaultWrap.setCssStyles({ display: "none" });
    drawer.appendChild(vaultWrap);

    vaultBtn.addEventListener("click", () => {
      const show = vaultWrap.style.display === "none";
      vaultWrap.setCssStyles({ display: show ? "flex" : "none" });
      if (!show) {
        this.mobileKbWatcher?.sync();
        return;
      }
      vaultWrap.empty();
      const allMedia = (this.app?.vault?.getFiles?.() || [])
        .filter((f) => MEDIA_EXTENSIONS_RE.test(f.name || ""))
        .sort((a, b) => (b.stat?.mtime || 0) - (a.stat?.mtime || 0));
      if (!allMedia.length) {
        const emptyMsg = document.createElement("div");
        emptyMsg.className = "vt-history-empty";
        emptyMsg.textContent = fa ? "فایل صوتی/ویدیویی در والت پیدا نشد." : "No audio/video files in Vault.";
        vaultWrap.appendChild(emptyMsg);
        this.mobileKbWatcher?.sync();
        return;
      }
      const searchWrap = document.createElement("div");
      searchWrap.className = "vt-media-search-wrap";
      const searchIcon = document.createElement("span");
      searchIcon.className = "vt-media-search-icon";
      setIcon(searchIcon, "search");
      const search = document.createElement("input");
      search.type = "search";
      search.className = "vt-media-search-input";
      search.placeholder = fa ? "جستجو در فایل‌های والت…" : "Search Vault media…";
      const countBadge = document.createElement("span");
      countBadge.className = "vt-media-count-badge";
      searchWrap.append(searchIcon, search, countBadge);

      const list = document.createElement("div");
      list.className = "vt-media-list is-compact";

      /** @param {string} [q] */
      const renderVaultList = (q = "") => {
        list.empty();
        const needle = q.trim().toLowerCase();
        const filtered = needle ? allMedia.filter((f) => f.path.toLowerCase().includes(needle)) : allMedia;
        countBadge.textContent = String(filtered.length);
        if (!filtered.length) {
          const empty = document.createElement("div");
          empty.className = "vt-history-empty";
          empty.textContent = fa ? "فایلی با این نام پیدا نشد." : "No matching files.";
          list.appendChild(empty);
          return;
        }
        for (const tfile of filtered.slice(0, 30)) {
          const itemEl = createMediaFileItem({
            name: tfile.name,
            path: tfile.path,
            sizeBytes: tfile.stat?.size || 0,
            sourceLabel: fa ? "والت" : "Vault",
            sourceTone: "vault",
            compact: true,
            fa,
            onSelect: async () => {
              const curSec = this.mediaEl && Number.isFinite(this.mediaEl.currentTime) ? this.mediaEl.currentTime : this.currentTargetSec;
              let savedFm = false;
              if (notePath && this.saveToFrontmatterChecked) {
                savedFm = await writeAudioPathToNoteFrontmatter(
                  this.app,
                  notePath,
                  `[[${tfile.path}]]`,
                  this.plugin?.settings?.frontmatterAudioKey || "audio"
                );
                if (savedFm) {
                  this.plugin?.manualNoteMediaMap?.delete(safeNormalizePath(notePath));
                  avakNotice(fa ? "لینک فایل صوتی در فرانت‌متر ثبت شد." : "Audio link saved to frontmatter.", { type: "success", duration: 2800 });
                }
              }
              if (notePath && !savedFm) {
                this.plugin?.setManualAudioForNote?.(notePath, { vaultPath: tfile.path, title: tfile.name });
              } else if (notePath) {
                this.plugin?.bindAudioToNote?.(notePath, { vaultPath: tfile.path, title: tfile.name });
              }
              drawer.setCssStyles({ display: "none" });
              await this.openAndPlay({ file: tfile.path, time: curSec, title: tfile.name, notePath, fromFrontmatter: savedFm, autoPlay: true });
            },
          });
          list.appendChild(itemEl);
        }
      };
      search.addEventListener("input", () => renderVaultList(search.value));
      vaultWrap.append(searchWrap, list);
      renderVaultList("");
      if (this.isMobile) this.mobileKbWatcher?.sync();
      else syncAvakFloatingStack();
    });

    const history = Array.isArray(this.plugin?.settings?.fileHistory) ? this.plugin.settings.fileHistory.slice(0, 6) : [];
    if (history.length) {
      const histLabel = document.createElement("div");
      histLabel.className = "vt-mini-picker-section-label";
      histLabel.textContent = fa ? "فایل‌های اخیر" : "Recent files";
      drawer.appendChild(histLabel);

      const list = document.createElement("div");
      list.className = "vt-media-list is-compact";
      for (const item of history) {
        const srcInfo = item.vaultPath
          ? { label: fa ? "والت" : "Vault", tone: "vault" }
          : (item.localPath && !isMobilePlatform()
              ? { label: fa ? "سیستم" : "Disk", tone: "disk" }
              : (this.plugin?.historyFileMap?.has(item.id)
                  ? { label: fa ? "آماده" : "Ready", tone: "ready" }
                  : { label: "", tone: "" }));
        const row = createMediaFileItem({
          name: item.name || item.vaultPath || "audio",
          path: item.vaultPath || item.localPath || "",
          sizeBytes: item.size || 0,
          durationSec: item.duration || 0,
          sourceLabel: srcInfo.label,
          sourceTone: srcInfo.tone,
          compact: true,
          fa,
          onSelect: async () => {
            const curSec = this.mediaEl && Number.isFinite(this.mediaEl.currentTime) ? this.mediaEl.currentTime : this.currentTargetSec;
            if (item.vaultPath) {
              let savedFm = false;
              if (notePath && this.saveToFrontmatterChecked) {
                savedFm = await writeAudioPathToNoteFrontmatter(
                  this.app,
                  notePath,
                  `[[${item.vaultPath}]]`,
                  this.plugin?.settings?.frontmatterAudioKey || "audio"
                );
                if (savedFm) {
                  this.plugin?.manualNoteMediaMap?.delete(safeNormalizePath(notePath));
                  avakNotice(fa ? "لینک فایل صوتی در فرانت‌متر ثبت شد." : "Audio link saved to frontmatter.", { type: "success", duration: 2800 });
                }
              }
              if (notePath && !savedFm) {
                this.plugin?.setManualAudioForNote?.(notePath, { vaultPath: item.vaultPath, title: item.name });
              }
              drawer.setCssStyles({ display: "none" });
              await this.openAndPlay({ file: item.vaultPath, time: curSec, title: item.name, notePath, fromFrontmatter: savedFm, autoPlay: true });
              return;
            }
            const loaded = await this.plugin?.loadFileFromHistoryEntry?.(item);
            if (loaded) {
              await this.applyManualSelectedFile(loaded);
            } else {
              avakNotice(fa ? "فایل در دسترس نیست؛ از دستگاه انتخاب کنید." : "File unavailable; pick from device.", { type: "warning" });
              this.switcherInput?.click();
            }
          },
        });
        list.appendChild(row);
      }
      drawer.appendChild(list);
    }

    if (this.collapsed) this.toggleCollapsed(false);
    drawer.setCssStyles({ display: "flex" });
    if (this.isMobile) this.mobileKbWatcher?.sync();
    else syncAvakFloatingStack();
  }

  /** @param {string} label
   * @param {number} targetSec
   * @param {string} sid */
  showMissingSourceState(label, targetSec, sid) {
    const fa = this.fa;
    this.titleEl.textContent = label;
    this.timeEl.textContent = formatSecondsClock(targetSec);
    if (this.seekbarCtrl?.el) this.seekbarCtrl.el.setCssStyles({ display: "none" });
    this.controlsRow.setCssStyles({ display: "none" });
    if (this.syncRow) this.syncRow.setCssStyles({ display: "none" });
    if (this.stampBtn) this.stampBtn.disabled = true;
    this.missingRow.setCssStyles({ display: "flex" });
    this.missingRow.empty();

    const msg = document.createElement("span");
    msg.className = "vt-mini-player-missing-text";
    msg.textContent = fa
      ? `فایل اصلی در دسترس نیست. برای پخش از ${formatSecondsClock(targetSec)} فایل را دوباره انتخاب کنید:`
      : `Source file not cached. Re-select it to play from ${formatSecondsClock(targetSec)}:`;

    const fileInput = document.createElement("input");
    fileInput.type = "file";
    fileInput.accept = getMediaFileAcceptAttr();
    makeVisuallyHiddenFileInput(fileInput);

    const pickBtn = document.createElement("button");
    pickBtn.type = "button";
    pickBtn.className = "mod-cta vt-mini-btn";
    pickBtn.textContent = fa ? "انتخاب فایل" : "Locate file";
    pickBtn.addEventListener("click", () => fileInput.click());

    fileInput.addEventListener("change", () => {
      const f = fileInput.files?.[0];
      if (!f) return;
      this.currentTargetSec = targetSec;
      this.applyManualSelectedFile(f);
    });

    this.missingRow.append(msg, pickBtn, fileInput);
  }

  /** @param {string} srcUrl
   * @param {string} displayTitle
   * @param {boolean} isVideo
   * @param {number} targetSec
   * @param {string} resolvedKey
   * @param {boolean} [autoPlay] */
  mountMediaAndSeek(srcUrl, displayTitle, isVideo, targetSec, resolvedKey, autoPlay = true) {
    if (this.seekbarCtrl?.el) this.seekbarCtrl.el.setCssStyles({ display: "flex" });
    this.controlsRow.setCssStyles({ display: "flex" });
    this.missingRow.setCssStyles({ display: "none" });
    if (this.stampBtn) this.stampBtn.disabled = false;
    if (this.syncRow && (!this.isMobile || this.syncRowExpanded)) {
      this.syncRow.setCssStyles({ display: "flex" });
    }
    this.titleEl.textContent = displayTitle;
    this.currentIsVideo = Boolean(isVideo);

    if (this.syncHlBtnLabel) this.syncHlBtnLabel();
    if (this.mediaEl && this.currentKey === resolvedKey) {
      try {
        this.mediaEl.currentTime = targetSec;
        this.seekbarCtrl?.updateProgress?.(targetSec, this.mediaEl.duration || 0);
        this.plugin?.playbackHighlighter?.update?.(this.currentNotePath, targetSec, this.mediaEl.duration || 0, this.currentSectionKey);
        if (autoPlay) this.mediaEl.play().catch(() => {});
      } catch { /* ignored */ }
      if (this.isMobile) this.mobileKbWatcher?.sync();
      else syncAvakFloatingStack();
      return;
    }

    this.disposeMedia();
    this.currentKey = resolvedKey;
    this.currentIsVideo = Boolean(isVideo);
    const media = document.createElement(isVideo ? "video" : "audio");
    media.preload = "metadata";
    media.src = srcUrl;
    media.playbackRate = this.playbackRates[this.rateIndex] || 1;
    if (isVideo) {
      media.className = "vt-mini-video-el";
      media.setAttribute("playsinline", "");
      media.addEventListener("click", () => this.togglePlay());
      if (this.videoStageEl) {
        this.videoStageEl.empty();
        this.videoStageEl.appendChild(media);
        this.videoStageEl.setCssStyles({ display: (this.miniVideoVisible && !this.collapsed) ? "flex" : "none" });
      }
      if (this.videoToggleBtn) {
        this.videoToggleBtn.setCssStyles({ display: "inline-flex" });
        this.videoToggleBtn.classList.toggle("is-active", this.miniVideoVisible);
      }
    } else {
      if (this.videoStageEl) {
        this.videoStageEl.empty();
        this.videoStageEl.setCssStyles({ display: "none" });
      }
      if (this.videoToggleBtn) this.videoToggleBtn.setCssStyles({ display: "none" });
    }
    this.mediaEl = media;
    this.pendingSeekSec = targetSec;
    this.volCtrl?.applySavedToMedia?.(media);
    media.addEventListener("volumechange", () => {
      if (this.mediaEl === media) this.volCtrl?.sync?.();
    });

    const syncUi = () => {
      if (this.mediaEl !== media) return;
      const cur = media.currentTime || 0;
      const dur = Number.isFinite(media.duration) ? media.duration : 0;
      this.seekbarCtrl?.updateProgress?.(cur, dur);
      if (this.timeEl) {
        this.timeEl.textContent = `${formatSecondsClock(cur)} / ${formatSecondsClock(dur)}`;
      }
    };

    const syncPlayIcon = () => {
      if (this.mediaEl !== media) return;
      const iconName = media.paused ? "play" : "pause";
      if (this.playBtn) {
        this.playBtn.empty();
        setIcon(this.playBtn, iconName);
      }
      if (this.miniPlayBtn) {
        this.miniPlayBtn.empty();
        setIcon(this.miniPlayBtn, iconName);
      }
    };

    const syncHighlightNow = () => {
      if (this.mediaEl !== media) return;
      this.plugin?.playbackHighlighter?.update?.(this.currentNotePath, media.currentTime || 0, media.duration || 0, this.currentSectionKey);
    };

    media.addEventListener("loadedmetadata", () => {
      if (this.mediaEl !== media) return;
      const dur = Number.isFinite(media.duration) ? media.duration : 0;
      const clamped = dur > 0 ? Math.min(dur, Math.max(0, this.pendingSeekSec)) : this.pendingSeekSec;
      try { media.currentTime = clamped; } catch { /* ignored */ }
      syncUi();
      syncHighlightNow();
      if (autoPlay) media.play().catch(() => {});
    });
    media.addEventListener("timeupdate", () => {
      syncUi();
      syncHighlightNow();
    });
    media.addEventListener("seeked", syncHighlightNow);
    media.addEventListener("play", () => {
      this.plugin?.embeddedAudioManager?.pauseAll?.();
      syncPlayIcon();
      this.startHighlightTicker();
    });
    media.addEventListener("pause", () => {
      syncPlayIcon();
      this.stopHighlightTicker();
      syncHighlightNow();
    });
    media.addEventListener("ended", () => {
      syncPlayIcon();
      this.stopHighlightTicker();
      this.plugin?.playbackHighlighter?.clear?.();
    });
    media.addEventListener("error", () => {
      if (this.mediaEl === media) {
        avakNotice(this.fa ? "پخش فایل صوتی با خطا مواجه شد." : "Could not play audio file.", { type: "error" });
      }
    });
    if (this.isMobile) this.mobileKbWatcher?.sync();
    else syncAvakFloatingStack();
  }

  togglePlay() {
    if (!this.mediaEl) return;
    if (this.mediaEl.paused) this.mediaEl.play().catch(() => {});
    else this.mediaEl.pause();
  }

  /** @param {number} deltaSec */
  seekRelative(deltaSec) {
    if (!this.mediaEl) return;
    const dur = Number.isFinite(this.mediaEl.duration) ? this.mediaEl.duration : Infinity;
    const next = Math.max(0, Math.min(dur, (this.mediaEl.currentTime || 0) + deltaSec));
    try { this.mediaEl.currentTime = next; } catch { /* ignored */ }
  }

  startHighlightTicker() {
    this.stopHighlightTicker();
    /** @param {number} ts */
    const tick = (ts) => {
      if (!this.mediaEl || this.mediaEl.paused || this.mediaEl.ended) {
        this.hlTickerRaf = null;
        return;
      }
      if (!this.hlLastTickAt || ts - this.hlLastTickAt >= 45) {
        this.hlLastTickAt = ts;
        this.plugin?.playbackHighlighter?.update?.(this.currentNotePath, this.mediaEl.currentTime || 0, this.mediaEl.duration || 0, this.currentSectionKey);
      }
      this.hlTickerRaf = window.requestAnimationFrame(tick);
    };
    this.hlTickerRaf = window.requestAnimationFrame(tick);
  }

  stopHighlightTicker() {
    if (this.hlTickerRaf !== null) {
      window.cancelAnimationFrame(this.hlTickerRaf);
      this.hlTickerRaf = null;
    }
    this.hlLastTickAt = 0;
  }

  disposeMedia() {
    this.stopHighlightTicker();
    this.plugin?.playbackHighlighter?.clear?.();
    if (this.mediaEl) {
      try {
        this.mediaEl.pause();
        this.mediaEl.removeAttribute("src");
        this.mediaEl.load();
        if (this.mediaEl.isConnected) this.mediaEl.remove();
      } catch { /* ignored */ }
      this.mediaEl = null;
    }
    if (this.videoStageEl) {
      this.videoStageEl.empty();
      this.videoStageEl.setCssStyles({ display: "none" });
    }
    if (this.videoToggleBtn) this.videoToggleBtn.setCssStyles({ display: "none" });
    this.seekbarCtrl?.reset?.();
    this.currentIsVideo = false;
    this.currentKey = "";
  }

  close() {
    if (this.mobileKbWatcher) {
      this.mobileKbWatcher.dispose();
      this.mobileKbWatcher = null;
    }
    this.disposeMedia();
    if (this.objectUrl) {
      try { URL.revokeObjectURL(this.objectUrl); } catch { /* ignored */ }
      this.objectUrl = null;
    }
    window.removeEventListener("resize", this.boundDesktopResize);
    if (this.barEl) {
      this.barEl.remove();
      this.barEl = null;
    }
    this.currentSectionKey = "";
    this.collapsed = false;
    syncAvakFloatingStack();
  }
}
