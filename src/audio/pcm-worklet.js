export const WORKLET_CODE = `
class PcmDownsampleProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.targetRate = (options.processorOptions && options.processorOptions.targetRate) || 16000;
    this.chunkSize = (options.processorOptions && options.processorOptions.chunkSize) || 512;
    this.ringSize = Math.max(8192, this.chunkSize * 8);
    this.ring = new Float32Array(this.ringSize);
    this.writePos = 0;
    this.readPos = 0;
    this.buffered = 0;
    this.phase = 0;
    this.prevSample = 0;
    this.rmsSumSq = 0;
    this.rmsCount = 0;
    this.directPort = null;
    this.sendToMain = true;
    this.captureEnabled = true;
    this.port.onmessage = (ev) => {
      const d = ev.data;
      if (!d) return;
      if (d.type === "setDirectPort") {
        this.directPort = d.port || null;
        this.sendToMain = Boolean(d.sendToMain);
      } else if (d.type === "setSendToMain") {
        this.sendToMain = Boolean(d.sendToMain);
      } else if (d.type === "setCaptureEnabled") {
        this.captureEnabled = Boolean(d.enabled);
      } else if (d.type === "clearDirectPort") {
        if (this.directPort) {
          try { this.directPort.close(); } catch { /* ignored */ }
          this.directPort = null;
        }
        this.sendToMain = true;
      }
    };
  }

  pushSample(sample) {
    this.ring[this.writePos] = sample;
    this.writePos = (this.writePos + 1) % this.ringSize;
    if (this.buffered < this.ringSize) {
      this.buffered++;
    } else {
      this.readPos = (this.readPos + 1) % this.ringSize;
    }
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0] || input[0].length === 0) {
      return true;
    }

    const channel = input[0];
    const len = channel.length;
    if (!this.captureEnabled) return true;
    const ratio = sampleRate / this.targetRate;

    if (this.sendToMain) {
      for (let i = 0; i < len; i++) {
        this.rmsSumSq += channel[i] * channel[i];
      }
      this.rmsCount += len;
    }

    if (Math.abs(ratio - 1) < 0.001) {
      for (let i = 0; i < len; i++) {
        this.pushSample(channel[i]);
      }
    } else {
      let pos = this.phase;
      while (pos < len) {
        const idx0 = Math.floor(pos);
        const frac = pos - idx0;
        const s0 = idx0 < 0 ? this.prevSample : channel[idx0];
        const s1 = idx0 + 1 < len ? channel[idx0 + 1] : channel[len - 1];
        this.pushSample(s0 + (s1 - s0) * frac);
        pos += ratio;
      }
      this.phase = pos - len;
      this.prevSample = channel[len - 1];
    }

    while (this.buffered >= this.chunkSize) {
      const chunk = new Float32Array(this.chunkSize);
      const firstPart = Math.min(this.chunkSize, this.ringSize - this.readPos);
      chunk.set(this.ring.subarray(this.readPos, this.readPos + firstPart), 0);
      if (firstPart < this.chunkSize) {
        chunk.set(this.ring.subarray(0, this.chunkSize - firstPart), firstPart);
      }
      this.readPos = (this.readPos + this.chunkSize) % this.ringSize;
      this.buffered -= this.chunkSize;

      if (this.directPort) {
        if (this.sendToMain) {
          const copyForMain = new Float32Array(chunk);
          const rms = this.rmsCount > 0 ? Math.sqrt(this.rmsSumSq / this.rmsCount) : 0;
          this.rmsSumSq = 0;
          this.rmsCount = 0;
          this.port.postMessage({ type: "pcm", pcm: copyForMain, rms }, [copyForMain.buffer]);
        }
        this.directPort.postMessage(chunk, [chunk.buffer]);
      } else {
        const rms = this.rmsCount > 0 ? Math.sqrt(this.rmsSumSq / this.rmsCount) : 0;
        this.rmsSumSq = 0;
        this.rmsCount = 0;
        this.port.postMessage({ type: "pcm", pcm: chunk, rms }, [chunk.buffer]);
      }
    }

    return true;
  }
}
registerProcessor("vt-pcm-processor", PcmDownsampleProcessor);
`;
