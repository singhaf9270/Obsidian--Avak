import { WORKLET_CODE } from "./pcm-worklet.js";
import { TARGET_SAMPLE_RATE } from "../constants/app.js";

// A MediaElementAudioSourceNode can only be created once for a media element.
// Keep it for the lifetime of the element; only per-session processing nodes are replaced.
const MEDIA_SOURCE_CACHE = new WeakMap();

export class MediaElementCapture {
  constructor() {
    this.mediaEl = null;
    this.context = null;
    this.source = null;
    this.workletNode = null;
    this.fallbackNode = null;
    this.silentGain = null;
    this.workletUrl = null;
    this.active = false;
    this.paused = false;
    this.callbacks = null;
  }

  async start(mediaEl, callbacks = {}) {
    if (!mediaEl) throw new Error("A video or audio element is required.");
    if (this.active) await this.stop();
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) throw new Error("Web Audio API is not available.");

    let cached = MEDIA_SOURCE_CACHE.get(mediaEl);
    if (!cached) {
      const context = new AudioCtx({ latencyHint: "interactive" });
      const source = context.createMediaElementSource(mediaEl);
      // This permanent path is deliberately independent of the capture graph.
      source.connect(context.destination);
      cached = { context, source };
      MEDIA_SOURCE_CACHE.set(mediaEl, cached);
    }
    this.mediaEl = mediaEl;
    this.context = cached.context;
    this.source = cached.source;
    this.callbacks = callbacks;

    try {
      if (this.context.state === "suspended") await this.context.resume();
      if (this.context.audioWorklet && typeof AudioWorkletNode !== "undefined") {
        await this.setupWorklet(callbacks);
      } else {
        this.setupScriptProcessorFallback(callbacks);
      }
      this.active = true;
      this.paused = Boolean(mediaEl.paused);
      return true;
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  async setupWorklet(callbacks) {
    const blob = new Blob([WORKLET_CODE], { type: "application/javascript" });
    this.workletUrl = URL.createObjectURL(blob);
    await this.context.audioWorklet.addModule(this.workletUrl);
    const directPort = callbacks.directPort || null;
    this.workletNode = new AudioWorkletNode(this.context, "vt-pcm-processor", {
      processorOptions: { targetRate: TARGET_SAMPLE_RATE, chunkSize: directPort ? 512 : 1024 },
    });
    this.workletNode.port.onmessage = (event) => {
      if (!this.active || this.paused) return;
      const data = event.data;
      if (data?.type === "pcm" && data.pcm instanceof Float32Array) {
        callbacks.onVolumeLevel?.(Number(data.rms) || 0);
        callbacks.onPcmChunk?.(data.pcm);
      }
    };
    if (directPort) {
      this.workletNode.port.postMessage(
        { type: "setDirectPort", port: directPort, sendToMain: Boolean(callbacks.sendPcmToMain) },
        [directPort]
      );
    }
    this.source.connect(this.workletNode);
    // The element's audible route remains source -> context.destination.
    // The worklet output is intentionally silent and only keeps processing alive.
    this.workletNode.connect(this.context.destination);
    this.workletNode.port.postMessage({ type: "setCaptureEnabled", enabled: !this.paused });
  }

  setupScriptProcessorFallback(callbacks) {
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
      callbacks.onVolumeLevel?.(Math.sqrt(sum / Math.max(1, input.length)));
      if (Math.abs(ratio - 1) < 0.001) {
        callbacks.onPcmChunk?.(new Float32Array(input));
        return;
      }
      const out = new Float32Array(Math.ceil((input.length + 1) / ratio));
      let count = 0;
      for (let pos = phase; pos < input.length; pos += ratio) {
        const i = Math.floor(pos), frac = pos - i;
        const a = i < 0 ? previous : input[i];
        const b = input[Math.min(i + 1, input.length - 1)];
        out[count++] = a + (b - a) * frac;
      }
      phase = Math.max(0, phase + count * ratio - input.length);
      previous = input[input.length - 1] || 0;
      if (count) callbacks.onPcmChunk?.(out.subarray(0, count));
    };
    this.source.connect(this.fallbackNode);
    this.fallbackNode.connect(this.context.destination);
  }

  pause() {
    if (!this.active || this.paused) return;
    this.paused = true;
    try { this.workletNode?.port.postMessage({ type: "setCaptureEnabled", enabled: false }); } catch { /* ignored */ }
  }

  resume() {
    if (!this.active || !this.paused) return;
    this.paused = false;
    try { this.workletNode?.port.postMessage({ type: "setCaptureEnabled", enabled: true }); } catch { /* ignored */ }
  }

  async stop() {
    this.active = false;
    this.paused = false;
    if (this.workletNode) {
      try { this.workletNode.port.postMessage({ type: "clearDirectPort" }); } catch { /* ignored */ }
      this.workletNode.port.onmessage = null;
      try { this.source?.disconnect(this.workletNode); } catch { /* ignored */ }
      try { this.workletNode.disconnect(); } catch { /* ignored */ }
      this.workletNode = null;
    }
    if (this.fallbackNode) {
      this.fallbackNode.onaudioprocess = null;
      try { this.source?.disconnect(this.fallbackNode); } catch { /* ignored */ }
      try { this.fallbackNode.disconnect(); } catch { /* ignored */ }
      this.fallbackNode = null;
    }
    if (this.workletUrl) {
      try { URL.revokeObjectURL(this.workletUrl); } catch { /* ignored */ }
      this.workletUrl = null;
    }
    this.callbacks = null;
    this.mediaEl = null;
    // Do not disconnect the cached source or close its context: either would mute the video.
  }
}
