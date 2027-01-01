import { Modal, normalizePath, setIcon } from "obsidian";
import { AudioCapture } from "../audio/audio-capture.js";
import { MediaElementCapture } from "../audio/media-element-capture.js";
const PROXY_LOOKAHEAD_WORKLET_CODE = `
class AvakProxyPcmProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    this.ratio = Math.max(0.25, Number(opts.sampleRatio) || 1);
    this.chunkSize = Math.max(256, Number(opts.chunkSize) || 1024);
    this.captureEnabled = false;
    this.phase = 0;
    this.prev = 0;
    this.buf = new Float32Array(this.chunkSize);
    this.bufLen = 0;
    this.port.onmessage = (ev) => {
      const d = ev && ev.data;
      if (!d) return;
      if (d.type === "setCaptureEnabled") {
        this.captureEnabled = Boolean(d.enabled);
        if (!this.captureEnabled) {
          this.bufLen = 0;
        }
      } else if (d.type === "setRatio") {
        const nextR = Number(d.ratio);
        if (Number.isFinite(nextR) && nextR >= 0.25) {
          this.ratio = nextR;
        }
      } else if (d.type === "flush") {
        if (this.bufLen > 0) {
          const out = this.buf.slice(0, this.bufLen);
          this.bufLen = 0;
          this.port.postMessage({ type: "pcm", pcm: out }, [out.buffer]);
        }
      }
    };
  }

  pushSample(v) {
    this.buf[this.bufLen++] = v;
    if (this.bufLen >= this.chunkSize) {
      const out = this.buf;
      this.buf = new Float32Array(this.chunkSize);
      this.bufLen = 0;
      this.port.postMessage({ type: "pcm", pcm: out }, [out.buffer]);
    }
  }

  process(inputs) {
    const input = inputs && inputs[0];
    if (!this.captureEnabled || !input || !input.length || !input[0] || !input[0].length) {
      return true;
    }
    const chCount = input.length;
    const ch0 = input[0];
    const len = ch0.length;
    const ratio = this.ratio;

    let mono = ch0;
    if (chCount > 1) {
      mono = new Float32Array(len);
      const inv = 1 / chCount;
      for (let i = 0; i < len; i++) {
        let sum = 0;
        for (let ch = 0; ch < chCount; ch++) {
          sum += input[ch][i] || 0;
        }
        mono[i] = sum * inv;
      }
    }

    if (Math.abs(ratio - 1) < 0.0005) {
      for (let i = 0; i < len; i++) {
        this.pushSample(mono[i]);
      }
      this.prev = mono[len - 1] || 0;
      this.phase = 0;
      return true;
    }

    let pos = this.phase;
    while (pos < len) {
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const a = idx < 0 ? this.prev : mono[idx];
      const b = mono[Math.min(idx + 1, len - 1)];
      this.pushSample(a + (b - a) * frac);
      pos += ratio;
    }
    this.phase = pos - len;
    this.prev = mono[len - 1] || 0;
    return true;
  }
}
registerProcessor("vt-proxy-pcm-processor", AvakProxyPcmProcessor);
`;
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
  getMediaFileAcceptAttr,
  guessMediaMimeType,
  makeVisuallyHiddenFileInput,
  readFileAsArrayBuffer,
  resolveAudioPathInfo,
  writeAudioPathToNoteFrontmatter,
} from "../utils/media.js";
import { avakNotice } from "../utils/notice.js";
import { PerformanceTracker, clearFileCheckpoint, saveFileCheckpoint, setPerfApp } from "../utils/perf.js";
import { isMobilePlatform } from "../utils/platform.js";
import { resolveActiveMarkdownEditor } from "../utils/scroll.js";
import { applyRevisionWindow, removeLastWordFromString, stripFeedTrailingPeriods } from "../utils/text.js";
import { formatSecondsClock } from "../utils/time.js";

/** @param {string[]} langs
 * @param {string} language
 * @returns {boolean} */
function modelSupportsLanguage(langs, language) {
  let code = String(language || "").trim();
  if (code === "en-fa") code = "fa";
  const parts = code.split(/[\s,;|+]+/).filter(Boolean);
  if (parts.length > 1) code = parts[0];
  if (!code) return false;
  const norm = (s) => String(s || "").trim().replace(/_/g, "-").toLowerCase();
  const want = norm(code);
  if (langs.some((c) => norm(c) === want)) return true;
  const base = want.split("-")[0];
  return langs.some((c) => norm(c).split("-")[0] === base);
}

export class RecognitionManager {
  /** @param {AvakTinyAsrEngineLike} engine
   * @param {AvakModelManagerLike} modelManager
   * @param {ObsidianApp | null} [app] */
  constructor(engine, modelManager, app = null) {
    this.app = app;
    if (app) setPerfApp(app);
    this.engine = engine;
    this.modelManager = modelManager;
    this.audio = new AudioCapture();
    this.mediaCapture = new MediaElementCapture();
    /** @type {AvakMediaSubState | null} */
    this.mediaSubState = null;
    /** @type {Promise<void> | null} */
    this._mediaStopPromise = null;
    this._mediaSubSeq = 0;
    this._mediaCueSeq = 0;
    /** @type {{ key: string; pcm: Float32Array; durationSec: number } | null} */
    this._mediaPcmCache = null;
    /** @type {{ key: string; blobUrl: string } | null} */
    this._mediaBlobCache = null;
    /** @type {Map<string, File>} */
    this._pickedMediaFiles = new Map();
    this.editorIntegration = new EditorIntegration();
    this.domIntegration = new DOMInputIntegration();
    /** @type {number | null} */
    this.timerId = null;
    this.startedAt = 0;
    this.isPaused = false;
    this.pausedAt = 0;
    this.pausedTotalMs = 0;
    this.filePaused = false;
    /** @type {Array<() => void>} */
    this._filePauseResolvers = [];
    /** @type {(() => void) | null} */
    this.unsubscribeEngine = null;
    /** @type {ObsidianEditor | null} */
    this.targetEditor = null;
    /** @type {HTMLElement | null} */
    this.targetDomEl = null;
    /** @type {AvakRecognitionCallbacks | AvakTranscribeCallbacks | null} */
    this.callbacks = null;
    this.liveInsertInEditor = false;
    this.uiLanguage = "fa";
    this.activeLanguage = "fa";
    /** @type {AvakSettings | null} */
    this.settings = null;
    this.autoUnloadOnIdleMobile = false;
    this.idleDisposeMinutes = 2;
    /** @type {string[]} */
    this.committedChunks = [];
    this.committedTextCache = "";
    this.currentPartial = "";
    /** @type {number | null} */
    this.pendingPartialRaf = null;
    /** @type {(() => void) | null} */
    this.pendingPartialFn = null;
    /** @type {number | null} */
    this.idleDisposeTimer = null;
    /** @type {{ cancelled: boolean } | null} */
    this.transcribeAbort = null;
    /** @type {Float32Array[]} */
    this.recordedPcmChunks = [];
    this.recordedSampleCount = 0;
    this.recordAudioEnabled = false;
    this.autoSaveTranscripts = true;
    this.transcriptSaveFolder = "Avak";
    this._stopping = false;
    this.pendingAudioFilePath = "";
    this.liveLastTimestampSec = -9999;
    /** @type {number | null} */
    this.liveUtteranceStartSec = null;
    /** @type {number[]} */
    this.livePartialWordTimes = [];
    /** @type {AvakWordTuple[]} */
    this.liveTimedWords = [];
    this.liveSentState = { id: 0 };
    this.liveSessionElapsedOffsetSec = 0;
    this.liveUtteranceDisplayed = "";
    this.liveLockedWordCount = 0;
    this.streamCommittedStartIndex = 0;
    this.apiLiveActive = false;
    /** @type {Float32Array[]} */
    this.apiLivePcmChunks = [];
    this.apiLiveSamples = 0;
    this.apiLiveSpeechDetected = false;
    this.apiLiveLastVoiceMs = 0;
    this.apiLiveFlushQueue = Promise.resolve();
    /** @type {AvakPluginLike | null} */
    this.plugin = null;
    /** @type {AvakCoordinatorLike | null} */
    this.coordinator = null;
  }


  /** @param {AvakMediaSubState | null | undefined} state
   * @param {number} relSec
   * @returns {number} */
  mapStreamRelSecToMediaSec(state, relSec) {
    const originSec = Number(state?.streamOriginSec) || 0;
    const safeRel = Math.max(0, Number(relSec) || 0);
    const map = state?.timeMap;
    if (!Array.isArray(map) || map.length === 0) {
      return originSec + safeRel;
    }
    if (safeRel <= map[0].sampleSec) {
      return Math.max(0, map[0].mediaSec - (map[0].sampleSec - safeRel));
    }
    const last = map[map.length - 1];
    if (safeRel >= last.sampleSec) {
      return last.mediaSec + (safeRel - last.sampleSec);
    }
    // Binary search for surrounding anchor pair
    let lo = 0;
    let hi = map.length - 1;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (map[mid].sampleSec <= safeRel) lo = mid;
      else hi = mid;
    }
    const a = map[lo];
    const b = map[hi];
    const span = b.sampleSec - a.sampleSec;
    if (span <= 0.0001) return a.mediaSec;
    const frac = (safeRel - a.sampleSec) / span;
    return a.mediaSec + (b.mediaSec - a.mediaSec) * frac;
  }

  /** @param {AvakEngineEvent} event
   * @param {AvakMediaSubState} state
   * @returns {AvakSubtitleCue[]} */
  buildSubtitleCuesFromCommitEvent(event, state) {
    const rawText = String(event?.text || "").replace(/\s+/g, " ").trim();
    if (!rawText) return [];

    const originSec = Number(state?.streamOriginSec) || 0;
    const pushedSec = Math.max(0, (Number(state?.streamPushedSamples) || 0) / TARGET_SAMPLE_RATE);
    const streamNowAbs = this.mapStreamRelSecToMediaSec(state, pushedSec);
    const rawWordsInput = Array.isArray(event?.words) ? event.words : null;

    /** @type {Array<{ text: string; startSec: number | null; endSec: number | null }>} */
    let absWords = [];
    if (rawWordsInput && rawWordsInput.length > 0) {
      for (const w of rawWordsInput) {
        const txt = String(w?.text || w?.word || "").trim();
        if (!txt) continue;
        const sRel = typeof w?.startSec === "number" && Number.isFinite(w.startSec) ? Math.max(0, w.startSec) : null;
        const eRel = typeof w?.endSec === "number" && Number.isFinite(w.endSec) ? Math.max(0, w.endSec) : null;
        absWords.push({
          text: txt,
          startSec: sRel !== null ? this.mapStreamRelSecToMediaSec(state, sRel) : null,
          endSec: eRel !== null ? this.mapStreamRelSecToMediaSec(state, eRel) : null,
        });
      }
    }

    if (!absWords.length) {
      const tokens = rawText.split(/\s+/).filter(Boolean);
      if (!tokens.length) return [];
      absWords = tokens.map((txt) => ({ text: txt, startSec: null, endSec: null }));
    }

    const evStartAbs = typeof event?.startSec === "number" && Number.isFinite(event.startSec)
      ? this.mapStreamRelSecToMediaSec(state, Math.max(0, event.startSec))
      : null;
    const evEndAbs = typeof event?.endSec === "number" && Number.isFinite(event.endSec)
      ? this.mapStreamRelSecToMediaSec(state, Math.max(0, event.endSec))
      : null;

    const estDur = Math.max(0.45, Math.min(18, absWords.length * 0.34));
    const lastEndHint = Number.isFinite(state?.lastCueEndSec) ? state.lastCueEndSec : originSec;
    const hasAnyWordStart = absWords.some((w) => w.startSec !== null);

    let spanStart = hasAnyWordStart
      ? (absWords.find((w) => w.startSec !== null)?.startSec ?? lastEndHint)
      : (evStartAbs !== null ? evStartAbs : Math.max(originSec, lastEndHint));
    let spanEnd = evEndAbs !== null && evEndAbs > spanStart
      ? evEndAbs
      : Math.max(spanStart + estDur, streamNowAbs > spanStart + 0.3 ? Math.min(streamNowAbs, spanStart + estDur * 1.8) : spanStart + estDur);

    if (!hasAnyWordStart) {
      const weights = absWords.map((w) => Math.max(2, w.text.replace(/[.,!?;:،؛؟]/g, "").length || 1));
      const totalWeight = weights.reduce((a, b) => a + b, 0) || absWords.length;
      const span = Math.max(0.25 * absWords.length, spanEnd - spanStart);
      let cursor = spanStart;
      for (let i = 0; i < absWords.length; i++) {
        const dur = (weights[i] / totalWeight) * span;
        absWords[i].startSec = cursor;
        absWords[i].endSec = cursor + Math.max(0.08, dur);
        cursor += dur;
      }
    } else {
      // Fill any gaps in word-level timestamps smoothly via interpolation
      /** @type {number[]} */
      const known = [];
      for (let i = 0; i < absWords.length; i++) {
        if (absWords[i].startSec !== null) known.push(i);
      }
      const firstKnown = known[0];
      if (firstKnown > 0) {
        const anchorEnd = absWords[firstKnown].startSec;
        const anchorStart = Math.max(originSec, Math.min(spanStart, anchorEnd - firstKnown * 0.25));
        const step = (anchorEnd - anchorStart) / Math.max(1, firstKnown);
        for (let i = 0; i < firstKnown; i++) {
          absWords[i].startSec = anchorStart + i * step;
          absWords[i].endSec = anchorStart + (i + 1) * step;
        }
      }
      for (let k = 0; k < known.length - 1; k++) {
        const a = known[k];
        const b = known[k + 1];
        if (b - a > 1) {
          const t0 = absWords[a].endSec !== null && absWords[a].endSec > absWords[a].startSec
            ? absWords[a].endSec
            : absWords[a].startSec + 0.12;
          const t1 = Math.max(t0 + 0.08 * (b - a - 1), absWords[b].startSec);
          const step = (t1 - t0) / (b - a - 1);
          for (let i = a + 1; i < b; i++) {
            absWords[i].startSec = t0 + (i - a - 1) * step;
            absWords[i].endSec = t0 + (i - a) * step;
          }
        }
      }
      const lastKnown = known[known.length - 1];
      if (absWords[lastKnown].endSec === null || absWords[lastKnown].endSec <= absWords[lastKnown].startSec) {
        absWords[lastKnown].endSec = absWords[lastKnown].startSec + 0.28;
      }
      if (lastKnown < absWords.length - 1) {
        const tailStart = absWords[lastKnown].endSec;
        const rem = absWords.length - 1 - lastKnown;
        const tailEnd = Math.max(tailStart + rem * 0.22, spanEnd > tailStart ? spanEnd : tailStart + rem * 0.3);
        const step = (tailEnd - tailStart) / rem;
        for (let i = lastKnown + 1; i < absWords.length; i++) {
          absWords[i].startSec = tailStart + (i - lastKnown - 1) * step;
          absWords[i].endSec = tailStart + (i - lastKnown) * step;
        }
      }
    }

    // Repair monotonicity and guarantee positive duration per word
    for (let i = 0; i < absWords.length; i++) {
      const w = absWords[i];
      if (i > 0 && w.startSec < absWords[i - 1].startSec + 0.02) {
        w.startSec = absWords[i - 1].startSec + 0.02;
      }
      if (w.endSec === null || w.endSec <= w.startSec + 0.04) {
        const nextStart = i + 1 < absWords.length ? absWords[i + 1].startSec : null;
        if (nextStart !== null && nextStart > w.startSec + 0.06) {
          w.endSec = nextStart;
        } else {
          w.endSec = w.startSec + 0.24;
        }
      }
      if (i > 0 && absWords[i - 1].endSec > w.startSec) {
        absWords[i - 1].endSec = Math.max(absWords[i - 1].startSec + 0.04, w.startSec);
      }
    }

    // Split long utterances into readable, complete subtitle phrases (max ~12 words)
    /** @type {AvakSubtitleCue[]} */
    const cues = [];
    /** @type {Array<{ text: string; startSec: number; endSec: number }>} */
    let bucket = [];
    const flushBucket = () => {
      if (!bucket.length) return;
      const cueText = bucket.map((w) => w.text).join(" ").replace(/\s+([.,!?;:،؛؟])/g, "$1").trim();
      if (cueText) {
        const cStart = bucket[0].startSec;
        const cEnd = Math.max(cStart + 0.45, bucket[bucket.length - 1].endSec);
        cues.push({
          id: ++this._mediaCueSeq,
          startSec: cStart,
          endSec: cEnd,
          text: cueText,
          words: bucket.map((w) => ({ text: w.text, startSec: w.startSec, endSec: w.endSec })),
          finalized: true,
        });
      }
      bucket = [];
    };

    for (let i = 0; i < absWords.length; i++) {
      const w = absWords[i];
      if (bucket.length > 0) {
        const prev = bucket[bucket.length - 1];
        const gap = w.startSec - prev.endSec;
        const prevEndedSentence = /[.!?؟؛]$/.test(prev.text);
        const prevEndedClause = /[,،:]$/.test(prev.text);
        const remaining = absWords.length - i;
        if (
          (prevEndedSentence && bucket.length >= 3) ||
          (gap > 0.72 && bucket.length >= 3) ||
          (prevEndedClause && bucket.length >= 7 && remaining >= 2) ||
          (bucket.length >= 11 && remaining >= 2) ||
          bucket.length >= 13
        ) {
          flushBucket();
        }
      }
      bucket.push(w);
    }
    flushBucket();

    if (cues.length > 0) {
      state.lastCueEndSec = cues[cues.length - 1].endSec;
    }
    return cues;
  }

  /** @param {AvakMediaSubState | null} state
   * @param {boolean} [force] */
  emitMediaBufferState(state, force = false) {
    if (!state || state.disposed || this.mediaSubState !== state) return;
    const nowMs = performance.now();
    if (!force && nowMs - (state.lastBufferEmitAt || 0) < 220) return;
    state.lastBufferEmitAt = nowMs;

    const curSec = Math.max(0, Number(state.mediaEl?.currentTime) || 0);
    const pushedSec = (state.streamPushedSamples || 0) / TARGET_SAMPLE_RATE;
    const processedUntilSec = this.mapStreamRelSecToMediaSec(state, pushedSec);
    const aheadSec = Math.max(0, processedUntilSec - curSec);
    const targetAheadSec = state.lookaheadSec || 20;
    const buffering = !state.streamEnded && aheadSec < Math.min(2.5, targetAheadSec * 0.25);

    state.callbacks?.onBufferState?.({
      mode: state.mode,
      aheadSec,
      targetAheadSec,
      streamOriginSec: state.streamOriginSec,
      bufferedMinSec: state.bufferedMinSec,
      processedUntilSec,
      cueCount: state.emittedCueCount || 0,
      buffering,
      streamEnded: Boolean(state.streamEnded),
    });
  }

  /** @param {number} targetSec
   * @returns {boolean} */
  isMediaSubtitlePositionBuffered(targetSec) {
    const state = this.mediaSubState;
    if (!state || state.disposed) return false;
    const sec = Math.max(0, Number(targetSec) || 0);
    const minSec = Math.max(0, (Number(state.bufferedMinSec) || 0) - 0.5);
    const pushedSec = (state.streamPushedSamples || 0) / TARGET_SAMPLE_RATE;
    const processedUntilSec = this.mapStreamRelSecToMediaSec(state, pushedSec);
    // Allow instant back-seeks and small forward seeks already covered by the look-ahead buffer
    return sec >= minSec && sec <= processedUntilSec + 0.35;
  }

  clearMediaBlobCache() {
    if (this._mediaBlobCache?.blobUrl) {
      try { URL.revokeObjectURL(this._mediaBlobCache.blobUrl); } catch { /* ignored */ }
    }
    this._mediaBlobCache = null;
  }

  /** @param {ObsidianTFile | null | undefined} tfile
   * @returns {File | null} */
  findPickedMediaFile(tfile) {
    if (!tfile) return null;
    const sizeBytes = Number(tfile.stat?.size) || 0;
    const key = `${tfile.path}::${tfile.stat?.mtime || 0}::${sizeBytes}`;
    const direct = this._pickedMediaFiles.get(key);
    if (direct) return direct;

    // Also reuse if this exact media file is already in plugin's in-memory file history
    const histMap = this.plugin?.historyFileMap;
    if (histMap && typeof histMap.values === "function") {
      const targetName = String(tfile.name || "").toLowerCase();
      for (const f of histMap.values()) {
        if (!f) continue;
        if (f._avakVaultPath === tfile.path) return f;
        if (targetName && String(f.name || "").toLowerCase() === targetName && (!sizeBytes || f.size === sizeBytes)) {
          return f;
        }
      }
    }
    return null;
  }

  /** @param {ObsidianTFile | null | undefined} tfile
   * @param {File | null | undefined} file */
  rememberPickedMediaFile(tfile, file) {
    if (!tfile || !file) return;
    const sizeBytes = Number(tfile.stat?.size) || 0;
    const key = `${tfile.path}::${tfile.stat?.mtime || 0}::${sizeBytes}`;
    this._pickedMediaFiles.set(key, file);
    if (this._pickedMediaFiles.size > 6) {
      const oldest = this._pickedMediaFiles.keys().next().value;
      if (oldest !== undefined) this._pickedMediaFiles.delete(oldest);
    }
  }

  /** @param {ObsidianTFile | null | undefined} tfile
   * @returns {Promise<File | null>} */
  promptForLargeVideoFile(tfile) {
    const app = this.app;
    const fa = (this.uiLanguage || "fa") === "fa";
    const sizeBytes = Number(tfile?.stat?.size) || 0;
    const sizeLabel = sizeBytes >= 1024 * 1024 * 1024
      ? `${(sizeBytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
      : `${Math.max(1, Math.round(sizeBytes / (1024 * 1024)))} MB`;
    const fileName = tfile?.name || (fa ? "فایل ویدیو" : "video file");

    if (!app) return Promise.resolve(null);

    return new Promise((resolve) => {
      let settled = false;
      /** @param {File | null} file */
      const done = (file) => {
        if (settled) return;
        settled = true;
        resolve(file || null);
      };

      const pickerModal = new Modal(app);
      pickerModal.onOpen = () => {
        const { contentEl, modalEl } = pickerModal;
        modalEl.addClass("vt-confirm-shell");
        modalEl.setAttribute("dir", fa ? "rtl" : "ltr");
        contentEl.empty();
        contentEl.addClass("vt-confirm-container");
        contentEl.setAttribute("dir", fa ? "rtl" : "ltr");

        const top = contentEl.createDiv({ cls: "vt-confirm-top" });
        const iconWrap = top.createDiv({ cls: "vt-confirm-icon" });
        setIcon(iconWrap, "film");
        const headText = top.createDiv({ cls: "vt-confirm-head-text" });
        headText.createDiv({
          cls: "vt-confirm-title",
          text: fa ? "پخش مستقیم ویدیوی حجیم برای زیرنویس زنده" : "Stream large video for live subtitles",
        });
        headText.createDiv({
          cls: "vt-confirm-badge",
          text: `${fileName} · ${sizeLabel}`,
          attr: { dir: "ltr" },
        });

        contentEl.createEl("p", {
          cls: "vt-confirm-desc",
          text: fa
            ? `به‌خاطر حجم بالای این ویدیو (${sizeLabel})، بارگذاری کامل آن در رم ممکن نیست. فایل «${fileName}» را یک‌بار انتخاب کنید تا مرورگر آن را مستقیماً از دیسک (با مصرف رم نزدیک به صفر) برای زیرنویس زنده استریم کند.`
            : `This video is too large (${sizeLabel}) to load fully into RAM. Select "${fileName}" once so the browser can stream it directly from disk with near-zero memory usage.`,
        });

        const footer = contentEl.createDiv({ cls: "vt-confirm-footer" });
        const cancelBtn = footer.createEl("button", {
          type: "button",
          text: fa ? "انصراف" : "Cancel",
        });
        cancelBtn.addEventListener("click", () => {
          pickerModal.close();
          done(null);
        });

        const pickBtn = footer.createEl("button", {
          type: "button",
          text: fa ? "انتخاب فایل ویدیو" : "Select video file",
          cls: "mod-cta",
        });
        pickBtn.addEventListener("click", () => {
          const input = document.createElement("input");
          input.type = "file";
          input.accept = getMediaFileAcceptAttr();
          makeVisuallyHiddenFileInput(input);
          document.body.appendChild(input);

          const cleanupInput = () => {
            try { input.remove(); } catch { /* ignored */ }
          };
          input.addEventListener("change", () => {
            const picked = input.files?.[0] || null;
            done(picked);
            cleanupInput();
            pickerModal.close();
          }, { once: true });
          input.addEventListener("cancel", () => {
            cleanupInput();
          }, { once: true });

          // Must be triggered synchronously inside the click handler (user gesture)
          input.click();
        });
      };
      pickerModal.onClose = () => {
        pickerModal.modalEl.removeClass("vt-confirm-shell");
        pickerModal.contentEl.empty();
        done(null);
      };
      pickerModal.open();
    });
  }

  /** @param {AvakMediaSubState | null} state */
  async cleanupStateBlobProxy(state) {
    if (!state) return;
    state.proxyCaptureActive = false;
    state.proxyWantRunning = false;
    state.updateBackpressure = null;
    if (state.proxySyncTimer !== null && state.proxySyncTimer !== undefined) {
      window.clearInterval(state.proxySyncTimer);
      state.proxySyncTimer = null;
    }
    if (state.proxyWorklet) {
      try { state.proxyWorklet.port.postMessage({ type: "setCaptureEnabled", enabled: false }); } catch { /* ignored */ }
      state.proxyWorklet.port.onmessage = null;
      try { state.proxySource?.disconnect(state.proxyWorklet); } catch { /* ignored */ }
      try { state.proxyWorklet.disconnect(); } catch { /* ignored */ }
      state.proxyWorklet = null;
    }
    if (state.proxyFallback) {
      state.proxyFallback.onaudioprocess = null;
      try { state.proxySource?.disconnect(state.proxyFallback); } catch { /* ignored */ }
      try { state.proxyFallback.disconnect(); } catch { /* ignored */ }
      state.proxyFallback = null;
    }
    if (state.proxySilentGain) {
      try { state.proxySilentGain.disconnect(); } catch { /* ignored */ }
      state.proxySilentGain = null;
    }
    if (state.proxySource) {
      try { state.proxySource.disconnect(); } catch { /* ignored */ }
      state.proxySource = null;
    }
    if (state.proxyEl) {
      if (Array.isArray(state.proxyListeners)) {
        for (const [evName, fn] of state.proxyListeners) {
          try { state.proxyEl.removeEventListener(evName, fn); } catch { /* ignored */ }
        }
        state.proxyListeners = null;
      }
      try {
        state.proxyEl.pause();
        state.proxyEl.removeAttribute("src");
        state.proxyEl.load();
        state.proxyEl.remove();
      } catch { /* ignored */ }
      state.proxyEl = null;
    }
    if (state.proxyContext) {
      try { await state.proxyContext.close(); } catch { /* ignored */ }
      state.proxyContext = null;
    }
    state.pcmQueue = [];
    state.queueHeadOffset = 0;
  }

  // Zero-Node Producer/Consumer Look-Ahead Buffered Video Decoder:
  // - Producer: silent hidden <video> (kept in-viewport at 2x2px opacity 0.001 so Chromium never throttles it)
  //   decodes at smooth 2.0x with preservesPitch=false into an in-memory pcmQueue (~1.9 MB max for 30s).
  //   NEVER pauses for TinyASR backlog — only pauses once 30s ahead and resumes at 14s ahead.
  // - Consumer: 50ms pumpTick drains pcmQueue into TinyASR strictly up to nowSec + 20s whenever TinyASR has capacity.
  // - Ground-truth timeMap locks every sample offset to hiddenEl.currentTime so pause/resume/buffering has ZERO drift.
  /** @param {AvakMediaSubState} state
   * @param {ObsidianTFile} tfile
   * @param {number} startSec */
  async startBlobVideoProxyStream(state, tfile, startSec) {
    if (!tfile) {
      throw new Error("Vault media file is unavailable for Blob stream.");
    }
    const fa = (this.uiLanguage || "fa") === "fa";
    const mobile = isMobilePlatform();
    const maxAutoRamBytes = mobile ? 200 * 1024 * 1024 : 900 * 1024 * 1024;
    const sizeBytes = Number(tfile.stat?.size) || 0;
    const key = `${tfile.path}::${tfile.stat?.mtime || 0}::${sizeBytes}`;

    let blobUrl = "";
    if (this._mediaBlobCache && this._mediaBlobCache.key === key && this._mediaBlobCache.blobUrl) {
      blobUrl = this._mediaBlobCache.blobUrl;
    } else {
      let diskFile = this.findPickedMediaFile(tfile);
      let loadedFromRam = false;

      if (!diskFile && sizeBytes <= maxAutoRamBytes && typeof this.app?.vault?.readBinary === "function") {
        try {
          const buf = await this.app.vault.readBinary(tfile);
          if (buf && buf.byteLength > 0) {
            const mimeType = guessMediaMimeType(tfile.name || tfile.path || "");
            const blob = new Blob([buf], { type: mimeType });
            blobUrl = URL.createObjectURL(blob);
            loadedFromRam = true;
          }
        } catch (readErr) {
          console.warn("Avak vault.readBinary failed for large video, falling back to disk File picker:", readErr);
        }
      }

      if (!loadedFromRam) {
        if (!diskFile) {
          diskFile = await this.promptForLargeVideoFile(tfile);
          if (!diskFile) {
            throw new Error(
              fa
                ? "انتخاب فایل ویدیو لغو شد."
                : "Video file selection was cancelled."
            );
          }
          this.rememberPickedMediaFile(tfile, diskFile);
        }
        // Disk-backed File -> URL.createObjectURL uses ~0 MB RAM even for multi-gigabyte videos!
        blobUrl = URL.createObjectURL(diskFile);
      }

      this.clearMediaBlobCache();
      this._mediaBlobCache = { key, blobUrl };
    }

    if (state.disposed) return;

    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) {
      throw new Error("Web Audio API is not available.");
    }

    const ASR_LOOKAHEAD_SEC = 20;
    const DECODE_BUFFER_AHEAD_SEC = 30;
    const DECODE_BUFFER_RESUME_SEC = 14;
    const MAX_CHUNK_SEC = 0.45;
    const MIN_CHUNK_SAMPLES = Math.floor(0.08 * TARGET_SAMPLE_RATE);
    const MAX_BACKLOG_SAMPLES = Math.floor(0.95 * TARGET_SAMPLE_RATE);

    const hiddenEl = document.createElement("video");
    hiddenEl.preload = "auto";
    hiddenEl.muted = false;
    hiddenEl.volume = 1;
    hiddenEl.disablePictureInPicture = true;
    hiddenEl.disableRemotePlayback = true;
    hiddenEl.setAttribute("playsinline", "");
    hiddenEl.setAttribute("aria-hidden", "true");
    // Keep inside viewport (2x2px, near-zero opacity) so Chromium's offscreen media optimizer NEVER suspends decoding!
    hiddenEl.setCssStyles({
      position: "fixed",
      right: "0px",
      bottom: "0px",
      width: "2px",
      height: "2px",
      opacity: "0.001",
      pointerEvents: "none",
      zIndex: "-1",
    });
    document.body.appendChild(hiddenEl);
    state.proxyEl = hiddenEl;

    const ctx = new AudioCtx({ latencyHint: "playback" });
    state.proxyContext = ctx;
    if (ctx.state === "suspended") await ctx.resume();
    if (state.disposed) {
      await this.cleanupStateBlobProxy(state);
      return;
    }

    // Smooth 2.0x speed (or 2.25x if user watches fast): fast enough to fill +20s look-ahead quickly
    // while never overloading Chromium's HD/4K video decoder.
    const canDisablePitch = "preservesPitch" in hiddenEl || "webkitPreservesPitch" in hiddenEl;
    const maxRateFromSampleRate = Math.floor((ctx.sampleRate / TARGET_SAMPLE_RATE) * 10) / 10;
    const desiredRate = (Number(state.mediaEl?.playbackRate) || 1) >= 1.75 ? 2.25 : 2.0;
    const proxyRate = canDisablePitch ? Math.max(1.0, Math.min(desiredRate, maxRateFromSampleRate)) : 1.0;
    const sampleRatio = ctx.sampleRate / (TARGET_SAMPLE_RATE * proxyRate);

    state.proxyRate = proxyRate;
    state.lookaheadSec = ASR_LOOKAHEAD_SEC;
    state.proxyCaptureActive = false;
    state.proxyWantRunning = false;
    state.proxyPlayPending = false;
    state.proxyResumeAnchorNeeded = true;
    state.proxyResumeRefTime = 0;
    state.pcmQueue = [];
    state.queueHeadOffset = 0;
    state.capturedSamples = 0;
    state.queuedSamples = 0;
    state.timeMap = [];
    state.lastAnchorSampleSec = -1;
    state.lastAnchorMediaSec = 0;
    state.eof = false;
    state.streamEnded = false;
    state.finishingStream = false;

    const source = ctx.createMediaElementSource(hiddenEl);
    const silentGain = ctx.createGain();
    silentGain.gain.value = 0;
    silentGain.connect(ctx.destination);
    state.proxySource = source;
    state.proxySilentGain = silentGain;

    let updateProxyBackpressure = () => {};

    /** @param {number} sampleSec
     * @param {number} mediaSec
     * @param {boolean} [force] */
    const recordTimeAnchor = (sampleSec, mediaSec, force = false) => {
      if (!Number.isFinite(sampleSec) || !Number.isFinite(mediaSec)) return;
      const clampedMedia = state.timeMap.length > 0
        ? Math.max(state.timeMap[state.timeMap.length - 1].mediaSec, mediaSec)
        : Math.max(0, mediaSec);
      if (!force && state.lastAnchorSampleSec >= 0 && sampleSec - state.lastAnchorSampleSec < 0.25) {
        return;
      }
      state.timeMap.push({ sampleSec, mediaSec: clampedMedia });
      state.lastAnchorSampleSec = sampleSec;
      state.lastAnchorMediaSec = clampedMedia;
      // Keep timeMap compact while retaining 90s history behind current playback
      const keepAfter = (Number(state.mediaEl?.currentTime) || 0) - 90;
      while (state.timeMap.length > 8 && state.timeMap[1].mediaSec < keepAfter) {
        state.timeMap.shift();
      }
    };

    /** @param {Float32Array} pcm */
    const enqueueCapturedPcm = (pcm) => {
      if (state.disposed || this.mediaSubState !== state || !state.proxyCaptureActive) return;
      if (hiddenEl.paused || hiddenEl.seeking || hiddenEl.ended || hiddenEl.readyState < 2) return;

      const curProxySec = Math.max(0, Number(hiddenEl.currentTime) || 0);

      // Right after start/resume, drop leading all-zero startup frames until the media clock advances
      // or actual non-zero audio arrives (prevents Chromium pipeline startup silence from entering TinyASR).
      if (state.proxyResumeAnchorNeeded) {
        let hasSignal = false;
        for (let i = 0; i < pcm.length; i += 8) {
          if (Math.abs(pcm[i]) > 1e-6) {
            hasSignal = true;
            break;
          }
        }
        const clockMoved = curProxySec > state.proxyResumeRefTime + 0.004;
        if (!hasSignal && !clockMoved) {
          return;
        }
        state.proxyResumeAnchorNeeded = false;
        recordTimeAnchor(state.capturedSamples / TARGET_SAMPLE_RATE, curProxySec, true);
      }

      state.pcmQueue.push(pcm);
      state.capturedSamples += pcm.length;
      state.queuedSamples += pcm.length;
      recordTimeAnchor(state.capturedSamples / TARGET_SAMPLE_RATE, curProxySec, false);
      updateProxyBackpressure();
    };

    /** @param {number} count
     * @returns {Float32Array} */
    const readQueuedSamples = (count) => {
      const out = new Float32Array(count);
      let written = 0;
      while (written < count && state.pcmQueue.length > 0) {
        const head = state.pcmQueue[0];
        const avail = head.length - state.queueHeadOffset;
        const take = Math.min(count - written, avail);
        out.set(head.subarray(state.queueHeadOffset, state.queueHeadOffset + take), written);
        written += take;
        state.queueHeadOffset += take;
        state.queuedSamples = Math.max(0, state.queuedSamples - take);
        if (state.queueHeadOffset >= head.length) {
          state.pcmQueue.shift();
          state.queueHeadOffset = 0;
        }
      }
      return written === count ? out : out.subarray(0, written);
    };

    if (ctx.audioWorklet && typeof AudioWorkletNode !== "undefined") {
      const workletBlob = new Blob([PROXY_LOOKAHEAD_WORKLET_CODE], { type: "application/javascript" });
      const workletUrl = URL.createObjectURL(workletBlob);
      try {
        await ctx.audioWorklet.addModule(workletUrl);
      } finally {
        try { URL.revokeObjectURL(workletUrl); } catch { /* ignored */ }
      }
      if (state.disposed) {
        await this.cleanupStateBlobProxy(state);
        return;
      }
      const workletNode = new AudioWorkletNode(ctx, "vt-proxy-pcm-processor", {
        processorOptions: { sampleRatio, chunkSize: 1024 },
      });
      workletNode.port.onmessage = (ev) => {
        const rawD = /** @type {unknown} */ (ev.data);
        const d = /** @type {{ type?: string; pcm?: Float32Array } | null} */ (rawD);
        if (d?.type === "pcm" && d.pcm instanceof Float32Array) {
          enqueueCapturedPcm(d.pcm);
        }
      };
      workletNode.port.postMessage({ type: "setCaptureEnabled", enabled: false });
      source.connect(workletNode);
      workletNode.connect(silentGain);
      state.proxyWorklet = workletNode;
    } else {
      const fallback = ctx.createScriptProcessor(2048, 2, 1);
      let phase = 0;
      let prev = 0;
      fallback.onaudioprocess = (ev) => {
        const output = ev.outputBuffer.getChannelData(0);
        output.fill(0);
        if (state.disposed || this.mediaSubState !== state || !state.proxyCaptureActive) return;
        const chCount = ev.inputBuffer.numberOfChannels;
        const len = ev.inputBuffer.length;
        const ch0 = ev.inputBuffer.getChannelData(0);
        let mono = ch0;
        if (chCount > 1) {
          mono = new Float32Array(len);
          const ch1 = ev.inputBuffer.getChannelData(1);
          for (let i = 0; i < len; i++) mono[i] = (ch0[i] + ch1[i]) * 0.5;
        }
        if (Math.abs(sampleRatio - 1) < 0.0005) {
          enqueueCapturedPcm(new Float32Array(mono));
          prev = mono[len - 1] || 0;
          phase = 0;
          return;
        }
        const out = new Float32Array(Math.ceil((len + 1) / sampleRatio));
        let count = 0;
        let pos = phase;
        while (pos < len) {
          const i = Math.floor(pos);
          const frac = pos - i;
          const a = i < 0 ? prev : mono[i];
          const b = mono[Math.min(i + 1, len - 1)];
          out[count++] = a + (b - a) * frac;
          pos += sampleRatio;
        }
        phase = pos - len;
        prev = mono[len - 1] || 0;
        if (count) enqueueCapturedPcm(out.subarray(0, count));
      };
      source.connect(fallback);
      fallback.connect(silentGain);
      state.proxyFallback = fallback;
    }

    // 1) Wait for metadata before seeking/setting playbackRate
    await new Promise((resolve, reject) => {
      let settled = false;
      /** @param {boolean} ok
       * @param {Error | null} [err] */
      const done = (ok, err) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        hiddenEl.removeEventListener("loadedmetadata", onLoaded);
        hiddenEl.removeEventListener("error", onErr);
        if (ok) resolve();
        else reject(err || new Error("Blob video proxy failed to load."));
      };
      const onLoaded = () => done(true);
      const onErr = () => {
        const mediaErr = hiddenEl.error;
        const detail = mediaErr?.message || (mediaErr?.code ? `code ${mediaErr.code}` : "");
        done(false, new Error(detail ? `Could not load video via Blob stream (${detail}).` : "Could not load video via Blob stream."));
      };
      const timer = window.setTimeout(() => done(false, new Error("Blob video stream timed out.")), 15000);
      hiddenEl.addEventListener("loadedmetadata", onLoaded, { once: true });
      hiddenEl.addEventListener("error", onErr, { once: true });
      hiddenEl.src = blobUrl;
    });
    if (state.disposed) {
      await this.cleanupStateBlobProxy(state);
      return;
    }

    // 2) Seek cleanly to the current playback position BEFORE enabling audio capture
    const dur = Number.isFinite(hiddenEl.duration) ? hiddenEl.duration : Infinity;
    const latestSec = Math.max(0, Number(state.mediaEl?.currentTime) || Number(startSec) || 0);
    const targetSec = Math.max(0, Math.min(dur > 0.2 ? dur - 0.1 : dur, latestSec));
    if (targetSec > 0.05) {
      await new Promise((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          window.clearTimeout(seekTimer);
          hiddenEl.removeEventListener("seeked", finish);
          resolve();
        };
        const seekTimer = window.setTimeout(finish, 3000);
        hiddenEl.addEventListener("seeked", finish, { once: true });
        try {
          hiddenEl.currentTime = targetSec;
        } catch {
          finish();
        }
      });
    }
    if (state.disposed) {
      await this.cleanupStateBlobProxy(state);
      return;
    }

    const actualOrigin = Math.max(0, Number(hiddenEl.currentTime) || targetSec);
    state.streamOriginSec = actualOrigin;
    state.bufferedMinSec = actualOrigin;
    state.lastCueEndSec = actualOrigin;
    state.streamPushedSamples = 0;
    recordTimeAnchor(0, actualOrigin, true);

    // 3) Configure pitch-disabled 2x playback & strict event-driven capture gating
    const applyProxyRate = () => {
      try {
        if ("preservesPitch" in hiddenEl) hiddenEl.preservesPitch = false;
        if ("webkitPreservesPitch" in hiddenEl) hiddenEl.webkitPreservesPitch = false;
        if (Math.abs((hiddenEl.playbackRate || 1) - proxyRate) > 0.01) {
          hiddenEl.playbackRate = proxyRate;
        }
      } catch { /* ignored */ }
    };
    applyProxyRate();

    /** @param {boolean} enabled */
    const setWorkletCapture = (enabled) => {
      const next = Boolean(enabled);
      if (state.proxyCaptureActive === next) return;
      state.proxyCaptureActive = next;
      if (next) {
        state.proxyResumeAnchorNeeded = true;
        state.proxyResumeRefTime = Math.max(0, Number(hiddenEl.currentTime) || 0);
      }
      try { state.proxyWorklet?.port.postMessage({ type: "setCaptureEnabled", enabled: next }); } catch { /* ignored */ }
    };

    /** @param {boolean} shouldRun */
    const setProxyRunning = (shouldRun) => {
      if (state.disposed || this.mediaSubState !== state) return;
      state.proxyWantRunning = Boolean(shouldRun);
      if (shouldRun) {
        applyProxyRate();
        if (state.proxyContext?.state === "suspended") {
          state.proxyContext.resume().catch(() => {});
        }
        if (hiddenEl.paused && !hiddenEl.ended && !state.proxyPlayPending) {
          state.proxyPlayPending = true;
          const p = hiddenEl.play();
          if (p && typeof p.then === "function") {
            p.then(() => {
              state.proxyPlayPending = false;
              if (!state.disposed && state.proxyWantRunning && !hiddenEl.paused && !hiddenEl.seeking) {
                applyProxyRate();
                setWorkletCapture(true);
              }
            }).catch((err) => {
              state.proxyPlayPending = false;
              console.warn("Avak proxy video play failed:", err);
            });
          } else {
            state.proxyPlayPending = false;
            if (!hiddenEl.paused && !hiddenEl.seeking) setWorkletCapture(true);
          }
        } else if (!hiddenEl.paused && !hiddenEl.seeking && hiddenEl.readyState >= 2) {
          setWorkletCapture(true);
        }
      } else {
        setWorkletCapture(false);
        if (!hiddenEl.paused) {
          try { hiddenEl.pause(); } catch { /* ignored */ }
        }
      }
    };

    const onProxyPlaying = () => {
      if (state.disposed || this.mediaSubState !== state) return;
      applyProxyRate();
      if (state.proxyWantRunning) {
        setWorkletCapture(true);
      }
    };
    const onProxyHold = () => {
      if (state.disposed) return;
      setWorkletCapture(false);
    };
    const onProxyEnded = () => {
      state.eof = true;
      state.proxyWantRunning = false;
      if (state.proxyCaptureActive) {
        try { state.proxyWorklet?.port.postMessage({ type: "flush" }); } catch { /* ignored */ }
        setWorkletCapture(false);
      }
      updateProxyBackpressure();
    };

    state.proxyListeners = [
      ["playing", onProxyPlaying],
      ["pause", onProxyHold],
      ["waiting", onProxyHold],
      ["stalled", onProxyHold],
      ["seeking", onProxyHold],
      ["ended", onProxyEnded],
    ];
    for (const [evName, fn] of state.proxyListeners) {
      hiddenEl.addEventListener(evName, fn);
    }

    // Producer backpressure: ONLY pauses hiddenEl once pcmQueue holds 30s ahead of main playback!
    updateProxyBackpressure = () => {
      if (state.disposed || this.mediaSubState !== state) return;
      const m = state.mediaEl;
      if (!m || !m.isConnected || !state.proxyEl) return;

      if (state.eof || hiddenEl.ended) {
        state.eof = true;
        setProxyRunning(false);
        return;
      }

      const nowSec = Math.max(0, Number(m.currentTime) || 0);
      const decodedMediaSec = Math.max(
        Number(hiddenEl.currentTime) || 0,
        this.mapStreamRelSecToMediaSec(state, (state.capturedSamples || 0) / TARGET_SAMPLE_RATE)
      );
      const decodedAheadSec = decodedMediaSec - nowSec;

      if (decodedAheadSec >= DECODE_BUFFER_AHEAD_SEC) {
        setProxyRunning(false);
      } else if (decodedAheadSec <= DECODE_BUFFER_RESUME_SEC) {
        setProxyRunning(true);
      } else if (state.proxyWantRunning && hiddenEl.paused && !hiddenEl.ended && !state.proxyPlayPending) {
        setProxyRunning(true);
      }
    };

    // Consumer pump (50ms): drains pcmQueue into TinyASR strictly up to nowSec + 20s with clean TinyASR backpressure
    const pumpTick = () => {
      if (this.mediaSubState !== state || state.disposed) return;
      const m = state.mediaEl;
      if (!m || !m.isConnected) return;

      const nowSec = Math.max(0, Number(m.currentTime) || 0);
      state.bufferedMinSec = Math.max(state.streamOriginSec, Math.min(state.bufferedMinSec, nowSec));
      if (nowSec - 35 > state.bufferedMinSec) {
        state.bufferedMinSec = nowSec - 35;
      }

      updateProxyBackpressure();
      this.emitMediaBufferState(state);

      if (state.streamEnded || state.finishingStream) return;
      if (this.engine.state !== "listening") return;
      if ((this.engine.liveQueuedSamples || 0) > MAX_BACKLOG_SAMPLES) return;

      const pushedMediaSec = this.mapStreamRelSecToMediaSec(
        state,
        (state.streamPushedSamples || 0) / TARGET_SAMPLE_RATE
      );
      const targetMediaSec = nowSec + ASR_LOOKAHEAD_SEC;
      const mediaBudgetSec = targetMediaSec - pushedMediaSec;

      if (state.queuedSamples <= 0) {
        if (state.eof && state.pcmQueue.length === 0 && (this.engine.liveQueuedSamples || 0) === 0) {
          state.finishingStream = true;
          state.streamEnded = true;
          this.engine.stopStream(3000)
            .catch(() => {})
            .finally(() => {
              state.finishingStream = false;
              this.emitMediaBufferState(state, true);
            });
        }
        return;
      }

      if (mediaBudgetSec <= 0) return;

      const budgetSamples = Math.floor(mediaBudgetSec * TARGET_SAMPLE_RATE);
      const available = Math.min(state.queuedSamples, budgetSamples);
      if (available < MIN_CHUNK_SAMPLES && !state.eof) return;

      const maxChunkSamples = Math.floor(MAX_CHUNK_SEC * TARGET_SAMPLE_RATE);
      const count = Math.min(available, maxChunkSamples);
      if (count <= 0) return;

      const chunk = readQueuedSamples(count);
      if (chunk.length > 0) {
        state.streamPushedSamples += chunk.length;
        this.engine.pushAudioChunk(chunk);
      }
      updateProxyBackpressure();
      this.emitMediaBufferState(state);
    };

    state.updateBackpressure = updateProxyBackpressure;
    state.pumpTick = pumpTick;

    // Start filling the 30s decode buffer immediately
    setProxyRunning(true);
    this.emitMediaBufferState(state, true);
    state.pumpTimer = window.setInterval(pumpTick, 50);
  }

  /** @param {ObsidianTFile | null | undefined} tfile
   * @returns {Promise<{ key: string; pcm: Float32Array; durationSec: number } | null>} */
  async decodeMediaFileToPcm16k(tfile) {
    if (!tfile || typeof this.app?.vault?.readBinary !== "function") return null;
    const fa = (this.uiLanguage || "fa") === "fa";
    const mobile = isMobilePlatform();
    const maxBytes = mobile ? 60 * 1024 * 1024 : 200 * 1024 * 1024;
    const sizeBytes = Number(tfile.stat?.size) || 0;
    if (sizeBytes > maxBytes) {
      return null;
    }

    const key = `${tfile.path}::${tfile.stat?.mtime || 0}::${sizeBytes}`;
    if (this._mediaPcmCache && this._mediaPcmCache.key === key && this._mediaPcmCache.pcm?.length) {
      return this._mediaPcmCache;
    }

    const buf = await this.app.vault.readBinary(tfile);
    if (!buf || buf.byteLength === 0) {
      throw new Error(fa ? "فایل ویدیو خالی یا غیرقابل خواندن است." : "Video file is empty or unreadable.");
    }

    /** @type {AudioBuffer | null} */
    let decoded = null;
    /** @type {AudioContext | null} */
    let ctx = null;
    try {
      try {
        const res = await decodeAudioBufferSafe(buf, mobile);
        decoded = res.decoded;
        ctx = res.ctx;
      } catch (err) {
        const msg = String(err?.message || err || "");
        throw new Error(
          fa
            ? "کدک صوتی این ویدیو پشتیبانی نمی‌شود یا ویدیو بی‌صدا است."
            : `Could not decode video audio track: ${msg}`
        );
      }

      if (!decoded || decoded.numberOfChannels < 1 || decoded.length < 1) {
        throw new Error(fa ? "این ویدیو مسیر صوتی ندارد." : "This video has no audio track.");
      }

      const srcRate = decoded.sampleRate;
      const channelCount = decoded.numberOfChannels;
      const sliceLength = decoded.length;
      const durationSec = sliceLength / Math.max(1, srcRate);
      const needsResample = Math.abs(srcRate - TARGET_SAMPLE_RATE) > 1;
      let monoData = null;

      const OfflineCtx = !mobile
        ? (window.OfflineAudioContext || window.webkitOfflineAudioContext)
        : null;
      if (OfflineCtx && (needsResample || channelCount > 1) && durationSec <= 1800) {
        try {
          const targetOutLen = Math.max(1, Math.ceil(durationSec * TARGET_SAMPLE_RATE));
          const offlineCtx = new OfflineCtx(1, targetOutLen, TARGET_SAMPLE_RATE);
          const srcNode = offlineCtx.createBufferSource();
          srcNode.buffer = decoded;
          srcNode.connect(offlineCtx.destination);
          srcNode.start(0);
          const rendered = await offlineCtx.startRendering();
          monoData = new Float32Array(rendered.getChannelData(0));
        } catch {
          monoData = null;
        }
      }

      if (!monoData) {
        if (!needsResample && channelCount === 1) {
          monoData = new Float32Array(sliceLength);
          monoData.set(decoded.getChannelData(0));
        } else {
          const ratio = srcRate / TARGET_SAMPLE_RATE;
          const outLen = Math.max(1, Math.floor(sliceLength / ratio));
          monoData = new Float32Array(outLen);
          const srcDecoded = decoded;
          const channels = Array.from({ length: channelCount }, (_, i) => srcDecoded.getChannelData(i));
          const invCh = 1 / channelCount;
          const yieldStep = mobile ? 240000 : outLen + 1;
          if (!needsResample) {
            for (let i = 0; i < outLen; i++) {
              let sum = 0;
              for (let ch = 0; ch < channelCount; ch++) sum += channels[ch][i];
              monoData[i] = sum * invCh;
              if (i > 0 && i % yieldStep === 0) {
                await new Promise((r) => window.setTimeout(r, 4));
              }
            }
          } else {
            for (let i = 0; i < outLen; i++) {
              const idx = i * ratio;
              const idx0 = Math.floor(idx);
              const idx1 = Math.min(idx0 + 1, sliceLength - 1);
              const frac = idx - idx0;
              let s0 = 0;
              let s1 = 0;
              for (let ch = 0; ch < channelCount; ch++) {
                s0 += channels[ch][idx0];
                s1 += channels[ch][idx1];
              }
              monoData[i] = (s0 * (1 - frac) + s1 * frac) * invCh;
              if (i > 0 && i % yieldStep === 0) {
                await new Promise((r) => window.setTimeout(r, 4));
              }
            }
          }
        }
      }

      this._mediaPcmCache = { key, pcm: monoData, durationSec };
      return this._mediaPcmCache;
    } finally {
      if (ctx) {
        try { await ctx.close(); } catch { /* ignored */ }
      }
    }
  }

  /** @param {AvakMediaSubState} state */
  startMediaPcmPump(state) {
    const ASR_LOOKAHEAD_SEC = 20;
    const MAX_CHUNK_SEC = 0.45;
    const MIN_CHUNK_SAMPLES = Math.floor(0.08 * TARGET_SAMPLE_RATE);
    const MAX_BACKLOG_SAMPLES = Math.floor(0.95 * TARGET_SAMPLE_RATE);

    state.lookaheadSec = ASR_LOOKAHEAD_SEC;
    state.cursorSample = Math.min(
      state.totalSamples,
      Math.max(0, Math.floor((Number(state.streamOriginSec) || 0) * TARGET_SAMPLE_RATE))
    );
    state.streamOriginSec = state.cursorSample / TARGET_SAMPLE_RATE;
    state.bufferedMinSec = state.streamOriginSec;
    state.lastCueEndSec = state.streamOriginSec;
    state.streamPushedSamples = 0;
    state.streamEnded = false;
    state.finishingStream = false;

    const pumpTick = () => {
      if (this.mediaSubState !== state || state.disposed) return;
      const m = state.mediaEl;
      if (!m || !m.isConnected) return;

      const nowSec = Math.max(0, Number(m.currentTime) || 0);
      if (nowSec - 35 > state.bufferedMinSec) {
        state.bufferedMinSec = nowSec - 35;
      }

      if (state.streamEnded || state.finishingStream) {
        this.emitMediaBufferState(state);
        return;
      }
      if (this.engine.state !== "listening") return;
      if ((this.engine.liveQueuedSamples || 0) > MAX_BACKLOG_SAMPLES) return;

      const targetSample = Math.min(
        state.totalSamples,
        Math.floor((nowSec + ASR_LOOKAHEAD_SEC) * TARGET_SAMPLE_RATE)
      );
      const available = targetSample - state.cursorSample;

      if (available <= 0) {
        if (state.cursorSample >= state.totalSamples && (this.engine.liveQueuedSamples || 0) === 0) {
          state.finishingStream = true;
          state.streamEnded = true;
          this.engine.stopStream(3000)
            .catch(() => {})
            .finally(() => {
              state.finishingStream = false;
              this.emitMediaBufferState(state, true);
            });
        } else {
          this.emitMediaBufferState(state);
        }
        return;
      }

      if (available < MIN_CHUNK_SAMPLES && targetSample < state.totalSamples) return;

      const maxChunkSamples = Math.floor(MAX_CHUNK_SEC * TARGET_SAMPLE_RATE);
      const endSample = Math.min(targetSample, state.cursorSample + maxChunkSamples);
      const chunk = state.pcm.slice(state.cursorSample, endSample);
      state.cursorSample = endSample;
      if (chunk.length > 0) {
        state.streamPushedSamples += chunk.length;
        this.engine.pushAudioChunk(chunk);
      }
      this.emitMediaBufferState(state);
    };

    state.pumpTick = pumpTick;
    pumpTick();
    state.pumpTimer = window.setInterval(pumpTick, 50);
  }

  /** @param {HTMLMediaElement} mediaEl
   * @param {string} language
   * @param {AvakMediaSubCallbacks} [callbacks]
   * @returns {Promise<boolean>} */
  async startMediaLiveSubtitles(mediaEl, language, callbacks = {}) {
    if (!mediaEl) throw new Error("Video element is required for live subtitles.");
    const seq = ++this._mediaSubSeq;
    const fa = (this.uiLanguage || "fa") === "fa";

    if (this.mediaSubState || this._mediaStopPromise) {
      await this.stopMediaLiveSubtitles({ keepSeq: true, keepBlobCache: true });
    }
    if (seq !== this._mediaSubSeq) return false;

    if (this.isRecording || this.transcribeAbort) {
      throw new Error(
        fa
          ? "قبل از شروع زیرنویس ویدیو، ضبط صدا یا تبدیل فایل فعلی را متوقف کنید."
          : "Stop the current recording or file transcription before starting video subtitles."
      );
    }

    this.clearIdleDispose();
    await this.ensureEngineReady(language, callbacks);
    if (seq !== this._mediaSubSeq) return false;

    if (this.engine.state === "listening") {
      throw new Error("TinyASR is already processing another live session.");
    }

    const tfile = callbacks?.tfile || null;
    const startSec = Math.max(0, Number(mediaEl.currentTime) || 0);

    const state = {
      mediaEl,
      language,
      callbacks,
      tfile,
      mode: "none", // "pcm" | "blob-proxy" | "capture"
      disposed: false,
      paused: Boolean(mediaEl.paused),
      streamOriginSec: startSec,
      bufferedMinSec: startSec,
      lastCueEndSec: startSec,
      streamPushedSamples: 0,
      lookaheadSec: 20,
      streamEnded: false,
      finishingStream: false,
      emittedCueCount: 0,
      lastBufferEmitAt: 0,
      eof: false,
      updateBackpressure: null,
      proxyRate: 1,
      proxyCaptureActive: false,
      proxyWantRunning: false,
      proxyPlayPending: false,
      proxyResumeAnchorNeeded: true,
      proxyResumeRefTime: 0,
      proxyListeners: null,
      pcmQueue: [],
      queueHeadOffset: 0,
      capturedSamples: 0,
      queuedSamples: 0,
      timeMap: null,
      lastAnchorSampleSec: -1,
      lastAnchorMediaSec: 0,
      proxyEl: null,
      proxyContext: null,
      proxySource: null,
      proxySilentGain: null,
      proxyWorklet: null,
      proxyFallback: null,
      proxySyncTimer: null,
      cursorSample: 0,
      pcm: null,
      totalSamples: 0,
      pumpTimer: null,
      pumpTick: null,
      channel: null,
      unsubscribe: null,
    };
    this.mediaSubState = state;

    try {
      await this.engine.startStream(language);
      if (seq !== this._mediaSubSeq || this.mediaSubState !== state) {
        await this.stopMediaLiveSubtitles({ keepSeq: true });
        return false;
      }

      /** @param {AvakEngineEvent} ev */
      const emitCuesFromEvent = (ev) => {
        const cues = this.buildSubtitleCuesFromCommitEvent(ev, state);
        if (!cues.length) return;
        for (const cue of cues) {
          state.emittedCueCount++;
          if (typeof callbacks.onSubtitleCue === "function") {
            callbacks.onSubtitleCue(cue);
          } else {
            callbacks.onSubtitleText?.(cue.text, "commit", cue);
          }
        }
        this.emitMediaBufferState(state, true);
      };

      state.unsubscribe = this.engine.onResult((event) => {
        if (this.mediaSubState !== state || state.disposed) return;
        // Finalized-only look-ahead mode: ignore unstable partial hypotheses so displayed sentences never flicker/rewrite
        if (event?.type === "commit") {
          emitCuesFromEvent(event);
        } else if (event?.type === "replace" && state.emittedCueCount === 0) {
          emitCuesFromEvent(event);
        } else if (event?.type === "error") {
          callbacks.onError?.(new Error(event.errorMessage || "TinyASR subtitle recognition failed."));
        }
      });

      let started = false;

      // Tier 1: Vault audio/video decode + 20s look-ahead PCM pump (Desktop <=200MB, Mobile <=60MB)
      if (tfile && typeof this.app?.vault?.readBinary === "function") {
        try {
          callbacks?.onStatus?.(fa ? "در حال استخراج صدای ویدیو..." : "Extracting video audio...");
          const pcmEntry = await this.decodeMediaFileToPcm16k(tfile);
          if (seq !== this._mediaSubSeq || this.mediaSubState !== state) {
            await this.stopMediaLiveSubtitles({ keepSeq: true });
            return false;
          }
          if (pcmEntry) {
            state.mode = "pcm";
            state.pcm = pcmEntry.pcm;
            state.totalSamples = pcmEntry.pcm.length;
            this.startMediaPcmPump(state);
            started = true;
          }
        } catch (decodeErr) {
          console.warn("Avak PCM decode failed, trying same-origin Blob stream:", decodeErr);
        }
      }

      // Tier 2: Same-origin Blob 3x look-ahead buffered decoder (large files >200MB or codecs rejected by decodeAudioData)
      if (!started && tfile) {
        try {
          state.mode = "blob-proxy";
          callbacks?.onStatus?.(fa ? "در حال آماده‌سازی بافر پیش‌نگر زیرنویس..." : "Starting 20s look-ahead subtitle buffer...");
          await this.startBlobVideoProxyStream(state, tfile, startSec);
          if (seq !== this._mediaSubSeq || this.mediaSubState !== state) {
            await this.stopMediaLiveSubtitles({ keepSeq: true });
            return false;
          }
          started = true;
        } catch (blobErr) {
          state.mode = "none";
          console.warn("Avak Blob stream proxy failed:", blobErr);
          await this.cleanupStateBlobProxy(state);
          const rawSrc = String(mediaEl?.currentSrc || mediaEl?.src || "").trim();
          if (/^(?:app|capacitor|file):\/\//i.test(rawSrc)) {
            throw blobErr;
          }
        }
      }

      // Tier 3: Direct MediaElement capture (external CORS-enabled remote URLs without tfile)
      if (!started) {
        state.mode = "capture";
        state.lookaheadSec = 0;
        /** @param {Float32Array} pcm */
        const pushCapPcm = (pcm) => {
          state.streamPushedSamples += pcm.length;
          this.engine.pushAudioChunk(pcm);
        };
        await this.mediaCapture.start(mediaEl, {
          onPcmChunk: pushCapPcm,
          onError: callbacks.onError,
        });
        if (mediaEl.paused) this.mediaCapture.pause();
      }

      if (seq !== this._mediaSubSeq || this.mediaSubState !== state) {
        await this.stopMediaLiveSubtitles({ keepSeq: true });
        return false;
      }

      this.emitMediaBufferState(state, true);
      callbacks.onReady?.();
      return true;
    } catch (error) {
      if (seq === this._mediaSubSeq) {
        await this.stopMediaLiveSubtitles({ keepSeq: true });
        throw error;
      }
      return false;
    }
  }

  /** @param {string | null} [newLanguage]
   * @returns {Promise<boolean>} */
  async resetMediaLiveSubtitlesStream(newLanguage = null) {
    const state = this.mediaSubState;
    if (!state) return false;
    const { mediaEl, callbacks, tfile } = state;
    const language = newLanguage || state.language;
    return this.startMediaLiveSubtitles(mediaEl, language, {
      ...callbacks,
      tfile: tfile || callbacks?.tfile || null,
    });
  }

  pauseMediaLiveSubtitles() {
    const state = this.mediaSubState;
    if (state) {
      state.paused = true;
      // Keep look-ahead pump / proxy filling up to nowSec + 20s, then auto-idle.
      state.updateBackpressure?.();
      state.pumpTick?.();
    }
    this.mediaCapture.pause();
  }

  resumeMediaLiveSubtitles() {
    const state = this.mediaSubState;
    if (state) {
      state.paused = false;
      state.updateBackpressure?.();
      state.pumpTick?.();
    }
    this.mediaCapture.resume();
  }

  /** @param {{ keepSeq?: boolean; keepBlobCache?: boolean }} [opts] */
  async stopMediaLiveSubtitles({ keepSeq = false, keepBlobCache = false } = {}) {
    if (!keepSeq) this._mediaSubSeq++;
    if (this._mediaStopPromise) return this._mediaStopPromise;
    const state = this.mediaSubState;
    this.mediaSubState = null;

    if (state) {
      state.disposed = true;
      if (state.pumpTimer !== null && state.pumpTimer !== undefined) {
        window.clearInterval(state.pumpTimer);
        state.pumpTimer = null;
        state.pumpTick = null;
      }
      if (state.unsubscribe) {
        try { state.unsubscribe(); } catch { /* ignored */ }
        state.unsubscribe = null;
      }
    }

    this._mediaStopPromise = (async () => {
      await this.cleanupStateBlobProxy(state);
      if (!keepBlobCache) this.clearMediaBlobCache();
      await this.mediaCapture.stop();
      this.engine.detachDirectAudioPort?.();
      if (state?.channel) {
        try { state.channel.port1.close(); } catch { /* ignored */ }
        try { state.channel.port2.close(); } catch { /* ignored */ }
        state.channel = null;
      }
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

  /** @param {{ cancelled: boolean } | null | undefined} abort */
  async waitIfFilePaused(abort) {
    while (this.filePaused && !abort?.cancelled) {
      await new Promise((resolve) => this._filePauseResolvers.push(resolve));
    }
  }

  /** @param {AvakEditorTarget | ObsidianEditor | HTMLElement | null | undefined} targetOrEditor */
  applyLiveTarget(targetOrEditor) {
    if (!targetOrEditor) return;
    if ("type" in targetOrEditor) {
      if (targetOrEditor.type === "dom" && targetOrEditor.domEl && targetOrEditor.domEl.isConnected) {
        this.targetDomEl = targetOrEditor.domEl;
        this.targetEditor = null;
      } else if (targetOrEditor.type === "editor" && targetOrEditor.editor) {
        this.targetEditor = targetOrEditor.editor;
        this.targetDomEl = null;
      }
    } else if ("replaceRange" in targetOrEditor && typeof targetOrEditor.replaceRange === "function") {
      this.targetEditor = targetOrEditor;
      this.targetDomEl = null;
    } else if ("nodeType" in targetOrEditor && targetOrEditor.nodeType === 1 && targetOrEditor.isConnected) {
      this.targetDomEl = targetOrEditor;
      this.targetEditor = null;
    }
  }

  /** @param {AvakEditorTarget | ObsidianEditor | HTMLElement | null} [preferredTarget] */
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

  /** @param {AvakEditorTarget | ObsidianEditor | HTMLElement | null} [newTarget] */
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

  /** @param {AvakEditorTarget | ObsidianEditor | HTMLElement | null} [newTarget]
   * @returns {Promise<boolean>} */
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

  /** @param {() => void} fn */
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

  /** @param {string} text
   * @param {string} [sourceLabel]
   * @param {string} [language]
   * @param {{ audioFrontmatterValue?: string; addAudioToFrontmatter?: boolean }} [extraMeta]
   * @returns {Promise<string | null>} */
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
    } catch {
      try {
        await this.app.vault.adapter.write(filePath, content);
        await this.pruneOldTranscriptNotes(folder, filePath);
        return filePath;
      } catch {
        return null;
      }
    }
  }

  /** @param {string} folderPath
   * @param {string} [keepFilePath] */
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
      } catch {
        try {
          await this.app.vault.delete(oldFile);
          removed++;
        } catch { /* ignored */ }
      }
    }
  }

  /** @param {string} language
   * @param {AvakRecognitionCallbacks | AvakTranscribeCallbacks | AvakMediaSubCallbacks | null | undefined} callbacks */
  async ensureEngineReady(language, callbacks) {
    const ui = getUiText(this.uiLanguage || "fa");
    const fa = (this.uiLanguage || "fa") === "fa";
    const modelDescriptor = this.modelManager.getModelDescriptor(language);
    if (this.engine.state !== "ready" || this.engine.loadedModelKey !== modelDescriptor.id) {
      callbacks?.onStatus?.(ui.checking);
      /** @param {AvakDownloadProgress} progress */
      const progressHandler = (progress) => {
        const asset = Object.values(TINYASR_ASSETS).find((item) => item.label === progress.assetLabel);
        const assetLabel = this.uiLanguage === "fa" && asset?.labelFa ? asset.labelFa : progress.assetLabel;
        callbacks?.onStatus?.(`${ui.downloading} ${assetLabel} (${progress.percent}%)`);
        callbacks?.onDownloadProgress?.(progress);
      };
      /** @param {boolean} forceModel
       * @param {boolean} [dropWasm] */
      const loadAssets = async (forceModel, dropWasm = false) => {
        const core = await this.modelManager.ensureCoreAssets(progressHandler);
        if (forceModel) {
          try { await this.modelManager.deleteAsset(modelDescriptor.id); } catch { /* ignored */ }
        }
        if (dropWasm) {
          try {
            await this.modelManager.deleteAsset(TINYASR_ASSETS.wasm.id);
            const freshCore = await this.modelManager.ensureCoreAssets(progressHandler);
            const freshModel = await this.modelManager.ensureLanguageModel(language, progressHandler);
            callbacks?.onDownloadProgress?.(null);
            callbacks?.onStatus?.(ui.loading);
            await this.engine.load(freshCore.wasm, freshModel, freshCore.vad, modelDescriptor.id);
            return;
          } catch { /* fall through to the normal load below */ }
        }
        const model = await this.modelManager.ensureLanguageModel(language, progressHandler);
        callbacks?.onDownloadProgress?.(null);
        callbacks?.onStatus?.(ui.loading);
        await this.engine.load(core.wasm, model, core.vad, modelDescriptor.id);
      };

      try {
        await loadAssets(false);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // Self-heal a corrupted cached model or WebAssembly engine once by replacing it.
        if (/corrupt|tinyasr_load failed|not a tinyasr|unexpected|webassembly/i.test(msg)) {
          try { await this.engine.dispose(); } catch { /* ignored */ }
          await loadAssets(true, /webassembly/i.test(msg));
        } else {
          throw err;
        }
      }

      const loadedLangs = Array.isArray(this.engine.loadedLangs) ? this.engine.loadedLangs : [];
      if (loadedLangs.length && !modelSupportsLanguage(loadedLangs, language)) {
        // The cached model does not contain the selected language: replace it once.
        await this.engine.dispose();
        await loadAssets(true);
        const freshLangs = Array.isArray(this.engine.loadedLangs) ? this.engine.loadedLangs : [];
        if (freshLangs.length && !modelSupportsLanguage(freshLangs, language)) {
          throw new Error(fa
            ? `مدل زبان دانلودشده زبان انتخاب‌شده را ندارد. زبان‌های این مدل: ${freshLangs.join("، ")}`
            : `The downloaded language model does not include the selected language. Model languages: ${freshLangs.join(", ")}`);
        }
      }
    }
  }

  /** @param {boolean} enabled
   * @param {string} [audioFolder] */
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

  /** @param {boolean} hasAudioSource
   * @returns {boolean} */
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

  /** @param {string} piece */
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

  /** @param {string} rawText
   * @param {AvakRecognitionCallbacks | null | undefined} callbacks
   * @param {number | null} [timestampSec]
   * @param {AvakMediaMeta | null} [sourceMeta]
   * @returns {boolean | undefined} */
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

  /** @param {ApiProfile} profile
   * @param {string} language
   * @param {AvakRecognitionCallbacks | null | undefined} callbacks
   * @param {AvakMediaMeta | null} sourceMeta */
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

  /** @param {AvakEditorTarget | ObsidianEditor | HTMLElement | null} targetOrEditor
   * @param {string} language
   * @param {boolean} liveInsertInEditor
   * @param {AvakRecognitionCallbacks} callbacks
   * @param {AvakStartOptions} [options] */
  async start(targetOrEditor, language, liveInsertInEditor, callbacks, options = {}) {
    if (this.isRecording || this._stopping) return;
    this.clearIdleDispose();

    this.targetEditor = null;
    this.targetDomEl = null;
    if (targetOrEditor) {
      if ("type" in targetOrEditor) {
        if (targetOrEditor.type === "dom" && targetOrEditor.domEl) {
          this.targetDomEl = targetOrEditor.domEl;
        } else if (targetOrEditor.type === "editor" && targetOrEditor.editor) {
          this.targetEditor = targetOrEditor.editor;
        }
      } else if ("replaceRange" in targetOrEditor && typeof targetOrEditor.replaceRange === "function") {
        this.targetEditor = targetOrEditor;
      } else if ("nodeType" in targetOrEditor && targetOrEditor.nodeType === 1) {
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
        } catch {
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
      }, options.sourceStream || null);
    } catch (error) {
      this.apiLiveActive = false;
      this.clearInMemoryBuffers();
      if (this.engine.state === "listening") {
        try { await this.engine.stopStream(2000); } catch { /* ignored */ }
      }
      if (this.unsubscribeEngine) { this.unsubscribeEngine(); this.unsubscribeEngine = null; }
      const rawMsg = error instanceof Error ? error.message : String(error);
      if (!useApiEngine && rawMsg.includes("tinyasr_session_new failed")) {
        throw new Error(fa
          ? `راه‌اندازی موتور تشخیص گفتار ناموفق بود (مدل زبان ممکن است ناقص باشد یا حافظه دستگاه کافی نباشد). جزئیات: ${rawMsg}`
          : `The speech engine could not start (the language model may be incomplete or the device is low on memory). Details: ${rawMsg}`);
      }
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

  /** @param {string} [folderPath]
   * @returns {Promise<{ mode: string; path: string } | null>} */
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
    } catch {
      return null;
    }
  }

  /** @param {AvakStopOptions} [options]
   * @returns {Promise<AvakStopResult | null>} */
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

  /** @param {File} file
   * @param {string} language
   * @param {AvakFileRange | AvakTranscribeCallbacks | null} range
   * @param {AvakTranscribeCallbacks} [callbacks]
   * @returns {Promise<string>} */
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
    const activeRange = range && "start" in range ? /** @type {AvakFileRange} */ (range) : null;
    let effectiveRangeStartSec = (activeRange && Number.isFinite(activeRange.start)) ? Math.max(0, Math.floor(activeRange.start)) : 0;
    let effectiveRangeEndSec = (activeRange && Number.isFinite(activeRange.end) && activeRange.end !== Infinity) ? Math.max(0, Math.floor(activeRange.end)) : 0;
    let exactRangeStartSec = (activeRange && Number.isFinite(activeRange.start)) ? Math.max(0, activeRange.start) : 0;
    let exactRangeEndSec = 0;
    let lastPositionSec = effectiveRangeStartSec;
    let lastPercent = 0;

    /** @param {string} status
     * @param {Partial<AvakFileCheckpoint>} [extra] */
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
    /** @type {AvakWordTuple[]} */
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

    /** @param {string} cleanText
     * @param {number} posSec
     * @returns {string} */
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

      /** @type {AudioBuffer | null} */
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

      if (activeRange && Number.isFinite(activeRange.start)) {
        const rangeStartSec = Math.max(0, activeRange.start);
        const rangeEndSec = (Number.isFinite(activeRange.end) && activeRange.end !== Infinity)
          ? Math.min(decoded.duration, activeRange.end)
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
        } catch {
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
          const srcDecoded = decoded;
          const channels = Array.from({ length: channelCount }, (_, i) => srcDecoded.getChannelData(i));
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
        /** @type {number[]} */
        let partialWordTimes = [];

        currentSegCommitted = "";
        partialText = "";
        let segCommitCount = 0;
        let segPartialCount = 0;

        /** @param {string} decorated */
        const appendCommitPiece = (decorated) => {
          if (!decorated) return;
          currentSegCommitted = currentSegCommitted
            ? (decorated.startsWith("\n") ? `${currentSegCommitted}${decorated}` : `${currentSegCommitted} ${decorated}`)
            : decorated;
          callbacks?.onCommitChunk?.(decorated);
        };

        /** @param {string} cleanCommit
         * @param {AvakTimedWord[] | null | undefined} timedWords
         * @param {number} fallbackStartSec
         * @param {number | null} [fallbackEndSec] */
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
            /** @type {string[]} */
            let groupWords = [];
            /** @type {number | null} */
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
