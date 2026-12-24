import { setIcon } from "obsidian";
import { LANGUAGE_LABELS, LANGUAGE_OPTIONS } from "../../constants/languages.js";
import { createAvakInteractiveSeekbar } from "../components/seekbar.js";
import { createAvakVolumeControl } from "../components/volume-control.js";
import { safeNormalizePath } from "../../utils/folder-filter.js";
import { guessMediaMimeType } from "../../utils/media.js";
import { avakNotice } from "../../utils/notice.js";

export class AvakEmbeddedAudioManager {
  constructor(app, plugin) {
    this.app = app;
    this.plugin = plugin;
    this.enabled = false;
    this.observer = null;
    this.scanRaf = null;
    this.pendingRoots = new Set();
    this.instances = new Map(); // embedEl -> { mediaEl, isVideo, playerEl, syncSubtitle, cleanup }
    this.subtitleCuesCache = new Map(); // vaultPath::lang -> [{ start, end, text }]
    this.subtitleRangesCache = new Map(); // vaultPath::lang -> [{ start, end }]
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
              if (node.classList?.contains("vt-embed-player") || node.closest?.(".vt-embed-player")) continue;
              if (
                node.tagName === "AUDIO" ||
                node.tagName === "VIDEO" ||
                node.classList?.contains("audio-embed") ||
                node.classList?.contains("video-embed") ||
                node.classList?.contains("media-embed") ||
                node.classList?.contains("internal-embed") ||
                node.querySelector?.("audio, video, .internal-embed.audio-embed, .internal-embed.video-embed, .internal-embed.media-embed")
              ) {
                const embedHost = node.closest?.(".internal-embed") || node;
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
      document.querySelectorAll(".internal-embed.vt-embed-enhanced").forEach((embedEl) => {
        embedEl.classList.remove("vt-embed-enhanced", "is-video", "is-audio", "is-playing");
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
      embedEl.classList.remove("vt-embed-enhanced", "is-video", "is-audio", "is-playing");
      try { delete embedEl.dataset.avakAudioEnhanced; } catch { /* ignored */ }
    }
  }

  findOwningNotePath(el) {
    try {
      const leafEl = el?.closest?.(".workspace-leaf");
      if (leafEl && this.app?.workspace?.iterateAllLeaves) {
        let foundPath = "";
        this.app.workspace.iterateAllLeaves((leaf) => {
          if (!foundPath && leaf?.containerEl === leafEl && leaf?.view?.file?.path) {
            foundPath = leaf.view.file.path;
          }
        });
        if (foundPath) return foundPath;
      }
    } catch { /* ignored */ }
    return this.app?.workspace?.getActiveFile?.()?.path || "";
  }

  resolveEmbeddedFile(embedEl, mediaEl, sourcePath) {
    const candidates = [
      embedEl?.getAttribute?.("src"),
      embedEl?.getAttribute?.("alt"),
      mediaEl?.getAttribute?.("src"),
      mediaEl?.querySelector?.("source[src]")?.getAttribute?.("src"),
      mediaEl?.currentSrc,
      mediaEl?.src,
    ].map((value) => String(value || "").trim()).filter(Boolean);

    let tfile = null;
    let linkTarget = "";
    for (const raw of candidates) {
      const candidate = raw.split("#")[0].split("|")[0].trim();
      if (!candidate) continue;
      linkTarget = candidate;
      if (this.app?.metadataCache?.getFirstLinkpathDest) {
        try { tfile = this.app.metadataCache.getFirstLinkpathDest(candidate, sourcePath || ""); } catch { /* ignored */ }
      }
      if (!tfile && this.app?.vault?.getAbstractFileByPath) {
        try {
          const direct = this.app.vault.getAbstractFileByPath(safeNormalizePath(candidate));
          if (direct && !Array.isArray(direct.children)) tfile = direct;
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

  scanContainer(container, explicitSourcePath = "") {
    if (!this.enabled || !container) return;
    const candidates = new Set();

    if (container.nodeType === 1) {
      if (container.matches?.(".internal-embed.audio-embed, .internal-embed.video-embed, .internal-embed.media-embed, .internal-embed")) {
        candidates.add(container);
      }
      if (container.tagName === "AUDIO" || container.tagName === "VIDEO") {
        const host = container.closest?.(".internal-embed");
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

    let videoStage = null;
    let subOverlay = null;
    let subCueEl = null;
    const getDefaultSubLang = () => {
      const pref = this.plugin?.settings?.videoSubtitleLanguage || "auto";
      return pref === "auto" ? (this.plugin?.settings?.language || "fa") : pref;
    };
    let selectedSubLang = getDefaultSubLang();
    const getCueCacheKey = (lang) => (tfile?.path ? `${tfile.path}::${lang}` : "");
    let activeCues = (isVideo && tfile?.path && this.subtitleCuesCache.get(getCueCacheKey(selectedSubLang))) || [];
    let subLocalEnabled = this.plugin?.settings?.videoSubtitlesEnabled !== false;

    if (isVideo) {
      mediaEl.classList.add("vt-embed-video-el");
      mediaEl.controls = false;
      mediaEl.removeAttribute("controls");
      mediaEl.setAttribute("playsinline", "");

      videoStage = document.createElement("div");
      videoStage.className = "vt-video-stage";
      mediaEl.parentNode?.insertBefore(videoStage, mediaEl);
      videoStage.appendChild(mediaEl);

      subOverlay = document.createElement("div");
      subOverlay.className = "vt-video-sub-overlay";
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

    const stopEditorLeak = (e) => {
      e.stopPropagation();
    };
    player.addEventListener("mousedown", (e) => {
      if (!e.target?.closest?.(".vt-seek-hit") && e.target?.tagName !== "INPUT") {
        e.preventDefault();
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
        } else if (isVideo && typeof mediaEl.webkitEnterFullscreen === "function") {
          mediaEl.webkitEnterFullscreen();
        }
      } catch { /* ignored */ }
    };

    const onVideoClick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      togglePlay();
    };
    const onVideoDblClick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      toggleFullscreen();
    };
    const onVideoMouseDown = (e) => {
      e.preventDefault();
      e.stopPropagation();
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
        } catch (_) {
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
    backBtn.title = fa ? "۵ ثانیه به عقب" : "Back 5 seconds";
    backBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      try { mediaEl.currentTime = Math.max(0, (mediaEl.currentTime || 0) - 5); } catch { /* ignored */ }
    });

    const playBtn = document.createElement("button");
    playBtn.type = "button";
    playBtn.className = "vt-embed-play-btn";
    playBtn.title = fa ? "پخش / توقف" : "Play / Pause";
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
    fwdBtn.title = fa ? "۵ ثانیه به جلو" : "Forward 5 seconds";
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

    const rates = [1, 1.25, 1.5, 2, 0.75];
    let rateIdx = Math.max(0, rates.indexOf(mediaEl.playbackRate));
    const speedBtn = document.createElement("button");
    speedBtn.type = "button";
    speedBtn.className = "vt-ghost-step-btn";
    speedBtn.textContent = `${rates[rateIdx]}×`;
    speedBtn.title = fa ? "تغییر سرعت پخش" : "Playback speed";
    speedBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      rateIdx = (rateIdx + 1) % rates.length;
      const rate = rates[rateIdx];
      speedBtn.textContent = `${rate}×`;
      mediaEl.playbackRate = rate;
    });
    rightZone.appendChild(speedBtn);

    const volCtrl = createAvakVolumeControl({
      getMedia: () => mediaEl,
      plugin: this.plugin,
      fa,
    });
    volCtrl.applySavedToMedia(mediaEl);
    rightZone.appendChild(volCtrl.el);

    let maybeFetchSubtitleWindow = null;
    if (isVideo) {
      // Process only a short slice around the current playback position.
      // The next slice is requested as playback approaches the uncovered area.
      const WINDOW_SEC = 12;
      const PREFETCH_AHEAD_SEC = 3;
      let isGeneratingWindow = false;
      let subSessionEnabled = false;

      const subLangSelect = document.createElement("select");
      subLangSelect.className = "vt-sub-lang-select";
      subLangSelect.title = fa ? "زبان زیرنویس این فیلم" : "Subtitle language for this video";
      subLangSelect.setAttribute("aria-label", subLangSelect.title);
      subLangSelect.dir = fa ? "rtl" : "ltr";
      for (const code of LANGUAGE_OPTIONS) {
        const opt = document.createElement("option");
        const label = LANGUAGE_LABELS[code]?.[fa ? 0 : 1] || code.toUpperCase();
        opt.value = code;
        opt.textContent = fa ? label : (label + " (" + code.toUpperCase() + ")");
        opt.title = label;
        if (code === selectedSubLang) opt.selected = true;
        subLangSelect.appendChild(opt);
      }
      subLangSelect.value = selectedSubLang;
      if (!tfile) {
        subLangSelect.title = fa
          ? "انتخاب زبان؛ برای تولید زیرنویس، فایل ویدیو باید داخل والت باشد."
          : "Choose a language. Offline subtitles require the video file to be inside the vault.";
      }
      subLangSelect.addEventListener("mousedown", (e) => e.stopPropagation());
      subLangSelect.addEventListener("click", (e) => e.stopPropagation());

      const ccBtn = document.createElement("button");
      ccBtn.type = "button";
      ccBtn.className = "vt-ghost-step-btn vt-sub-cc-btn" + (subLocalEnabled && activeCues.length ? " is-active" : "");
      ccBtn.textContent = "CC";
      ccBtn.title = fa ? "زیرنویس آفلاین هوشمند (TinyASR)" : "Smart Offline Subtitles (TinyASR)";

      const isTimeCovered = (sec, lang) => {
        const ranges = this.subtitleRangesCache.get(getCueCacheKey(lang)) || [];
        return ranges.some((r) => sec >= r.start && sec <= r.end);
      };

      const runWindowGeneration = async (startSec, silent = false) => {
        if (isGeneratingWindow || !subSessionEnabled || !tfile) return;
        const lang = selectedSubLang;
        const durSec = Number.isFinite(mediaEl.duration) && mediaEl.duration > 0 ? mediaEl.duration : 0;
        const winStart = Math.max(0, Math.floor(startSec));
        if (durSec > 0 && winStart >= durSec - 0.5) return;
        if (isTimeCovered(winStart + 1, lang)) return;

        const winEnd = durSec > 0 ? Math.min(durSec, winStart + WINDOW_SEC) : winStart + WINDOW_SEC;
        isGeneratingWindow = true;
        ccBtn.classList.add("is-loading");
        if (!activeCues.length) ccBtn.textContent = "…";

        try {
          const newCues = await this.generateOfflineSubtitlesForVideo(
            tfile,
            lang,
            { start: winStart, end: winEnd },
            durSec,
            (st) => {
              ccBtn.title = st;
              if (!activeCues.length && typeof st === "string" && st.endsWith("%")) {
                ccBtn.textContent = st;
              }
            }
          );
          if (lang !== selectedSubLang) return;
          activeCues = this.subtitleCuesCache.get(getCueCacheKey(lang)) || [];
          if (activeCues.length) {
            subLocalEnabled = true;
            ccBtn.classList.add("is-active");
            subOverlay?.classList.remove("is-hidden");
            this.applySubtitleSettings();
            syncSubtitle(Number.isFinite(mediaEl.currentTime) ? mediaEl.currentTime : 0);
            if (!silent) {
              const langLabel = LANGUAGE_LABELS[lang]?.[fa ? 0 : 1] || lang;
              avakNotice(
                fa ? `زیرنویس (${langLabel}) از این بخش آماده شد؛ ادامه فیلم خودکار پردازش می‌شود.` : `Subtitles (${langLabel}) ready; remaining sections will load automatically.`,
                { type: "success", duration: 3500 }
              );
            }
          } else if (!silent && !newCues.length) {
            avakNotice(fa ? "در این بخش گفتاری تشخیص داده نشد." : "No speech detected in this section.", { type: "warning" });
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err || "");
          if (!silent && msg !== "cancelled") {
            avakNotice(
              fa ? `تولید زیرنویس ناموفق بود: ${msg.slice(0, 80)}` : `Failed to generate subtitles: ${msg.slice(0, 80)}`,
              { type: "error" }
            );
          }
        } finally {
          isGeneratingWindow = false;
          ccBtn.classList.remove("is-loading");
          ccBtn.textContent = "CC";
          if (subSessionEnabled && selectedSubLang !== lang && tfile) {
            const current = Number.isFinite(mediaEl.currentTime) ? mediaEl.currentTime : 0;
            window.setTimeout(() => runWindowGeneration(current, false), 0);
          } else if (subSessionEnabled && subLocalEnabled && !mediaEl.paused && !mediaEl.ended) {
            // Keep following the playhead. If recognition took longer than playback,
            // jump forward to the current position instead of transcribing old footage.
            const current = Number.isFinite(mediaEl.currentTime) ? mediaEl.currentTime : 0;
            window.setTimeout(() => maybeFetchSubtitleWindow?.(current), 120);
          }
        }
      };

      maybeFetchSubtitleWindow = (curSec) => {
        if (!subSessionEnabled || !subLocalEnabled || isGeneratingWindow) return;
        const lang = selectedSubLang;
        if (!isTimeCovered(curSec, lang)) {
          runWindowGeneration(curSec, true);
        } else if (!isTimeCovered(curSec + PREFETCH_AHEAD_SEC, lang)) {
          const ranges = this.subtitleRangesCache.get(getCueCacheKey(lang)) || [];
          const curRange = ranges.find((r) => curSec >= r.start && curSec <= r.end);
          const nextStart = curRange ? Math.max(0, curRange.end - 1) : curSec + PREFETCH_AHEAD_SEC;
          runWindowGeneration(nextStart, true);
        }
      };

      subLangSelect.addEventListener("change", async (e) => {
        e.stopPropagation();
        selectedSubLang = subLangSelect.value || getDefaultSubLang();
        activeCues = [];
        syncSubtitle(Number.isFinite(mediaEl.currentTime) ? mediaEl.currentTime : 0);
        if (!tfile) {
          avakNotice(
            fa ? "برای تولید زیرنویس آفلاین، ویدیو باید به‌صورت فایل داخل والت باشد." : "Offline subtitles require a video file stored inside the vault.",
            { type: "warning" }
          );
          return;
        }
        const cached = this.subtitleCuesCache.get(getCueCacheKey(selectedSubLang));
        subSessionEnabled = true;
        subLocalEnabled = true;
        if (cached?.length) {
          activeCues = cached;
          ccBtn.classList.add("is-active");
          subOverlay?.classList.remove("is-hidden");
          syncSubtitle(Number.isFinite(mediaEl.currentTime) ? mediaEl.currentTime : 0);
        } else {
          ccBtn.classList.remove("is-active");
          await runWindowGeneration(Number.isFinite(mediaEl.currentTime) ? mediaEl.currentTime : 0, false);
        }
      });

      ccBtn.addEventListener("click", async (e) => {
        e.preventDefault();
        e.stopPropagation();

        if (!tfile) {
          avakNotice(
            fa ? "فایل ویدیو در والت پیدا نشد؛ برای زیرنویس آفلاین آن را داخل والت قرار دهید." : "Video file not found in the vault. Move it into the vault to generate offline subtitles.",
            { type: "warning" }
          );
          return;
        }

        if (subSessionEnabled) {
          subSessionEnabled = false;
          subLocalEnabled = false;
          ccBtn.classList.remove("is-active");
          subOverlay?.classList.add("is-hidden");
          syncSubtitle(Number.isFinite(mediaEl.currentTime) ? mediaEl.currentTime : 0);
          return;
        }

        subSessionEnabled = true;
        subLocalEnabled = true;
        ccBtn.classList.add("is-active");
        subOverlay?.classList.remove("is-hidden");
        const cur = Number.isFinite(mediaEl.currentTime) ? mediaEl.currentTime : 0;
        if (isTimeCovered(cur, selectedSubLang)) {
          activeCues = this.subtitleCuesCache.get(getCueCacheKey(selectedSubLang)) || [];
          syncSubtitle(cur);
        } else {
          await runWindowGeneration(cur, false);
        }
      });

      rightZone.append(subLangSelect, ccBtn);
    }

    let fsBtn = null;
    if (isVideo) {
      fsBtn = document.createElement("button");
      fsBtn.type = "button";
      fsBtn.className = "vt-ghost-icon-btn";
      fsBtn.title = fa ? "تمام‌صفحه" : "Fullscreen";
      setIcon(fsBtn, "maximize");
      fsBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        toggleFullscreen();
      });
      rightZone.appendChild(fsBtn);
    }

    controlsRow.append(leftZone, centerZone, rightZone);
    player.append(seekbarCtrl.el, controlsRow);

    const syncSubtitle = (curSec) => {
      if (!subCueEl || !subOverlay) return;
      const globalOn = this.plugin?.settings?.videoSubtitlesEnabled !== false;
      if (!globalOn || !subLocalEnabled || !activeCues.length) {
        subCueEl.textContent = "";
        subCueEl.classList.remove("is-visible");
        return;
      }
      const offset = Number(this.plugin?.settings?.videoSubtitleOffsetSec) || 0;
      const t = curSec - offset;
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
        if (typeof maybeFetchSubtitleWindow === "function") maybeFetchSubtitleWindow(cur);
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
    };
    const onPauseOrEnd = () => {
      syncPlayState();
      syncProgress();
    };
    const onTime = () => {
      syncProgress();
      if (isVideo && maybeFetchSubtitleWindow) {
        const current = Number.isFinite(mediaEl.currentTime) ? mediaEl.currentTime : 0;
        maybeFetchSubtitleWindow(current);
      }
    };
    const onVolumeChange = () => volCtrl.sync();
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
    const enabled = s.videoSubtitlesEnabled !== false;
    const fontSize = Math.max(12, Math.min(36, Number(s.videoSubtitleFontSize) || 18));
    const color = s.videoSubtitleColor || "#ffffff";
    const bgHex = s.videoSubtitleBgColor || "#000000";
    const opacity = Math.max(0, Math.min(1, Number(s.videoSubtitleBgOpacity ?? 0.65)));
    const bottom = Math.max(4, Math.min(120, Number(s.videoSubtitleBottomOffset ?? 16)));

    const hexToRgba = (hex, a) => {
      const m = String(hex).replace("#", "").match(/^([0-9a-f]{6})$/i);
      if (!m) return `rgba(0, 0, 0, ${a})`;
      const n = parseInt(m[1], 16);
      return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
    };

    const bgRgba = hexToRgba(bgHex, opacity);
    document.querySelectorAll(".vt-video-sub-overlay").forEach((el) => {
      el.classList.toggle("is-hidden", !enabled);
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

  buildSubtitleCuesFromTimings(tuples = [], fallbackText = "", durationSec = 0) {
    const cues = [];
    if (Array.isArray(tuples) && tuples.length) {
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

  async generateOfflineSubtitlesForVideo(tfile, language = "fa", range = null, durationSec = 0, onStatus = null) {
    const rec = this.plugin?.recognition;
    if (!rec || !tfile) return [];

    const lang = language || this.plugin?.settings?.language || "fa";
    const cacheKey = `${tfile.path}::${lang}`;
    const buf = await this.app.vault.readBinary(tfile);
    const fObj = new File([buf], tfile.name, {
      type: guessMediaMimeType(tfile.name),
    });
    fObj._avakVaultPath = tfile.path;

    // اجبار به استفاده از موتور داخلی TinyASR (آفلاین و بدون API)
    const prevEngineMode = this.plugin.settings.engineMode;
    this.plugin.settings.engineMode = "offline";
    let cues = [];
    try {
      await rec.transcribeFile(fObj, lang, range, {
        skipAutoSave: true,
        includeTimestamps: false,
        addAudioToFrontmatter: false,
        preloadedBuffer: buf,
        onStatus: (st) => onStatus?.(st),
        onFileProgress: (p) => onStatus?.(`${p.percent}%`),
        onComplete: (text, _savedPath, wordTimings) => {
          const spanDur = range && Number.isFinite(range.end) ? Math.max(1, range.end - (range.start || 0)) : durationSec;
          cues = this.buildSubtitleCuesFromTimings(wordTimings, text, spanDur);
          if (range && Number.isFinite(range.start) && (!Array.isArray(wordTimings) || !wordTimings.length)) {
            for (const c of cues) {
              c.start += range.start;
              c.end += range.start;
            }
          }
        },
      });
    } finally {
      this.plugin.settings.engineMode = prevEngineMode;
    }

    if (range && Number.isFinite(range.start) && Number.isFinite(range.end)) {
      const ranges = this.subtitleRangesCache.get(cacheKey) || [];
      ranges.push({ start: range.start, end: range.end });
      this.subtitleRangesCache.set(cacheKey, ranges);
    }

    if (cues.length) {
      const existing = this.subtitleCuesCache.get(cacheKey) || [];
      const merged = [...existing, ...cues].sort((a, b) => a.start - b.start);
      this.subtitleCuesCache.set(cacheKey, merged);
    }
    return cues;
  }

  dispose() {
    this.disable();
  }
}
