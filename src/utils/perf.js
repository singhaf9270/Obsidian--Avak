export const PERF_BENCHMARK_KEY = "avak:last-benchmark";

/** @type {ObsidianApp | null} */
let _perfApp = null;

/** @param {ObsidianApp | null} app */
export function setPerfApp(app) {
  _perfApp = app || null;
}

/** @param {string} key
 * @param {unknown} value
 * @param {ObsidianApp | null} [app] */
function saveVaultStorage(key, value, app = _perfApp) {
  try {
    if (app && typeof app.saveLocalStorage === "function") {
      app.saveLocalStorage(key, value);
    }
  } catch { /* ignored */ }
}

/** @param {string} key
 * @param {ObsidianApp | null} [app]
 * @returns {Record<string, unknown> | null} */
function loadVaultStorage(key, app = _perfApp) {
  try {
    if (app && typeof app.loadLocalStorage === "function") {
      const raw = app.loadLocalStorage(key);
      if (raw === null || raw === undefined) return null;
      const parsed = typeof raw === "string" ? /** @type {unknown} */ (JSON.parse(raw)) : raw;
      return parsed && typeof parsed === "object" ? /** @type {Record<string, unknown>} */ (parsed) : null;
    }
  } catch { /* ignored */ }
  return null;
}

/** @param {AvakPerfReport} report
 * @param {ObsidianApp | null} [app] */
export function saveLastBenchmark(report, app = _perfApp) {
  saveVaultStorage(PERF_BENCHMARK_KEY, report, app);
}

/** @param {ObsidianApp | null} [app]
 * @returns {AvakPerfReport | null} */
export function loadLastBenchmark(app = _perfApp) {
  return /** @type {AvakPerfReport | null} */ (loadVaultStorage(PERF_BENCHMARK_KEY, app));
}

export class PerformanceTracker {
  /** @param {{ fileName?: string; engineMode?: string; processingMode?: string; resampler?: string }} [meta] */
  constructor(meta = {}) {
    this.meta = meta;
    this.startedAt = performance.now();
    this.decodeStart = 0;
    this.decodeMs = 0;
    this.transcribeStart = 0;
    this.transcribeMs = 0;
    this.chunkCount = 0;
    this.totalChunkMs = 0;
    this.maxChunkMs = 0;
    this.yieldMsTotal = 0;
    this.peakHeapMb = this.readHeapMb();
  }

  readHeapMb() {
    try {
      const mem = performance && performance.memory;
      if (mem && Number.isFinite(mem.usedJSHeapSize)) {
        return Number((mem.usedJSHeapSize / 1048576).toFixed(1));
      }
    } catch { /* ignored */ }
    return null;
  }

  sampleHeap() {
    const cur = this.readHeapMb();
    if (cur !== null && (this.peakHeapMb === null || cur > this.peakHeapMb)) {
      this.peakHeapMb = cur;
    }
  }

  startDecode() { this.decodeStart = performance.now(); }
  endDecode() {
    if (this.decodeStart) this.decodeMs = Math.round(performance.now() - this.decodeStart);
    this.sampleHeap();
  }

  startTranscribe() { this.transcribeStart = performance.now(); }
  /** @param {number} ms
   * @param {number} [yieldMs] */
  recordChunk(ms, yieldMs = 0) {
    this.chunkCount++;
    this.totalChunkMs += ms;
    if (ms > this.maxChunkMs) this.maxChunkMs = ms;
    this.yieldMsTotal += yieldMs;
    if (this.chunkCount % 20 === 0) this.sampleHeap();
  }

  /** @param {number} audioDurationSec
   * @returns {AvakPerfReport} */
  finish(audioDurationSec) {
    const now = performance.now();
    this.transcribeMs = this.transcribeStart ? Math.round(now - this.transcribeStart) : 0;
    const totalMs = Math.round(now - this.startedAt);
    this.sampleHeap();
    const safeDur = Math.max(0.1, Number(audioDurationSec) || 0.1);
    const rtf = Number(((totalMs / 1000) / safeDur).toFixed(3));
    const report = {
      fileName: this.meta.fileName || "audio",
      engineMode: this.meta.engineMode || "offline",
      processingMode: this.meta.processingMode || "performance",
      resampler: this.meta.resampler || "native",
      audioDurationSec: Math.round(safeDur),
      decodeMs: this.decodeMs,
      transcribeMs: this.transcribeMs,
      totalMs,
      rtf,
      chunkCount: this.chunkCount,
      avgChunkMs: this.chunkCount ? Number((this.totalChunkMs / this.chunkCount).toFixed(1)) : 0,
      maxChunkMs: Math.round(this.maxChunkMs),
      yieldMsTotal: Math.round(this.yieldMsTotal),
      peakHeapMb: this.peakHeapMb,
      savedAt: Date.now(),
    };
    saveLastBenchmark(report);
    return report;
  }
}

export const FILE_CHECKPOINT_KEY = "avak:last-file-checkpoint";

/** @param {AvakFileCheckpoint} data
 * @param {ObsidianApp | null} [app] */
export function saveFileCheckpoint(data, app = _perfApp) {
  try {
    const payload = { ...data };
    if (typeof payload.transcript === "string" && payload.transcript.length > 180000) {
      payload.transcript = payload.transcript.slice(-180000);
      payload.transcriptTruncated = true;
    }
    saveVaultStorage(FILE_CHECKPOINT_KEY, payload, app);
  } catch { /* ignored */ }
}

/** @param {ObsidianApp | null} [app]
 * @returns {AvakFileCheckpoint | null} */
export function loadFileCheckpoint(app = _perfApp) {
  return /** @type {AvakFileCheckpoint | null} */ (loadVaultStorage(FILE_CHECKPOINT_KEY, app));
}

/** @param {ObsidianApp | null} [app] */
export function clearFileCheckpoint(app = _perfApp) {
  saveVaultStorage(FILE_CHECKPOINT_KEY, null, app);
}
