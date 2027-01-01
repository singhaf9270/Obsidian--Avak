import { setIcon } from "obsidian";
import { LANGUAGE_LABELS, LANGUAGE_OPTIONS } from "../../constants/languages.js";
import { createAvakInteractiveSeekbar } from "../components/seekbar.js";
import { createAvakVolumeControl } from "../components/volume-control.js";
import { safeNormalizePath } from "../../utils/folder-filter.js";
import { guessMediaMimeType } from "../../utils/media.js";
import { avakNotice } from "../../utils/notice.js";

export class AvakEmbeddedAudioManager {
  /** @param {ObsidianApp} app
   * @param {AvakPluginLike} plugin */
  constructor(app, plugin) {
    this.app = app;
    this.plugin = plugin;
    this.enabled = false;
    /** @type {MutationObserver | null} */
    this.observer = null;
    /** @type {number | null} */
    this.scanRaf = null;
    /** @type {Set<Document | HTMLElement>} */
    this.pendingRoots = new Set();
    /** @type {Map<HTMLElement, { mediaEl: HTMLMediaElement; isVideo: boolean; playerEl: HTMLDivElement; syncSubtitle: (curSec: number) => void; cleanup: () => void }>} */
    this.instances = new Map();
    /** @type {Map<string, AvakStaticSubtitleCue[]>} */
    this.subtitleCuesCache = new Map();
    /** @type {Map<string, Array<{ start: number; end: number }>>} */
    this.subtitleRangesCache = new Map();
  }

  get fa() {
    return (this.plugin?.settings?.uiLanguage || "fa") === "fa";
  }

  isEnabled() {
    return this.plugin?.settings?.enableCustomAudioPlayer !== false;
  }

  syncState() {
    if (this.isEnabled()) {
      this.enable();
    } else {
      this.disable();
    }
  }

  enable() {
    if (this.enabled) {
      this.scheduleScan(document);
      return;
    }
    this.enabled = true;
    try {
      document.body?.classList?.add("avak-custom-audio-enabled");
    } catch { /* ignored */ }

    this.scheduleScan(document);

    if (typeof MutationObserver !== "undefined" && !this.observer) {
      const targetRoot = document.querySelector(".workspace") || document.body;
      if (targetRoot) {
        this.observer = new MutationObserver((mutations) => {
          if (!this.enabled) return;
          for (const m of mutations) {
            if (!m.addedNodes || !m.addedNodes.length) continue;
            for (const node of m.addedNodes) {
              if (!node || node.nodeType !== 1) continue;
              const nodeEl = /** @type {HTMLElement} */ (node);
              if (nodeEl.classList?.contains("vt-embed-player") || nodeEl.closest?.(".vt-embed-player")) continue;
              if (
                nodeEl.tagName === "AUDIO" ||
                nodeEl.tagName === "VIDEO" ||
                nodeEl.classList?.contains("audio-embed") ||
                nodeEl.classList?.contains("video-embed") ||
                nodeEl.classList?.contains("media-embed") ||
                nodeEl.classList?.contains("internal-embed") ||
                nodeEl.querySelector?.("audio, video, .internal-embed.audio-embed, .internal-embed.video-embed, .internal-embed.media-embed")
              ) {
                const embedHost = /** @type {HTMLElement} */ (nodeEl.closest?.(".internal-embed") || nodeEl);
                this.scheduleScan(embedHost);
              }
            }
          }
        });
        this.observer.observe(targetRoot, { childList: true, subtree: true });
      }
    }
  }

  disable() {
    this.enabled = false;
    if (this.scanRaf !== null) {
      window.cancelAnimationFrame(this.scanRaf);
      this.scanRaf = null;
    }
    this.pendingRoots.clear();
    if (this.observer) {
      try { this.observer.disconnect(); } catch { /* ignored */ }
      this.observer = null;
    }
    try {
      document.body?.classList?.remove("avak-custom-audio-enabled");
    } catch { /* ignored */ }
    this.plugin?.recognition?.stopMediaLiveSubtitles?.().catch(() => {});
    this.restoreAll();
  }

  refresh() {
    this.restoreAll();
    if (this.isEnabled()) {
      this.enable();
      this.scheduleScan(document);
    } else {
      this.disable();
    }
  }

  /** @param {HTMLMediaElement | null} [exceptMedia] */
  pauseAll(exceptMedia = null) {
    for (const [embedEl, inst] of Array.from(this.instances.entries())) {
      if (!embedEl.isConnected) {
        this.teardownEmbed(embedEl);
        continue;
      }
      if (inst.mediaEl && inst.mediaEl !== exceptMedia && !inst.mediaEl.paused) {
        try { inst.mediaEl.pause(); } catch { /* ignored */ }
      }
    }
  }

  /** @param {Document | HTMLElement} [root] */
  scheduleScan(root = document) {
    if (!this.enabled || !root) return;
    this.pendingRoots.add(root);
    if (this.scanRaf !== null) return;
    this.scanRaf = window.requestAnimationFrame(() => {
      this.scanRaf = null;
      if (!this.enabled) return;
      const roots = Array.from(this.pendingRoots);
      this.pendingRoots.clear();
      this.pruneDisconnected();
      for (const r of roots) {
        if (r === document || r?.isConnected) {
          this.scanContainer(r);
        }
      }
    });
  }

  pruneDisconnected() {
    for (const embedEl of Array.from(this.instances.keys())) {
      if (!embedEl.isConnected) {
        this.teardownEmbed(embedEl);
      }
    }
  }

  restoreAll() {
    for (const embedEl of Array.from(this.instances.keys())) {
      this.teardownEmbed(embedEl);
    }
    this.instances.clear();
    // Sweep any orphaned or cloned players from hot-reloads or cached DOM
    try {
      document.querySelectorAll(".vt-video-stage").forEach((stageEl) => {
        try {
          const vid = stageEl.querySelector("video");
          if (vid && stageEl.parentNode) stageEl.parentNode.insertBefore(vid, stageEl);
          stageEl.remove();
        } catch { /* ignored */ }
      });
      document.querySelectorAll(".vt-embed-player").forEach((el) => {
        try { el.remove(); } catch { /* ignored */ }
      });
      document.querySelectorAll(".cm-embed-block.vt-embed-block").forEach((el) => {
        el.classList.remove("vt-embed-block");
      });
      document.querySelectorAll(".internal-embed.vt-embed-enhanced").forEach((rawEmbed) => {
        const embedEl = /** @type {HTMLElement} */ (rawEmbed);
        embedEl.classList.remove("vt-embed-enhanced", "is-video", "is-audio", "is-playing", "vt-video-kb-host");
        embedEl.removeAttribute("tabindex");
        try { delete embedEl.dataset.avakAudioEnhanced; } catch { /* ignored */ }
      });
      document.querySelectorAll("audio.vt-embed-native-hidden").forEach((a) => {
        a.classList.remove("vt-embed-native-hidden");
      });
      document.querySelectorAll("video.vt-embed-video-el").forEach((v) => {
        v.classList.remove("vt-embed-video-el");
        v.controls = true;
        v.setAttribute("controls", "");
      });
    } catch { /* ignored */ }
  }

  /** @param {HTMLElement} embedEl */
  teardownEmbed(embedEl) {
    const inst = this.instances.get(embedEl);
    if (inst) {
      try { inst.cleanup?.(); } catch { /* ignored */ }
      if (inst.playerEl && inst.playerEl.isConnected) {
        try { inst.playerEl.remove(); } catch { /* ignored */ }
      }
      if (inst.mediaEl) {
        inst.mediaEl.classList.remove("vt-embed-native-hidden", "vt-embed-video-el");
        if (inst.isVideo) {
          inst.mediaEl.controls = true;
          inst.mediaEl.setAttribute("controls", "");
        }
      }
      this.instances.delete(embedEl);
    }
    if (embedEl) {
      embedEl.classList.remove("vt-embed-enhanced", "is-video", "is-audio", "is-playing", "vt-video-kb-host");
      embedEl.removeAttribute("tabindex");
      if (embedEl.parentElement?.classList?.contains("vt-embed-block")) {
        embedEl.parentElement.classList.remove("vt-embed-block");
      }
      try { delete embedEl.dataset.avakAudioEnhanced; } catch { /* ignored */ }
    }
  }

  /** @param {Element | null | undefined} el
   * @returns {string} */
  findOwningNotePath(el) {
    try {
      const leafEl = el?.closest?.(".workspace-leaf");
      if (leafEl && this.app?.workspace?.iterateAllLeaves) {
        let foundPath = "";
        this.app.workspace.iterateAllLeaves((leaf) => {
          const v = /** @type {ObsidianMarkdownView} */ (leaf?.view);
          if (!foundPath && /** @type {{ containerEl?: Element }} */ (leaf)?.containerEl === leafEl && v?.file?.path) {
            foundPath = v.file.path;
          }
        });
        if (foundPath) return foundPath;
      }
    } catch { /* ignored */ }
    return this.app?.workspace?.getActiveFile?.()?.path || "";
  }

  /** @param {HTMLElement} embedEl
   * @param {HTMLMediaElement} mediaEl
   * @param {string} sourcePath
   * @returns {{ tfile: ObsidianTFile | null; displayName: string }} */
  resolveEmbeddedFile(embedEl, mediaEl, sourcePath) {
    const candidates = [
      embedEl?.getAttribute?.("src"),
      embedEl?.getAttribute?.("alt"),
      mediaEl?.getAttribute?.("src"),
      mediaEl?.querySelector?.("source[src]")?.getAttribute?.("src"),
      mediaEl?.currentSrc,
      mediaEl?.src,
    ].map((value) => String(value || "").trim()).filter(Boolean);

    let resourceBase = "";
    try {
      if (typeof this.app?.vault?.adapter?.getResourcePath === "function") {
        resourceBase = String(this.app.vault.adapter.getResourcePath("") || "").split("?")[0].replace(/\/+$/, "");
      }
    } catch { /* ignored */ }

    let tfile = null;
    let linkTarget = "";
    for (const raw of candidates) {
      const candidate = raw.split("#")[0].split("|")[0].split("?")[0].trim();
      if (!candidate) continue;
      linkTarget = candidate;

      if (resourceBase && candidate.startsWith(resourceBase + "/") && this.app?.vault?.getAbstractFileByPath) {
        try {
          const relRaw = candidate.slice(resourceBase.length + 1);
          const relDecoded = /%[0-9a-f]{2}/i.test(relRaw) ? decodeURIComponent(relRaw) : relRaw;
          const direct = this.app.vault.getAbstractFileByPath(safeNormalizePath(relDecoded));
          if (direct && !("children" in direct)) tfile = /** @type {ObsidianTFile} */ (direct);
        } catch { /* ignored */ }
      }

      if (!tfile && this.app?.metadataCache?.getFirstLinkpathDest) {
        try { tfile = this.app.metadataCache.getFirstLinkpathDest(candidate, sourcePath || ""); } catch { /* ignored */ }
      }
      if (!tfile && this.app?.metadataCache?.getFirstLinkpathDest && /%[0-9a-f]{2}/i.test(candidate)) {
        try { tfile = this.app.metadataCache.getFirstLinkpathDest(decodeURIComponent(candidate), sourcePath || ""); } catch { /* ignored */ }
      }
      if (!tfile && this.app?.vault?.getAbstractFileByPath) {
        try {
          const direct = this.app.vault.getAbstractFileByPath(safeNormalizePath(candidate));
          if (direct && !("children" in direct)) tfile = /** @type {ObsidianTFile} */ (direct);
        } catch { /* ignored */ }
      }
      if (!tfile && /^(?:app|capacitor):\/\//i.test(candidate) && this.app?.metadataCache?.getFirstLinkpathDest) {
        try {
          const decoded = /%[0-9a-f]{2}/i.test(candidate) ? decodeURIComponent(candidate) : candidate;
          const baseName = decoded.split(/[\\/]/).pop() || "";
          if (baseName) {
            tfile = this.app.metadataCache.getFirstLinkpathDest(baseName, sourcePath || "");
          }
        } catch { /* ignored */ }
      }
      if (tfile) break;
    }

    let displayName = tfile?.name || "";
    if (!displayName && linkTarget) {
      try {
        const clean = decodeURIComponent(linkTarget.split("?")[0]);
        displayName = clean.split(/[\\/]/).pop() || clean;
      } catch { displayName = linkTarget.split(/[\\/]/).pop() || linkTarget; }
    }
    return { tfile, displayName: displayName || (this.fa ? "فایل رسانه‌ای" : "Media") };
  }

  /** @param {Document | HTMLElement} container
   * @param {string} [explicitSourcePath] */
  scanContainer(container, explicitSourcePath = "") {
    if (!this.enabled || !container) return;
    /** @type {Set<HTMLElement>} */
    const candidates = new Set();

    if (container.nodeType === 1) {
      const containerEl = /** @type {HTMLElement} */ (container);
      if (containerEl.matches?.(".internal-embed.audio-embed, .internal-embed.video-embed, .internal-embed.media-embed, .internal-embed")) {
        candidates.add(containerEl);
      }
      if (containerEl.tagName === "AUDIO" || containerEl.tagName === "VIDEO") {
        const host = /** @type {HTMLElement | null} */ (containerEl.closest?.(".internal-embed") || null);
        if (host) candidates.add(host);
      }
    }

    try {
      const embeds = container.querySelectorAll?.(".internal-embed.audio-embed, .internal-embed.video-embed, .internal-embed.media-embed, .internal-embed");
      if (embeds) {
        for (const el of embeds) candidates.add(el);
      }
    } catch { /* ignored */ }

    for (const embedEl of candidates) {
      this.enhanceEmbed(embedEl, explicitSourcePath);
    }
  }

  /** @param {HTMLElement} embedEl
   * @param {string} [explicitSourcePath] */
  enhanceEmbed(embedEl, explicitSourcePath = "") {
    if (!this.enabled || !embedEl || !embedEl.isConnected) return;
    if (embedEl.closest?.(".vt-modal, .vt-mini-player, .vt-embed-player")) return;

    const videoEl = embedEl.querySelector("video");
    const audioEl = !videoEl ? embedEl.querySelector("audio") : null;
    const mediaEl = videoEl || audioEl;
    if (!mediaEl) return;

    // Ensure this embedEl is the direct closest .internal-embed owning this mediaEl (prevents nested transclusion duplicates)
    const directHost = mediaEl.closest?.(".internal-embed");
    if (directHost && directHost !== embedEl) return;

    if (embedEl.querySelector("img, iframe")) return;

    const isVideo = Boolean(videoEl);
    const sourcePath = explicitSourcePath || this.findOwningNotePath(embedEl);
    if (sourcePath && typeof this.plugin?.isPathAllowed === "function" && !this.plugin.isPathAllowed(sourcePath)) {
      if (this.instances.has(embedEl)) this.teardownEmbed(embedEl);
      embedEl.querySelectorAll(".vt-embed-player").forEach((stale) => {
        try { stale.remove(); } catch { /* ignored */ }
      });
      return;
    }

    const existing = this.instances.get(embedEl);
    if (existing && existing.mediaEl === mediaEl && existing.playerEl?.isConnected) {
      // Remove any accidental extra/cloned .vt-embed-player siblings while preserving the active instance
      embedEl.querySelectorAll(".vt-embed-player").forEach((el) => {
        if (el !== existing.playerEl) {
          try { el.remove(); } catch { /* ignored */ }
        }
      });
      return;
    }
    if (existing) {
      this.teardownEmbed(embedEl);
    }
    // Always purge any stale/cloned/orphaned players inside this embed before mounting the new one
    embedEl.querySelectorAll(".vt-embed-player").forEach((stale) => {
      try { stale.remove(); } catch { /* ignored */ }
    });

    const fa = this.fa;
    const { tfile, displayName } = this.resolveEmbeddedFile(embedEl, mediaEl, sourcePath);

    embedEl.classList.add("vt-embed-enhanced", isVideo ? "is-video" : "is-audio");
    embedEl.dataset.avakAudioEnhanced = "1";
    if (embedEl.parentElement?.classList?.contains("cm-embed-block")) {
      embedEl.parentElement.classList.add("vt-embed-block");
    }

    let videoStage = null;
    let subOverlay = null;
    let subCueEl = null;
    const getDefaultSubLang = () => {
      const pref = this.plugin?.settings?.videoSubtitleLanguage || "auto";
      return pref === "auto" ? (this.plugin?.settings?.language || "fa") : pref;
    };
    let selectedSubLang = getDefaultSubLang();
    /** @param {string} lang
     * @returns {string} */
    const getCueCacheKey = (lang) => (tfile?.path ? `${tfile.path}::${lang}` : "");
    let activeCues = (isVideo && tfile?.path && this.subtitleCuesCache.get(getCueCacheKey(selectedSubLang))) || [];
    let subLocalEnabled = this.plugin?.settings?.videoSubtitlesEnabled !== false;

    /** @type {HTMLDivElement | null} */
    let osdEl = null;
    /** @type {number | null} */
    let osdTimer = null;
    /** @param {string} label */
    const showOsd = (label) => {
      if (!osdEl || !label) return;
      osdEl.textContent = label;
      osdEl.classList.add("is-visible");
      if (osdTimer !== null) window.clearTimeout(osdTimer);
      osdTimer = window.setTimeout(() => {
        osdEl?.classList.remove("is-visible");
        osdTimer = null;
      }, 720);
    };

    const focusPlayerHost = () => {
      if (!isVideo) return;
      try {
        if (document.activeElement !== embedEl) {
          embedEl.focus({ preventScroll: true });
        }
      } catch {
        try { embedEl.focus(); } catch { /* ignored */ }
      }
    };

    if (isVideo) {
      embedEl.classList.add("vt-video-kb-host");
      embedEl.setAttribute("tabindex", "0");
      embedEl.setAttribute("aria-label", displayName || (fa ? "پخش‌کننده ویدیو" : "Video player"));

      mediaEl.classList.add("vt-embed-video-el");
      mediaEl.controls = false;
      mediaEl.removeAttribute("controls");
      mediaEl.setAttribute("playsinline", "");

      videoStage = document.createElement("div");
      videoStage.className = "vt-video-stage";
      mediaEl.parentNode?.insertBefore(videoStage, mediaEl);
      videoStage.appendChild(mediaEl);

      osdEl = document.createElement("div");
      osdEl.className = "vt-video-osd";
      osdEl.setAttribute("dir", "auto");
      videoStage.appendChild(osdEl);

      subOverlay = document.createElement("div");
      subOverlay.className = "vt-video-sub-overlay is-hidden";
      subCueEl = document.createElement("div");
      subCueEl.className = "vt-video-sub-cue";
      subCueEl.setAttribute("dir", "auto");
      subOverlay.appendChild(subCueEl);
      videoStage.appendChild(subOverlay);
    } else {
      mediaEl.classList.add("vt-embed-native-hidden");
    }

    const player = document.createElement("div");
    player.className = "vt-embed-player" + (isVideo ? " is-video-bar" : " is-audio-card");
    player.setAttribute("contenteditable", "false");
    player.setAttribute("dir", "ltr");

    /** @param {Event} e */
    const stopEditorLeak = (e) => {
      e.stopPropagation();
    };
    player.addEventListener("mousedown", (e) => {
      const tEl = e.target instanceof Element ? e.target : null;
      const tag = tEl?.tagName;
      if (!tEl?.closest?.(".vt-seek-hit") && tag !== "INPUT" && tag !== "SELECT") {
        e.preventDefault();
        focusPlayerHost();
      }
      e.stopPropagation();
    });
    player.addEventListener("click", stopEditorLeak);
    player.addEventListener("dblclick", stopEditorLeak);

    const togglePlay = () => {
      if (mediaEl.paused) {
        this.pauseAll(mediaEl);
        if (this.plugin?.miniPlayer?.mediaEl && !this.plugin.miniPlayer.mediaEl.paused) {
          try { this.plugin.miniPlayer.mediaEl.pause(); } catch { /* ignored */ }
        }
        mediaEl.play().catch(() => {});
      } else {
        mediaEl.pause();
      }
    };

    const toggleFullscreen = () => {
      try {
        const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
        if (fsEl) {
          (document.exitFullscreen || document.webkitExitFullscreen)?.call(document);
        } else if (typeof embedEl.requestFullscreen === "function") {
          embedEl.requestFullscreen();
        } else if (typeof embedEl.webkitRequestFullscreen === "function") {
          embedEl.webkitRequestFullscreen();
        } else if (isVideo && typeof /** @type {HTMLVideoElement} */ (mediaEl).webkitEnterFullscreen === "function") {
          /** @type {HTMLVideoElement} */ (mediaEl).webkitEnterFullscreen();
        }
      } catch { /* ignored */ }
    };

    /** @param {MouseEvent} e */
    const onVideoClick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      focusPlayerHost();
      togglePlay();
    };
    /** @param {MouseEvent} e */
    const onVideoDblClick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      focusPlayerHost();
      toggleFullscreen();
    };
    /** @param {MouseEvent} e */
    const onVideoMouseDown = (e) => {
      e.preventDefault();
      e.stopPropagation();
      focusPlayerHost();
    };
    if (isVideo) {
      mediaEl.addEventListener("mousedown", onVideoMouseDown);
      mediaEl.addEventListener("click", onVideoClick);
      mediaEl.addEventListener("dblclick", onVideoDblClick);
    }

    // --- Row 1: Full-Width Seekbar + Clean Edge Times & Centered Filename ---
    const seekbarCtrl = createAvakInteractiveSeekbar({
      getMedia: () => mediaEl,
      fa,
      showEdgeTimes: true,
      centerLabel: displayName,
    });
    let subBufBarEl = null;
    let subBufBadgeEl = null;
    if (isVideo) {
      const seekTrack = seekbarCtrl.el.querySelector(".vt-seek-track");
      if (seekTrack) {
        subBufBarEl = document.createElement("div");
        subBufBarEl.className = "vt-seek-sub-buffer";
        seekTrack.appendChild(subBufBarEl);
      }
      const durSpan = seekbarCtrl.el.querySelector(".vt-seek-time-dur");
      if (durSpan && durSpan.parentNode) {
        const durWrap = document.createElement("span");
        durWrap.className = "vt-seek-time-dur-wrap";
        subBufBadgeEl = document.createElement("span");
        subBufBadgeEl.className = "vt-sub-buf-badge is-hidden";
        subBufBadgeEl.setAttribute("dir", "ltr");
        durSpan.parentNode.insertBefore(durWrap, durSpan);
        durWrap.append(subBufBadgeEl, durSpan);
      }
    }

    // --- Row 2: Clean 3-Zone Balanced Control Bar (Left: Stamp/Review/Transcribe · Center: -5s Play +5s · Right: Speed/Mute/FS) ---
    const controlsRow = document.createElement("div");
    controlsRow.className = "vt-embed-controls vt-player-bar-grid";
    controlsRow.setAttribute("dir", "ltr");

    // Left Zone: Stamp + Review + Transcribe
    const leftZone = document.createElement("div");
    leftZone.className = "vt-player-zone is-left";

    const stampBtn = document.createElement("button");
    stampBtn.type = "button";
    stampBtn.className = "vt-mini-player-stamp-btn";
    stampBtn.title = fa ? "درج زمان همین لحظه در یادداشت" : "Stamp current time into note";
    stampBtn.setAttribute("aria-label", stampBtn.title);
    const stampIcon = document.createElement("span");
    stampIcon.className = "vt-mini-stamp-icon";
    setIcon(stampIcon, "bookmark-plus");
    const stampLabel = document.createElement("span");
    stampLabel.className = "vt-mini-stamp-label";
    stampLabel.textContent = fa ? "زمان" : "Stamp";
    stampBtn.append(stampIcon, stampLabel);

    stampBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const sec = Number.isFinite(mediaEl.currentTime) ? Math.max(0, Math.floor(mediaEl.currentTime)) : 0;
      const notePath = this.findOwningNotePath(embedEl) || sourcePath || "";
      if (notePath && tfile?.path && this.plugin?.bindAudioToNote) {
        this.plugin.bindAudioToNote(notePath, {
          vaultPath: tfile.path,
          title: displayName,
        });
      }
      const ok = this.plugin?.insertTimestampAtCursor?.(sec);
      if (ok) {
        stampBtn.classList.add("is-stamped");
        window.setTimeout(() => stampBtn.classList.remove("is-stamped"), 450);
      }
    });
    leftZone.appendChild(stampBtn);

    const reviewBtn = document.createElement("button");
    reviewBtn.type = "button";
    reviewBtn.className = "vt-ghost-icon-btn";
    reviewBtn.title = fa
      ? "باز کردن در پخش‌کننده مرور صوتی آواک"
      : "Open in Avak Audio Review Player";
    reviewBtn.setAttribute("aria-label", reviewBtn.title);
    setIcon(reviewBtn, "headphones");
    reviewBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const curSec = Number.isFinite(mediaEl.currentTime) ? Math.max(0, mediaEl.currentTime) : 0;
      const wasPlaying = !mediaEl.paused;
      try { mediaEl.pause(); } catch { /* ignored */ }

      const notePath = this.findOwningNotePath(embedEl) || sourcePath || "";
      if (notePath && tfile?.path && this.plugin?.bindAudioToNote) {
        this.plugin.bindAudioToNote(notePath, {
          vaultPath: tfile.path,
          title: displayName,
        });
      }
      this.plugin?.miniPlayer?.openAndPlay({
        file: tfile?.path || "",
        directUrl: tfile?.path ? "" : (mediaEl.currentSrc || mediaEl.src || ""),
        time: curSec,
        title: displayName,
        notePath,
        autoPlay: wasPlaying,
        reviewMode: true,
      });
    });
    leftZone.appendChild(reviewBtn);

    if (tfile) {
      const transcribeBtn = document.createElement("button");
      transcribeBtn.type = "button";
      transcribeBtn.className = "vt-ghost-icon-btn";
      transcribeBtn.title = fa ? "تبدیل به متن با آواک" : "Transcribe with Avak";
      transcribeBtn.setAttribute("aria-label", transcribeBtn.title);
      setIcon(transcribeBtn, "file-text");
      transcribeBtn.addEventListener("click", async (e) => {
        e.preventDefault();
        e.stopPropagation();
        try {
          if (typeof this.app?.vault?.readBinary !== "function") return;
          const buf = await this.app.vault.readBinary(tfile);
          const fObj = new File([buf], tfile.name || displayName, {
            type: guessMediaMimeType(tfile.name || displayName),
          });
          fObj._avakVaultPath = tfile.path;
          this.plugin?.openFileTranscriber?.({ preselectedFile: fObj });
        } catch {
          avakNotice(fa ? "خواندن فایل ناموفق بود." : "Could not read media file.", { type: "error" });
        }
      });
      leftZone.appendChild(transcribeBtn);
    }

    // Center Zone: Symmetrical -5s · Play/Pause · +5s
    const centerZone = document.createElement("div");
    centerZone.className = "vt-player-zone is-center";

    const backBtn = document.createElement("button");
    backBtn.type = "button";
    backBtn.className = "vt-ghost-step-btn";
    backBtn.textContent = "-5s";
    backBtn.title = fa ? "۵ ثانیه به عقب (← / J)" : "Back 5 seconds (← / J)";
    backBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      try { mediaEl.currentTime = Math.max(0, (mediaEl.currentTime || 0) - 5); } catch { /* ignored */ }
    });

    const playBtn = document.createElement("button");
    playBtn.type = "button";
    playBtn.className = "vt-embed-play-btn";
    playBtn.title = fa ? "پخش / توقف (Space / K)" : "Play / Pause (Space / K)";
    setIcon(playBtn, mediaEl.paused ? "play" : "pause");
    playBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      togglePlay();
    });

    const fwdBtn = document.createElement("button");
    fwdBtn.type = "button";
    fwdBtn.className = "vt-ghost-step-btn";
    fwdBtn.textContent = "+5s";
    fwdBtn.title = fa ? "۵ ثانیه به جلو (→ / L)" : "Forward 5 seconds (→ / L)";
    fwdBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const dur = Number.isFinite(mediaEl.duration) ? mediaEl.duration : Infinity;
      try { mediaEl.currentTime = Math.min(dur, (mediaEl.currentTime || 0) + 5); } catch { /* ignored */ }
    });

    centerZone.append(backBtn, playBtn, fwdBtn);

    // Right Zone: Speed · Mute · (Fullscreen for video)
    const rightZone = document.createElement("div");
    rightZone.className = "vt-player-zone is-right";

    const rates = [0.75, 1, 1.25, 1.5, 2];
    /** @param {number} r
     * @returns {number} */
    const findRateIdx = (r) => {
      const idx = rates.indexOf(r);
      return idx >= 0 ? idx : 1;
    };
    let rateIdx = findRateIdx(mediaEl.playbackRate);
    /** @param {number} idx
     * @param {boolean} [notifyOsd] */
    const applyRateIdx = (idx, notifyOsd = false) => {
      rateIdx = Math.max(0, Math.min(rates.length - 1, idx));
      const rate = rates[rateIdx];
      speedBtn.textContent = `${rate}×`;
      mediaEl.playbackRate = rate;
      if (notifyOsd) showOsd(`${rate}×`);
    };
    const speedBtn = document.createElement("button");
    speedBtn.type = "button";
    speedBtn.className = "vt-ghost-step-btn vt-speed-btn";
    speedBtn.textContent = `${rates[rateIdx]}×`;
    speedBtn.title = fa ? "سرعت پخش ([ / ])" : "Playback speed ([ / ])";
    speedBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      applyRateIdx((rateIdx + 1) % rates.length, false);
    });
    rightZone.appendChild(speedBtn);

    const volCtrl = createAvakVolumeControl({
      getMedia: () => mediaEl,
      plugin: this.plugin,
      fa,
    });
    volCtrl.applySavedToMedia(mediaEl);
    rightZone.appendChild(volCtrl.el);

    /** @type {number | null} */
    let liveSeekTimer = null;
    let liveSubStarting = false;
    let subSessionEnabled = false;
    let liveSubGeneration = 0;
    /** @type {AvakSubtitleCue[]} */
    let bufferedCues = [];
    /** @type {AvakBufferState | null} */
    let subBufferState = null;
    /** @type {number | string | null} */
    let activeCueId = null;
    /** @type {HTMLSpanElement[]} */
    let activeCueWordEls = [];
    let activeWordIdx = -1;
    /** @type {number | null} */
    let subRafId = null;
    let subLastRafAt = 0;
    /** @type {number | null} */
    let volSaveTimer = null;
    let clearLiveSeekTimer = () => {};
    let clearLiveSubtitle = () => {};
    let stopLiveSubtitles = async () => {};
    let toggleCc = async () => {};
    let startSubHighlightRaf = () => {};
    let stopSubHighlightRaf = () => {};
    let updateBufferIndicator = () => {};

    if (isVideo) {
      clearLiveSeekTimer = () => {
        if (liveSeekTimer !== null) {
          window.clearTimeout(liveSeekTimer);
          liveSeekTimer = null;
        }
      };

      const resetCueDom = () => {
        activeCueId = null;
        activeCueWordEls = [];
        activeWordIdx = -1;
        if (subCueEl) {
          subCueEl.empty();
          subCueEl.classList.remove("is-visible", "is-buffering");
        }
      };

      clearLiveSubtitle = () => {
        bufferedCues = [];
        subBufferState = null;
        resetCueDom();
        updateBufferIndicator();
      };

      stopSubHighlightRaf = () => {
        if (subRafId !== null) {
          window.cancelAnimationFrame(subRafId);
          subRafId = null;
        }
        subLastRafAt = 0;
      };

      startSubHighlightRaf = () => {
        stopSubHighlightRaf();
        if (!subSessionEnabled || mediaEl.paused || mediaEl.ended) return;
        /** @param {number} ts */
        const tick = (ts) => {
          if (!subSessionEnabled || mediaEl.paused || mediaEl.ended || !embedEl.isConnected) {
            subRafId = null;
            return;
          }
          if (!subLastRafAt || ts - subLastRafAt >= 33) {
            subLastRafAt = ts;
            syncSubtitle(Number.isFinite(mediaEl.currentTime) ? mediaEl.currentTime : 0);
          }
          subRafId = window.requestAnimationFrame(tick);
        };
        subRafId = window.requestAnimationFrame(tick);
      };

      const subCtrlGroup = document.createElement("div");
      subCtrlGroup.className = "vt-sub-ctrl-group";

      const ccBtn = document.createElement("button");
      ccBtn.type = "button";
      ccBtn.className = "vt-sub-cc-btn";
      const ccDot = document.createElement("span");
      ccDot.className = "vt-sub-cc-dot";
      const ccText = document.createElement("span");
      ccText.className = "vt-sub-cc-text";
      ccText.textContent = "CC";
      ccBtn.append(ccDot, ccText);
      const defaultCcTitle = fa ? "زیرنویس پیش‌نگر بافرشده (C)" : "Look-ahead buffered subtitles (C)";
      ccBtn.title = defaultCcTitle;
      ccBtn.setAttribute("aria-pressed", "false");

      // Compact language selector: visible label hugs the chevron cleanly, native <select> overlays transparently
      const langWrap = document.createElement("div");
      langWrap.className = "vt-sub-lang-wrap";
      langWrap.title = fa ? "زبان زیرنویس این فیلم" : "Subtitle language for this video";

      const langLabel = document.createElement("span");
      langLabel.className = "vt-sub-lang-label";
      langLabel.setAttribute("dir", "auto");

      const langChevron = document.createElement("span");
      langChevron.className = "vt-sub-lang-chevron";
      setIcon(langChevron, "chevron-down");

      const subLangSelect = document.createElement("select");
      subLangSelect.className = "vt-sub-lang-native";
      subLangSelect.title = langWrap.title;
      subLangSelect.setAttribute("aria-label", langWrap.title);
      subLangSelect.dir = fa ? "rtl" : "ltr";

      /** @param {string} code
       * @returns {string} */
      const getLangDisplayName = (code) => LANGUAGE_LABELS[code]?.[fa ? 0 : 1] || code.toUpperCase();
      /** @param {string} code
       * @returns {string} */
      const getCompactLangLabel = (code) => {
        if (code === "en-fa") return fa ? "فا/EN" : "FA/EN";
        return getLangDisplayName(code);
      };

      for (const code of LANGUAGE_OPTIONS) {
        const opt = document.createElement("option");
        const label = getLangDisplayName(code);
        opt.value = code;
        opt.textContent = label;
        if (code === selectedSubLang) opt.selected = true;
        subLangSelect.appendChild(opt);
      }
      subLangSelect.value = selectedSubLang;
      langLabel.textContent = getCompactLangLabel(selectedSubLang);

      subLangSelect.addEventListener("mousedown", (e) => e.stopPropagation());
      subLangSelect.addEventListener("click", (e) => e.stopPropagation());

      langWrap.append(langLabel, langChevron, subLangSelect);

      updateBufferIndicator = () => {
        const dur = Number.isFinite(mediaEl.duration) && mediaEl.duration > 0 ? mediaEl.duration : 0;
        const st = subBufferState;
        if (!subSessionEnabled || !st) {
          subCtrlGroup.classList.remove("is-buffering", "is-buffered");
          if (subBufBadgeEl) {
            subBufBadgeEl.textContent = "";
            subBufBadgeEl.classList.add("is-hidden");
            subBufBadgeEl.classList.remove("is-ready");
          }
          if (subBufBarEl) {
            subBufBarEl.setCssStyles({ left: "0%", width: "0%" });
          }
          return;
        }

        const ahead = Math.max(0, Math.round(st.aheadSec || 0));
        const isBuffering = Boolean(st.buffering);
        subCtrlGroup.classList.toggle("is-buffering", isBuffering);
        subCtrlGroup.classList.toggle("is-buffered", !isBuffering);

        if (subBufBadgeEl) {
          subBufBadgeEl.classList.remove("is-hidden");
          subBufBadgeEl.classList.toggle("is-ready", !isBuffering);
          if (st.streamEnded) {
            subBufBadgeEl.textContent = "CC ✓";
          } else if (isBuffering && ahead < 2) {
            subBufBadgeEl.textContent = fa ? "بافر…" : "buf…";
          } else {
            subBufBadgeEl.textContent = `CC +${ahead}s`;
          }
          subBufBadgeEl.title = fa
            ? `بافر زیرنویس: ${ahead} ثانیه جلوتر پردازش شده`
            : `Subtitle buffer: ${ahead}s processed ahead`;
        }

        if (subBufBarEl && dur > 0) {
          const minPct = Math.max(0, Math.min(100, ((Number(st.bufferedMinSec) || 0) / dur) * 100));
          const maxPct = Math.max(minPct, Math.min(100, ((Number(st.processedUntilSec) || 0) / dur) * 100));
          subBufBarEl.style.left = `${minPct}%`;
          subBufBarEl.style.width = `${Math.max(0, maxPct - minPct)}%`;
        }
      };

      /** @param {boolean} on */
      const setSubUiActive = (on) => {
        subCtrlGroup.classList.toggle("is-active", on);
        ccBtn.classList.toggle("is-active", on);
        ccBtn.setAttribute("aria-pressed", on ? "true" : "false");
        subOverlay?.classList.toggle("is-hidden", !on);
        if (!on) {
          stopSubHighlightRaf();
          subCtrlGroup.classList.remove("is-buffering", "is-buffered");
        }
        updateBufferIndicator();
      };

      /** @param {AvakSubtitleCue} cue */
      const insertBufferedCue = (cue) => {
        if (!cue || !cue.text || !Array.isArray(cue.words) || !cue.words.length) return;
        const curSec = Number.isFinite(mediaEl.currentTime) ? mediaEl.currentTime : 0;

        // Deduplicate by id
        if (bufferedCues.some((c) => c.id === cue.id)) return;

        // Clamp previous overlapping cue end cleanly so the new finalized sentence starts on time
        if (bufferedCues.length > 0) {
          const last = bufferedCues[bufferedCues.length - 1];
          if (last.endSec > cue.startSec && cue.startSec > last.startSec + 0.15) {
            last.endSec = cue.startSec - 0.02;
          }
        }
        bufferedCues.push(cue);
        bufferedCues.sort((a, b) => a.startSec - b.startSec);

        // Keep ~35s behind current playback so -5s / -10s back-seeks hit the buffer instantly
        const pruneBefore = curSec - 35;
        while (bufferedCues.length > 0 && bufferedCues[0].endSec < pruneBefore) {
          const dropped = bufferedCues.shift();
          if (dropped && dropped.id === activeCueId) resetCueDom();
        }
      };

      stopLiveSubtitles = async () => {
        liveSubGeneration++;
        liveSubStarting = false;
        stopSubHighlightRaf();
        clearLiveSeekTimer();
        clearLiveSubtitle();
        await this.plugin?.recognition?.stopMediaLiveSubtitles?.().catch(() => {});
      };

      const startLiveSubtitles = async () => {
        if (liveSubStarting || !subSessionEnabled) return;
        liveSubStarting = true;
        activeCues = [];
        clearLiveSubtitle();
        const generation = ++liveSubGeneration;
        ccBtn.classList.add("is-loading");
        try {
          const activeTFile = tfile || this.resolveEmbeddedFile(embedEl, mediaEl, sourcePath).tfile || null;
          await this.plugin?.recognition?.startMediaLiveSubtitles?.(mediaEl, selectedSubLang, {
            tfile: activeTFile,
            onStatus: (statusText) => {
              if (generation === liveSubGeneration && statusText) {
                ccBtn.title = String(statusText);
              }
            },
            onSubtitleCue: (cue) => {
              if (generation !== liveSubGeneration || !subSessionEnabled) return;
              insertBufferedCue(cue);
              syncSubtitle(Number.isFinite(mediaEl.currentTime) ? mediaEl.currentTime : 0);
            },
            onBufferState: (bufState) => {
              if (generation !== liveSubGeneration || !subSessionEnabled) return;
              subBufferState = bufState;
              updateBufferIndicator();
              if (activeCueId === null || activeCueId === "__buffering__") {
                syncSubtitle(Number.isFinite(mediaEl.currentTime) ? mediaEl.currentTime : 0);
              }
            },
            onError: (error) => {
              if (generation !== liveSubGeneration) return;
              avakNotice(
                fa
                  ? `خطای زیرنویس: ${String(error?.message || error).slice(0, 140)}`
                  : `Subtitle error: ${String(error?.message || error).slice(0, 140)}`,
                { type: "error" }
              );
            },
          });
          if (generation !== liveSubGeneration || !subSessionEnabled) {
            await this.plugin?.recognition?.stopMediaLiveSubtitles?.().catch(() => {});
          } else {
            startSubHighlightRaf();
          }
        } catch (error) {
          if (generation === liveSubGeneration) {
            subSessionEnabled = false;
            subLocalEnabled = false;
            setSubUiActive(false);
            avakNotice(
              fa
                ? `شروع زیرنویس ناموفق بود: ${String(error?.message || error).slice(0, 140)}`
                : `Could not start subtitles: ${String(error?.message || error).slice(0, 140)}`,
              { type: "error" }
            );
          }
        } finally {
          if (generation === liveSubGeneration) {
            liveSubStarting = false;
            ccBtn.classList.remove("is-loading");
            ccBtn.title = defaultCcTitle;
          }
        }
      };

      toggleCc = async (notifyOsd = false) => {
        subSessionEnabled = !subSessionEnabled;
        subLocalEnabled = subSessionEnabled;
        setSubUiActive(subSessionEnabled);
        if (notifyOsd) {
          showOsd(subSessionEnabled ? (fa ? "زیرنویس روشن" : "CC ON") : (fa ? "زیرنویس خاموش" : "CC OFF"));
        }
        if (subSessionEnabled) await startLiveSubtitles();
        else await stopLiveSubtitles();
      };

      subLangSelect.addEventListener("change", async (e) => {
        e.stopPropagation();
        selectedSubLang = subLangSelect.value || getDefaultSubLang();
        langLabel.textContent = getCompactLangLabel(selectedSubLang);
        activeCues = [];
        clearLiveSubtitle();
        focusPlayerHost();
        if (subSessionEnabled) {
          ccBtn.classList.add("is-loading");
          try {
            await this.plugin?.recognition?.resetMediaLiveSubtitlesStream?.(selectedSubLang);
            startSubHighlightRaf();
          } catch (error) {
            avakNotice(
              fa
                ? `تغییر زبان ناموفق بود: ${String(error?.message || error).slice(0, 90)}`
                : `Could not change subtitle language: ${String(error?.message || error).slice(0, 90)}`,
              { type: "error" }
            );
          } finally {
            ccBtn.classList.remove("is-loading");
          }
        }
      });

      ccBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        focusPlayerHost();
        toggleCc(false);
      });

      subCtrlGroup.append(ccBtn, langWrap);
      rightZone.appendChild(subCtrlGroup);
    }

    let fsBtn = null;
    if (isVideo) {
      fsBtn = document.createElement("button");
      fsBtn.type = "button";
      fsBtn.className = "vt-ghost-icon-btn vt-fs-btn";
      fsBtn.title = fa ? "تمام‌صفحه (F)" : "Fullscreen (F)";
      setIcon(fsBtn, "maximize");
      fsBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        focusPlayerHost();
        toggleFullscreen();
      });
      rightZone.appendChild(fsBtn);
    }

    controlsRow.append(leftZone, centerZone, rightZone);
    player.append(seekbarCtrl.el, controlsRow);

    /** @param {number} curSec */
    const syncSubtitle = (curSec) => {
      if (!subCueEl || !subOverlay) return;
      const offset = Number(this.plugin?.settings?.videoSubtitleOffsetSec) || 0;
      const t = curSec - offset;

      if (subSessionEnabled && subLocalEnabled) {
        let hit = null;
        for (let i = 0; i < bufferedCues.length; i++) {
          const c = bufferedCues[i];
          const next = i + 1 < bufferedCues.length ? bufferedCues[i + 1] : null;
          const tailLimit = next ? Math.min(c.endSec + 0.35, next.startSec - 0.02) : c.endSec + 0.35;
          if (t >= c.startSec && t <= tailLimit) {
            hit = c;
            break;
          }
        }

        if (!hit) {
          const st = subBufferState;
          const waitingForLookahead = Boolean(
            st &&
            !st.streamEnded &&
            t >= (Number(st.streamOriginSec) || 0) - 0.2 &&
            (Number(st.processedUntilSec) || 0) < t + 2.5
          );
          if (waitingForLookahead) {
            if (activeCueId !== "__buffering__") {
              activeCueId = "__buffering__";
              activeCueWordEls = [];
              activeWordIdx = -1;
              subCueEl.empty();
              subCueEl.setAttribute("dir", fa ? "rtl" : "ltr");
              subCueEl.textContent = fa ? "در حال آماده‌سازی بافر زیرنویس…" : "Buffering subtitles…";
              subCueEl.classList.add("is-buffering", "is-visible");
            }
          } else if (activeCueId !== null) {
            activeCueId = null;
            activeCueWordEls = [];
            activeWordIdx = -1;
            subCueEl.empty();
            subCueEl.classList.remove("is-visible", "is-buffering");
          }
          return;
        }

        // Rebuild word spans strictly when entering a NEW finalized cue — zero flicker, zero rewriting
        if (hit.id !== activeCueId) {
          activeCueId = hit.id;
          activeWordIdx = -1;
          activeCueWordEls = [];
          subCueEl.empty();
          subCueEl.classList.remove("is-buffering");
          const isRtl = /[\u0590-\u08FF]/.test(hit.text);
          subCueEl.setAttribute("dir", isRtl ? "rtl" : "ltr");
          for (let i = 0; i < hit.words.length; i++) {
            if (i > 0) subCueEl.appendChild(document.createTextNode(" "));
            const sp = document.createElement("span");
            sp.className = "vt-sub-word";
            sp.textContent = hit.words[i].text;
            subCueEl.appendChild(sp);
            activeCueWordEls.push(sp);
          }
          subCueEl.classList.add("is-visible");
        }

        // Highlight the currently spoken word smoothly
        let wordIdx = -1;
        for (let i = 0; i < hit.words.length; i++) {
          const w = hit.words[i];
          if (t >= w.startSec && t <= w.endSec) {
            wordIdx = i;
            break;
          }
          if (t >= w.startSec) {
            wordIdx = i;
          } else {
            break;
          }
        }
        if (wordIdx !== activeWordIdx) {
          activeWordIdx = wordIdx;
          for (let i = 0; i < activeCueWordEls.length; i++) {
            const el = activeCueWordEls[i];
            el.classList.toggle("is-current", i === wordIdx);
            el.classList.toggle("is-spoken", wordIdx >= 0 && i < wordIdx);
          }
        }
        return;
      }

      const globalOn = this.plugin?.settings?.videoSubtitlesEnabled !== false;
      if (!globalOn || !activeCues.length) {
        subCueEl.textContent = "";
        subCueEl.classList.remove("is-visible", "is-buffering");
        return;
      }
      const hit = activeCues.find((c) => t >= c.start && t <= c.end);
      if (hit) {
        if (subCueEl.textContent !== hit.text) {
          subCueEl.textContent = hit.text;
          const isRtl = /[\u0600-\u06FF]/.test(hit.text);
          subCueEl.setAttribute("dir", isRtl ? "rtl" : "ltr");
        }
        subCueEl.classList.add("is-visible");
      } else {
        subCueEl.textContent = "";
        subCueEl.classList.remove("is-visible");
      }
    };

    const syncProgress = () => {
      const cur = Number.isFinite(mediaEl.currentTime) ? mediaEl.currentTime : 0;
      const dur = Number.isFinite(mediaEl.duration) && mediaEl.duration > 0 ? mediaEl.duration : 0;
      seekbarCtrl.updateProgress(cur, dur);
      if (isVideo) {
        syncSubtitle(cur);
        updateBufferIndicator();
      }
    };

    const syncPlayState = () => {
      const playing = !mediaEl.paused && !mediaEl.ended;
      player.classList.toggle("is-playing", playing);
      embedEl.classList.toggle("is-playing", playing);
      playBtn.empty();
      setIcon(playBtn, playing ? "pause" : "play");
    };

    const onPlay = () => {
      this.pauseAll(mediaEl);
      if (this.plugin?.miniPlayer?.mediaEl && !this.plugin.miniPlayer.mediaEl.paused) {
        try { this.plugin.miniPlayer.mediaEl.pause(); } catch { /* ignored */ }
      }
      syncPlayState();
      if (isVideo && subSessionEnabled) startSubHighlightRaf();
    };
    const onPauseOrEnd = () => {
      syncPlayState();
      syncProgress();
      if (isVideo) stopSubHighlightRaf();
    };
    const onLivePause = () => {
      if (subSessionEnabled) this.plugin?.recognition?.pauseMediaLiveSubtitles?.();
    };
    const onLivePlay = () => {
      if (subSessionEnabled) this.plugin?.recognition?.resumeMediaLiveSubtitles?.();
    };
    const onLiveSeeked = () => {
      if (!subSessionEnabled) return;
      const curSec = Number.isFinite(mediaEl.currentTime) ? Math.max(0, mediaEl.currentTime) : 0;
      const isBuffered = Boolean(this.plugin?.recognition?.isMediaSubtitlePositionBuffered?.(curSec));
      if (isBuffered) {
        // Instant hit inside our 20s look-ahead / 35s back-buffer window: do NOT restart ffmpeg or TinyASR!
        clearLiveSeekTimer();
        syncSubtitle(curSec);
        updateBufferIndicator();
        return;
      }

      clearLiveSubtitle();
      clearLiveSeekTimer();
      const seekGen = liveSubGeneration;
      liveSeekTimer = window.setTimeout(() => {
        liveSeekTimer = null;
        if (!subSessionEnabled || seekGen !== liveSubGeneration) return;
        this.plugin?.recognition?.resetMediaLiveSubtitlesStream?.(selectedSubLang)
          .then(() => {
            if (subSessionEnabled && seekGen === liveSubGeneration) startSubHighlightRaf();
          })
          .catch((err) => {
            console.warn("Avak live subtitle seek reset failed:", err);
          });
      }, 150);
    };
    const onTime = () => {
      syncProgress();

    };
    const onVolumeChange = () => volCtrl.sync();
    /** @type {number | null} */
    let fsIdleTimer = null;
    const clearFsIdle = () => {
      if (fsIdleTimer !== null) {
        window.clearTimeout(fsIdleTimer);
        fsIdleTimer = null;
      }
      embedEl.classList.remove("is-fs-idle");
    };
    const bumpFsActivity = () => {
      const isFs = (document.fullscreenElement || document.webkitFullscreenElement) === embedEl;
      if (!isFs) {
        clearFsIdle();
        return;
      }
      embedEl.classList.remove("is-fs-idle");
      if (fsIdleTimer !== null) window.clearTimeout(fsIdleTimer);
      if (!mediaEl.paused && !mediaEl.ended) {
        fsIdleTimer = window.setTimeout(() => {
          const stillFs = (document.fullscreenElement || document.webkitFullscreenElement) === embedEl;
          if (stillFs && !mediaEl.paused && !mediaEl.ended) {
            embedEl.classList.add("is-fs-idle");
          }
        }, 2200);
      }
    };
    const onFsChange = () => {
      if (!fsBtn) return;
      const isFs = (document.fullscreenElement || document.webkitFullscreenElement) === embedEl;
      fsBtn.empty();
      setIcon(fsBtn, isFs ? "minimize" : "maximize");
      if (isFs) bumpFsActivity();
      else clearFsIdle();
    };

    mediaEl.addEventListener("loadedmetadata", onTime);
    mediaEl.addEventListener("durationchange", onTime);
    mediaEl.addEventListener("timeupdate", onTime);
    mediaEl.addEventListener("progress", onTime);
    mediaEl.addEventListener("play", onPlay);
    mediaEl.addEventListener("pause", onPauseOrEnd);
    if (isVideo) {
      mediaEl.addEventListener("seeked", onLiveSeeked);
      mediaEl.addEventListener("pause", onLivePause);
      mediaEl.addEventListener("play", onLivePlay);
    }
    mediaEl.addEventListener("ended", onPauseOrEnd);
    mediaEl.addEventListener("volumechange", onVolumeChange);
    if (isVideo) {
      document.addEventListener("fullscreenchange", onFsChange);
      document.addEventListener("webkitfullscreenchange", onFsChange);
      embedEl.addEventListener("mousemove", bumpFsActivity);
      embedEl.addEventListener("pointerdown", bumpFsActivity);
      mediaEl.addEventListener("play", bumpFsActivity);
      mediaEl.addEventListener("pause", clearFsIdle);
    }

    /** @param {number} vol */
    const persistVolumeDebounced = (vol) => {
      if (!this.plugin?.settings) return;
      this.plugin.settings.playerVolume = Number(Math.max(0, Math.min(1, vol)).toFixed(2));
      if (volSaveTimer !== null) window.clearTimeout(volSaveTimer);
      volSaveTimer = window.setTimeout(() => {
        volSaveTimer = null;
        this.plugin.saveData?.(this.plugin.settings)?.catch?.(() => {});
      }, 350);
    };

    /** @param {number} deltaSec */
    const seekBy = (deltaSec) => {
      const dur = Number.isFinite(mediaEl.duration) ? mediaEl.duration : Infinity;
      const next = Math.max(0, Math.min(dur, (Number(mediaEl.currentTime) || 0) + deltaSec));
      try { mediaEl.currentTime = next; } catch { /* ignored */ }
      syncProgress();
      showOsd(deltaSec > 0 ? `+${Math.round(deltaSec)}s` : `${Math.round(deltaSec)}s`);
    };

    /** @param {number} delta */
    const adjustVolume = (delta) => {
      const cur = mediaEl.muted ? 0 : (Number.isFinite(mediaEl.volume) ? mediaEl.volume : 1);
      const next = Math.max(0, Math.min(1, Math.round((cur + delta) * 20) / 20));
      mediaEl.volume = next;
      mediaEl.muted = next <= 0.001;
      volCtrl.sync();
      persistVolumeDebounced(next);
      showOsd(next <= 0.001 ? (fa ? "بی‌صدا" : "Muted") : (fa ? `صدا: ${Math.round(next * 100)}٪` : `Volume ${Math.round(next * 100)}%`));
    };

    /** @param {KeyboardEvent} e */
    const handleVideoKeyDown = (e) => {
      if (!isVideo || !embedEl.isConnected) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const target = e.target instanceof HTMLElement ? e.target : null;
      if (target && target !== embedEl && target !== mediaEl) {
        const tag = target.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable) return;
      }

      const code = e.code || "";
      const key = e.key || "";

      if (code === "Space" || code === "KeyK") {
        e.preventDefault();
        e.stopPropagation();
        const willPlay = mediaEl.paused;
        togglePlay();
        showOsd(willPlay ? (fa ? "▶ پخش" : "▶ Play") : (fa ? "⏸ توقف" : "⏸ Pause"));
      } else if (code === "ArrowRight") {
        e.preventDefault();
        e.stopPropagation();
        seekBy(e.shiftKey ? 10 : 5);
      } else if (code === "ArrowLeft") {
        e.preventDefault();
        e.stopPropagation();
        seekBy(e.shiftKey ? -10 : -5);
      } else if (code === "KeyL") {
        e.preventDefault();
        e.stopPropagation();
        seekBy(10);
      } else if (code === "KeyJ") {
        e.preventDefault();
        e.stopPropagation();
        seekBy(-10);
      } else if (code === "ArrowUp") {
        e.preventDefault();
        e.stopPropagation();
        adjustVolume(0.05);
      } else if (code === "ArrowDown") {
        e.preventDefault();
        e.stopPropagation();
        adjustVolume(-0.05);
      } else if (code === "KeyM") {
        e.preventDefault();
        e.stopPropagation();
        if (mediaEl.muted || mediaEl.volume <= 0.001) {
          mediaEl.muted = false;
          if (mediaEl.volume <= 0.001) mediaEl.volume = 0.7;
          showOsd(fa ? `صدا: ${Math.round(mediaEl.volume * 100)}٪` : `Volume ${Math.round(mediaEl.volume * 100)}%`);
        } else {
          mediaEl.muted = true;
          showOsd(fa ? "بی‌صدا" : "Muted");
        }
        volCtrl.sync();
      } else if (code === "KeyC") {
        e.preventDefault();
        e.stopPropagation();
        toggleCc(true);
      } else if (code === "KeyF") {
        e.preventDefault();
        e.stopPropagation();
        toggleFullscreen();
      } else if (code === "BracketRight" || key === "]") {
        e.preventDefault();
        e.stopPropagation();
        applyRateIdx(Math.min(rates.length - 1, rateIdx + 1), true);
      } else if (code === "BracketLeft" || key === "[") {
        e.preventDefault();
        e.stopPropagation();
        applyRateIdx(Math.max(0, rateIdx - 1), true);
      } else if (code === "Home") {
        e.preventDefault();
        e.stopPropagation();
        try { mediaEl.currentTime = 0; } catch { /* ignored */ }
        syncProgress();
        showOsd("00:00");
      } else if (code === "End" && Number.isFinite(mediaEl.duration) && mediaEl.duration > 0) {
        e.preventDefault();
        e.stopPropagation();
        try { mediaEl.currentTime = Math.max(0, mediaEl.duration - 0.5); } catch { /* ignored */ }
        syncProgress();
      } else if (code === "Escape") {
        const isFs = (document.fullscreenElement || document.webkitFullscreenElement) === embedEl;
        if (!isFs) {
          embedEl.blur();
        }
      }
    };

    /** @param {KeyboardEvent} e */
    const onDocFsKeyDown = (e) => {
      const isFs = (document.fullscreenElement || document.webkitFullscreenElement) === embedEl;
      if (!isFs) return;
      if (embedEl.contains(e.target)) return;
      handleVideoKeyDown(e);
    };

    if (isVideo) {
      embedEl.addEventListener("keydown", handleVideoKeyDown);
      document.addEventListener("keydown", onDocFsKeyDown);
    }

    embedEl.appendChild(player);
    if (isVideo) this.applySubtitleSettings();
    syncProgress();
    syncPlayState();

    const cleanup = () => {
      mediaEl.removeEventListener("loadedmetadata", onTime);
      mediaEl.removeEventListener("durationchange", onTime);
      mediaEl.removeEventListener("timeupdate", onTime);
      mediaEl.removeEventListener("progress", onTime);
      mediaEl.removeEventListener("play", onPlay);
      mediaEl.removeEventListener("pause", onPauseOrEnd);
      mediaEl.removeEventListener("ended", onPauseOrEnd);
      if (isVideo) {
        mediaEl.removeEventListener("seeked", onLiveSeeked);
        mediaEl.removeEventListener("pause", onLivePause);
        mediaEl.removeEventListener("play", onLivePlay);
        stopSubHighlightRaf();
        if (osdTimer !== null) {
          window.clearTimeout(osdTimer);
          osdTimer = null;
        }
        if (volSaveTimer !== null) {
          window.clearTimeout(volSaveTimer);
          volSaveTimer = null;
        }
        embedEl.removeEventListener("keydown", handleVideoKeyDown);
        document.removeEventListener("keydown", onDocFsKeyDown);
        clearLiveSeekTimer();
        stopLiveSubtitles();
      }
      mediaEl.removeEventListener("volumechange", onVolumeChange);
      volCtrl.dispose();
      if (isVideo) {
        mediaEl.removeEventListener("mousedown", onVideoMouseDown);
        mediaEl.removeEventListener("click", onVideoClick);
        mediaEl.removeEventListener("dblclick", onVideoDblClick);
        clearFsIdle();
        document.removeEventListener("fullscreenchange", onFsChange);
        document.removeEventListener("webkitfullscreenchange", onFsChange);
        embedEl.removeEventListener("mousemove", bumpFsActivity);
        embedEl.removeEventListener("pointerdown", bumpFsActivity);
        mediaEl.removeEventListener("play", bumpFsActivity);
        mediaEl.removeEventListener("pause", clearFsIdle);
        if (videoStage && videoStage.parentNode) {
          videoStage.parentNode.insertBefore(mediaEl, videoStage);
          videoStage.remove();
        }
      }
    };

    this.instances.set(embedEl, { mediaEl, isVideo, playerEl: player, syncSubtitle, cleanup });
  }

  applySubtitleSettings() {
    const s = this.plugin?.settings || {};
    const fontSize = Math.max(12, Math.min(36, Number(s.videoSubtitleFontSize) || 18));
    const color = s.videoSubtitleColor || "#ffffff";
    const bgHex = s.videoSubtitleBgColor || "#000000";
    const opacity = Math.max(0, Math.min(1, Number(s.videoSubtitleBgOpacity ?? 0.65)));
    const bottom = Math.max(4, Math.min(120, Number(s.videoSubtitleBottomOffset ?? 16)));

    /** @param {string} hex
     * @param {number} a
     * @returns {string} */
    const hexToRgba = (hex, a) => {
      const m = String(hex).replace("#", "").match(/^([0-9a-f]{6})$/i);
      if (!m) return `rgba(0, 0, 0, ${a})`;
      const n = parseInt(m[1], 16);
      return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
    };

    const bgRgba = hexToRgba(bgHex, opacity);
    document.querySelectorAll(".vt-video-sub-overlay").forEach((rawEl) => {
      const el = /** @type {HTMLElement} */ (rawEl);
      el.style.setProperty("--vt-sub-size", `${fontSize}px`);
      el.style.setProperty("--vt-sub-color", color);
      el.style.setProperty("--vt-sub-bg", bgRgba);
      el.style.setProperty("--vt-sub-bottom", `${bottom}px`);
    });

    for (const inst of this.instances.values()) {
      if (inst?.isVideo && typeof inst.syncSubtitle === "function" && inst.mediaEl) {
        inst.syncSubtitle(Number.isFinite(inst.mediaEl.currentTime) ? inst.mediaEl.currentTime : 0);
      }
    }
  }

  /** @param {Array<AvakWordTuple | AvakTimedWord>} [tuples]
   * @param {string} [fallbackText]
   * @param {number} [durationSec]
   * @returns {AvakStaticSubtitleCue[]} */
  buildSubtitleCuesFromTimings(tuples = [], fallbackText = "", durationSec = 0) {
    /** @type {AvakStaticSubtitleCue[]} */
    const cues = [];
    if (Array.isArray(tuples) && tuples.length) {
      /** @type {string[]} */
      let curWords = [];
      let curStart = 0;
      let curEnd = 0;
      let curSent = null;

      const flush = () => {
        if (!curWords.length) return;
        const text = curWords.join(" ").replace(/\s+([.,!?;:،؛؟])/g, "$1").trim();
        if (text) {
          cues.push({
            start: Math.max(0, curStart),
            end: Math.max(curStart + 0.8, curEnd + 0.2),
            text,
          });
        }
        curWords = [];
        curSent = null;
      };

      for (const t of tuples) {
        let word = "";
        let s = 0;
        let e = 0;
        let sid = 0;
        if (Array.isArray(t)) {
          word = String(t[0] || "").trim();
          s = (Number(t[1]) || 0) / 100;
          e = (Number(t[2]) || 0) / 100;
          sid = t[3] ?? 0;
        } else if (t && typeof t === "object") {
          word = String(t.text || t.word || "").trim();
          s = Number(t.startSec ?? t.start ?? 0) || 0;
          e = Number(t.endSec ?? t.end ?? s + 0.3) || 0;
          sid = t.sid ?? 0;
        }
        if (!word) continue;

        const gapTooLarge = curWords.length > 0 && s - curEnd > 1.2;
        const sentChanged = curSent !== null && sid !== curSent;
        const tooLong = curWords.length >= 10;

        if (curWords.length > 0 && (sentChanged || gapTooLarge || tooLong)) {
          flush();
        }
        if (!curWords.length) {
          curStart = s;
          curSent = sid;
        }
        curWords.push(word);
        curEnd = Math.max(curEnd, e);
      }
      flush();
    }

    if (!cues.length && fallbackText && String(fallbackText).trim()) {
      const words = String(fallbackText).trim().split(/\s+/).filter(Boolean);
      const chunkSize = 8;
      const totalChunks = Math.max(1, Math.ceil(words.length / chunkSize));
      const totalDur = durationSec > 0 ? durationSec : Math.max(4, totalChunks * 3);
      const step = totalDur / totalChunks;
      for (let i = 0; i < totalChunks; i++) {
        const text = words.slice(i * chunkSize, (i + 1) * chunkSize).join(" ").trim();
        if (text) {
          cues.push({
            start: i * step,
            end: (i + 1) * step,
            text,
          });
        }
      }
    }
    // TinyASR word groups can be very close together. Clamp overlapping cues so
    // the previous sentence cannot mask the next one on the video overlay.
    cues.sort((a, b) => a.start - b.start);
    for (let i = 0; i < cues.length - 1; i++) {
      const nextStart = Number(cues[i + 1]?.start);
      if (Number.isFinite(nextStart) && cues[i].end > nextStart) {
        cues[i].end = Math.max(cues[i].start + 0.12, nextStart - 0.04);
      }
    }
    return cues;
  }


  dispose() {
    this.disable();
  }
}
