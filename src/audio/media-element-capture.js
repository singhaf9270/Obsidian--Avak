import { WORKLET_CODE } from "./pcm-worklet.js";
import { TARGET_SAMPLE_RATE } from "../constants/app.js";

// A MediaElementAudioSourceNode can only be created once for a media element.
/** @type {WeakMap<HTMLMediaElement, { context: AudioContext; source: MediaElementAudioSourceNode }>} */
const MEDIA_SOURCE_CACHE = new WeakMap();
// Register the worklet module at most once per AudioContext.
/** @type {WeakSet<AudioContext>} */
const WORKLET_LOADED_CONTEXTS = new WeakSet();

/** @param {HTMLMediaElement | null | undefined} mediaEl
 * @returns {boolean} */
function isMediaSameOrigin(mediaEl) {
  const raw = mediaEl?.currentSrc || mediaEl?.src || "";
  if (!raw) return false;
  if (/^(blob|data):/i.test(raw)) return true;
  try {
    return new URL(raw, window.location.href).origin === window.location.origin;
  } catch {
    return false;
  }
}

/** @param {HTMLMediaElement | null | undefined} mediaEl
 * @returns {MediaStream | null} */
function tryCaptureMediaStream(mediaEl) {
  const captureFn = mediaEl?.captureStream || mediaEl?.mozCaptureStream;
  if (typeof captureFn !== "function") return null;
  try {
    const stream = captureFn.call(mediaEl);
    if (
      stream &&
      typeof stream.getAudioTracks === "function" &&
      stream.getAudioTracks().length > 0
    ) {
      return stream;
    }
  } catch {
    // SecurityError (CORS) or unavailable before playback starts.
  }
  return null;
}

export class MediaElementCapture {
  constructor() {
    /** @type {HTMLMediaElement | null} */
    this.mediaEl = null;
    /** @type {AudioContext | null} */
    this.context = null;
    /** @type {MediaElementAudioSourceNode | null} */
    this.source = null;
    /** @type {MediaStreamAudioSourceNode | null} */
    this.streamSource = null;
    /** @type {MediaStream | null} */
    this.captureStream = null;
    /** @type {"stream" | "element" | null} */
    this.captureMode = null;
    /** @type {AudioWorkletNode | null} */
    this.workletNode = null;
    /** @type {AvakFallbackAudioNode | null} */
    this.fallbackNode = null;
    /** @type {GainNode | null} */
    this.silentGain = null;
    /** @type {string | null} */
    this.workletUrl = null;
    this.active = false;
    this.paused = false;
    /** @type {AvakMediaCaptureCallbacks | null} */
    this.callbacks = null;
    this.silentSince = 0;
    this.silenceReported = false;
  }

  /** @param {HTMLMediaElement} mediaEl
   * @param {AvakMediaCaptureCallbacks} [callbacks] */
  async start(mediaEl, callbacks = {}) {
    if (!mediaEl) throw new Error("A video or audio element is required.");
    if (this.active) await this.stop();
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) throw new Error("Web Audio API is not available.");

    this.mediaEl = mediaEl;
    this.callbacks = callbacks;
    this.paused = Boolean(mediaEl.paused);
    this.silentSince = 0;
    this.silenceReported = false;

    /** @type {AudioNode | null} */
    let activeSource = null;

    // 1) Prefer captureStream(): it does NOT hijack or mute the element's native audio.
    const stream = tryCaptureMediaStream(mediaEl);
    if (stream) {
      const context = new AudioCtx({ latencyHint: "interactive" });
      if (context.state === "suspended") await context.resume();
      if (context.state !== "running") {
        try { await context.close(); } catch { /* ignored */ }
        throw new Error(`AudioContext could not start (state: ${context.state}).`);
      }
      this.captureMode = "stream";
      this.captureStream = stream;
      this.context = context;
      this.streamSource = context.createMediaStreamSource(stream);
      activeSource = this.streamSource;
    } else {
      // 2) Fallback to createMediaElementSource() only if cached or guaranteed same-origin.
      let cached = MEDIA_SOURCE_CACHE.get(mediaEl);
      if (!cached) {
        if (!isMediaSameOrigin(mediaEl)) {
          throw new Error(
            mediaEl.paused
              ? "ابتدا فیلم را پخش کنید و دوباره CC را بزنید."
              : "مرورگر اجازه کپچر زنده صدا از این منبع (CORS / app://) را نمی‌دهد؛ برای جلوگیری از قطع صدا، حالت کپچر مستقیم متوقف شد."
          );
        }
        const context = new AudioCtx({ latencyHint: "interactive" });
        if (context.state === "suspended") await context.resume();
        if (context.state !== "running") {
          try { await context.close(); } catch { /* ignored */ }
          throw new Error(`AudioContext could not start (state: ${context.state}).`);
        }
        const source = context.createMediaElementSource(mediaEl);
        // Permanent audible route, independent of the capture nodes.
        source.connect(context.destination);
        cached = { context, source };
        MEDIA_SOURCE_CACHE.set(mediaEl, cached);
      } else if (cached.context.state === "suspended") {
        await cached.context.resume();
        if (cached.context.state !== "running") {
          throw new Error(`AudioContext could not resume (state: ${cached.context.state}).`);
        }
      }

      this.captureMode = "element";
      this.context = cached.context;
      this.source = cached.source;
      activeSource = cached.source;
    }

    try {
      this.silentGain = this.context.createGain();
      this.silentGain.gain.value = 0;
      this.silentGain.connect(this.context.destination);

      if (this.context.audioWorklet && typeof AudioWorkletNode !== "undefined") {
        await this.setupWorklet(callbacks, activeSource);
      } else {
        this.setupScriptProcessorFallback(callbacks, activeSource);
      }
      this.active = true;
      this.paused = Boolean(mediaEl.paused);
      try {
        this.workletNode?.port.postMessage({
          type: "setCaptureEnabled",
          enabled: !this.paused,
        });
      } catch { /* ignored */ }
      return true;
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  /** @param {number} rms */
  checkSilence(rms) {
    if (this.silenceReported || !this.active || this.paused || !this.mediaEl) return;
    const isAudible =
      !this.mediaEl.paused &&
      !this.mediaEl.ended &&
      !this.mediaEl.muted &&
      this.mediaEl.volume > 0.01;
    if (!isAudible || rms > 0.00001) {
      this.silentSince = 0;
      return;
    }
    const now = performance.now();
    if (!this.silentSince) {
      this.silentSince = now;
    } else if (now - this.silentSince >= 3000) {
      this.silenceReported = true;
      this.callbacks?.onError?.(
        new Error("صدایی از ویدیو دریافت نمی‌شود (احتمالاً به‌دلیل محدودیت CORS یا بی‌صدا بودن فایل).")
      );
    }
  }

  /** @param {AvakMediaCaptureCallbacks} callbacks
   * @param {AudioNode} activeSource */
  async setupWorklet(callbacks, activeSource) {
    if (!WORKLET_LOADED_CONTEXTS.has(this.context)) {
      const blob = new Blob([WORKLET_CODE], { type: "application/javascript" });
      this.workletUrl = URL.createObjectURL(blob);
      try {
        await this.context.audioWorklet.addModule(this.workletUrl);
        WORKLET_LOADED_CONTEXTS.add(this.context);
      } finally {
        try { URL.revokeObjectURL(this.workletUrl); } catch { /* ignored */ }
        this.workletUrl = null;
      }
    }

    const directPort = callbacks.directPort || null;
    this.workletNode = new AudioWorkletNode(this.context, "vt-pcm-processor", {
      processorOptions: { targetRate: TARGET_SAMPLE_RATE, chunkSize: directPort ? 512 : 1024 },
    });
    this.workletNode.port.onmessage = (event) => {
      if (!this.active || this.paused) return;
      const rawData = /** @type {unknown} */ (event.data);
      const data = /** @type {{ type?: string; pcm?: Float32Array; rms?: number } | null} */ (rawData);
      if (data?.type === "pcm" && data.pcm instanceof Float32Array) {
        const rms = Number(data.rms) || 0;
        this.checkSilence(rms);
        callbacks.onVolumeLevel?.(rms);
        callbacks.onPcmChunk?.(data.pcm);
      }
    };
    if (directPort) {
      this.workletNode.port.postMessage(
        { type: "setDirectPort", port: directPort, sendToMain: Boolean(callbacks.sendPcmToMain) },
        [directPort]
      );
    }
    activeSource.connect(this.workletNode);
    this.workletNode.connect(this.silentGain);
  }

  /** @param {AvakMediaCaptureCallbacks} callbacks
   * @param {AudioNode} activeSource */
  setupScriptProcessorFallback(callbacks, activeSource) {
    this.fallbackNode = this.context.createScriptProcessor(2048, 1, 1);
    const ratio = this.context.sampleRate / TARGET_SAMPLE_RATE;
    let phase = 0;
    let previous = 0;
    this.fallbackNode.onaudioprocess = (event) => {
      const input = event.inputBuffer.getChannelData(0);
      const output = event.outputBuffer.getChannelData(0);
      output.fill(0);
      if (!this.active || this.paused) return;
      let sum = 0;
      for (let i = 0; i < input.length; i++) sum += input[i] * input[i];
      const rms = Math.sqrt(sum / Math.max(1, input.length));
      this.checkSilence(rms);
      callbacks.onVolumeLevel?.(rms);
      if (Math.abs(ratio - 1) < 0.001) {
        callbacks.onPcmChunk?.(new Float32Array(input));
        return;
      }
      const out = new Float32Array(Math.ceil((input.length + 1) / ratio));
      let count = 0;
      for (let pos = phase; pos < input.length; pos += ratio) {
        const i = Math.floor(pos);
        const frac = pos - i;
        const a = i < 0 ? previous : input[i];
        const b = input[Math.min(i + 1, input.length - 1)];
        out[count++] = a + (b - a) * frac;
      }
      phase = Math.max(0, phase + count * ratio - input.length);
      previous = input[input.length - 1] || 0;
      if (count) callbacks.onPcmChunk?.(out.subarray(0, count));
    };
    activeSource.connect(this.fallbackNode);
    this.fallbackNode.connect(this.silentGain);
  }

  pause() {
    if (!this.active || this.paused) return;
    this.paused = true;
    this.silentSince = 0;
    try { this.workletNode?.port.postMessage({ type: "setCaptureEnabled", enabled: false }); } catch { /* ignored */ }
  }

  resume() {
    if (!this.active || !this.paused) return;
    this.paused = false;
    this.silentSince = 0;
    try { this.workletNode?.port.postMessage({ type: "setCaptureEnabled", enabled: true }); } catch { /* ignored */ }
  }

  async stop() {
    this.active = false;
    this.paused = false;
    this.silentSince = 0;
    this.silenceReported = false;

    const activeSource = this.captureMode === "stream" ? this.streamSource : this.source;

    if (this.workletNode) {
      try { this.workletNode.port.postMessage({ type: "clearDirectPort" }); } catch { /* ignored */ }
      this.workletNode.port.onmessage = null;
      try { activeSource?.disconnect(this.workletNode); } catch { /* ignored */ }
      try { this.workletNode.disconnect(); } catch { /* ignored */ }
      this.workletNode = null;
    }
    if (this.fallbackNode) {
      this.fallbackNode.onaudioprocess = null;
      try { activeSource?.disconnect(this.fallbackNode); } catch { /* ignored */ }
      try { this.fallbackNode.disconnect(); } catch { /* ignored */ }
      this.fallbackNode = null;
    }
    if (this.silentGain) {
      try { this.silentGain.disconnect(); } catch { /* ignored */ }
      this.silentGain = null;
    }
    if (this.workletUrl) {
      try { URL.revokeObjectURL(this.workletUrl); } catch { /* ignored */ }
      this.workletUrl = null;
    }
    if (this.captureMode === "stream") {
      try { this.streamSource?.disconnect(); } catch { /* ignored */ }
      this.streamSource = null;
      this.captureStream = null;
      if (this.context) {
        try { await this.context.close(); } catch { /* ignored */ }
      }
    }
    // In "element" mode, never disconnect cached source or close its context.
    this.source = null;
    this.context = null;
    this.captureMode = null;
    this.callbacks = null;
    this.mediaEl = null;
  }
}
