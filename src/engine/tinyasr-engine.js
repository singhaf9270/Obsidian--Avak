import { TARGET_SAMPLE_RATE } from "../constants/app.js";
import { WORKER_SCRIPT } from "./tinyasr-worker.js";

/** @param {ArrayBuffer | ArrayBufferView} input
 * @returns {ArrayBuffer} */
export function toArrayBuffer(input) {
  if (input instanceof ArrayBuffer) return input;
  if (ArrayBuffer.isView(input)) {
    if (input.byteOffset === 0 && input.byteLength === input.buffer.byteLength) return input.buffer;
    return input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength);
  }
  throw new Error("Expected ArrayBuffer or typed array.");
}

export class TinyAsrEngine {
  constructor() {
    this._state = "unloaded";
    /** @type {Worker | null} */
    this.worker = null;
    /** @type {string | null} */
    this.workerUrl = null;
    /** @type {Set<(event: AvakEngineEvent) => void>} */
    this.listeners = new Set();
    /** @type {(() => void) | null} */
    this.pendingResolve = null;
    /** @type {((err: Error) => void) | null} */
    this.pendingReject = null;
    /** @type {number | null} */
    this.pendingTimer = null;
    /** @type {string | null} */
    this.loadedModelKey = null;
    /** @type {string[]} */
    this.loadedLangs = [];
    this.isLivePushing = false;
    /** @type {Float32Array[]} */
    this.liveQueue = [];
    this.liveQueuedSamples = 0;
  }

  get state() {
    return this._state;
  }

  /** @param {ArrayBuffer} wasmBuffer
   * @param {ArrayBuffer} modelBuffer
   * @param {ArrayBuffer} vadBuffer
   * @param {string} [modelKey] */
  async load(wasmBuffer, modelBuffer, vadBuffer, modelKey = "") {
    if (this._state === "ready" && this.loadedModelKey === modelKey) return;
    if (this._state === "listening") await this.forceReset();

    await this.dispose();
    this._state = "loading";

    const blob = new Blob([WORKER_SCRIPT], { type: "application/javascript" });
    this.workerUrl = URL.createObjectURL(blob);
    this.worker = new Worker(this.workerUrl);

    this.worker.onmessage = (ev) => {
      const rawData = /** @type {unknown} */ (ev.data);
      const data = /** @type {{ type?: string; events?: AvakEngineEvent[]; event?: AvakEngineEvent; ack?: boolean; message?: string; langs?: string[] }} */ (rawData);
      if (data.type === "loaded") {
        this.loadedLangs = Array.isArray(data.langs) ? data.langs : [];
        this._state = "ready";
        this.resolvePending();
      } else if (data.type === "started") {
        this._state = "listening";
        this.resolvePending();
      } else if (data.type === "stopped") {
        if (Array.isArray(data.events) && data.events.length) {
          for (const evItem of data.events) {
            for (const listener of this.listeners) listener(evItem);
          }
        }
        this._state = "ready";
        this.resolvePending();
      } else if (data.type === "push_result") {
        // Kick off next queued push BEFORE running UI listeners so Worker never sits idle waiting on DOM/CM6
        if (data.ack && !this.pendingResolve) {
          this.isLivePushing = false;
          this.flushLiveQueue();
        }
        if (Array.isArray(data.events) && data.events.length) {
          for (const evItem of data.events) {
            for (const listener of this.listeners) listener(evItem);
          }
        }
        if (data.ack && this.pendingResolve) {
          this.resolvePending();
        }
      } else if (data.type === "pushed") {
        if (this.pendingResolve) {
          this.resolvePending();
        } else {
          this.isLivePushing = false;
          this.flushLiveQueue();
        }
      } else if (data.type === "event" && data.event) {
        for (const listener of this.listeners) listener(data.event);
      } else if (data.type === "error") {
        const err = new Error(data.message || "TinyASR Worker error");
        if (this.pendingReject) {
          this.rejectPending(err);
        } else {
          for (const listener of this.listeners) {
            listener({ type: "error", text: "", errorMessage: err.message });
          }
        }
      }
    };

    this.worker.onerror = (ev) => {
      const err = new Error(ev.message || "TinyASR Worker crashed");
      this._state = "error";
      this.rejectPending(err);
    };

    // IndexedDB returns fresh ArrayBuffers; transfer directly without extra 33MB RAM copy
    const wasmCopy = toArrayBuffer(wasmBuffer);
    const modelCopy = toArrayBuffer(modelBuffer);
    const vadCopy = toArrayBuffer(vadBuffer);

    await this.sendAndWait(
      { type: "load", wasm: wasmCopy, model: modelCopy, vad: vadCopy },
      [wasmCopy, modelCopy, vadCopy]
    );
    this.loadedModelKey = modelKey;
  }

  clearLiveQueue() {
    this.liveQueue.length = 0;
    this.liveQueuedSamples = 0;
    this.isLivePushing = false;
  }

  /** @param {string} language */
  async startStream(language) {
    if (this._state !== "ready") throw new Error("TinyASR engine is not loaded.");
    this.clearLiveQueue();
    // tinyasr v10 accepts exactly ONE language code per session: a list such as
    // "fa,en" makes tinyasr_session_new fail. The bilingual "en-fa" option uses
    // the Persian model, which handles English words inside Persian speech.
    const langParam = language === "en-fa" ? "fa" : language;
    await this.sendAndWait({ type: "start", lang: langParam });
  }

  /** @param {MessagePort} port
   * @returns {boolean} */
  attachDirectAudioPort(port) {
    if (!this.worker || !port) return false;
    try {
      this.worker.postMessage({ type: "attachAudioPort", port }, [port]);
      return true;
    } catch {
      return false;
    }
  }

  detachDirectAudioPort() {
    if (!this.worker) return;
    try {
      this.worker.postMessage({ type: "detachAudioPort" });
    } catch { /* ignored */ }
  }

  /** @param {Float32Array} pcm16kMono */
  pushAudioChunk(pcm16kMono) {
    if (this._state !== "listening" || !this.worker) return;
    // Keep fallback queue capped at 1.5s so short Persian syllables are never dropped on CPU spikes
    const MAX_QUEUED_SAMPLES = Math.floor(TARGET_SAMPLE_RATE * 1.5);
    if (this.liveQueuedSamples + pcm16kMono.length > MAX_QUEUED_SAMPLES) {
      while (this.liveQueue.length > 0 && this.liveQueuedSamples + pcm16kMono.length > MAX_QUEUED_SAMPLES) {
        const dropped = this.liveQueue.shift();
        this.liveQueuedSamples -= dropped.length;
      }
    }
    this.liveQueue.push(pcm16kMono);
    this.liveQueuedSamples += pcm16kMono.length;
    if (!this.isLivePushing) {
      this.flushLiveQueue();
    }
  }

  flushLiveQueue() {
    if (this._state !== "listening" || !this.worker || this.isLivePushing || this.liveQueue.length === 0) return;
    /** @type {Float32Array} */
    let merged;
    if (this.liveQueue.length === 1) {
      merged = this.liveQueue.shift();
    } else {
      merged = new Float32Array(this.liveQueuedSamples);
      let offset = 0;
      for (const part of this.liveQueue) {
        merged.set(part, offset);
        offset += part.length;
      }
      this.liveQueue.length = 0;
    }
    this.liveQueuedSamples = 0;
    this.isLivePushing = true;
    this.worker.postMessage({ type: "push", pcm: merged, ack: true }, [merged.buffer]);
  }

  /** @param {Float32Array} pcm16kMono
   * @param {number} [timeoutMs] */
  async pushAudioChunkAndWait(pcm16kMono, timeoutMs = 60000) {
    if (this._state !== "listening" || !this.worker) return;
    await this.sendAndWait(
      { type: "push", pcm: pcm16kMono, ack: true },
      [pcm16kMono.buffer],
      timeoutMs
    );
  }

  /** @param {number} [timeoutMs] */
  async stopStream(timeoutMs = 2500) {
    this.clearLiveQueue();
    if (!this.worker) {
      this._state = "unloaded";
      return;
    }
    if (this._state !== "listening") return;
    try {
      await this.sendAndWait({ type: "stop" }, null, timeoutMs);
    } catch {
      await this.forceReset();
    }
  }

  async forceReset() {
    await this.dispose();
  }

  /** @param {(event: AvakEngineEvent) => void} listener
   * @returns {() => void} */
  onResult(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async dispose() {
    this.clearLiveQueue();
    this.clearPendingTimer();
    this.rejectPending(new Error("Engine disposed"));
    if (this.worker) {
      try {
        this.worker.onmessage = null;
        this.worker.onerror = null;
        this.worker.terminate();
      } catch { /* ignored */ }
      this.worker = null;
    }
    if (this.workerUrl) {
      try { URL.revokeObjectURL(this.workerUrl); } catch { /* ignored */ }
      this.workerUrl = null;
    }
    this.listeners.clear();
    this.loadedModelKey = null;
    this.loadedLangs = [];
    this._state = "unloaded";
  }

  clearPendingTimer() {
    if (this.pendingTimer !== null) {
      window.clearTimeout(this.pendingTimer);
      this.pendingTimer = null;
    }
  }

  /** @param {Record<string, unknown>} message
   * @param {Transferable[] | null} [transfer]
   * @param {number} [timeoutMs]
   * @returns {Promise<void>} */
  sendAndWait(message, transfer, timeoutMs = 20000) {
    return new Promise((resolve, reject) => {
      if (!this.worker) {
        reject(new Error("Worker is not initialized."));
        return;
      }
      this.clearPendingTimer();
      this.pendingResolve = resolve;
      this.pendingReject = reject;

      this.pendingTimer = window.setTimeout(() => {
        this.pendingResolve = null;
        this.pendingReject = null;
        reject(new Error("TinyASR worker timed out."));
      }, timeoutMs);

      try {
        if (transfer) this.worker.postMessage(message, transfer);
        else this.worker.postMessage(message);
      } catch (err) {
        this.clearPendingTimer();
        this.pendingResolve = null;
        this.pendingReject = null;
        reject(err);
      }
    });
  }

  resolvePending() {
    this.clearPendingTimer();
    const r = this.pendingResolve;
    this.pendingResolve = null;
    this.pendingReject = null;
    if (r) r();
  }

  /** @param {Error} err */
  rejectPending(err) {
    this.clearPendingTimer();
    const r = this.pendingReject;
    this.pendingResolve = null;
    this.pendingReject = null;
    if (r) r(err);
  }
}
