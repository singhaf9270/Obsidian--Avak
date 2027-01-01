import { WORKLET_CODE } from "./pcm-worklet.js";
import { TARGET_SAMPLE_RATE } from "../constants/app.js";

export class AudioCapture {
  constructor() {
    /** @type {MediaStream | null} */
    this.stream = null;
    /** @type {AudioContext | null} */
    this.context = null;
    /** @type {MediaStreamAudioSourceNode | null} */
    this.source = null;
    /** @type {AudioWorkletNode | null} */
    this.workletNode = null;
    /** @type {GainNode | null} */
    this.silentGain = null;
    /** @type {AvakFallbackAudioNode | null} */
    this.fallbackNode = null;
    /** @type {string | null} */
    this.workletUrl = null;
    this.active = false;
    this.paused = false;
  }

  get isCapturing() {
    return this.active;
  }

  get isPaused() {
    return this.paused;
  }

  /** @param {boolean} enabled */
  setSendPcmToMain(enabled) {
    if (this.workletNode?.port) {
      try {
        this.workletNode.port.postMessage({ type: "setSendToMain", sendToMain: Boolean(enabled) });
      } catch { /* ignored */ }
    }
  }

  async pause() {
    if (!this.active || this.paused) return;
    this.paused = true;
    if (this.context && this.context.state === "running") {
      try { await this.context.suspend(); } catch { /* ignored */ }
    }
  }

  async resume() {
    if (!this.active || !this.paused) return;
    if (this.context && this.context.state === "suspended") {
      try { await this.context.resume(); } catch { /* ignored */ }
    }
    this.paused = false;
  }

  /** @param {AvakAudioCaptureCallbacks} callbacks
   * @param {MediaStream | null} [sourceStream] */
  async start(callbacks, sourceStream = null) {
    if (this.active) return;

    if (!sourceStream && (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia)) {
      throw new Error("Microphone API (getUserMedia) is not available.");
    }

    try {
      // Keep echoCancellation: false (avoids Android VoIP MODE_IN_COMMUNICATION delay),
      // while keeping noiseSuppression: true on mobile too for high Persian recognition accuracy.
      this.stream = sourceStream || await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: false,
          noiseSuppression: true,
          autoGainControl: true,
        },
        video: false,
      });

      // Use native hardware sample rate (never force 16kHz on Android/iOS HAL which adds huge buffer latency)
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      try {
        this.context = new AudioCtx({ latencyHint: "interactive" });
      } catch {
        this.context = new AudioCtx();
      }
      if (this.context.state === "suspended") {
        await this.context.resume();
      }

      this.source = this.context.createMediaStreamSource(this.stream);

      if (this.context.audioWorklet) {
        await this.setupWorklet(callbacks);
      } else {
        this.setupScriptProcessorFallback(callbacks);
      }

      this.paused = false;
      this.active = true;
    } catch (err) {
      await this.stop();
      const error = err instanceof Error ? err : new Error(String(err));
      callbacks.onError?.(error);
      throw error;
    }
  }

  /** @param {AvakAudioCaptureCallbacks} callbacks */
  async setupWorklet(callbacks) {
    if (!this.context || !this.source) return;

    const blob = new Blob([WORKLET_CODE], { type: "application/javascript" });
    this.workletUrl = URL.createObjectURL(blob);
    await this.context.audioWorklet.addModule(this.workletUrl);

    // 512 samples (32ms = exact 1 Silero VAD frame) when streaming directly to Worker (Worker self-batches under load)
    const hasDirectPort = Boolean(callbacks.directPort);
    const liveChunkSize = hasDirectPort ? 512 : 1024;
    this.workletNode = new AudioWorkletNode(this.context, "vt-pcm-processor", {
      processorOptions: { targetRate: TARGET_SAMPLE_RATE, chunkSize: liveChunkSize },
    });

    if (hasDirectPort) {
      this.workletNode.port.postMessage(
        { type: "setDirectPort", port: callbacks.directPort, sendToMain: Boolean(callbacks.sendPcmToMain) },
        [callbacks.directPort]
      );
    }

    this.workletNode.port.onmessage = (event) => {
      if (!this.active || this.paused) return;
      const rawData = /** @type {unknown} */ (event.data);
      const data = /** @type {{ type?: string; pcm?: Float32Array; rms?: number } | null} */ (rawData);
      if (data && data.type === "pcm" && data.pcm instanceof Float32Array) {
        callbacks.onVolumeLevel?.(typeof data.rms === "number" ? data.rms : 0);
        callbacks.onPcmChunk?.(data.pcm);
      }
    };

    this.silentGain = this.context.createGain();
    this.silentGain.gain.value = 0;
    this.source.connect(this.workletNode);
    this.workletNode.connect(this.silentGain);
    this.silentGain.connect(this.context.destination);
  }

  /** @param {AvakAudioCaptureCallbacks} callbacks */
  setupScriptProcessorFallback(callbacks) {
    if (!this.context || !this.source) return;

    this.fallbackNode = this.context.createScriptProcessor(2048, 1, 1);
    const ratio = this.context.sampleRate / TARGET_SAMPLE_RATE;
    let phase = 0;
    let prevSample = 0;

    this.fallbackNode.onaudioprocess = (event) => {
      if (!this.active || this.paused) return;
      const input = event.inputBuffer.getChannelData(0);
      const len = input.length;

      let sumSq = 0;
      for (let i = 0; i < len; i++) {
        sumSq += input[i] * input[i];
      }
      callbacks.onVolumeLevel?.(Math.sqrt(sumSq / len));

      if (Math.abs(ratio - 1) < 0.001) {
        callbacks.onPcmChunk?.(new Float32Array(input));
        return;
      }

      const maxOut = Math.ceil((len - phase) / ratio) + 1;
      const temp = new Float32Array(Math.max(1, maxOut));
      let outIdx = 0;
      let pos = phase;
      while (pos < len) {
        const idx0 = Math.floor(pos);
        const frac = pos - idx0;
        const s0 = idx0 < 0 ? prevSample : input[idx0];
        const s1 = idx0 + 1 < len ? input[idx0 + 1] : input[len - 1];
        temp[outIdx++] = s0 + (s1 - s0) * frac;
        pos += ratio;
      }
      phase = pos - len;
      prevSample = input[len - 1];

      if (outIdx > 0) {
        callbacks.onPcmChunk?.(outIdx === temp.length ? temp : temp.slice(0, outIdx));
      }
    };

    this.source.connect(this.fallbackNode);
    this.fallbackNode.connect(this.context.destination);
  }

  async stop() {
    this.active = false;
    this.paused = false;

    if (this.workletNode) {
      try { this.workletNode.port.postMessage({ type: "clearDirectPort" }); } catch { /* ignored */ }
      this.workletNode.port.onmessage = null;
      try { this.workletNode.disconnect(); } catch { /* ignored */ }
      this.workletNode = null;
    }

    if (this.silentGain) {
      try { this.silentGain.disconnect(); } catch { /* ignored */ }
      this.silentGain = null;
    }

    if (this.fallbackNode) {
      this.fallbackNode.onaudioprocess = null;
      try { this.fallbackNode.disconnect(); } catch { /* ignored */ }
      this.fallbackNode = null;
    }

    if (this.source) {
      try { this.source.disconnect(); } catch { /* ignored */ }
      this.source = null;
    }

    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        try { track.stop(); } catch { /* ignored */ }
      }
      this.stream = null;
    }

    if (this.context) {
      try {
        await this.context.close();
      } catch { /* ignored */ }
      this.context = null;
    }

    if (this.workletUrl) {
      URL.revokeObjectURL(this.workletUrl);
      this.workletUrl = null;
    }
  }
}
