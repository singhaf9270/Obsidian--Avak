import { normalizePath } from "obsidian";
import { AudioCapture } from "../audio/audio-capture.js";
import { MediaElementCapture } from "../audio/media-element-capture.js";
import { encodeWavFromChunks } from "../audio/wav-encoder.js";
import { TARGET_SAMPLE_RATE } from "../constants/app.js";
import { getUiText } from "../constants/i18n.js";
import { TINYASR_ASSETS } from "../constants/languages.js";
import { buildFrontmatterBlock, getDateTokens } from "../core/calendar-frontmatter.js";
import { buildTimestampMarkdown } from "../core/timestamps.js";
import { processVoiceCommandsOnChunk } from "../core/voice-commands.js";
import { DOMInputIntegration, isEditableDomElement } from "../editor/dom-input-integration.js";
import { EditorIntegration } from "../editor/editor-integration.js";
import { ApiTranscriptionClient, getActiveApiProfile } from "./api-client.js";
import { appendDistributedWordTimings, appendExactWordTimings } from "../sync/word-timings.js";
import { ensureFolderExists } from "../utils/folder-filter.js";
import {
  copyMediaFileToVault,
  decodeAudioBufferSafe,
  readFileAsArrayBuffer,
  resolveAudioPathInfo,
  writeAudioPathToNoteFrontmatter,
} from "../utils/media.js";
import { avakNotice } from "../utils/notice.js";
import { PerformanceTracker, clearFileCheckpoint, saveFileCheckpoint } from "../utils/perf.js";
import { isMobilePlatform } from "../utils/platform.js";
import { resolveActiveMarkdownEditor } from "../utils/scroll.js";
import { applyRevisionWindow, removeLastWordFromString, stripFeedTrailingPeriods } from "../utils/text.js";
import { formatSecondsClock } from "../utils/time.js";

export class RecognitionManager {
  constructor(engine, modelManager, app = null) {
    this.app = app;
    this.engine = engine;
    this.modelManager = modelManager;
    this.audio = new AudioCapture();
    this.mediaCapture = new MediaElementCapture();
    this.mediaSubState = null;
    this._mediaStopPromise = null;
    this.editorIntegration = new EditorIntegration();
    this.domIntegration = new DOMInputIntegration();
    this.timerId = null;
    this.startedAt = 0;
    this.isPaused = false;
    this.pausedAt = 0;
    this.pausedTotalMs = 0;
    this.filePaused = false;
    this._filePauseResolvers = [];
    this.unsubscribeEngine = null;
    this.targetEditor = null;
    this.targetDomEl = null;
    this.callbacks = null;
    this.liveInsertInEditor = false;
    this.uiLanguage = "fa";
    this.activeLanguage = "fa";
    this.settings = null;
    this.autoUnloadOnIdleMobile = false;
    this.idleDisposeMinutes = 2;
    this.committedChunks = [];
    this.committedTextCache = "";
    this.currentPartial = "";
    this.pendingPartialRaf = null;
    this.pendingPartialFn = null;
    this.idleDisposeTimer = null;
    this.transcribeAbort = null;
    this.recordedPcmChunks = [];
    this.recordedSampleCount = 0;
    this.recordAudioEnabled = false;
    this.autoSaveTranscripts = true;
    this.transcriptSaveFolder = "Avak";
    this._stopping = false;
    this.pendingAudioFilePath = "";
    this.liveLastTimestampSec = -9999;
    this.liveUtteranceStartSec = null;
    this.livePartialWordTimes = [];
    this.liveTimedWords = [];
    this.liveSentState = { id: 0 };
    this.liveSessionElapsedOffsetSec = 0;
    this.liveUtteranceDisplayed = "";
    this.liveLockedWordCount = 0;
    this.streamCommittedStartIndex = 0;
    this.apiLiveActive = false;
    this.apiLivePcmChunks = [];
    this.apiLiveSamples = 0;
    this.apiLiveSpeechDetected = false;
    this.apiLiveLastVoiceMs = 0;
    this.apiLiveFlushQueue = Promise.resolve();
    this.plugin = null;
  }


  async startMediaLiveSubtitles(mediaEl, language, callbacks = {}) {
    if (!mediaEl) throw new Error("Video element is required for live subtitles.");
    if (this.mediaSubState) await this.stopMediaLiveSubtitles();
    if (this.isRecording || this.transcribeAbort) {
      throw new Error("Stop the current recording or file transcription before starting video subtitles.");
    }
    this.clearIdleDispose();
    await this.ensureEngineReady(language, callbacks);
    if (this.engine.state === "listening") {
      throw new Error("TinyASR is already processing another live session.");
    }
    const state = { mediaEl, language, callbacks, channel: null, unsubscribe: null };
    this.mediaSubState = state;
    try {
      await this.engine.startStream(language);
      state.unsubscribe = this.engine.onResult((event) => {
        if (this.mediaSubState !== state) return;
        if (event?.type === "partial" || event?.type === "commit") {
          callbacks.onSubtitleText?.(String(event.text || ""), event.type, event);
        } else if (event?.type === "error") {
          callbacks.onError?.(new Error(event.errorMessage || "TinyASR subtitle recognition failed."));
        }
      });
      if (typeof MessageChannel !== "undefined" && this.engine.attachDirectAudioPort) {
        const channel = new MessageChannel();
        state.channel = channel;
        if (!this.engine.attachDirectAudioPort(channel.port1)) {
          channel.port1.close();
          channel.port2.close();
          state.channel = null;
          throw new Error("Could not connect the TinyASR audio stream.");
        }
        await this.mediaCapture.start(mediaEl, { directPort: channel.port2 });
      } else {
        await this.mediaCapture.start(mediaEl, {
          onPcmChunk: (pcm) => this.engine.pushAudioChunk(pcm),
        });
      }
      if (mediaEl.paused) this.mediaCapture.pause();
      callbacks.onReady?.();
      return true;
    } catch (error) {
      await this.stopMediaLiveSubtitles();
      throw error;
    }
  }

  async resetMediaLiveSubtitlesStream(newLanguage = null) {
    const state = this.mediaSubState;
    if (!state) return false;
    const mediaEl = state.mediaEl;
    const callbacks = state.callbacks;
    const language = newLanguage || state.language;
    await this.mediaCapture.stop();
    this.engine.detachDirectAudioPort?.();
    if (state.channel) {
      try { state.channel.port1.close(); } catch { /* ignored */ }
      try { state.channel.port2.close(); } catch { /* ignored */ }
      state.channel = null;
    }
    if (state.unsubscribe) {
      state.unsubscribe();
      state.unsubscribe = null;
    }
    if (this.engine.state === "listening") await this.engine.stopStream(2500);
    this.mediaSubState = null;
    return this.startMediaLiveSubtitles(mediaEl, language, callbacks);
  }

  pauseMediaLiveSubtitles() {
    this.mediaCapture.pause();
  }

  resumeMediaLiveSubtitles() {
    this.mediaCapture.resume();
  }

  async stopMediaLiveSubtitles() {
    if (this._mediaStopPromise) return this._mediaStopPromise;
    const state = this.mediaSubState;
    this._mediaStopPromise = (async () => {
      await this.mediaCapture.stop();
      this.engine.detachDirectAudioPort?.();
      if (state?.channel) {
        try { state.channel.port1.close(); } catch { /* ignored */ }
        try { state.channel.port2.close(); } catch { /* ignored */ }
      }
      if (state?.unsubscribe) state.unsubscribe();
      this.mediaSubState = null;
      if (this.engine.state === "listening") {
        try { await this.engine.stopStream(2500); } catch { await this.engine.forceReset(); }
      }
      this.scheduleIdleDispose();
    })();
    try {
      await this._mediaStopPromise;
    } finally {
      this._mediaStopPromise = null;
    }
  }

  get idleDisposeMs() {
    const mins = Math.max(0, Number(this.idleDisposeMinutes) || 0);
    return mins * 60 * 1000;
  }

  get isRecording() {
    return this.audio.isCapturing;
  }

  clearIdleDispose() {
    if (this.idleDisposeTimer !== null) {
      window.clearTimeout(this.idleDisposeTimer);
      this.idleDisposeTimer = null;
    }
  }

  scheduleIdleDispose() {
    this.clearIdleDispose();
    if (this.engine.state !== "ready") return;
    if (this.idleDisposeMs === 0) {
      this.engine.dispose().catch(() => {});
      return;
    }
    this.idleDisposeTimer = window.setTimeout(async () => {
      if (this.engine.state === "ready" && !this.isRecording && !this.transcribeAbort) {
        await this.engine.dispose();
      }
    }, this.idleDisposeMs);
  }

  get isFilePaused() {
    return this.filePaused;
  }

  pauseFileTranscription() {
    if (!this.transcribeAbort || this.filePaused) return;
    this.filePaused = true;
  }

  resumeFileTranscription() {
    if (!this.filePaused) return;
    this.filePaused = false;
    const resolvers = this._filePauseResolvers.splice(0);
    for (const r of resolvers) r();
  }

  toggleFilePause() {
    if (this.filePaused) this.resumeFileTranscription();
    else this.pauseFileTranscription();
    return this.filePaused;
  }

  async waitIfFilePaused(abort) {
    while (this.filePaused && !abort?.cancelled) {
      await new Promise((resolve) => this._filePauseResolvers.push(resolve));
    }
  }

  applyLiveTarget(targetOrEditor) {
    if (!targetOrEditor) return;
    if (targetOrEditor.type === "dom" && targetOrEditor.domEl && targetOrEditor.domEl.isConnected) {
      this.targetDomEl = targetOrEditor.domEl;
      this.targetEditor = null;
    } else if (targetOrEditor.type === "editor" && targetOrEditor.editor) {
      this.targetEditor = targetOrEditor.editor;
      this.targetDomEl = null;
    } else if (typeof targetOrEditor.replaceRange === "function") {
      this.targetEditor = targetOrEditor;
      this.targetDomEl = null;
    } else if (targetOrEditor.nodeType === 1 && targetOrEditor.isConnected) {
      this.targetDomEl = targetOrEditor;
      this.targetEditor = null;
    }
  }

  syncLiveTargetToCurrent(preferredTarget = null) {
    if (!this.liveInsertInEditor) return;

    const prevEditor = this.targetEditor;
    const prevDomEl = this.targetDomEl;

    if (preferredTarget) {
      this.applyLiveTarget(preferredTarget);
    }

    const workEverywhere = this.settings?.workEverywhere !== false;
    const activeEl = document.activeElement;
    if (workEverywhere && isEditableDomElement(activeEl)) {
      this.targetDomEl = activeEl;
      this.targetEditor = null;
    } else if (activeEl && activeEl.closest?.(".cm-content")) {
      const activeEditor = resolveActiveMarkdownEditor(this.app);
      if (activeEditor) {
        this.targetEditor = activeEditor;
        this.targetDomEl = null;
      }
    } else if (!this.targetDomEl || !this.targetDomEl.isConnected) {
      const activeEditor = resolveActiveMarkdownEditor(this.app);
      if (activeEditor) {
        this.targetEditor = activeEditor;
        this.targetDomEl = null;
      }
    }

    if (this.targetEditor && this.targetEditor !== prevEditor) {
      this.editorIntegration.anchorToCurrentCursor(this.targetEditor);
    } else if (this.targetDomEl && this.targetDomEl !== prevDomEl) {
      this.domIntegration.resetSession();
    }
  }

  async pauseRecording() {
    if (!this.isRecording || this.isPaused) return;
    this.isPaused = true;
    this.pausedAt = Date.now();
    await this.audio.pause();

    // Flush any pending words at the OLD cursor position before releasing anchor
    if (this.apiLiveActive) {
      const activeProfile = getActiveApiProfile(this.settings);
      const liveSourceMeta = this.pendingAudioFilePath
        ? { vaultPath: this.pendingAudioFilePath, title: this.pendingAudioFilePath.split("/").pop() }
        : null;
      if (activeProfile && this.apiLiveSpeechDetected) {
        await this.flushApiLiveBuffer(activeProfile, this.activeLanguage, this.callbacks, liveSourceMeta).catch(() => {});
      }
      await this.apiLiveFlushQueue.catch(() => {});
    } else if (this.engine.state === "listening") {
      try {
        await this.engine.stopStream(2500);
      } catch { /* ignored */ }
    }

    // Clear anchor so user can freely move cursor or switch notes while paused
    this.editorIntegration.resetSession();
    this.domIntegration.resetSession();
    this.currentPartial = "";
    this.liveUtteranceDisplayed = "";
    this.liveLockedWordCount = 0;

    const fa = this.uiLanguage === "fa";
    this.callbacks?.onStatus?.(fa ? "توقف موقت (می‌توانید مکان‌نما را جابجا کنید)" : "Paused (you may move cursor)");
    this.callbacks?.onPauseChange?.(true);
  }

  async resumeRecording(newTarget = null) {
    if (!this.isRecording || !this.isPaused) return;

    // Re-anchor cleanly to the NEW cursor / active note / input before resuming
    if (this.liveInsertInEditor) {
      this.syncLiveTargetToCurrent(newTarget);
      if (this.targetEditor) {
        this.editorIntegration.anchorToCurrentCursor(this.targetEditor);
      } else if (this.targetDomEl) {
        this.domIntegration.resetSession();
      }
    }

    this.streamCommittedStartIndex = this.committedChunks.length;
    this.currentPartial = "";
    this.liveUtteranceDisplayed = "";
    this.liveLockedWordCount = 0;
    this.liveUtteranceStartSec = null;
    this.livePartialWordTimes = [];
    this.liveSessionElapsedOffsetSec = this.getElapsedRecordingSec();

    // Start a fresh ASR stream session (model stays in RAM -> instant ~1ms)
    if (!this.apiLiveActive) {
      if (this.engine.state !== "ready") {
        await this.ensureEngineReady(this.activeLanguage, this.callbacks);
      }
      if (this.engine.state === "ready") {
        await this.engine.startStream(this.activeLanguage);
      }
    } else {
      this.apiLivePcmChunks = [];
      this.apiLiveSamples = 0;
      this.apiLiveSpeechDetected = false;
    }

    if (this.pausedAt) {
      this.pausedTotalMs += Math.max(0, Date.now() - this.pausedAt);
      this.pausedAt = 0;
    }
    this.isPaused = false;
    await this.audio.resume();
    const ui = getUiText(this.uiLanguage || "fa");
    const fa = this.uiLanguage === "fa";
    const activeProfile = this.apiLiveActive ? getActiveApiProfile(this.settings) : null;
    this.callbacks?.onStatus?.(
      this.apiLiveActive && activeProfile
        ? (fa ? `در حال شنیدن (${activeProfile.name})` : `Listening (${activeProfile.name})`)
        : ui.listening
    );
    this.callbacks?.onPauseChange?.(false);
  }

  async togglePauseRecording(newTarget = null) {
    if (this.isPaused) await this.resumeRecording(newTarget);
    else await this.pauseRecording();
    return this.isPaused;
  }

  cancelFileTranscription() {
    if (this.transcribeAbort) this.transcribeAbort.cancelled = true;
    this.resumeFileTranscription();
    this.engine.forceReset().catch(() => {});
  }

  isMobileDevice() {
    return isMobilePlatform();
  }

  cancelPendingPartialRaf() {
    if (this.pendingPartialRaf !== null) {
      window.cancelAnimationFrame(this.pendingPartialRaf);
      this.pendingPartialRaf = null;
    }
    this.pendingPartialFn = null;
  }

  schedulePartialUiWork(fn) {
    this.pendingPartialFn = fn;
    if (this.pendingPartialRaf !== null) return;
    this.pendingPartialRaf = window.requestAnimationFrame(() => {
      this.pendingPartialRaf = null;
      const run = this.pendingPartialFn;
      this.pendingPartialFn = null;
      if (run) run();
    });
  }

  clearInMemoryBuffers() {
    this.cancelPendingPartialRaf();
    this.committedChunks = [];
    this.committedTextCache = "";
    this.currentPartial = "";
    this.recordedPcmChunks = [];
    this.recordedSampleCount = 0;
  }

  async saveTranscriptToVault(text, sourceLabel = "voice", language = "", extraMeta = {}) {
    const cleanText = String(text || "").trim();
    if (!cleanText || !this.autoSaveTranscripts || !this.app?.vault) return null;

    const now = new Date();
    const tokens = getDateTokens(this.app, now, {
      calendarType: this.settings?.calendarType || "jalali",
      usePersianNumbers: false,
      hijriBasis: this.settings?.hijriBasis || "iran",
    });
    const folder = normalizePath(this.transcriptSaveFolder || "Avak");
    const safeSource = String(sourceLabel || "voice").replace(/[\\/:*?"<>|]+/g, "-").slice(0, 40);
    const filePath = normalizePath(`${folder}/${tokens.fileDateStamp}_${safeSource}.md`);

    const audioFmVal = String(extraMeta?.audioFrontmatterValue || "").trim();
    const wantsAudioLink = Boolean(
      audioFmVal && audioFmVal !== "/" && audioFmVal !== "[[/]]" && extraMeta?.addAudioToFrontmatter !== false
    );
    let frontmatter = buildFrontmatterBlock(this.app, this.settings, {
      date: now,
      source: safeSource,
      language: language || this.activeLanguage || this.settings?.language || "fa",
      audio: wantsAudioLink ? audioFmVal : "",
    });
    const audioKey = String(this.settings?.frontmatterAudioKey || "audio").trim() || "audio";
    if (wantsAudioLink) {
      const safeYamlVal = `"${audioFmVal.replace(/"/g, '\\"')}"`;
      if (frontmatter) {
        const keyRe = new RegExp(`^${audioKey.replace(/[.*+?^$()|[\]\\]/g, "\\$&")}\\s*:`, "m");
        if (!keyRe.test(frontmatter) && !frontmatter.includes(audioFmVal)) {
          frontmatter = frontmatter.replace(/\n---\n\n$/, `\n${audioKey}: ${safeYamlVal}\n---\n\n`);
        }
      } else {
        frontmatter = `---\n${audioKey}: ${safeYamlVal}\n---\n\n`;
      }
    }
    const content = `${frontmatter}${cleanText}\n`;

    try {
      await ensureFolderExists(this.app.vault, folder);
      await this.app.vault.create(filePath, content);
      await this.pruneOldTranscriptNotes(folder, filePath);
      return filePath;
    } catch (_) {
      try {
        await this.app.vault.adapter.write(filePath, content);
        await this.pruneOldTranscriptNotes(folder, filePath);
        return filePath;
      } catch (_) {
        return null;
      }
    }
  }

  async pruneOldTranscriptNotes(folderPath, keepFilePath = "") {
    const limit = Math.max(0, parseInt(this.settings?.maxSavedTranscripts ?? 0, 10) || 0);
    if (!limit || !this.app?.vault || typeof this.app.vault.getMarkdownFiles !== "function") return;

    const cleanFolder = normalizePath(folderPath || this.transcriptSaveFolder || "Avak");
    const cleanKeep = keepFilePath ? normalizePath(keepFilePath) : "";
    const mdFiles = this.app.vault
      .getMarkdownFiles()
      .filter((f) => normalizePath(f.parent?.path || "") === cleanFolder);

    if (mdFiles.length <= limit) return;

    mdFiles.sort((a, b) => {
      const ta = a.stat?.ctime || a.stat?.mtime || 0;
      const tb = b.stat?.ctime || b.stat?.mtime || 0;
      if (ta !== tb) return ta - tb;
      return a.name.localeCompare(b.name);
    });

    const excessCount = mdFiles.length - limit;
    let removed = 0;
    for (const oldFile of mdFiles) {
      if (removed >= excessCount) break;
      if (cleanKeep && normalizePath(oldFile.path) === cleanKeep) continue;
      try {
        if (typeof this.app.vault.trash === "function") {
          await this.app.vault.trash(oldFile, true);
        } else {
          await this.app.vault.delete(oldFile);
        }
        removed++;
      } catch (_) {
        try {
          await this.app.vault.delete(oldFile);
          removed++;
        } catch { /* ignored */ }
      }
    }
  }

  async ensureEngineReady(language, callbacks) {
    const ui = getUiText(this.uiLanguage || "fa");
    const modelDescriptor = this.modelManager.getModelDescriptor(language);
    if (this.engine.state !== "ready" || this.engine.loadedModelKey !== modelDescriptor.id) {
      callbacks?.onStatus?.(ui.checking);
      const progressHandler = (progress) => {
        const asset = Object.values(TINYASR_ASSETS).find((item) => item.label === progress.assetLabel);
        const assetLabel = this.uiLanguage === "fa" && asset?.labelFa ? asset.labelFa : progress.assetLabel;
        callbacks?.onStatus?.(`${ui.downloading} ${assetLabel} (${progress.percent}%)`);
        callbacks?.onDownloadProgress?.(progress);
      };
      const core = await this.modelManager.ensureCoreAssets(progressHandler);
      const model = await this.modelManager.ensureLanguageModel(language, progressHandler);
      callbacks?.onDownloadProgress?.(null);
      callbacks?.onStatus?.(ui.loading);
      await this.engine.load(core.wasm, model, core.vad, modelDescriptor.id);
    }
  }

  setRecordAudioEnabled(enabled, audioFolder = "") {
    const next = Boolean(enabled);
    this.recordAudioEnabled = next;
    if (next) {
      if (!this.pendingAudioFilePath) {
        const tokens = getDateTokens(this.app, new Date(), {
          calendarType: this.settings?.calendarType || "jalali",
          usePersianNumbers: false,
          hijriBasis: this.settings?.hijriBasis || "iran",
        });
        const cleanFolder = normalizePath(audioFolder || this.liveAudioFolder || this.settings?.audioSaveFolder || "Avak/Audio");
        this.pendingAudioFilePath = normalizePath(`${cleanFolder}/avak-${tokens.fileDateStamp}.wav`);
      }
    } else {
      this.pendingAudioFilePath = "";
      this.recordedPcmChunks = [];
      this.recordedSampleCount = 0;
    }
    if (this.audio?.isCapturing) {
      this.audio.setSendPcmToMain(this.apiLiveActive || this.recordAudioEnabled);
    }
  }

  shouldEmitTimestamps(hasAudioSource) {
    const mode = this.settings?.timestampMode || "auto";
    if (mode === "off") return false;
    if (mode === "always") return true;
    return Boolean(hasAudioSource);
  }

  getElapsedRecordingSec() {
    if (!this.startedAt) return 0;
    const activePause = this.isPaused && this.pausedAt ? Math.max(0, Date.now() - this.pausedAt) : 0;
    return Math.max(0, Math.floor((Date.now() - this.startedAt - this.pausedTotalMs - activePause) / 1000));
  }

  rebuildCommittedCache() {
    let out = "";
    for (const part of this.committedChunks) {
      if (!part) continue;
      if (!out) {
        out = part;
      } else if (/^[\s.,!?;:،؛؟]/.test(part) || /\s$/.test(out)) {
        out = out.replace(/[ ]+$/, "") + part;
      } else {
        out += " " + part;
      }
    }
    this.committedTextCache = out.trim();
    return this.committedTextCache;
  }

  joinCommittedChunks() {
    return this.committedTextCache;
  }

  appendToCommittedChunks(piece) {
    if (!piece) return;
    this.committedChunks.push(piece);
    if (!this.committedTextCache) {
      this.committedTextCache = piece.trim();
    } else if (/^[\s.,!?;:،؛؟]/.test(piece) || /\s$/.test(this.committedTextCache)) {
      this.committedTextCache = (this.committedTextCache.replace(/[ ]+$/, "") + piece).trim();
    } else {
      this.committedTextCache = (this.committedTextCache + " " + piece).trim();
    }
  }

  deleteLastWordFromCommittedChunks() {
    while (this.committedChunks.length > 0) {
      const last = this.committedChunks.pop();
      const trimmed = removeLastWordFromString(last);
      if (trimmed) {
        this.committedChunks.push(trimmed);
        this.rebuildCommittedCache();
        return;
      }
    }
    this.committedTextCache = "";
  }

  handleCommittedSpeechPiece(rawText, callbacks, timestampSec = null, sourceMeta = null) {
    if (this.liveInsertInEditor) {
      this.syncLiveTargetToCurrent();
      if (this.targetEditor) {
        this.editorIntegration.detectUserIntervention(this.targetEditor);
      }
    }
    const effectiveRaw = (this.liveInsertInEditor && this.targetEditor)
      ? this.editorIntegration.stripFrozenPrefix(rawText)
      : rawText;
    const ops = processVoiceCommandsOnChunk(effectiveRaw, this.settings);
    if (!ops.length) {
      if (this.liveInsertInEditor && this.targetEditor) {
        this.editorIntegration.commitChunk(this.targetEditor, "");
      }
      return;
    }

    const getCombinedText = () =>
      [this.joinCommittedChunks(), this.currentPartial].filter(Boolean).join(" ").trim();

    const interval = Math.max(0, Number(this.settings?.timestampIntervalSec ?? 30));
    const wantsTs = this.shouldEmitTimestamps(Boolean(sourceMeta && (sourceMeta.vaultPath || sourceMeta.sessionId)));
    const curSec = timestampSec !== null ? timestampSec : this.getElapsedRecordingSec();

    let emittedTimestampNow = false;
    if (wantsTs && (this.liveLastTimestampSec < 0 || (interval === 0) || (curSec - this.liveLastTimestampSec >= interval))) {
      const hasTextOp = ops.some((o) => o.type === "text" && o.value.trim());
      if (hasTextOp) {
        const tsLink = buildTimestampMarkdown(curSec, sourceMeta);
        const prefix = this.committedChunks.length > 0 ? "\n" : "";
        const stamped = `${prefix}${tsLink} `;
        this.appendToCommittedChunks(stamped);
        this.liveLastTimestampSec = curSec;
        emittedTimestampNow = true;
        if (this.liveInsertInEditor && this.targetEditor) {
          this.editorIntegration.commitChunk(this.targetEditor, stamped, {
            preserveRaw: true,
            keepFreeze: true,
          });
        }
      }
    }

    for (const op of ops) {
      if (op.type === "delete_word") {
        this.deleteLastWordFromCommittedChunks();
        if (this.liveInsertInEditor && this.targetEditor) {
          this.editorIntegration.deleteLastWord(this.targetEditor);
        }
      } else if (op.type === "text" && op.value) {
        const hasExplicitPunct = /[.,!?;:،؛؟\n\t]$/.test(op.value);
        const val = hasExplicitPunct ? op.value : stripFeedTrailingPeriods(op.value);
        if (!val) continue;
        if (this.recordAudioEnabled) {
          const estEnd = Math.max(curSec + 0.3, this.getElapsedRecordingSec());
          appendDistributedWordTimings(this.liveTimedWords, val, curSec, estEnd, this.liveSentState);
        }
        this.appendToCommittedChunks(val);
        if (this.liveInsertInEditor && this.targetEditor) {
          this.editorIntegration.commitChunk(this.targetEditor, val, {
            preserveRaw: true,
            keepPunctuation: hasExplicitPunct,
            keepFreeze: true,
          });
        }
      }
    }

    if (this.liveInsertInEditor && this.targetEditor) {
      this.editorIntegration.clearUtteranceFreeze();
    }
    this.currentPartial = "";
    this.liveUtteranceDisplayed = "";
    this.liveLockedWordCount = 0;

    if (this.liveInsertInEditor && this.targetDomEl) {
      this.domIntegration.applySessionText(this.targetDomEl, getCombinedText());
    }
    callbacks?.onTranscriptUpdate?.(this.joinCommittedChunks(), "");
    return emittedTimestampNow;
  }

  async flushApiLiveBuffer(profile, language, callbacks, sourceMeta) {
    if (!this.apiLivePcmChunks.length || this.apiLiveSamples < Math.floor(TARGET_SAMPLE_RATE * 0.25)) {
      this.apiLivePcmChunks = [];
      this.apiLiveSamples = 0;
      this.apiLiveSpeechDetected = false;
      return;
    }

    const chunks = this.apiLivePcmChunks;
    const approxSec = Math.max(0, this.getElapsedRecordingSec() - Math.round(this.apiLiveSamples / TARGET_SAMPLE_RATE));
    this.apiLivePcmChunks = [];
    this.apiLiveSamples = 0;
    this.apiLiveSpeechDetected = false;

    const wavBuffer = encodeWavFromChunks(chunks, TARGET_SAMPLE_RATE);
    chunks.length = 0;

    this.apiLiveFlushQueue = this.apiLiveFlushQueue
      .then(async () => {
        const res = await ApiTranscriptionClient.transcribeWav(wavBuffer, profile, {
          language,
          fileName: "live-chunk.wav",
        });
        const clean = String(res?.text || "").trim();
        if (clean) {
          this.handleCommittedSpeechPiece(clean, callbacks, approxSec, sourceMeta);
        }
      })
      .catch((err) => {
        callbacks?.onError?.(err instanceof Error ? err.message : String(err));
      });

    return this.apiLiveFlushQueue;
  }

  async start(targetOrEditor, language, liveInsertInEditor, callbacks, options = {}) {
    if (this.isRecording || this._stopping) return;
    this.clearIdleDispose();

    this.targetEditor = null;
    this.targetDomEl = null;
    if (targetOrEditor) {
      if (targetOrEditor.type === "dom" && targetOrEditor.domEl) {
        this.targetDomEl = targetOrEditor.domEl;
      } else if (targetOrEditor.type === "editor" && targetOrEditor.editor) {
        this.targetEditor = targetOrEditor.editor;
      } else if (typeof targetOrEditor.replaceRange === "function") {
        this.targetEditor = targetOrEditor;
      } else if (targetOrEditor.nodeType === 1) {
        this.targetDomEl = targetOrEditor;
      }
    }
    this.callbacks = callbacks;
    this.activeLanguage = language;
    this.liveInsertInEditor = Boolean(liveInsertInEditor);
    this.clearInMemoryBuffers();
    this.recordAudioEnabled = Boolean(options.recordAudio);
    this.editorIntegration.resetSession();
    this.domIntegration.resetSession();
    this.liveLastTimestampSec = -9999;
    this.liveUtteranceStartSec = null;
    this.livePartialWordTimes = [];
    this.liveTimedWords = [];
    this.liveSentState = { id: 0 };
    this.liveSessionElapsedOffsetSec = 0;
    this.liveUtteranceDisplayed = "";
    this.liveLockedWordCount = 0;
    this.streamCommittedStartIndex = 0;
    this.apiLiveActive = false;
    this.apiLivePcmChunks = [];
    this.apiLiveSamples = 0;
    this.apiLiveSpeechDetected = false;
    this.apiLiveLastVoiceMs = 0;
    this.apiLiveFlushQueue = Promise.resolve();

    this.liveAudioFolder = options.audioFolder || this.settings?.audioSaveFolder || "Avak/Audio";
    this.pendingAudioFilePath = "";
    this.setRecordAudioEnabled(this.recordAudioEnabled, this.liveAudioFolder);

    const getLiveSourceMeta = () =>
      this.recordAudioEnabled && this.pendingAudioFilePath
        ? { vaultPath: this.pendingAudioFilePath, title: this.pendingAudioFilePath.split("/").pop() }
        : null;

    const ui = getUiText(this.uiLanguage || "fa");
    const fa = this.uiLanguage === "fa";
    const useApiEngine = (this.settings?.engineMode || "offline") === "api";
    const activeProfile = useApiEngine ? getActiveApiProfile(this.settings) : null;

    if (useApiEngine) {
      if (!activeProfile || !activeProfile.endpoint) {
        throw new Error(fa ? "آدرس سرور API در تنظیمات مشخص نشده است." : "API endpoint URL is not configured in settings.");
      }
      this.apiLiveActive = true;
      callbacks?.onStatus?.(fa ? `اتصال به ${activeProfile.name}…` : `Connecting to ${activeProfile.name}…`);
    } else {
      await this.ensureEngineReady(language, callbacks);
      await this.engine.startStream(language);

      const getCombinedText = () =>
        [this.joinCommittedChunks(), this.currentPartial].filter(Boolean).join(" ").trim();

      const isLiveTsActive = () => {
        const meta = getLiveSourceMeta();
        return this.shouldEmitTimestamps(Boolean(meta && meta.vaultPath));
      };

      this.unsubscribeEngine = this.engine.onResult((event) => {
        const revLimit = Number(this.settings?.maxRevisionWords) || 0;

        if (event.type === "partial") {
          let nextPartial = String(event.text || "").trim();

          // Deduplicate identical partial emissions FIRST (zero allocations/word splits)
          if (nextPartial === this.liveUtteranceDisplayed) {
            return;
          }

          if (isLiveTsActive()) {
            if (nextPartial) {
              const pWords = nextPartial.split(/\s+/).filter(Boolean);
              const nowSec = this.getElapsedRecordingSec();
              const eventStart = typeof event.startSec === "number" && Number.isFinite(event.startSec)
                ? Math.max(0, this.liveSessionElapsedOffsetSec + event.startSec)
                : null;
              if (this.livePartialWordTimes.length === 0) {
                const baseSec = eventStart !== null ? eventStart : Math.max(0, nowSec - 0.8);
                for (let k = 0; k < pWords.length; k++) {
                  this.livePartialWordTimes.push(baseSec + k * 0.25);
                }
              } else if (pWords.length > this.livePartialWordTimes.length) {
                const tWord = Math.max(this.livePartialWordTimes[this.livePartialWordTimes.length - 1] || 0, nowSec - 0.6);
                while (this.livePartialWordTimes.length < pWords.length) {
                  this.livePartialWordTimes.push(tWord);
                }
              } else if (pWords.length < this.livePartialWordTimes.length) {
                this.livePartialWordTimes.length = pWords.length;
              }
              this.liveUtteranceStartSec = this.livePartialWordTimes[0] ?? eventStart ?? Math.max(0, nowSec - 0.8);
            } else {
              this.livePartialWordTimes.length = 0;
              this.liveUtteranceStartSec = null;
            }
          }

          if (revLimit < 0) {
            // Commit-only mode: keep preview updated but never write flickering partials into editor
            this.liveUtteranceDisplayed = nextPartial;
            this.currentPartial = nextPartial;
            callbacks?.onTranscriptUpdate?.(this.joinCommittedChunks(), this.currentPartial);
            return;
          }

          if (revLimit > 0 && nextPartial) {
            nextPartial = applyRevisionWindow(this.liveUtteranceDisplayed, nextPartial, revLimit);
            const words = nextPartial.split(/\s+/).filter(Boolean);
            if (words.length > revLimit && this.liveInsertInEditor && this.targetEditor) {
              const lockCount = words.length - revLimit;
              if (lockCount > this.liveLockedWordCount) {
                const newlyLocked = words.slice(this.liveLockedWordCount, lockCount).join(" ");
                if (newlyLocked) {
                  this.appendToCommittedChunks(newlyLocked);
                  this.editorIntegration.commitChunk(this.targetEditor, newlyLocked, { keepFreeze: true });
                }
                this.liveLockedWordCount = lockCount;
              }
              const tailDisplay = words.slice(this.liveLockedWordCount).join(" ");
              this.liveUtteranceDisplayed = nextPartial;
              this.currentPartial = tailDisplay;
              callbacks?.onTranscriptUpdate?.(this.joinCommittedChunks(), this.currentPartial);
              this.editorIntegration.updateInterim(this.targetEditor, tailDisplay);
              return;
            }
          }

          this.liveUtteranceDisplayed = nextPartial;
          this.currentPartial = nextPartial;
          this.schedulePartialUiWork(() => {
            if (!this.isRecording || this.isPaused) return;
            callbacks?.onTranscriptUpdate?.(this.committedTextCache, this.currentPartial);
            if (this.liveInsertInEditor) {
              const needsTargetRefresh =
                (!this.targetEditor && (!this.targetDomEl || !this.targetDomEl.isConnected)) ||
                (this.targetDomEl && !this.targetDomEl.isConnected);
              if (needsTargetRefresh) {
                this.syncLiveTargetToCurrent();
              }
              if (this.targetEditor) {
                this.editorIntegration.updateInterim(this.targetEditor, this.currentPartial);
              } else if (this.targetDomEl) {
                this.domIntegration.applySessionText(this.targetDomEl, getCombinedText());
              }
            }
          });
        } else if (event.type === "commit") {
          this.cancelPendingPartialRaf();
          let commitText = String(event.text || "").trim();
          const commitWordCount = commitText ? commitText.split(/\s+/).filter(Boolean).length : 0;
          const nowLiveSec = this.getElapsedRecordingSec();
          let utteranceTs;
          if (typeof event.startSec === "number" && Number.isFinite(event.startSec)) {
            utteranceTs = Math.max(0, this.liveSessionElapsedOffsetSec + event.startSec);
          } else if (this.livePartialWordTimes.length > 0) {
            utteranceTs = this.livePartialWordTimes[0];
          } else if (this.liveUtteranceStartSec !== null) {
            utteranceTs = this.liveUtteranceStartSec;
          } else {
            const estDur = Math.min(10, Math.max(0.8, commitWordCount * 0.35 + 0.6));
            utteranceTs = Math.max(0, nowLiveSec - estDur);
          }
          if (commitWordCount > 0 && this.livePartialWordTimes.length > 0) {
            this.livePartialWordTimes = this.livePartialWordTimes.slice(
              Math.min(commitWordCount, this.livePartialWordTimes.length)
            );
          } else {
            this.livePartialWordTimes.length = 0;
          }
          this.liveUtteranceStartSec = this.livePartialWordTimes.length > 0 ? this.livePartialWordTimes[0] : null;
          if (revLimit > 0 && this.liveLockedWordCount > 0 && commitText) {
            const words = commitText.split(/\s+/).filter(Boolean);
            commitText = words.slice(this.liveLockedWordCount).join(" ").trim();
          }
          this.liveUtteranceDisplayed = "";
          this.liveLockedWordCount = 0;

          if (commitText) {
            this.handleCommittedSpeechPiece(commitText, callbacks, utteranceTs, getLiveSourceMeta());
          } else {
            this.currentPartial = "";
            callbacks?.onTranscriptUpdate?.(this.joinCommittedChunks(), "");
            if (this.liveInsertInEditor && this.targetEditor) {
              this.editorIntegration.commitChunk(this.targetEditor, "");
            }
          }
        } else if (event.type === "replace") {
          this.cancelPendingPartialRaf();
          const preservedPrefix = this.committedChunks.slice(0, this.streamCommittedStartIndex);
          const streamOnlyText = this.committedChunks.slice(this.streamCommittedStartIndex).join(" ").trim();
          const adjusted = applyRevisionWindow(streamOnlyText, event.text || "", revLimit);
          this.committedChunks = adjusted ? [...preservedPrefix, adjusted] : [...preservedPrefix];
          this.rebuildCommittedCache();
          this.currentPartial = "";
          this.liveUtteranceDisplayed = "";
          this.liveLockedWordCount = 0;
          callbacks?.onTranscriptUpdate?.(this.joinCommittedChunks(), "");
          if (this.liveInsertInEditor) {
            this.syncLiveTargetToCurrent();
            if (this.targetEditor) {
              if (revLimit >= 0) {
                this.editorIntegration.replaceSessionText(this.targetEditor, adjusted);
              }
            } else if (this.targetDomEl) {
              this.domIntegration.applySessionText(this.targetDomEl, getCombinedText());
            }
          }
        } else if (event.type === "error") {
          callbacks?.onError?.(event.errorMessage || "TinyASR error.");
        }
      });
    }

    try {
      const maxRecordSamples = TARGET_SAMPLE_RATE * 3600;
      const liveChunkLimitSec = Math.max(2, Math.min(20, Number(activeProfile?.liveChunkSeconds) || 4));
      const liveChunkMaxSamples = TARGET_SAMPLE_RATE * liveChunkLimitSec;
      const minSpeechSamples = Math.floor(TARGET_SAMPLE_RATE * 0.55);

      // Direct MessageChannel pipe: AudioWorklet -> TinyASR Worker with ZERO main-thread hop!
      let directPortForWorklet = null;
      if (!this.apiLiveActive && typeof MessageChannel !== "undefined") {
        try {
          const ch = new MessageChannel();
          if (this.engine.attachDirectAudioPort(ch.port2)) {
            directPortForWorklet = ch.port1;
          } else {
            try { ch.port1.close(); ch.port2.close(); } catch { /* ignored */ }
          }
        } catch (_) {
          directPortForWorklet = null;
        }
      }

      await this.audio.start({
        directPort: directPortForWorklet,
        sendPcmToMain: this.apiLiveActive || this.recordAudioEnabled,
        onPcmChunk: (chunk) => {
          if (this.recordAudioEnabled && this.recordedSampleCount < maxRecordSamples) {
            this.recordedPcmChunks.push(new Float32Array(chunk));
            this.recordedSampleCount += chunk.length;
          }

          if (this.apiLiveActive && activeProfile) {
            this.apiLivePcmChunks.push(new Float32Array(chunk));
            this.apiLiveSamples += chunk.length;
            const now = Date.now();
            const silentLongEnough = this.apiLiveSpeechDetected && this.apiLiveLastVoiceMs > 0 && (now - this.apiLiveLastVoiceMs > 650);
            if (
              (silentLongEnough && this.apiLiveSamples >= minSpeechSamples) ||
              this.apiLiveSamples >= liveChunkMaxSamples
            ) {
              if (this.apiLiveSpeechDetected) {
                this.flushApiLiveBuffer(activeProfile, language, callbacks, getLiveSourceMeta());
              } else {
                // Pure silence: discard buffer to avoid wasting API calls
                this.apiLivePcmChunks = [];
                this.apiLiveSamples = 0;
              }
            }
          } else if (!directPortForWorklet && this.engine.state === "listening") {
            this.engine.pushAudioChunk(chunk);
          }
        },
        onVolumeLevel: (rms) => {
          if (this.apiLiveActive && rms > 0.015) {
            this.apiLiveSpeechDetected = true;
            this.apiLiveLastVoiceMs = Date.now();
          }
          callbacks?.onVolume?.(rms);
        },
        onError: (err) => callbacks?.onError?.(err.message),
      });
    } catch (error) {
      this.apiLiveActive = false;
      this.clearInMemoryBuffers();
      if (this.engine.state === "listening") {
        try { await this.engine.stopStream(2000); } catch { /* ignored */ }
      }
      if (this.unsubscribeEngine) { this.unsubscribeEngine(); this.unsubscribeEngine = null; }
      throw error;
    }

    this.isPaused = false;
    this.pausedAt = 0;
    this.pausedTotalMs = 0;
    this.startedAt = Date.now();
    this.timerId = window.setInterval(() => {
      const elapsed = this.getElapsedRecordingSec();
      callbacks?.onDurationTick?.(elapsed);
    }, 500);

    this.coordinator?.markActive("live");
    callbacks?.onStatus?.(
      useApiEngine
        ? (fa ? `در حال شنیدن (${activeProfile.name})` : `Listening (${activeProfile.name})`)
        : ui.listening
    );
    callbacks?.onStateChange?.(true);
  }

  async saveRecordedAudioIfNeeded(folderPath = "Avak/Audio") {
    if (!this.recordAudioEnabled || !this.recordedPcmChunks.length) {
      this.recordedPcmChunks = [];
      this.recordedSampleCount = 0;
      this.pendingAudioFilePath = "";
      return null;
    }

    const chunksToSave = this.recordedPcmChunks;
    this.recordedPcmChunks = [];
    this.recordedSampleCount = 0;
    const wavBuffer = encodeWavFromChunks(chunksToSave, TARGET_SAMPLE_RATE);
    chunksToSave.length = 0;

    let filePath = this.pendingAudioFilePath;
    let cleanFolder = normalizePath(folderPath || "Avak/Audio");
    let stamp = "";
    if (filePath) {
      const parts = filePath.split("/");
      parts.pop();
      cleanFolder = normalizePath(parts.join("/") || cleanFolder);
    } else {
      const tokens = getDateTokens(this.app, new Date(), {
        calendarType: this.settings?.calendarType || "jalali",
        usePersianNumbers: false,
        hijriBasis: this.settings?.hijriBasis || "iran",
      });
      stamp = tokens.fileDateStamp;
      filePath = normalizePath(`${cleanFolder}/avak-${stamp}.wav`);
    }
    this.pendingAudioFilePath = "";

    if (this.app && this.app.vault && typeof this.app.vault.adapter?.writeBinary === "function") {
      try {
        await ensureFolderExists(this.app.vault, cleanFolder);
        await this.app.vault.adapter.writeBinary(filePath, wavBuffer);
        return { mode: "vault", path: filePath };
      } catch { /* ignored */ }
    }

    try {
      const blob = new Blob([wavBuffer], { type: "audio/wav" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `meeting-${stamp || Date.now()}.wav`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 2000);
      return { mode: "download", path: a.download };
    } catch (_) {
      return null;
    }
  }

  async stop(options = {}) {
    if (this._stopping) return null;
    this._stopping = true;
    this.clearTimer();
    const ui = getUiText(this.uiLanguage || "fa");

    try {
      this.isPaused = false;
      this.pausedAt = 0;
      this.pausedTotalMs = 0;
      await this.audio.stop();
      this.engine.detachDirectAudioPort();

      if (this.apiLiveActive) {
        this.callbacks?.onStatus?.(ui.finalizing);
        const activeProfile = getActiveApiProfile(this.settings);
        const liveSourceMeta = this.pendingAudioFilePath
          ? { vaultPath: this.pendingAudioFilePath, title: this.pendingAudioFilePath.split("/").pop() }
          : null;
        if (activeProfile && this.apiLiveSpeechDetected) {
          await this.flushApiLiveBuffer(activeProfile, this.activeLanguage, this.callbacks, liveSourceMeta);
        }
        await this.apiLiveFlushQueue.catch(() => {});
        this.apiLiveActive = false;
        this.apiLivePcmChunks = [];
        this.apiLiveSamples = 0;
      } else if (this.engine.state === "listening") {
        this.callbacks?.onStatus?.(ui.finalizing);
        await this.engine.stopStream(2500);
      }

      if (this.unsubscribeEngine) {
        this.unsubscribeEngine();
        this.unsubscribeEngine = null;
      }

      if (this.liveInsertInEditor && this.targetEditor) {
        this.editorIntegration.finalizeLiveWidget(this.targetEditor);
      }
      const fullText = stripFeedTrailingPeriods([this.joinCommittedChunks(), this.currentPartial].filter(Boolean).join(" ").trim());
      if (this.liveInsertInEditor && this.targetDomEl) {
        this.domIntegration.finalizeSession(this.targetDomEl);
      }
      const savedAudio = await this.saveRecordedAudioIfNeeded(options.audioFolder);
      const skipNoteSave = Boolean(options.skipAutoSave) || Boolean(this.targetDomEl);
      const liveAudioFmVal = (savedAudio?.mode === "vault" && savedAudio.path) ? `[[${savedAudio.path}]]` : "";
      const addLiveAudioFm = Boolean(liveAudioFmVal && this.settings?.addAudioPathToFrontmatter !== false);
      const savedNotePath = skipNoteSave
        ? null
        : await this.saveTranscriptToVault(fullText, "live", this.activeLanguage, {
            addAudioToFrontmatter: addLiveAudioFm,
            audioFrontmatterValue: liveAudioFmVal,
          });
      if (savedAudio?.mode === "vault" && savedAudio.path && this.plugin?.bindAudioToNote) {
        const meta = { vaultPath: savedAudio.path, title: savedAudio.path.split("/").pop() || "audio.wav" };
        const activePath = this.app?.workspace?.getActiveFile?.()?.path || "";
        if (activePath) {
          this.plugin.bindAudioToNote(activePath, meta);
          if (addLiveAudioFm) {
            writeAudioPathToNoteFrontmatter(
              this.app,
              activePath,
              liveAudioFmVal,
              this.settings?.frontmatterAudioKey || "audio"
            ).catch(() => {});
          }
        }
        if (savedNotePath) this.plugin.bindAudioToNote(savedNotePath, meta);
        if (this.liveTimedWords?.length && this.plugin?.saveWordTimingsForNote) {
          if (activePath) this.plugin.saveWordTimingsForNote(activePath, this.liveTimedWords, { merge: true });
          if (savedNotePath) this.plugin.saveWordTimingsForNote(savedNotePath, this.liveTimedWords);
        }
      }
      this.liveTimedWords = [];

      this.clearInMemoryBuffers();

      this.coordinator?.markIdle();
      this.callbacks?.onStatus?.(ui.stopped);
      this.callbacks?.onStateChange?.(false);

      if (this.autoUnloadOnIdleMobile && this.isMobileDevice()) {
        await this.engine.dispose();
      } else {
        this.scheduleIdleDispose();
      }
      return { text: fullText, savedAudio, savedNotePath };
    } finally {
      this._stopping = false;
    }
  }

  async transcribeFile(file, language, range, callbacks) {
    if (!file) throw new Error("No audio file was selected.");
    if (this.isRecording || this.engine.state === "listening") {
      await this.stop().catch(() => this.engine.forceReset());
    }

    if (range && typeof range === "object" && !("start" in range) && !("end" in range) && "onStatus" in range) {
      callbacks = range;
      range = null;
    } else if (typeof range === "function") {
      callbacks = range;
      range = null;
    }

    this.clearIdleDispose();
    this.clearInMemoryBuffers();

    this.callbacks = callbacks;
    this.targetEditor = null;
    this.liveInsertInEditor = false;

    const abort = { cancelled: false };
    this.transcribeAbort = abort;
    this.coordinator?.markActive("file");
    const perf = new PerformanceTracker({
      fileName: file.name || "audio",
      engineMode: this.settings?.engineMode || "offline",
      processingMode: this.settings?.processingMode || "performance",
    });

    const fa = this.uiLanguage === "fa";
    const ui = getUiText(this.uiLanguage || "fa");
    let decodeContext = null;
    let streamStarted = false;

    let transcriptSoFar = "";
    let currentSegCommitted = "";
    let partialText = "";
    let stage = "loading";
    let fileDurationSec = 0;
    let effectiveRangeStartSec = (range && Number.isFinite(range.start)) ? Math.max(0, Math.floor(range.start)) : 0;
    let effectiveRangeEndSec = (range && Number.isFinite(range.end) && range.end !== Infinity) ? Math.max(0, Math.floor(range.end)) : 0;
    let exactRangeStartSec = (range && Number.isFinite(range.start)) ? Math.max(0, range.start) : 0;
    let exactRangeEndSec = 0;
    let lastPositionSec = effectiveRangeStartSec;
    let lastPercent = 0;

    const persistCheckpoint = (status, extra = {}) => {
      const combined = stripFeedTrailingPeriods([transcriptSoFar, currentSegCommitted, partialText].filter(Boolean).join(" ").trim());
      saveFileCheckpoint({
        status,
        stage,
        fileName: file.name || "audio",
        fileSize: file.size || 0,
        fileDuration: fileDurationSec,
        rangeStart: effectiveRangeStartSec,
        rangeEnd: effectiveRangeEndSec,
        lastPositionSec,
        percent: lastPercent,
        language,
        transcript: combined,
        savedAt: Date.now(),
        ...extra,
      });
    };

    const useApiEngine = (this.settings?.engineMode || "offline") === "api";
    const activeProfile = useApiEngine ? getActiveApiProfile(this.settings) : null;
    const includeTimestamps = callbacks?.includeTimestamps !== undefined
      ? Boolean(callbacks.includeTimestamps)
      : this.shouldEmitTimestamps(true);
    const tsInterval = Math.max(0, Number(this.settings?.timestampIntervalSec ?? 30));
    let lastStampedFileSec = -9999;
    const collectedWordTimings = [];
    const timingSentState = { id: 0 };

    const isMobileEnv = isMobilePlatform();
    let wakeLockSentinel = null;
    if (isMobileEnv && navigator.wakeLock?.request) {
      try { wakeLockSentinel = await navigator.wakeLock.request("screen"); } catch { /* ignored */ }
    }

    // Read file bytes IMMEDIATELY before async model downloads so mobile content:// URIs never expire
    let bytes = (callbacks?.preloadedBuffer instanceof ArrayBuffer && callbacks.preloadedBuffer.byteLength > 0)
      ? callbacks.preloadedBuffer
      : null;
    if (!bytes) {
      callbacks?.onStatus?.(fa ? "در حال خواندن فایل…" : "Reading media file…");
      bytes = await readFileAsArrayBuffer(file);
    }

    let copiedVaultPath = "";
    if (callbacks?.copyFileToVault) {
      const copyRes = await copyMediaFileToVault(
        this.app,
        file,
        this.settings?.audioSaveFolder || "Avak/Audio",
        bytes
      );
      if (copyRes.vaultPath) {
        copiedVaultPath = copyRes.vaultPath;
        if (copyRes.copied) {
          avakNotice(fa ? `فایل صوتی در والت کپی شد: ${copiedVaultPath}` : `Copied audio into Vault: ${copiedVaultPath}`, { type: "success", duration: 3000 });
        }
      }
    }
    const pathInfo = resolveAudioPathInfo(this.app, file, copiedVaultPath || callbacks?.vaultFilePath || "");
    const wantsAudioFm = callbacks?.addAudioToFrontmatter !== undefined
      ? Boolean(callbacks.addAudioToFrontmatter)
      : (this.settings?.addAudioPathToFrontmatter !== false);
    const remembered = this.plugin?.rememberAudioSession?.(file, range, includeTimestamps, wantsAudioFm, Boolean(callbacks?.copyFileToVault));
    const sessionId = remembered?.sessionId || this.plugin?.registerSessionMedia?.(file) || "";
    const mediaSourceMeta = {
      vaultPath: pathInfo.vaultPath || callbacks?.vaultFilePath || "",
      localPath: pathInfo.localPath || "",
      sessionId,
      title: file.name || "audio",
    };
    this.plugin?.recordFileHistory?.(file, {
      vaultPath: mediaSourceMeta.vaultPath,
      localPath: mediaSourceMeta.localPath,
      lastRange: range ? { ...range } : null,
      notePath: callbacks?.targetNotePath || "",
    });
    if (callbacks?.targetNotePath && this.plugin?.bindAudioToNote) {
      this.plugin.bindAudioToNote(callbacks.targetNotePath, mediaSourceMeta);
      if (wantsAudioFm && pathInfo.frontmatterValue) {
        await writeAudioPathToNoteFrontmatter(
          this.app,
          callbacks.targetNotePath,
          pathInfo.frontmatterValue,
          this.settings?.frontmatterAudioKey || "audio",
          callbacks?.targetRef || null
        );
      }
    }

    const decorateChunkWithTimestamp = (cleanText, posSec) => {
      if (!cleanText || !includeTimestamps) return cleanText;
      const sec = Math.max(0, Math.floor(Number(posSec) || 0));
      if (lastStampedFileSec < 0 || tsInterval === 0 || (sec - lastStampedFileSec >= tsInterval)) {
        lastStampedFileSec = sec;
        const tsTag = buildTimestampMarkdown(sec);
        const nl = transcriptSoFar || currentSegCommitted ? "\n" : "";
        return `${nl}${tsTag} ${cleanText}`;
      }
      return cleanText;
    };

    try {
      persistCheckpoint("in_progress");

      if (useApiEngine) {
        if (!activeProfile || !activeProfile.endpoint) {
          throw new Error(fa ? "آدرس سرور API در تنظیمات مشخص نشده است." : "API endpoint URL is not configured in settings.");
        }
        callbacks?.onStatus?.(fa ? `آماده‌سازی برای ${activeProfile.name}…` : `Preparing for ${activeProfile.name}…`);
      } else if (isMobileEnv && this.engine.state === "ready" && (bytes?.byteLength || 0) > 4 * 1024 * 1024) {
        // On mobile: free ~100MB WASM memory before decoding large files to prevent WebView OOM crashes
        await this.engine.dispose();
      }
      if (abort.cancelled) { bytes = null; throw new Error("cancelled"); }

      stage = "decoding";
      perf.startDecode();
      persistCheckpoint("in_progress");
      callbacks?.onStatus?.(fa ? "در حال دیکود و آماده‌سازی صوت…" : "Decoding audio…");

      let decoded;
      try {
        const res = await decodeAudioBufferSafe(bytes, isMobileEnv);
        decoded = res.decoded;
        decodeContext = res.ctx;
      } catch (decErr) {
        bytes = null;
        const rawErr = decErr instanceof Error ? decErr.message : String(decErr || "");
        throw new Error(fa
          ? `فرمت این فایل در مرورگر دستگاه قابل دیکود نیست یا فایل ناقص است (${rawErr.slice(0, 60)}). از MP3، M4A، WAV یا MP4 استفاده کنید.`
          : `Could not decode this audio format on your device (${rawErr.slice(0, 60)}). Try MP3, M4A, WAV, or MP4.`);
      }
      bytes = null;

      if (abort.cancelled) { decoded = null; throw new Error("cancelled"); }

      const srcRate = decoded.sampleRate || TARGET_SAMPLE_RATE;
      fileDurationSec = Math.max(1, Math.floor(decoded.duration || (decoded.length / srcRate)));
      let startSample = 0;
      let endSample = decoded.length;
      effectiveRangeStartSec = 0;
      effectiveRangeEndSec = fileDurationSec;
      exactRangeStartSec = 0;
      exactRangeEndSec = decoded.duration || (decoded.length / srcRate) || fileDurationSec;

      if (range && Number.isFinite(range.start)) {
        const rangeStartSec = Math.max(0, range.start);
        const rangeEndSec = (Number.isFinite(range.end) && range.end !== Infinity)
          ? Math.min(decoded.duration, range.end)
          : decoded.duration;
        if (rangeStartSec >= decoded.duration) {
          throw new Error(
            fa
              ? "زمان شروع بازه از طول فایل صوتی بیشتر است."
              : "Range start time exceeds the audio file duration."
          );
        }
        if (rangeEndSec > rangeStartSec) {
          startSample = Math.max(0, Math.min(decoded.length - 1, Math.floor(rangeStartSec * srcRate)));
          endSample = Math.max(startSample + 1, Math.min(decoded.length, Math.floor(rangeEndSec * srcRate)));
          effectiveRangeStartSec = Math.floor(rangeStartSec);
          effectiveRangeEndSec = Math.max(effectiveRangeStartSec + 1, Math.floor(rangeEndSec));
          exactRangeStartSec = startSample / srcRate;
          exactRangeEndSec = endSample / srcRate;
        }
      }
      lastPositionSec = effectiveRangeStartSec;

      const channelCount = Math.max(1, decoded.numberOfChannels);
      const sliceLength = Math.max(1, endSample - startSample);
      const needsResample = Math.abs(srcRate - TARGET_SAMPLE_RATE) > 1;
      let monoData = null;

      // On Desktop (for clips <= 30 min): OfflineAudioContext is fast; on Mobile: skip it to prevent WebView hangs/OOM
      const OfflineCtx = !isMobileEnv ? (window.OfflineAudioContext || window.webkitOfflineAudioContext) : null;
      if (OfflineCtx && (needsResample || channelCount > 1) && (sliceLength / srcRate) <= 1800) {
        try {
          const targetOutLen = Math.max(1, Math.ceil((sliceLength / srcRate) * TARGET_SAMPLE_RATE));
          const offlineCtx = new OfflineCtx(1, targetOutLen, TARGET_SAMPLE_RATE);
          const srcNode = offlineCtx.createBufferSource();
          srcNode.buffer = decoded;
          srcNode.connect(offlineCtx.destination);
          srcNode.start(0, startSample / srcRate, sliceLength / srcRate);
          const rendered = await offlineCtx.startRendering();
          monoData = new Float32Array(rendered.getChannelData(0));
          perf.meta.resampler = "OfflineAudioContext";
        } catch (_) {
          monoData = null;
        }
      }

      // Zero-overhead single-pass linear resampler (with periodic UI yields on mobile)
      if (!monoData) {
        perf.meta.resampler = needsResample ? "single-pass-linear" : "direct-copy";
        if (!needsResample && channelCount === 1) {
          monoData = new Float32Array(sliceLength);
          monoData.set(decoded.getChannelData(0).subarray(startSample, endSample));
        } else {
          const ratio = srcRate / TARGET_SAMPLE_RATE;
          const outLen = Math.max(1, Math.floor(sliceLength / ratio));
          monoData = new Float32Array(outLen);
          const channels = Array.from({ length: channelCount }, (_, i) => decoded.getChannelData(i));
          const invCh = 1 / channelCount;
          const YIELD_STEP = isMobileEnv ? 240000 : outLen + 1;
          if (!needsResample) {
            for (let i = 0; i < outLen; i++) {
              const srcIdx = startSample + i;
              let sum = 0;
              for (let ch = 0; ch < channelCount; ch++) sum += channels[ch][srcIdx];
              monoData[i] = sum * invCh;
              if (i > 0 && i % YIELD_STEP === 0) {
                if (abort.cancelled) throw new Error("cancelled");
                await new Promise((r) => window.setTimeout(r, 4));
              }
            }
          } else {
            for (let i = 0; i < outLen; i++) {
              const idx = i * ratio;
              const idx0 = startSample + Math.floor(idx);
              const idx1 = Math.min(idx0 + 1, endSample - 1);
              const frac = idx - Math.floor(idx);
              let s0 = 0;
              let s1 = 0;
              for (let ch = 0; ch < channelCount; ch++) {
                s0 += channels[ch][idx0];
                s1 += channels[ch][idx1];
              }
              monoData[i] = (s0 * (1 - frac) + s1 * frac) * invCh;
              if (i > 0 && i % YIELD_STEP === 0) {
                if (abort.cancelled) throw new Error("cancelled");
                await new Promise((r) => window.setTimeout(r, 4));
              }
            }
          }
          channels.length = 0;
        }
      }

      const outLength = monoData.length;

      // آزادسازی فوری بافر استریو و AudioContext پیش از بارگذاری موتور WASM (کاهش ~100MB اوج مصرف RAM در موبایل)
      decoded = null;
      try { await decodeContext.close(); } catch { /* ignored */ }
      decodeContext = null;
      perf.endDecode();

      if (!useApiEngine) {
        stage = "loading";
        await this.ensureEngineReady(language, callbacks);
        if (abort.cancelled) { monoData = null; throw new Error("cancelled"); }
      }

      if (useApiEngine && activeProfile) {
        // حالت پرووایدر آنلاین / سرور مدل سنگین محلی (ارسال در بخش‌های ۸ دقیقه‌ای زیر ۱۶ مگابایت)
        const API_CHUNK_SECONDS = 480;
        const apiChunkSamples = API_CHUNK_SECONDS * TARGET_SAMPLE_RATE;
        const totalParts = Math.max(1, Math.ceil(outLength / apiChunkSamples));
        const totalSeconds = Math.max(1, Math.round(outLength / TARGET_SAMPLE_RATE));

        this.filePaused = false;
        stage = "transcribing";
        perf.startTranscribe();
        persistCheckpoint("in_progress");

        for (let partIdx = 0; partIdx < totalParts; partIdx++) {
          await this.waitIfFilePaused(abort);
          if (abort.cancelled) throw new Error("cancelled");

          const pStart = partIdx * apiChunkSamples;
          const pEnd = Math.min(outLength, pStart + apiChunkSamples);
          const partStartOffsetSec = effectiveRangeStartSec + Math.floor(pStart / TARGET_SAMPLE_RATE);

          callbacks?.onStatus?.(
            totalParts > 1
              ? (fa
                  ? `ارسال بخش ${partIdx + 1} از ${totalParts} به ${activeProfile.name}…`
                  : `Sending part ${partIdx + 1} of ${totalParts} to ${activeProfile.name}…`)
              : (fa ? `در حال تبدیل با ${activeProfile.name}…` : `Transcribing via ${activeProfile.name}…`)
          );

          const slice = monoData.subarray(pStart, pEnd);
          const wavBuffer = encodeWavFromChunks([slice], TARGET_SAMPLE_RATE);
          const t0 = performance.now();
          const apiRes = await ApiTranscriptionClient.transcribeWav(wavBuffer, activeProfile, {
            language,
            fileName: `${(file.name || "audio").replace(/\.[^.]+$/, "")}_part${partIdx + 1}.wav`,
          });
          perf.recordChunk(performance.now() - t0, 0);

          if (abort.cancelled) throw new Error("cancelled");

          // Collect exact word-level timings (or segment-weighted timings) for Telegram-style playback highlight
          const partDurSec = Math.max(0.2, (pEnd - pStart) / TARGET_SAMPLE_RATE);
          if (Array.isArray(apiRes.words) && apiRes.words.length > 0) {
            appendExactWordTimings(
              collectedWordTimings,
              apiRes.words,
              partStartOffsetSec,
              partStartOffsetSec,
              partStartOffsetSec + partDurSec,
              timingSentState
            );
          } else if (Array.isArray(apiRes.segments) && apiRes.segments.length > 0) {
            for (const seg of apiRes.segments) {
              const segText = stripFeedTrailingPeriods(seg.text);
              if (!segText) continue;
              if (Array.isArray(seg.words) && seg.words.length > 0) {
                appendExactWordTimings(
                  collectedWordTimings,
                  seg.words,
                  partStartOffsetSec,
                  partStartOffsetSec + (seg.start || 0),
                  partStartOffsetSec + (seg.end || 0),
                  timingSentState
                );
              } else {
                appendDistributedWordTimings(
                  collectedWordTimings,
                  segText,
                  partStartOffsetSec + (seg.start || 0),
                  partStartOffsetSec + (seg.end || ((seg.start || 0) + 1)),
                  timingSentState
                );
              }
            }
          } else if (apiRes.text) {
            appendDistributedWordTimings(
              collectedWordTimings,
              stripFeedTrailingPeriods(apiRes.text),
              partStartOffsetSec,
              partStartOffsetSec + partDurSec,
              timingSentState
            );
          }

          if (includeTimestamps && Array.isArray(apiRes.segments) && apiRes.segments.length > 0) {
            for (const seg of apiRes.segments) {
              const segText = stripFeedTrailingPeriods(seg.text);
              if (!segText) continue;
              const segPosSec = partStartOffsetSec + Math.floor(seg.start || 0);
              const decorated = decorateChunkWithTimestamp(segText, segPosSec);
              transcriptSoFar = transcriptSoFar
                ? (decorated.startsWith("\n") ? `${transcriptSoFar}${decorated}` : `${transcriptSoFar} ${decorated}`)
                : decorated;
              callbacks?.onCommitChunk?.(decorated);
            }
          } else {
            const cleanText = stripFeedTrailingPeriods(apiRes.text || "");
            if (cleanText) {
              const decorated = decorateChunkWithTimestamp(cleanText, partStartOffsetSec);
              transcriptSoFar = transcriptSoFar
                ? (decorated.startsWith("\n") ? `${transcriptSoFar}${decorated}` : `${transcriptSoFar} ${decorated}`)
                : decorated;
              callbacks?.onCommitChunk?.(decorated);
            }
          }

          const processedSeconds = Math.min(totalSeconds, Math.round(pEnd / TARGET_SAMPLE_RATE));
          lastPercent = Math.min(100, Math.round((pEnd / outLength) * 100));
          lastPositionSec = Math.min(effectiveRangeEndSec, effectiveRangeStartSec + processedSeconds);

          callbacks?.onFileProgress?.({
            percent: lastPercent,
            processedSeconds,
            totalSeconds,
            currentPositionSec: lastPositionSec,
            rangeStartSec: effectiveRangeStartSec,
            rangeEndSec: effectiveRangeEndSec,
            segmentIndex: partIdx + 1,
            totalSegments: totalParts,
          });
          callbacks?.onTranscriptUpdate?.(transcriptSoFar, "");
          persistCheckpoint("in_progress");
        }

        monoData = null;
        const transcript = transcriptSoFar.trim();
        transcriptSoFar = "";
        const baseName = file.name.replace(/\.[^.]+$/, "");
        const savedNotePath = callbacks?.skipAutoSave
          ? null
          : await this.saveTranscriptToVault(transcript, baseName, language, {
              addAudioToFrontmatter: wantsAudioFm,
              audioFrontmatterValue: pathInfo.frontmatterValue,
            });
        if (savedNotePath && this.plugin?.bindAudioToNote) {
          this.plugin.bindAudioToNote(savedNotePath, mediaSourceMeta);
        }
        if (collectedWordTimings.length && this.plugin?.saveWordTimingsForNote) {
          if (savedNotePath) await this.plugin.saveWordTimingsForNote(savedNotePath, collectedWordTimings);
          if (callbacks?.targetNotePath) {
            await this.plugin.saveWordTimingsForNote(callbacks.targetNotePath, collectedWordTimings, { merge: Boolean(range) });
          }
        }

        perf.finish(totalSeconds);
        clearFileCheckpoint();

        callbacks?.onTranscriptUpdate?.(transcript, "");
        callbacks?.onStatus?.(fa ? "تبدیل فایل تمام شد" : "File transcription complete");
        callbacks?.onComplete?.(transcript, savedNotePath, collectedWordTimings);
        return transcript;
      }

      const chunkSize = 8000;
      const SEGMENT_SECONDS = isMobileEnv ? 90 : 180; // در موبایل بخش‌های ۹۰ ثانیه‌ای برای جلوگیری از کرش رم WASM
      const segmentSamples = SEGMENT_SECONDS * TARGET_SAMPLE_RATE;
      const totalSegments = Math.max(1, Math.ceil(outLength / segmentSamples));
      const totalSeconds = Math.max(1, Math.round(outLength / TARGET_SAMPLE_RATE));

      this.filePaused = false;
      stage = "transcribing";
      perf.startTranscribe();
      persistCheckpoint("in_progress");

      let chunkIndex = 0;

      for (let segIdx = 0; segIdx < totalSegments; segIdx++) {
        await this.waitIfFilePaused(abort);
        if (abort.cancelled) throw new Error("cancelled");

        const segStart = segIdx * segmentSamples;
        const segEnd = Math.min(outLength, segStart + segmentSamples);

        // اطمینان از آماده بودن موتور پیش از شروع هر بخش (رفع باگ توقف در دقیقه ۳ در صورت ریست شدن Worker)
        if (this.engine.state !== "ready") {
          await this.ensureEngineReady(language, callbacks);
          if (abort.cancelled) throw new Error("cancelled");
        }

        callbacks?.onStatus?.(
          totalSegments > 1
            ? (fa
                ? `در حال تبدیل بخش ${segIdx + 1} از ${totalSegments}…`
                : `Transcribing part ${segIdx + 1} of ${totalSegments}…`)
            : (fa ? "در حال تبدیل فایل به متن…" : "Transcribing audio file…")
        );

        const segStartExactSec = exactRangeStartSec + segStart / TARGET_SAMPLE_RATE;
        let currentChunkStartSec = segStartExactSec;
        let currentChunkEndSec = segStartExactSec;
        let segLastEmittedSec = segStartExactSec;
        let partialWordTimes = [];

        currentSegCommitted = "";
        partialText = "";
        let segCommitCount = 0;
        let segPartialCount = 0;

        const appendCommitPiece = (decorated) => {
          if (!decorated) return;
          currentSegCommitted = currentSegCommitted
            ? (decorated.startsWith("\n") ? `${currentSegCommitted}${decorated}` : `${currentSegCommitted} ${decorated}`)
            : decorated;
          callbacks?.onCommitChunk?.(decorated);
        };

        const emitTimedWordsOrChunk = (cleanCommit, timedWords, fallbackStartSec, fallbackEndSec = null) => {
          if (!cleanCommit) return;
          const approxEnd = Number.isFinite(fallbackEndSec) && fallbackEndSec > fallbackStartSec
            ? Math.min(exactRangeEndSec, fallbackEndSec)
            : Math.min(exactRangeEndSec, Math.max(fallbackStartSec + 0.3, currentChunkEndSec));
          if (Array.isArray(timedWords) && timedWords.length > 0) {
            appendExactWordTimings(
              collectedWordTimings,
              timedWords,
              segStartExactSec,
              fallbackStartSec,
              approxEnd,
              timingSentState
            );
          } else {
            appendDistributedWordTimings(
              collectedWordTimings,
              cleanCommit,
              fallbackStartSec,
              approxEnd,
              timingSentState
            );
          }

          if (includeTimestamps && Array.isArray(timedWords) && timedWords.length > 0) {
            let groupWords = [];
            let groupStartSec = null;
            const flushGroup = () => {
              if (!groupWords.length) return;
              const chunkText = stripFeedTrailingPeriods(
                groupWords.join(" ").replace(/\s+([.,!?;:،؛؟])/g, "$1").trim()
              );
              if (chunkText) {
                const secToUse = groupStartSec !== null ? groupStartSec : fallbackStartSec;
                const clampedSec = Math.min(exactRangeEndSec, Math.max(segLastEmittedSec, secToUse));
                segLastEmittedSec = clampedSec;
                appendCommitPiece(decorateChunkWithTimestamp(chunkText, clampedSec));
              }
              groupWords = [];
              groupStartSec = null;
            };

            for (const w of timedWords) {
              const wAbsSec = typeof w.startSec === "number" && Number.isFinite(w.startSec)
                ? Math.min(exactRangeEndSec, Math.max(segStartExactSec, segStartExactSec + w.startSec))
                : null;
              if (
                groupWords.length > 0 &&
                wAbsSec !== null &&
                tsInterval > 0 &&
                lastStampedFileSec >= 0 &&
                (Math.floor(wAbsSec) - lastStampedFileSec >= tsInterval)
              ) {
                flushGroup();
              }
              if (groupStartSec === null && wAbsSec !== null) {
                groupStartSec = wAbsSec;
              }
              groupWords.push(w.text);
            }
            flushGroup();
            return;
          }

          const clampedSec = Math.min(exactRangeEndSec, Math.max(segLastEmittedSec, fallbackStartSec));
          segLastEmittedSec = clampedSec;
          appendCommitPiece(decorateChunkWithTimestamp(cleanCommit, clampedSec));
        };

        await this.engine.startStream(language);
        streamStarted = true;

        this.unsubscribeEngine = this.engine.onResult((event) => {
          if (event.type === "partial") {
            const nextP = String(event.text || "").trim();
            partialText = event.text;
            if (nextP) {
              const pWords = nextP.split(/\s+/).filter(Boolean);
              const evStartAbs = typeof event.startSec === "number" && Number.isFinite(event.startSec)
                ? Math.min(exactRangeEndSec, Math.max(segStartExactSec, segStartExactSec + event.startSec))
                : null;
              if (partialWordTimes.length === 0) {
                const anchor = evStartAbs !== null
                  ? evStartAbs
                  : Math.max(segLastEmittedSec, segStartExactSec, currentChunkStartSec - 0.65);
                const spanEnd = Math.max(anchor, currentChunkEndSec - 0.35);
                for (let k = 0; k < pWords.length; k++) {
                  const frac = pWords.length > 1 ? k / (pWords.length - 1) : 0;
                  partialWordTimes.push(anchor + (spanEnd - anchor) * frac);
                }
              } else if (pWords.length > partialWordTimes.length) {
                const prevLast = partialWordTimes[partialWordTimes.length - 1] ?? segStartExactSec;
                const newWordSec = Math.max(prevLast, currentChunkStartSec - 0.45);
                while (partialWordTimes.length < pWords.length) {
                  partialWordTimes.push(newWordSec);
                }
              } else if (pWords.length < partialWordTimes.length) {
                partialWordTimes.length = pWords.length;
              }
            } else {
              partialWordTimes.length = 0;
            }
            if (++segPartialCount % 25 === 0) {
              const combinedCommitted = [transcriptSoFar, currentSegCommitted].filter(Boolean).join(" ").trim();
              callbacks?.onTranscriptUpdate?.(combinedCommitted, partialText);
            }
          } else if (event.type === "commit") {
            const cleanCommit = stripFeedTrailingPeriods(event.text);
            const commitWordCount = cleanCommit ? cleanCommit.split(/\s+/).filter(Boolean).length : 0;
            let stampSec;
            if (typeof event.startSec === "number" && Number.isFinite(event.startSec)) {
              stampSec = segStartExactSec + event.startSec;
            } else if (partialWordTimes.length > 0) {
              stampSec = partialWordTimes[0];
            } else {
              const estDur = Math.min(12, Math.max(0.8, commitWordCount * 0.36 + 0.7));
              stampSec = Math.max(segLastEmittedSec, segStartExactSec, currentChunkEndSec - estDur);
            }

            if (commitWordCount > 0 && partialWordTimes.length > 0) {
              partialWordTimes = partialWordTimes.slice(Math.min(commitWordCount, partialWordTimes.length));
            } else {
              partialWordTimes.length = 0;
            }

            const evEndAbs = typeof event.endSec === "number" && Number.isFinite(event.endSec)
              ? Math.min(exactRangeEndSec, segStartExactSec + event.endSec)
              : Math.min(exactRangeEndSec, currentChunkEndSec);
            emitTimedWordsOrChunk(cleanCommit, event.words, stampSec, evEndAbs);
            partialText = "";
            if (++segCommitCount % 2 === 0) {
              const combinedCommitted = [transcriptSoFar, currentSegCommitted].filter(Boolean).join(" ").trim();
              callbacks?.onTranscriptUpdate?.(combinedCommitted, "");
            }
          } else if (event.type === "replace") {
            const cleanRep = stripFeedTrailingPeriods(event.text || "");
            partialWordTimes.length = 0;
            if (!includeTimestamps) {
              currentSegCommitted = cleanRep;
              if (cleanRep && !collectedWordTimings.length) {
                const repSec = typeof event.startSec === "number" && Number.isFinite(event.startSec)
                  ? segStartExactSec + event.startSec
                  : segStartExactSec;
                appendDistributedWordTimings(
                  collectedWordTimings,
                  cleanRep,
                  repSec,
                  Math.min(exactRangeEndSec, currentChunkEndSec),
                  timingSentState
                );
              }
            } else if (cleanRep && !currentSegCommitted) {
              const repSec = typeof event.startSec === "number" && Number.isFinite(event.startSec)
                ? segStartExactSec + event.startSec
                : segStartExactSec;
              emitTimedWordsOrChunk(cleanRep, event.words, repSec);
            }
            partialText = "";
            const combinedCommitted = [transcriptSoFar, currentSegCommitted].filter(Boolean).join(" ").trim();
            callbacks?.onTranscriptUpdate?.(combinedCommitted, "");
          } else if (event.type === "error") {
            callbacks?.onError?.(event.errorMessage || "TinyASR error.");
          }
        });

        for (let offset = segStart; offset < segEnd; offset += chunkSize) {
          await this.waitIfFilePaused(abort);
          if (abort.cancelled) {
            throw new Error("cancelled");
          }
          if (this.engine.state !== "listening") {
            // اگر موتور وسط کار ریست شده بود، دوباره آماده و متصل شو تا تبدیل قطع نشود
            await this.ensureEngineReady(language, callbacks);
            if (abort.cancelled) throw new Error("cancelled");
            await this.engine.startStream(language);
            streamStarted = true;
          }

          const count = Math.min(chunkSize, segEnd - offset);
          currentChunkStartSec = exactRangeStartSec + offset / TARGET_SAMPLE_RATE;
          currentChunkEndSec = exactRangeStartSec + (offset + count) / TARGET_SAMPLE_RATE;
          const chunk = monoData.slice(offset, offset + count);
          const t0 = performance.now();
          await this.engine.pushAudioChunkAndWait(chunk, isMobileEnv ? 90000 : 60000);
          const chunkMs = performance.now() - t0;

          let yieldMs = 0;
          const isBalancedMode = (this.settings?.processingMode || "performance") === "balanced";
          if (isBalancedMode) {
            // مکث واقعی و تطبیقی (۴۵ تا ۱۵۰ میلی‌ثانیه) تا تفاوت مصرف CPU در مک و موبایل محسوس باشد
            yieldMs = Math.max(45, Math.min(150, Math.round(chunkMs * 1.5)));
            await new Promise((r) => window.setTimeout(r, yieldMs));
          } else if (isMobileEnv) {
            // مکث کوتاه اجباری در موبایل برای جلوگیری از قفل شدن رابط کاربری و کرش WebView
            yieldMs = 15;
            await new Promise((r) => window.setTimeout(r, yieldMs));
          }
          perf.recordChunk(chunkMs, yieldMs);

          const processedSamples = Math.min(outLength, offset + count);
          const processedSeconds = Math.min(totalSeconds, Math.round(processedSamples / TARGET_SAMPLE_RATE));
          lastPercent = Math.min(100, Math.round((processedSamples / outLength) * 100));
          lastPositionSec = Math.min(effectiveRangeEndSec, effectiveRangeStartSec + processedSeconds);

          callbacks?.onFileProgress?.({
            percent: lastPercent,
            processedSeconds,
            totalSeconds,
            currentPositionSec: lastPositionSec,
            rangeStartSec: effectiveRangeStartSec,
            rangeEndSec: effectiveRangeEndSec,
            segmentIndex: segIdx + 1,
            totalSegments,
          });
          const combinedCommitted = [transcriptSoFar, currentSegCommitted].filter(Boolean).join(" ").trim();
          callbacks?.onTranscriptUpdate?.(combinedCommitted, partialText);

          // ذخیره منظم وضعیت هر ۱۵ ثانیه صوت (۳۰ چانک) برای کاهش سربار I/O روی موبایل
          if (++chunkIndex % 30 === 0) {
            persistCheckpoint("in_progress");
          }
        }

        if (abort.cancelled) throw new Error("cancelled");

        if (segIdx + 1 === totalSegments) {
          stage = "finalizing";
          persistCheckpoint("in_progress");
          callbacks?.onStatus?.(ui.finalizing);
        }

        // بستن سشن این بخش برای آزادسازی کامل حافظه WASM (بدون کرش کل فایل در صورت Timeout)
        if (this.engine.state === "listening") {
          try { await this.engine.stopStream(15000); } catch { /* ignored */ }
        }
        streamStarted = false;
        if (this.unsubscribeEngine) {
          this.unsubscribeEngine();
          this.unsubscribeEngine = null;
        }

        // اگر در پایان بخش، متن partial باقی‌مانده داشت که commit نشد، آن را هم زنده ارسال کن
        const cleanLeftoverPartial = stripFeedTrailingPeriods(partialText);
        let decoratedLeftover = "";
        if (cleanLeftoverPartial) {
          const leftoverWords = cleanLeftoverPartial.split(/\s+/).filter(Boolean).length;
          const leftoverSec = partialWordTimes.length > 0
            ? partialWordTimes[0]
            : Math.max(segLastEmittedSec, segStartExactSec, currentChunkEndSec - Math.min(10, leftoverWords * 0.36 + 0.5));
          appendDistributedWordTimings(
            collectedWordTimings,
            cleanLeftoverPartial,
            leftoverSec,
            Math.min(exactRangeEndSec, currentChunkEndSec),
            timingSentState
          );
          decoratedLeftover = decorateChunkWithTimestamp(cleanLeftoverPartial, leftoverSec);
          callbacks?.onCommitChunk?.(decoratedLeftover);
        }

        const segFinal = [currentSegCommitted, decoratedLeftover]
          .filter(Boolean)
          .reduce((acc, part) => (!acc ? part : (part.startsWith("\n") ? `${acc}${part}` : `${acc} ${part}`)), "")
          .trim();
        if (segFinal) {
          transcriptSoFar = transcriptSoFar
            ? (segFinal.startsWith("\n") ? `${transcriptSoFar}${segFinal}` : `${transcriptSoFar} ${segFinal}`)
            : segFinal;
        }
        currentSegCommitted = "";
        partialText = "";
        persistCheckpoint("in_progress");
        if (collectedWordTimings.length && callbacks?.targetNotePath && this.plugin?.saveWordTimingsForNote) {
          this.plugin.saveWordTimingsForNote(callbacks.targetNotePath, collectedWordTimings, { merge: Boolean(range) }).catch(() => {});
        }

        // مکث کوتاه برای تنفس UI و آزادسازی حافظه بین بخش‌ها
        if (segIdx + 1 < totalSegments) {
          await new Promise((r) => window.setTimeout(r, 40));
        }
      }

      monoData = null;
      const transcript = stripFeedTrailingPeriods(transcriptSoFar);
      transcriptSoFar = "";
      currentSegCommitted = "";
      partialText = "";

      const baseName = file.name.replace(/\.[^.]+$/, "");
      const savedNotePath = callbacks?.skipAutoSave
        ? null
        : await this.saveTranscriptToVault(transcript, baseName, language, {
            addAudioToFrontmatter: wantsAudioFm,
            audioFrontmatterValue: pathInfo.frontmatterValue,
          });
      if (savedNotePath && this.plugin?.bindAudioToNote) {
        this.plugin.bindAudioToNote(savedNotePath, mediaSourceMeta);
      }
      if (collectedWordTimings.length && this.plugin?.saveWordTimingsForNote) {
        if (savedNotePath) await this.plugin.saveWordTimingsForNote(savedNotePath, collectedWordTimings);
        if (callbacks?.targetNotePath) {
          await this.plugin.saveWordTimingsForNote(callbacks.targetNotePath, collectedWordTimings, { merge: Boolean(range) });
        }
      }

      perf.finish(totalSeconds);
      clearFileCheckpoint();

      callbacks?.onTranscriptUpdate?.(transcript, "");
      callbacks?.onStatus?.(fa ? "تبدیل فایل تمام شد" : "File transcription complete");
      callbacks?.onComplete?.(transcript, savedNotePath, collectedWordTimings);

      if (this.autoUnloadOnIdleMobile && this.isMobileDevice()) {
        await this.engine.dispose();
      } else {
        this.scheduleIdleDispose();
      }
      return transcript;
    } catch (error) {
      if (streamStarted && this.engine.state === "listening") {
        try { await this.engine.stopStream(1500); } catch { /* ignored */ }
      }
      if (this.unsubscribeEngine) { this.unsubscribeEngine(); this.unsubscribeEngine = null; }

      const message = error instanceof Error ? error.message : String(error);
      const isCancelled = message === "cancelled";
      const partialTranscript = stripFeedTrailingPeriods(
        [transcriptSoFar, currentSegCommitted, partialText].filter(Boolean).join(" ").trim()
      );

      let savedPartialPath = null;
      if (partialTranscript && !callbacks?.skipAutoSave) {
        const baseName = (file.name || "audio").replace(/\.[^.]+$/, "");
        const stamp = formatSecondsClock(lastPositionSec).replace(/:/g, "-");
        savedPartialPath = await this.saveTranscriptToVault(
          partialTranscript,
          `${baseName}_until_${stamp}`,
          language,
          {
            addAudioToFrontmatter: wantsAudioFm,
            audioFrontmatterValue: pathInfo.frontmatterValue,
          }
        );
      }
      if (collectedWordTimings.length && this.plugin?.saveWordTimingsForNote) {
        if (savedPartialPath) {
          await this.plugin.saveWordTimingsForNote(savedPartialPath, collectedWordTimings).catch(() => {});
        }
        if (callbacks?.targetNotePath) {
          await this.plugin.saveWordTimingsForNote(callbacks.targetNotePath, collectedWordTimings, { merge: Boolean(range) }).catch(() => {});
        }
      }

      const crashInfo = {
        status: isCancelled ? "stopped" : "crashed",
        isCancelled,
        stage,
        fileName: file.name || "audio",
        fileSize: file.size || 0,
        fileDuration: fileDurationSec,
        rangeStart: effectiveRangeStartSec,
        rangeEnd: effectiveRangeEndSec,
        lastPositionSec,
        percent: lastPercent,
        transcript: partialTranscript,
        savedNotePath: savedPartialPath,
        errorMessage: isCancelled ? "" : message,
      };

      persistCheckpoint(crashInfo.status, {
        savedNotePath: savedPartialPath,
        errorMessage: crashInfo.errorMessage,
      });

      if (partialTranscript) {
        callbacks?.onTranscriptUpdate?.(partialTranscript, "");
      }

      const posLabel = formatSecondsClock(lastPositionSec);
      const endLabel = effectiveRangeEndSec > 0 ? formatSecondsClock(effectiveRangeEndSec) : "";
      let userMessage;
      if (isCancelled) {
        userMessage = fa
          ? `تبدیل فایل در زمان ${posLabel}${endLabel ? ` از ${endLabel}` : ""} (${lastPercent}٪) متوقف شد.`
          : `Transcription stopped at ${posLabel}${endLabel ? ` / ${endLabel}` : ""} (${lastPercent}%).`;
      } else if (stage === "decoding" || stage === "loading") {
        userMessage = fa
          ? `خطا در مرحله آماده‌سازی/دیکود فایل (${message}).`
          : `Failed while preparing/decoding file (${message}).`;
      } else {
        userMessage = fa
          ? `تبدیل در زمان ${posLabel}${endLabel ? ` از ${endLabel}` : ""} (${lastPercent}٪) دچار خطا/کرش شد: ${message}`
          : `Transcription crashed at ${posLabel}${endLabel ? ` / ${endLabel}` : ""} (${lastPercent}%): ${message}`;
      }

      callbacks?.onError?.(userMessage, crashInfo);
      throw error;
    } finally {
      if (wakeLockSentinel) {
        try { await wakeLockSentinel.release(); } catch { /* ignored */ }
        wakeLockSentinel = null;
      }
      this.coordinator?.markIdle();
      this.resumeFileTranscription();
      this.transcribeAbort = null;
      this.clearInMemoryBuffers();
      if (decodeContext) {
        try { await decodeContext.close(); } catch { /* ignored */ }
        decodeContext = null;
      }
    }
  }

  async cancel() {
    this._stopping = false;
    this.apiLiveActive = false;
    this.apiLivePcmChunks = [];
    this.apiLiveSamples = 0;
    this.pendingAudioFilePath = "";
    this.clearTimer();
    this.clearInMemoryBuffers();
    await this.audio.stop();
    this.engine.detachDirectAudioPort();

    if (this.engine.state === "listening") await this.engine.forceReset();
    if (this.targetEditor) this.editorIntegration.cancelSession(this.targetEditor);
    if (this.targetDomEl) this.domIntegration.cancelSession(this.targetDomEl);
    if (this.unsubscribeEngine) { this.unsubscribeEngine(); this.unsubscribeEngine = null; }

    this.coordinator?.markIdle();
    if (this.callbacks) {
      this.callbacks.onStatus?.(getUiText(this.uiLanguage || "fa").cancelled);
      this.callbacks.onStateChange?.(false);
    }
    if (this.autoUnloadOnIdleMobile && this.isMobileDevice()) {
      await this.engine.dispose();
    } else {
      this.scheduleIdleDispose();
    }
  }

  clearTimer() {
    if (this.timerId !== null) {
      window.clearInterval(this.timerId);
      this.timerId = null;
    }
  }
}
