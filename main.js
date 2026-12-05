/*
 * Avak for Obsidian (v0.9.0)
 * Offline, live speech-to-text powered by TinyASR (https://github.com/dkaraush/tinyasr)
 * License: GPL-3.0-or-later
 */
"use strict";

const {
  MarkdownView,
  Modal,
  Notice,
  Plugin,
  PluginSettingTab,
  Setting,
  normalizePath,
} = require("obsidian");

// ============================================================================
// 1. AudioCapture (Web Audio API + Inline AudioWorklet -> 16kHz Mono Float32)
// ============================================================================

const TARGET_SAMPLE_RATE = 16000;

const WORKLET_CODE = `
class PcmDownsampleProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.targetRate = (options.processorOptions && options.processorOptions.targetRate) || 16000;
    this.buffer = [];
    this.chunkSize = 1600;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0] || input[0].length === 0) {
      return true;
    }

    const channel = input[0];
    const ratio = sampleRate / this.targetRate;

    let sumSq = 0;
    for (let i = 0; i < channel.length; i++) {
      sumSq += channel[i] * channel[i];
    }
    const rms = Math.sqrt(sumSq / channel.length);

    if (Math.abs(ratio - 1) < 0.001) {
      for (let i = 0; i < channel.length; i++) {
        this.buffer.push(channel[i]);
      }
    } else {
      const outLen = Math.floor(channel.length / ratio);
      for (let i = 0; i < outLen; i++) {
        const idx = i * ratio;
        const idx0 = Math.floor(idx);
        const idx1 = Math.min(idx0 + 1, channel.length - 1);
        const frac = idx - idx0;
        const sample = channel[idx0] * (1 - frac) + channel[idx1] * frac;
        this.buffer.push(sample);
      }
    }

    while (this.buffer.length >= this.chunkSize) {
      const chunk = new Float32Array(this.buffer.splice(0, this.chunkSize));
      this.port.postMessage({ type: "pcm", pcm: chunk, rms }, [chunk.buffer]);
    }

    return true;
  }
}
registerProcessor("vt-pcm-processor", PcmDownsampleProcessor);
`;

function encodeWavFromChunks(chunks, sampleRate = TARGET_SAMPLE_RATE, maxSeconds = 7200) {
  const maxSamples = sampleRate * maxSeconds;
  const normalizedChunks = [];
  let totalSamples = 0;

  for (const ch of chunks) {
    if (!ch || !ch.length) continue;
    const remaining = maxSamples - totalSamples;
    if (remaining <= 0) break;
    if (ch.length <= remaining) {
      normalizedChunks.push(ch);
      totalSamples += ch.length;
    } else {
      normalizedChunks.push(ch.subarray(0, remaining));
      totalSamples += remaining;
      break;
    }
  }

  const dataByteLength = totalSamples * 2;
  const buffer = new ArrayBuffer(44 + dataByteLength);
  const view = new DataView(buffer);

  const writeString = (offset, str) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeString(0, "RIFF");
  view.setUint32(4, 36 + dataByteLength, true);
  writeString(8, "WAVE");
  writeString(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeString(36, "data");
  view.setUint32(40, dataByteLength, true);

  let offset = 44;
  for (const ch of normalizedChunks) {
    for (let i = 0; i < ch.length; i++) {
      const s = Math.max(-1, Math.min(1, ch[i]));
      const int16 = s < 0 ? s * 0x8000 : s * 0x7fff;
      view.setInt16(offset, int16, true);
      offset += 2;
    }
  }

  return buffer;
}

class AudioCapture {
  constructor() {
    this.stream = null;
    this.context = null;
    this.source = null;
    this.workletNode = null;
    this.silentGain = null;
    this.fallbackNode = null;
    this.workletUrl = null;
    this.active = false;
  }

  get isCapturing() {
    return this.active;
  }

  async start(callbacks) {
    if (this.active) return;

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error("Microphone API (getUserMedia) is not available.");
    }

    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
        video: false,
      });

      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      this.context = new AudioCtx();
      if (this.context.state === "suspended") {
        await this.context.resume();
      }

      this.source = this.context.createMediaStreamSource(this.stream);

      if (this.context.audioWorklet) {
        await this.setupWorklet(callbacks);
      } else {
        this.setupScriptProcessorFallback(callbacks);
      }

      this.active = true;
    } catch (err) {
      await this.stop();
      const error = err instanceof Error ? err : new Error(String(err));
      callbacks.onError?.(error);
      throw error;
    }
  }

  async setupWorklet(callbacks) {
    if (!this.context || !this.source) return;

    const blob = new Blob([WORKLET_CODE], { type: "application/javascript" });
    this.workletUrl = URL.createObjectURL(blob);
    await this.context.audioWorklet.addModule(this.workletUrl);

    this.workletNode = new AudioWorkletNode(this.context, "vt-pcm-processor", {
      processorOptions: { targetRate: TARGET_SAMPLE_RATE },
    });

    this.workletNode.port.onmessage = (event) => {
      if (!this.active) return;
      const data = event.data;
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

  setupScriptProcessorFallback(callbacks) {
    if (!this.context || !this.source) return;

    this.fallbackNode = this.context.createScriptProcessor(4096, 1, 1);
    const ratio = this.context.sampleRate / TARGET_SAMPLE_RATE;

    this.fallbackNode.onaudioprocess = (event) => {
      if (!this.active) return;
      const input = event.inputBuffer.getChannelData(0);

      let sumSq = 0;
      for (let i = 0; i < input.length; i++) {
        sumSq += input[i] * input[i];
      }
      callbacks.onVolumeLevel?.(Math.sqrt(sumSq / input.length));

      const outLen = Math.floor(input.length / ratio);
      const output = new Float32Array(outLen);
      for (let i = 0; i < outLen; i++) {
        const idx = i * ratio;
        const idx0 = Math.floor(idx);
        const idx1 = Math.min(idx0 + 1, input.length - 1);
        const frac = idx - idx0;
        output[i] = input[idx0] * (1 - frac) + input[idx1] * frac;
      }

      callbacks.onPcmChunk?.(output);
    };

    this.source.connect(this.fallbackNode);
    this.fallbackNode.connect(this.context.destination);
  }

  async stop() {
    this.active = false;

    if (this.workletNode) {
      this.workletNode.port.onmessage = null;
      try { this.workletNode.disconnect(); } catch (_) {}
      this.workletNode = null;
    }

    if (this.silentGain) {
      try { this.silentGain.disconnect(); } catch (_) {}
      this.silentGain = null;
    }

    if (this.fallbackNode) {
      this.fallbackNode.onaudioprocess = null;
      try { this.fallbackNode.disconnect(); } catch (_) {}
      this.fallbackNode = null;
    }

    if (this.source) {
      try { this.source.disconnect(); } catch (_) {}
      this.source = null;
    }

    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        try { track.stop(); } catch (_) {}
      }
      this.stream = null;
    }

    if (this.context) {
      try {
        await this.context.close();
      } catch (_) {}
      this.context = null;
    }

    if (this.workletUrl) {
      URL.revokeObjectURL(this.workletUrl);
      this.workletUrl = null;
    }
  }
}

// ============================================================================
// 2. ModelManager (IndexedDB Offline Asset Storage + Streaming Progress)
// ============================================================================

const DB_NAME = "obsidian-voice-type-assets";
const DB_VERSION = 1;
const STORE_NAME = "assets";
const REPO_RAW = "https://raw.githubusercontent.com/dkaraush/tinyasr/main";

const TINYASR_ASSETS = {
  wasm: {
    id: "tinyasr.wasm", label: "TinyASR WebAssembly Engine", labelFa: "موتور WebAssembly تاینی‌ای‌اس‌آر",
    url: `${REPO_RAW}/web/tinyasr.wasm`, gzipped: false, approxBytes: 1500000,
  },
  vad: {
    id: "silero_vad.onnx", label: "Silero VAD", labelFa: "تشخیص فعالیت صوتی Silero",
    url: `${REPO_RAW}/models/silero_vad.onnx.gz`, gzipped: true, approxBytes: 1800000,
  },
  "en-fa": { id: "en-fa.tzf", label: "Persian / English", labelFa: "فارسی / انگلیسی", url: `${REPO_RAW}/models/en-fa.tzf.gz`, gzipped: true, approxBytes: 30100000 },
  "en-ru-uk": { id: "en-ru-uk.tzf", label: "English / Russian / Ukrainian", labelFa: "انگلیسی / روسی / اوکراینی", url: `${REPO_RAW}/models/en-ru-uk.tzf.gz`, gzipped: true, approxBytes: 33500000 },
  "en-es-it-pt": { id: "en-es-it-pt.tzf", label: "English / Spanish / Italian / Portuguese", labelFa: "انگلیسی / اسپانیایی / ایتالیایی / پرتغالی", url: `${REPO_RAW}/models/en-es-it-pt.tzf.gz`, gzipped: true, approxBytes: 32200000 },
  uz: { id: "uz.tzf", label: "Uzbek", labelFa: "ازبکی", url: `${REPO_RAW}/models/uz.tzf.gz`, gzipped: true, approxBytes: 34200000 },
  "en-km": { id: "en-km.tzf", label: "English / Khmer", labelFa: "انگلیسی / خمری", url: `${REPO_RAW}/models/en-km.tzf.gz`, gzipped: true, approxBytes: 30100000 },
  ar: { id: "ar.tzf", label: "Arabic", labelFa: "عربی", url: `${REPO_RAW}/models/ar.tzf.gz`, gzipped: true, approxBytes: 31300000 },
  "id-ms": { id: "id-ms.tzf", label: "Indonesian / Malay", labelFa: "اندونزیایی / مالایی", url: `${REPO_RAW}/models/id-ms.tzf.gz`, gzipped: true, approxBytes: 31400000 },
  "fr-de": { id: "fr-de.tzf", label: "French / German", labelFa: "فرانسوی / آلمانی", url: `${REPO_RAW}/models/fr-de.tzf.gz`, gzipped: true, approxBytes: 32300000 },
  zh: { id: "zh.tzf", label: "Chinese", labelFa: "چینی", url: `${REPO_RAW}/models/zh.tzf.gz`, gzipped: true, approxBytes: 37200000 },
  "tr-az": { id: "tr-az.tzf", label: "Turkish / Azerbaijani", labelFa: "ترکی / آذربایجانی", url: `${REPO_RAW}/models/tr-az.tzf.gz`, gzipped: true, approxBytes: 31400000 },
  "hi-mr-ur": { id: "hi-mr-ur.tzf", label: "Hindi / Marathi / Urdu", labelFa: "هندی / مراتی / اردو", url: `${REPO_RAW}/models/hi-mr-ur.tzf.gz`, gzipped: true, approxBytes: 31900000 },
  "pl-cs-sk": { id: "pl-cs-sk.tzf", label: "Polish / Czech / Slovak", labelFa: "لهستانی / چکی / اسلواکی", url: `${REPO_RAW}/models/pl-cs-sk.tzf.gz`, gzipped: true, approxBytes: 31800000 },
};

const LANGUAGE_MODEL_MAP = {
  fa: "en-fa", en: "en-fa", "en-fa": "en-fa",
  ru: "en-ru-uk", uk: "en-ru-uk",
  es: "en-es-it-pt", it: "en-es-it-pt", pt: "en-es-it-pt",
  uz: "uz", km: "en-km", ar: "ar", id: "id-ms", ms: "id-ms",
  fr: "fr-de", de: "fr-de", zh: "zh", tr: "tr-az", az: "tr-az",
  hi: "hi-mr-ur", mr: "hi-mr-ur", ur: "hi-mr-ur",
  pl: "pl-cs-sk", cs: "pl-cs-sk", sk: "pl-cs-sk",
};

const LANGUAGE_LABELS = {
  fa: ["فارسی", "Persian"], en: ["انگلیسی", "English"], "en-fa": ["دوزبانه فارسی و انگلیسی", "Persian + English"],
  ru: ["روسی", "Russian"], uk: ["اوکراینی", "Ukrainian"], es: ["اسپانیایی", "Spanish"], it: ["ایتالیایی", "Italian"], pt: ["پرتغالی", "Portuguese"],
  uz: ["ازبکی", "Uzbek"], km: ["خمری", "Khmer"], ar: ["عربی", "Arabic"], id: ["اندونزیایی", "Indonesian"], ms: ["مالایی", "Malay"],
  fr: ["فرانسوی", "French"], de: ["آلمانی", "German"], zh: ["چینی", "Chinese"], tr: ["ترکی", "Turkish"], az: ["آذربایجانی", "Azerbaijani"],
  hi: ["هندی", "Hindi"], mr: ["مراتی", "Marathi"], ur: ["اردو", "Urdu"], pl: ["لهستانی", "Polish"], cs: ["چکی", "Czech"], sk: ["اسلواکی", "Slovak"],
};
const LANGUAGE_OPTIONS = Object.keys(LANGUAGE_MODEL_MAP);

class ModelManager {
  constructor() {
    this.activeDownloads = new Map();
  }

  openDb() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: "id" });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error("Failed to open IndexedDB"));
    });
  }

  async hasCoreAssets() {
    const [wasm, vad] = await Promise.all([
      this.getRecord(TINYASR_ASSETS.wasm.id),
      this.getRecord(TINYASR_ASSETS.vad.id),
    ]);
    return Boolean(wasm && vad);
  }

  async ensureCoreAssets(onProgress) {
    const [wasm, vad] = await Promise.all([
      this.ensureAsset(TINYASR_ASSETS.wasm, onProgress),
      this.ensureAsset(TINYASR_ASSETS.vad, onProgress),
    ]);
    return { wasm, vad };
  }

  getModelDescriptor(language) {
    const pack = LANGUAGE_MODEL_MAP[language];
    if (!pack || !TINYASR_ASSETS[pack]) {
      throw new Error(`No offline speech model is configured for: ${language}`);
    }
    return TINYASR_ASSETS[pack];
  }

  async ensureLanguageModel(language, onProgress) {
    return this.ensureAsset(this.getModelDescriptor(language), onProgress);
  }

  async getAssetStatus() {
    const assets = Object.values(TINYASR_ASSETS);
    const records = await Promise.all(assets.map((asset) => this.getRecord(asset.id)));
    return assets.map((asset, index) => ({
      ...asset,
      cached: Boolean(records[index]),
      sizeBytes: records[index]?.sizeBytes || 0,
    }));
  }

  async deleteAsset(id) {
    const db = await this.openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).delete(id);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); reject(tx.error || new Error("Failed to delete cached asset")); };
    });
  }

  async deleteAllAssets() {
    const db = await this.openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).clear();
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); reject(tx.error || new Error("Failed to clear IndexedDB")); };
    });
  }

  async ensureAsset(descriptor, onProgress) {
    const existing = await this.getRecord(descriptor.id);
    if (existing) {
      return existing.data;
    }

    const inflight = this.activeDownloads.get(descriptor.id);
    if (inflight) {
      return inflight;
    }

    const promise = this.downloadAndStore(descriptor, onProgress).finally(() => {
      this.activeDownloads.delete(descriptor.id);
    });

    this.activeDownloads.set(descriptor.id, promise);
    return promise;
  }

  async downloadAndStore(descriptor, onProgress) {
    const response = await fetch(descriptor.url);
    if (!response.ok) {
      throw new Error(`Failed to download ${descriptor.label} (HTTP ${response.status}).`);
    }

    const totalHeader = response.headers.get("content-length");
    const totalBytes = totalHeader ? parseInt(totalHeader, 10) : descriptor.approxBytes;

    let rawBytes;
    if (response.body) {
      const reader = response.body.getReader();
      const chunks = [];
      let loadedBytes = 0;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(value);
          loadedBytes += value.byteLength;
          if (onProgress) {
            const percent =
              totalBytes > 0 ? Math.min(100, Math.round((loadedBytes / totalBytes) * 100)) : 0;
            onProgress({
              assetLabel: descriptor.label,
              loadedBytes,
              totalBytes,
              percent,
            });
          }
        }
      }

      rawBytes = new Uint8Array(loadedBytes);
      let offset = 0;
      for (const c of chunks) {
        rawBytes.set(c, offset);
        offset += c.byteLength;
      }
    } else {
      rawBytes = new Uint8Array(await response.arrayBuffer());
      if (onProgress) {
        onProgress({
          assetLabel: descriptor.label,
          loadedBytes: rawBytes.byteLength,
          totalBytes: rawBytes.byteLength,
          percent: 100,
        });
      }
    }

    const finalBuffer = descriptor.gzipped
      ? await this.gunzip(rawBytes)
      : rawBytes.buffer;

    await this.saveRecord({
      id: descriptor.id,
      sizeBytes: finalBuffer.byteLength,
      savedAt: Date.now(),
      data: finalBuffer,
    });

    return finalBuffer;
  }

  async gunzip(compressed) {
    if (typeof DecompressionStream === "undefined") {
      throw new Error("DecompressionStream('gzip') is not supported in this WebView.");
    }
    const copy = new Uint8Array(compressed);
    const stream = new Blob([copy.buffer]).stream().pipeThrough(new DecompressionStream("gzip"));
    return await new Response(stream).arrayBuffer();
  }

  async getRecord(id) {
    const db = await this.openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).get(id);
      req.onsuccess = () => { db.close(); resolve(req.result || null); };
      req.onerror = () => { db.close(); reject(req.error || new Error("Failed to read asset from IndexedDB")); };
    });
  }

  async saveRecord(record) {
    const db = await this.openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).put(record);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); reject(tx.error || new Error("Failed to save asset to IndexedDB")); };
    });
  }
}

// ============================================================================
// 3. TinyAsrEngine (Inline Web Worker + Single-Threaded tinyasr.wasm)
// ============================================================================

const WORKER_SCRIPT = `
let x = null;
let M = 0;
let S = 0;
const BEAM = 1;
const decoder = new TextDecoder("utf-8");
const encoder = new TextEncoder();

function mem() {
  return new Uint8Array(x.memory.buffer);
}

function str(ptr) {
  if (!ptr) return "";
  const u8 = mem();
  let end = ptr;
  while (u8[end] !== 0) end++;
  return decoder.decode(u8.subarray(ptr, end));
}

function put(bytes) {
  const p = x.tinyasr_alloc(bytes.length);
  if (!p) throw new Error("tinyasr_alloc failed.");
  mem().set(bytes, p);
  return [p, bytes.length];
}

function putStr(s) {
  const bytes = encoder.encode(s + "\\0");
  return put(bytes);
}

function free(pair) {
  if (pair && pair[0]) {
    x.tinyasr_dealloc(pair[0], pair[1]);
  }
}

function withPcm(f32, fn) {
  const byteLen = f32.length * 4;
  const p = x.tinyasr_alloc(byteLen);
  if (!p) throw new Error("tinyasr_alloc failed for PCM buffer.");
  new Float32Array(x.memory.buffer, p, f32.length).set(f32);
  try {
    return fn(p);
  } finally {
    x.tinyasr_dealloc(p, byteLen);
  }
}

function wordsToText(arr) {
  if (!arr) return "";
  if (typeof arr === "string") return arr.trim();
  if (!Array.isArray(arr)) return "";
  return arr
    .map((w) => {
      if (typeof w === "string") return w;
      if (w && typeof w === "object") {
        return w.text ?? w.word ?? w.w ?? w.t ?? "";
      }
      return "";
    })
    .filter(Boolean)
    .join(" ")
    .replace(/\\s+([.,!?;:،؛؟])/g, "$1")
    .trim();
}

function emitEvents(rawJson) {
  if (!rawJson) return;
  let ev = [];
  try {
    ev = JSON.parse(rawJson);
  } catch (_) {
    return;
  }
  for (const e of ev) {
    if (e.type === "commit") {
      postMessage({ type: "event", event: { type: "commit", text: wordsToText(e.words) } });
    } else if (e.type === "replace") {
      postMessage({ type: "event", event: { type: "replace", text: wordsToText(e.words) } });
    } else if (e.type === "partial") {
      const openText = wordsToText(e.open);
      const tailText = wordsToText(e.tail);
      const combined = [openText, tailText].filter(Boolean).join(" ").trim();
      postMessage({ type: "event", event: { type: "partial", text: combined } });
    } else if (e.type === "language") {
      postMessage({ type: "event", event: { type: "language", text: "", language: e.lang } });
    }
  }
}

self.onmessage = (msg) => {
  const m = msg.data;
  try {
    if (m.type === "load") {
      const mod = new WebAssembly.Module(m.wasm);
      x = new WebAssembly.Instance(mod, {
        env: { now: () => performance.now() / 1000 },
      }).exports;

      const a = put(new Uint8Array(m.model));
      const v = put(new Uint8Array(m.vad));
      const err = x.tinyasr_alloc(256);

      M = x.tinyasr_load(a[0], a[1], v[0], v[1], err, 256);
      free(a);
      free(v);

      const errMsg = str(err);
      x.tinyasr_dealloc(err, 256);

      if (!M) {
        throw new Error(errMsg || "tinyasr_load failed");
      }

      m.wasm = null;
      m.model = null;
      m.vad = null;

      postMessage({ type: "loaded" });
    } else if (m.type === "start") {
      if (!M) throw new Error("TinyASR model is not loaded.");
      if (S) {
        x.tinyasr_session_free(S);
        S = 0;
      }
      const l = putStr(m.lang);
      S = x.tinyasr_session_new(M, l[0], 0, x.tinyasr_clock(), BEAM, 0);
      free(l);
      if (!S) throw new Error("tinyasr_session_new failed");
      postMessage({ type: "started" });
    } else if (m.type === "push") {
      if (!S) return;
      const pcm = m.pcm;
      const jsonStr = withPcm(pcm, (p) => str(x.tinyasr_session_push(S, p, pcm.length)));
      emitEvents(jsonStr);
    } else if (m.type === "stop") {
      if (S) {
        const jsonStr = str(x.tinyasr_session_finish(S));
        emitEvents(jsonStr);
        x.tinyasr_session_free(S);
        S = 0;
      }
      postMessage({ type: "stopped" });
    }
  } catch (err) {
    postMessage({
      type: "error",
      message: err instanceof Error ? err.message : String(err),
    });
  }
};
`;

function toArrayBuffer(input) {
  if (input instanceof ArrayBuffer) return input;
  if (ArrayBuffer.isView(input)) {
    if (input.byteOffset === 0 && input.byteLength === input.buffer.byteLength) {
      return input.buffer;
    }
    return input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength);
  }
  throw new Error("Expected ArrayBuffer or typed array.");
}

class TinyAsrEngine {
  constructor() {
    this._state = "unloaded";
    this.worker = null;
    this.workerUrl = null;
    this.listeners = new Set();
    this.pendingResolve = null;
    this.pendingReject = null;
    this.pendingTimer = null;
    this.loadedModelKey = null;
  }

  get state() {
    return this._state;
  }

  async load(wasmBuffer, modelBuffer, vadBuffer, modelKey = "") {
    if (this._state === "ready" && this.loadedModelKey === modelKey) {
      return;
    }
    if (this._state === "listening") {
      await this.forceReset();
    }

    await this.dispose();
    this._state = "loading";

    const blob = new Blob([WORKER_SCRIPT], { type: "application/javascript" });
    this.workerUrl = URL.createObjectURL(blob);
    this.worker = new Worker(this.workerUrl);

    this.worker.onmessage = (ev) => {
      const data = ev.data;
      if (data.type === "loaded") {
        this._state = "ready";
        this.resolvePending();
      } else if (data.type === "started") {
        this._state = "listening";
        this.resolvePending();
      } else if (data.type === "stopped") {
        this._state = "ready";
        this.resolvePending();
      } else if (data.type === "event" && data.event) {
        for (const listener of this.listeners) {
          listener(data.event);
        }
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

    const wasmAB = toArrayBuffer(wasmBuffer);
    const modelAB = toArrayBuffer(modelBuffer);
    const vadAB = toArrayBuffer(vadBuffer);

    const wasmCopy = wasmAB.slice(0);
    const modelCopy = modelAB.slice(0);
    const vadCopy = vadAB.slice(0);

    await this.sendAndWait(
      { type: "load", wasm: wasmCopy, model: modelCopy, vad: vadCopy },
      [wasmCopy, modelCopy, vadCopy]
    );
    this.loadedModelKey = modelKey;
  }

  async startStream(language) {
    if (this._state !== "ready") {
      throw new Error("TinyASR engine is not loaded.");
    }
    const langParam = language === "en-fa" ? "fa,en" : language;
    await this.sendAndWait({ type: "start", lang: langParam });
  }

  pushAudioChunk(pcm16kMono) {
    if (this._state !== "listening" || !this.worker) return;
    this.worker.postMessage({ type: "push", pcm: pcm16kMono }, [pcm16kMono.buffer]);
  }

  async stopStream(timeoutMs = 5000) {
    if (!this.worker) {
      this._state = "unloaded";
      return;
    }
    if (this._state !== "listening") return;
    try {
      await this.sendAndWait({ type: "stop" }, null, timeoutMs);
    } catch (_) {
      await this.forceReset();
    }
  }

  async forceReset() {
    await this.dispose();
  }

  onResult(listener) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async dispose() {
    this.clearPendingTimer();
    this.rejectPending(new Error("Engine disposed"));
    if (this.worker) {
      try {
        this.worker.onmessage = null;
        this.worker.onerror = null;
        this.worker.terminate();
      } catch (_) {}
      this.worker = null;
    }
    if (this.workerUrl) {
      try { URL.revokeObjectURL(this.workerUrl); } catch (_) {}
      this.workerUrl = null;
    }
    this.listeners.clear();
    this.loadedModelKey = null;
    this._state = "unloaded";
  }

  clearPendingTimer() {
    if (this.pendingTimer !== null) {
      window.clearTimeout(this.pendingTimer);
      this.pendingTimer = null;
    }
  }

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
        if (transfer) {
          this.worker.postMessage(message, transfer);
        } else {
          this.worker.postMessage(message);
        }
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

  rejectPending(err) {
    this.clearPendingTimer();
    const r = this.pendingReject;
    this.pendingResolve = null;
    this.pendingReject = null;
    if (r) r(err);
  }
}

// ============================================================================
// 4. EditorIntegration (Safe Cursor Insertion + Range Clamping)
// ============================================================================

function clampEditorPos(editor, pos) {
  if (!editor || !pos) return { line: 0, ch: 0 };
  const lineCount = typeof editor.lineCount === "function" ? editor.lineCount() : 1;
  const maxLine = Math.max(0, lineCount - 1);
  const line = Math.max(0, Math.min(maxLine, Number.isFinite(pos.line) ? Math.floor(pos.line) : 0));
  const lineText = typeof editor.getLine === "function" ? (editor.getLine(line) ?? "") : "";
  const maxCh = lineText.length;
  const ch = Math.max(0, Math.min(maxCh, Number.isFinite(pos.ch) ? Math.floor(pos.ch) : 0));
  return { line, ch };
}

function normalizeEditorRange(editor, fromPos, toPos) {
  let a = clampEditorPos(editor, fromPos);
  let b = clampEditorPos(editor, toPos || fromPos);
  if (a.line > b.line || (a.line === b.line && a.ch > b.ch)) {
    const tmp = a;
    a = b;
    b = tmp;
  }
  return { from: a, to: b };
}

function safeReplaceRange(editor, text, fromPos, toPos) {
  if (!editor || typeof editor.replaceRange !== "function") return false;
  const { from, to } = normalizeEditorRange(editor, fromPos, toPos);
  try {
    editor.replaceRange(text, from, to);
    return true;
  } catch (_) {
    try {
      const safeEnd = clampEditorPos(editor, { line: from.line, ch: Number.MAX_SAFE_INTEGER });
      editor.replaceRange(text, from, safeEnd);
      return true;
    } catch (_) {
      return false;
    }
  }
}

class EditorIntegration {
  constructor() {
    this.sessionStart = null;
    this.committedEnd = null;
    this.interimEnd = null;
  }

  resetSession() {
    this.sessionStart = null;
    this.committedEnd = null;
    this.interimEnd = null;
  }

  updateInterim(editor, rawText) {
    if (!editor) return;
    const text = this.normalizeSpacing(rawText);
    this.ensureStart(editor);
    if (!this.committedEnd) return;

    const start = clampEditorPos(editor, this.committedEnd);
    const end = clampEditorPos(editor, this.interimEnd || start);
    const needsSpace = text.length > 0 && this.shouldInsertLeadingSpace(editor, start);
    const insertText = needsSpace ? ` ${text}` : text;

    if (safeReplaceRange(editor, insertText, start, end)) {
      this.committedEnd = start;
      this.interimEnd = clampEditorPos(editor, this.advancePosition(start, insertText));
      try { editor.setCursor(this.interimEnd); } catch (_) {}
    }
  }

  commitChunk(editor, rawText) {
    if (!editor) return;
    const text = this.normalizeSpacing(rawText);
    this.ensureStart(editor);
    if (!this.committedEnd) return;

    const start = clampEditorPos(editor, this.committedEnd);
    const end = clampEditorPos(editor, this.interimEnd || start);

    if (!text) {
      if (this.interimEnd) {
        safeReplaceRange(editor, "", start, end);
        this.interimEnd = null;
      }
      return;
    }

    const needsSpace = this.shouldInsertLeadingSpace(editor, start);
    const finalText = needsSpace ? ` ${text}` : text;

    if (safeReplaceRange(editor, finalText, start, end)) {
      this.committedEnd = clampEditorPos(editor, this.advancePosition(start, finalText));
      this.interimEnd = null;
      try { editor.setCursor(this.committedEnd); } catch (_) {}
    }
  }

  replaceSessionText(editor, rawText) {
    if (!editor) return;
    const text = this.normalizeSpacing(rawText);
    this.ensureStart(editor);
    if (!this.sessionStart) return;

    const start = clampEditorPos(editor, this.sessionStart);
    const end = clampEditorPos(editor, this.interimEnd || this.committedEnd || start);
    const needsSpace = text.length > 0 && this.shouldInsertLeadingSpace(editor, start);
    const finalText = needsSpace ? ` ${text}` : text;

    if (safeReplaceRange(editor, finalText, start, end)) {
      this.sessionStart = start;
      this.committedEnd = clampEditorPos(editor, this.advancePosition(start, finalText));
      this.interimEnd = null;
      try { editor.setCursor(this.committedEnd); } catch (_) {}
    }
  }

  cancelSession(editor) {
    if (editor && this.sessionStart) {
      const start = clampEditorPos(editor, this.sessionStart);
      const end = clampEditorPos(editor, this.interimEnd || this.committedEnd || start);
      safeReplaceRange(editor, "", start, end);
      try { editor.setCursor(start); } catch (_) {}
    }
    this.resetSession();
  }

  ensureStart(editor) {
    if (!this.sessionStart && editor) {
      const cursor = clampEditorPos(editor, editor.getCursor());
      this.sessionStart = { line: cursor.line, ch: cursor.ch };
      this.committedEnd = { line: cursor.line, ch: cursor.ch };
      this.interimEnd = null;
    }
  }

  shouldInsertLeadingSpace(editor, pos) {
    const safePos = clampEditorPos(editor, pos);
    if (safePos.ch === 0) return false;
    const line = editor.getLine(safePos.line) || "";
    if (!line.length || safePos.ch > line.length) return false;
    const prevChar = line.charAt(safePos.ch - 1);
    return prevChar !== "" && !/\s/.test(prevChar);
  }

  normalizeSpacing(text) {
    return String(text || "")
      .replace(/\s+/g, " ")
      .replace(/\s+([.,!?;:،؛؟])/g, "$1")
      .trim();
  }

  advancePosition(start, inserted) {
    const lines = String(inserted || "").split("\n");
    if (lines.length === 1) {
      return { line: start.line, ch: start.ch + lines[0].length };
    }
    return {
      line: start.line + lines.length - 1,
      ch: lines[lines.length - 1].length,
    };
  }
}

// ============================================================================
// 5. RecognitionManager (Disk-backed Transcripts + Low RAM Footprint)
// ============================================================================

class RecognitionManager {
  constructor(engine, modelManager, app = null) {
    this.app = app;
    this.engine = engine;
    this.modelManager = modelManager;
    this.audio = new AudioCapture();
    this.editorIntegration = new EditorIntegration();
    this.timerId = null;
    this.startedAt = 0;
    this.unsubscribeEngine = null;
    this.targetEditor = null;
    this.callbacks = null;
    this.liveInsertInEditor = false;
    this.uiLanguage = "fa";
    this.autoUnloadOnIdleMobile = true;
    this.idleDisposeMinutes = 2;
    this.committedChunks = [];
    this.currentPartial = "";
    this.idleDisposeTimer = null;
    this.transcribeAbort = null;
    this.recordedPcmChunks = [];
    this.recordAudioEnabled = false;
    this.autoSaveTranscripts = true;
    this.transcriptSaveFolder = "Voice Transcripts";
    this._stopping = false;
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

  cancelFileTranscription() {
    if (this.transcribeAbort) {
      this.transcribeAbort.cancelled = true;
    }
    this.engine.forceReset().catch(() => {});
  }

  isMobileDevice() {
    if (typeof navigator === "undefined") return false;
    const ua = navigator.userAgent || "";
    if (/Android|iPhone|iPad|iPod/i.test(ua)) return true;
    if (navigator.maxTouchPoints > 1 && /Macintosh/.test(ua)) return true;
    return false;
  }

  clearInMemoryBuffers() {
    this.committedChunks = [];
    this.currentPartial = "";
    this.recordedPcmChunks = [];
  }

  async saveTranscriptToVault(text, sourceLabel = "voice") {
    const cleanText = String(text || "").trim();
    if (!cleanText || !this.autoSaveTranscripts || !this.app?.vault) return null;

    const now = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const dateStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    const timeStr = `${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
    const folder = normalizePath(this.transcriptSaveFolder || "Voice Transcripts");
    const safeSource = String(sourceLabel || "voice").replace(/[\\/:*?"<>|]+/g, "-").slice(0, 40);
    const filePath = normalizePath(`${folder}/${dateStr}_${timeStr}_${safeSource}.md`);

    const content = `---\ncreated: ${dateStr} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}\nsource: ${safeSource}\n---\n\n${cleanText}\n`;

    try {
      if (this.app.vault.adapter?.exists && !(await this.app.vault.adapter.exists(folder))) {
        await this.app.vault.adapter.mkdir(folder);
      }
      await this.app.vault.create(filePath, content);
      return filePath;
    } catch (_) {
      try {
        await this.app.vault.adapter.write(filePath, content);
        return filePath;
      } catch (_) {
        return null;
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

  async start(editor, language, liveInsertInEditor, callbacks, options = {}) {
    if (this.isRecording || this._stopping) return;
    this.clearIdleDispose();

    this.targetEditor = editor;
    this.callbacks = callbacks;
    this.liveInsertInEditor = Boolean(liveInsertInEditor);
    this.clearInMemoryBuffers();
    this.recordAudioEnabled = Boolean(options.recordAudio);
    this.editorIntegration.resetSession();
    const ui = getUiText(this.uiLanguage || "fa");

    await this.ensureEngineReady(language, callbacks);
    await this.engine.startStream(language);

    this.unsubscribeEngine = this.engine.onResult((event) => {
      if (event.type === "partial") {
        this.currentPartial = event.text;
        callbacks?.onTranscriptUpdate?.(this.committedChunks.join(" "), this.currentPartial);
        if (this.liveInsertInEditor && this.targetEditor) {
          this.editorIntegration.updateInterim(this.targetEditor, event.text);
        }
      } else if (event.type === "commit") {
        if (event.text) this.committedChunks.push(event.text);
        this.currentPartial = "";
        callbacks?.onTranscriptUpdate?.(this.committedChunks.join(" "), "");
        if (this.liveInsertInEditor && this.targetEditor && event.text) {
          this.editorIntegration.commitChunk(this.targetEditor, event.text);
        }
      } else if (event.type === "replace") {
        this.committedChunks = event.text ? [event.text] : [];
        this.currentPartial = "";
        callbacks?.onTranscriptUpdate?.(this.committedChunks.join(" "), "");
        if (this.liveInsertInEditor && this.targetEditor) {
          this.editorIntegration.replaceSessionText(this.targetEditor, event.text);
        }
      } else if (event.type === "error") {
        callbacks?.onError?.(event.errorMessage || "TinyASR error.");
      }
    });

    try {
      await this.audio.start({
        onPcmChunk: (chunk) => {
          if (this.recordAudioEnabled) {
            const totalSamplesSoFar = this.recordedPcmChunks.reduce((acc, c) => acc + c.length, 0);
            if (totalSamplesSoFar < TARGET_SAMPLE_RATE * 3600) {
              this.recordedPcmChunks.push(new Float32Array(chunk));
            }
          }
          if (this.engine.state === "listening") {
            this.engine.pushAudioChunk(chunk);
          }
        },
        onVolumeLevel: (rms) => callbacks?.onVolume?.(rms),
        onError: (err) => callbacks?.onError?.(err.message),
      });
    } catch (error) {
      this.clearInMemoryBuffers();
      if (this.engine.state === "listening") {
        try { await this.engine.stopStream(2000); } catch (_) {}
      }
      if (this.unsubscribeEngine) { this.unsubscribeEngine(); this.unsubscribeEngine = null; }
      throw error;
    }

    this.startedAt = Date.now();
    this.timerId = window.setInterval(() => {
      const elapsed = Math.floor((Date.now() - this.startedAt) / 1000);
      callbacks?.onDurationTick?.(elapsed);
    }, 500);

    callbacks?.onStatus?.(ui.listening);
    callbacks?.onStateChange?.(true);
  }

  async saveRecordedAudioIfNeeded(folderPath = "Voice Recordings") {
    if (!this.recordAudioEnabled || !this.recordedPcmChunks.length) {
      this.recordedPcmChunks = [];
      return null;
    }

    const chunksToSave = this.recordedPcmChunks;
    this.recordedPcmChunks = [];
    const wavBuffer = encodeWavFromChunks(chunksToSave, TARGET_SAMPLE_RATE);
    chunksToSave.length = 0;

    const now = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
    const cleanFolder = normalizePath(folderPath || "Voice Recordings");
    const filePath = normalizePath(`${cleanFolder}/meeting-${stamp}.wav`);

    if (this.app && this.app.vault && typeof this.app.vault.adapter?.writeBinary === "function") {
      try {
        if (this.app.vault.adapter.exists && !(await this.app.vault.adapter.exists(cleanFolder))) {
          await this.app.vault.adapter.mkdir(cleanFolder);
        }
        await this.app.vault.adapter.writeBinary(filePath, wavBuffer);
        return { mode: "vault", path: filePath };
      } catch (_) {}
    }

    try {
      const blob = new Blob([wavBuffer], { type: "audio/wav" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `meeting-${stamp}.wav`;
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
      await this.audio.stop();

      if (this.engine.state === "listening") {
        this.callbacks?.onStatus?.(ui.finalizing);
        await this.engine.stopStream(4000);
      }

      if (this.unsubscribeEngine) {
        this.unsubscribeEngine();
        this.unsubscribeEngine = null;
      }

      const fullText = [this.committedChunks.join(" "), this.currentPartial].filter(Boolean).join(" ").trim();
      const savedAudio = await this.saveRecordedAudioIfNeeded(options.audioFolder);
      const savedNotePath = await this.saveTranscriptToVault(fullText, "live");

      // پاک کردن متن و بافر از حافظه رم بلافاصله پس از ذخیره روی دیسک
      this.clearInMemoryBuffers();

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

    const ui = getUiText(this.uiLanguage || "fa");
    let decodeContext = null;
    let streamStarted = false;

    try {
      await this.ensureEngineReady(language, callbacks);
      if (abort.cancelled) throw new Error("cancelled");

      await this.engine.startStream(language);
      streamStarted = true;

      let transcriptSoFar = "";
      let partialText = "";
      let commitCount = 0;
      let partialCount = 0;

      this.unsubscribeEngine = this.engine.onResult((event) => {
        if (event.type === "partial") {
          partialText = event.text;
          if (++partialCount % 25 === 0) {
            callbacks?.onTranscriptUpdate?.(transcriptSoFar, partialText);
          }
        } else if (event.type === "commit") {
          if (event.text) {
            transcriptSoFar = transcriptSoFar ? `${transcriptSoFar} ${event.text}` : event.text;
          }
          partialText = "";
          commitCount++;
          if (commitCount % 4 === 0) {
            callbacks?.onTranscriptUpdate?.(transcriptSoFar, "");
          }
        } else if (event.type === "replace") {
          transcriptSoFar = event.text || "";
          partialText = "";
          callbacks?.onTranscriptUpdate?.(transcriptSoFar, "");
        } else if (event.type === "error") {
          callbacks?.onError?.(event.errorMessage || "TinyASR error.");
        }
      });

      callbacks?.onStatus?.(this.uiLanguage === "fa" ? "در حال آماده‌سازی فایل صوتی…" : "Preparing audio file…");

      let bytes = await file.arrayBuffer();
      if (abort.cancelled) {
        bytes = null;
        throw new Error("cancelled");
      }

      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      decodeContext = new AudioCtx({ sampleRate: TARGET_SAMPLE_RATE });
      let decoded;
      try {
        decoded = await decodeContext.decodeAudioData(bytes);
      } catch (_) {
        bytes = null;
        throw new Error(this.uiLanguage === "fa"
          ? "فرمت فایل پشتیبانی نمی‌شود یا فایل صوتی خراب است. از WAV، MP3، M4A، AAC، OGG یا WebM استفاده کن."
          : "Unsupported or damaged audio file. Try WAV, MP3, M4A, AAC, OGG, or WebM.");
      }
      bytes = null;

      if (abort.cancelled) {
        decoded = null;
        throw new Error("cancelled");
      }

      let startSample = 0;
      let endSample = decoded.length;
      if (range && Number.isFinite(range.start) && Number.isFinite(range.end) && range.end > range.start) {
        startSample = Math.max(0, Math.min(decoded.length, Math.floor(range.start * TARGET_SAMPLE_RATE)));
        endSample = Math.max(startSample + 1, Math.min(decoded.length, Math.floor(range.end * TARGET_SAMPLE_RATE)));
      }

      const channelCount = Math.max(1, decoded.numberOfChannels);
      const channels = Array.from({ length: channelCount }, (_, i) => decoded.getChannelData(i));
      const outLength = Math.max(1, endSample - startSample);
      const chunkSize = 1600;
      const totalChunks = Math.ceil(outLength / chunkSize);
      const totalSeconds = Math.max(1, Math.round(outLength / TARGET_SAMPLE_RATE));

      callbacks?.onStatus?.(this.uiLanguage === "fa" ? "در حال تبدیل فایل به متن…" : "Transcribing audio file…");

      for (let offset = 0, chunkIndex = 0; offset < outLength; offset += chunkSize, chunkIndex++) {
        if (abort.cancelled || this.engine.state !== "listening") {
          channels.length = 0;
          decoded = null;
          throw new Error("cancelled");
        }

        const count = Math.min(chunkSize, outLength - offset);
        const chunk = new Float32Array(count);
        const sourceOffset = startSample + offset;
        if (channelCount === 1) {
          chunk.set(channels[0].subarray(sourceOffset, sourceOffset + count));
        } else {
          for (let i = 0; i < count; i++) {
            let sample = 0;
            for (let ch = 0; ch < channelCount; ch++) {
              sample += channels[ch][sourceOffset + i] / channelCount;
            }
            chunk[i] = sample;
          }
        }
        this.engine.pushAudioChunk(chunk);

        if (chunkIndex % 20 === 0 || chunkIndex === totalChunks - 1) {
          const processedSeconds = Math.min(totalSeconds, Math.round(((chunkIndex + 1) * chunkSize) / TARGET_SAMPLE_RATE));
          callbacks?.onFileProgress?.({
            percent: Math.min(100, Math.round((processedSeconds / totalSeconds) * 100)),
            processedSeconds,
            totalSeconds,
          });
          callbacks?.onTranscriptUpdate?.(transcriptSoFar, partialText);
          await new Promise((resolve) => window.setTimeout(resolve, 0));
        }
      }

      channels.length = 0;
      decoded = null;

      if (abort.cancelled || this.engine.state !== "listening") {
        throw new Error("cancelled");
      }

      callbacks?.onStatus?.(ui.finalizing);
      await this.engine.stopStream(4000);
      streamStarted = false;
      if (this.unsubscribeEngine) { this.unsubscribeEngine(); this.unsubscribeEngine = null; }

      const transcript = [transcriptSoFar, partialText].filter(Boolean).join(" ").trim();
      transcriptSoFar = "";
      partialText = "";

      const baseName = file.name.replace(/\.[^.]+$/, "");
      const savedNotePath = await this.saveTranscriptToVault(transcript, baseName);

      callbacks?.onTranscriptUpdate?.(transcript, "");
      callbacks?.onStatus?.(this.uiLanguage === "fa" ? "تبدیل فایل تمام شد" : "File transcription complete");
      callbacks?.onComplete?.(transcript, savedNotePath);

      if (this.autoUnloadOnIdleMobile && this.isMobileDevice()) {
        await this.engine.dispose();
      } else {
        this.scheduleIdleDispose();
      }
      return transcript;
    } catch (error) {
      if (streamStarted && this.engine.state === "listening") {
        try { await this.engine.stopStream(1500); } catch (_) {}
      }
      if (this.unsubscribeEngine) { this.unsubscribeEngine(); this.unsubscribeEngine = null; }
      const message = error instanceof Error ? error.message : String(error);
      if (message === "cancelled") {
        callbacks?.onError?.(this.uiLanguage === "fa" ? "تبدیل فایل لغو شد." : "File transcription cancelled.");
      } else {
        callbacks?.onError?.(message);
      }
      throw error;
    } finally {
      this.transcribeAbort = null;
      this.clearInMemoryBuffers();
      if (decodeContext) {
        try { await decodeContext.close(); } catch (_) {}
        decodeContext = null;
      }
    }
  }

  async cancel() {
    this._stopping = false;
    this.clearTimer();
    this.clearInMemoryBuffers();
    await this.audio.stop();

    if (this.engine.state === "listening") {
      await this.engine.forceReset();
    }

    if (this.targetEditor) {
      this.editorIntegration.cancelSession(this.targetEditor);
    }

    if (this.unsubscribeEngine) {
      this.unsubscribeEngine();
      this.unsubscribeEngine = null;
    }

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

// ============================================================================
// 6. Settings Tab
// ============================================================================

const DEFAULT_SETTINGS = {
  language: "fa",
  uiLanguage: "fa",
  liveInsertInEditor: true,
  confirmBeforeInsert: true,
  autoUnloadOnIdleMobile: true,
  idleUnloadMinutes: 2,
  recordMeetingAudio: false,
  audioSaveFolder: "Voice Recordings",
  autoSaveTranscripts: true,
  transcriptSaveFolder: "Voice Transcripts",
};

const UI_TEXT = {
  fa: {
    settings: "تنظیمات Avak",
    uiLanguage: "زبان رابط کاربری",
    recognitionLanguage: "زبان تشخیص گفتار",
    recognitionDesc: "مدل زبان انتخابی فقط هنگام اولین استفاده دانلود می‌شود و بعداً آفلاین در دسترس است.",
    autoSaveTranscripts: "ذخیره خودکار متن‌ها در فایل یادداشت",
    autoSaveTranscriptsDesc: "متن‌های تبدیل‌شده بلافاصله در یک فایل Markdown ذخیره می‌شوند تا هم از بین نروند و هم حافظه رم اشغال نشود.",
    transcriptFolder: "پوشه ذخیره متن‌های تبدیل‌شده",
    transcriptFolderDesc: "مسیر نسبی داخل Vault (مثلاً Voice Transcripts).",
    insertConfirmation: "تأیید پیش از درج متن",
    insertConfirmationDesc: "روشن: متن پس از توقف و تأیید وارد یادداشت می‌شود. خاموش: گفتار زنده مستقیم در محل نشانگر نوشته می‌شود و متن فایل صوتی پس از تبدیل خودکار درج می‌شود.",
    liveInsert: "تایپ هم‌زمان گفتار در یادداشت",
    liveDesc: "با فعال‌بودن این گزینه، کلمات تشخیص‌داده‌شده هم‌زمان با صحبت، مستقیماً در محل نشانگر داخل یادداشت نوشته می‌شوند؛ برای توقف ضبط نیازی به تأیید و انتقال جداگانه نیست.",
    autoUnload: "آزادسازی خودکار حافظه در موبایل",
    autoDesc: "پس از توقف ضبط، منابع موتور تشخیص آزاد می‌شوند.",
    idleUnload: "آزادسازی خودکار RAM پس از بیکاری (دقیقه)",
    idleUnloadDesc: "موتور پس از این مدت بیکاری از حافظه خارج می‌شود (۰ = فوری پس از اتمام).",
    recordAudio: "ذخیره فایل صوتی هم‌زمان با ضبط",
    recordAudioDesc: "در جلسات، صدای ضبط‌شده را به صورت فایل WAV ذخیره می‌کند.",
    audioFolder: "پوشه ذخیره فایل‌های صوتی",
    audioFolderDesc: "مسیر نسبی داخل Vault (مثلاً Voice Recordings).",
    storage: "مدیریت فایل‌های آفلاین",
    deleteAll: "حذف همه فایل‌های آفلاین",
    downloading: "در حال دریافت",
    ready: "آماده",
    offline: "آفلاین",
    cancel: "لغو",
    start: "شروع ضبط",
    stop: "توقف",
    finalizing: "در حال نهایی‌سازی…",
    command: "شروع / بازکردن تایپ صوتی",
    checking: "بررسی فایل‌های آفلاین…",
    loading: "بارگذاری موتور تشخیص…",
    listening: "در حال شنیدن",
    stopped: "متوقف شد",
    cancelled: "لغو شد",
  },
  en: {
    settings: "Avak Settings",
    uiLanguage: "Interface language",
    recognitionLanguage: "Recognition language",
    recognitionDesc: "The selected language pack downloads only on first use and is then available offline.",
    autoSaveTranscripts: "Auto-save transcripts to Markdown notes",
    autoSaveTranscriptsDesc: "Saves transcribed text immediately to a Markdown note so it is never lost and doesn't stay in RAM.",
    transcriptFolder: "Transcripts folder",
    transcriptFolderDesc: "Vault-relative folder path (e.g., Voice Transcripts).",
    insertConfirmation: "Confirm before inserting text",
    insertConfirmationDesc: "On: insert text after stopping and confirming. Off: live speech is written at the cursor, and audio-file transcripts are inserted automatically when conversion finishes.",
    liveInsert: "Live speech typing in note",
    liveDesc: "When enabled, recognized words are typed directly at the cursor in the note as you speak. No separate confirmation or transfer is needed.",
    autoUnload: "Release engine memory on mobile",
    autoDesc: "Recognition resources are released after recording stops.",
    idleUnload: "Auto-release RAM after idle (minutes)",
    idleUnloadDesc: "Unloads the engine from RAM after idle time (0 = immediately after finish).",
    recordAudio: "Save audio file while transcribing",
    recordAudioDesc: "Saves a WAV recording alongside live transcription for meetings.",
    audioFolder: "Audio recording folder",
    audioFolderDesc: "Vault-relative folder path (e.g., Voice Recordings).",
    storage: "Offline asset management",
    deleteAll: "Delete all offline assets",
    downloading: "Downloading",
    ready: "Ready",
    offline: "Offline",
    cancel: "Cancel",
    start: "Start recording",
    stop: "Stop",
    finalizing: "Finalizing…",
    command: "Start / Open Avak",
    checking: "Checking offline assets…",
    loading: "Loading recognition engine…",
    listening: "Listening",
    stopped: "Stopped",
    cancelled: "Cancelled",
  }
};
function getUiText(language) { return UI_TEXT[language] || UI_TEXT.fa; }

class AvakSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  async display() {
    const { containerEl } = this;
    containerEl.empty();
    const t = getUiText(this.plugin.settings.uiLanguage);
    const fa = this.plugin.settings.uiLanguage === "fa";
    containerEl.setAttribute("dir", fa ? "rtl" : "ltr");
    containerEl.createEl("h2", { text: t.settings });

    new Setting(containerEl).setName(t.uiLanguage).addDropdown((dropdown) =>
      dropdown.addOption("fa", "فارسی").addOption("en", "English")
        .setValue(this.plugin.settings.uiLanguage)
        .onChange(async (value) => {
          this.plugin.settings.uiLanguage = value;
          this.plugin.recognition.uiLanguage = value;
          await this.plugin.saveSettings();
          this.display();
        })
    );
    new Setting(containerEl).setName(t.recognitionLanguage).setDesc(t.recognitionDesc).addDropdown((dropdown) => {
      LANGUAGE_OPTIONS.forEach((code) => {
        const labels = LANGUAGE_LABELS[code] || [code, code];
        dropdown.addOption(code, labels[fa ? 0 : 1]);
      });
      dropdown.setValue(this.plugin.settings.language).onChange(async (value) => {
        this.plugin.settings.language = value;
        await this.plugin.saveSettings();
      });
    });
    new Setting(containerEl).setName(t.autoSaveTranscripts).setDesc(t.autoSaveTranscriptsDesc).addToggle((toggle) =>
      toggle.setValue(this.plugin.settings.autoSaveTranscripts !== false).onChange(async (value) => {
        this.plugin.settings.autoSaveTranscripts = value;
        await this.plugin.saveSettings();
      })
    );
    new Setting(containerEl).setName(t.transcriptFolder).setDesc(t.transcriptFolderDesc).addText((text) =>
      text.setValue(this.plugin.settings.transcriptSaveFolder || "Voice Transcripts").onChange(async (value) => {
        this.plugin.settings.transcriptSaveFolder = (value || "Voice Transcripts").trim();
        await this.plugin.saveSettings();
      })
    );
    new Setting(containerEl).setName(t.liveInsert).setDesc(t.liveDesc).addToggle((toggle) =>
      toggle.setValue(this.plugin.settings.liveInsertInEditor !== false).onChange(async (value) => {
        this.plugin.settings.liveInsertInEditor = value;
        await this.plugin.saveSettings();
      })
    );
    new Setting(containerEl).setName(t.insertConfirmation).setDesc(t.insertConfirmationDesc).addToggle((toggle) =>
      toggle.setValue(this.plugin.settings.confirmBeforeInsert !== false).onChange(async (value) => {
        this.plugin.settings.confirmBeforeInsert = value;
        await this.plugin.saveSettings();
      })
    );
    new Setting(containerEl).setName(t.recordAudio).setDesc(t.recordAudioDesc).addToggle((toggle) =>
      toggle.setValue(Boolean(this.plugin.settings.recordMeetingAudio)).onChange(async (value) => {
        this.plugin.settings.recordMeetingAudio = value;
        await this.plugin.saveSettings();
      })
    );
    new Setting(containerEl).setName(t.audioFolder).setDesc(t.audioFolderDesc).addText((text) =>
      text.setValue(this.plugin.settings.audioSaveFolder || "Voice Recordings").onChange(async (value) => {
        this.plugin.settings.audioSaveFolder = (value || "Voice Recordings").trim();
        await this.plugin.saveSettings();
      })
    );
    new Setting(containerEl).setName(t.idleUnload).setDesc(t.idleUnloadDesc).addText((text) =>
      text.setValue(String(this.plugin.settings.idleUnloadMinutes ?? 2)).onChange(async (value) => {
        const parsed = Math.max(0, Math.min(120, parseInt(value || "2", 10) || 0));
        this.plugin.settings.idleUnloadMinutes = parsed;
        this.plugin.recognition.idleDisposeMinutes = parsed;
        await this.plugin.saveSettings();
      })
    );
    new Setting(containerEl).setName(t.autoUnload).setDesc(t.autoDesc).addToggle((toggle) =>
      toggle.setValue(this.plugin.settings.autoUnloadOnIdleMobile).onChange(async (value) => {
        this.plugin.settings.autoUnloadOnIdleMobile = value;
        this.plugin.recognition.autoUnloadOnIdleMobile = value;
        await this.plugin.saveSettings();
      })
    );
    containerEl.createEl("h3", { text: t.storage });
    const assetStatuses = await this.plugin.modelManager.getAssetStatus();
    const cachedAssets = assetStatuses.filter((item) => item.cached);
    const cachedIds = new Set(cachedAssets.map((item) => item.id));
    const coreAssets = [TINYASR_ASSETS.wasm, TINYASR_ASSETS.vad];
    const coreReady = coreAssets.every((asset) => cachedIds.has(asset.id));
    const coreSize = coreAssets.reduce((sum, asset) => sum + (assetStatuses.find((item) => item.id === asset.id)?.sizeBytes || 0), 0);
    const formatMb = (bytes) => `${(bytes / 1048576).toFixed(1)} MB`;

    new Setting(containerEl)
      .setName(fa ? "هسته موتور تشخیص" : "Recognition engine core")
      .setDesc(`${coreReady ? (fa ? "آماده و ذخیره‌شده" : "Ready and cached") : (fa ? "هنوز کامل دانلود نشده" : "Not fully downloaded")} · ${formatMb(coreSize)}`);

    const selectedDescriptor = this.plugin.modelManager.getModelDescriptor(this.plugin.settings.language);
    const selectedStatus = assetStatuses.find((item) => item.id === selectedDescriptor.id);
    const selectedTitle = fa ? (selectedDescriptor.labelFa || selectedDescriptor.label) : selectedDescriptor.label;
    const selectedSize = selectedStatus?.sizeBytes || selectedDescriptor.approxBytes;
    new Setting(containerEl)
      .setName(fa ? "بسته زبان انتخاب‌شده" : "Selected language pack")
      .setDesc(`${selectedTitle} · ${selectedStatus?.cached ? (fa ? "ذخیره‌شده" : "Cached") : (fa ? "در اولین استفاده دانلود می‌شود" : "Downloads on first use")} · ~${formatMb(selectedSize)}`)
      .addButton((btn) => btn
        .setButtonText(fa ? "حذف" : "Delete")
        .setWarning()
        .setDisabled(!selectedStatus?.cached)
        .onClick(async () => {
          if (this.plugin.engine.loadedModelKey === selectedDescriptor.id) await this.plugin.engine.dispose();
          await this.plugin.modelManager.deleteAsset(selectedDescriptor.id);
          new Notice(fa ? "بسته زبان حذف شد." : "Language pack deleted.");
          this.display();
        }));

    const otherCached = cachedAssets.filter((item) => !coreAssets.some((asset) => asset.id === item.id) && item.id !== selectedDescriptor.id);
    const details = containerEl.createEl("details", { cls: "vt-offline-details" });
    const summary = details.createEl("summary");
    summary.setText(fa ? `سایر بسته‌های دانلودشده (${otherCached.length})` : `Other downloaded packs (${otherCached.length})`);
    if (otherCached.length) {
      const modelList = details.createDiv({ cls: "vt-model-list" });
      for (const asset of otherCached) {
        const descriptor = TINYASR_ASSETS[Object.keys(TINYASR_ASSETS).find((key) => TINYASR_ASSETS[key].id === asset.id)];
        if (!descriptor) continue;
        const title = fa ? (descriptor.labelFa || descriptor.label) : descriptor.label;
        new Setting(modelList).setName(title)
          .setDesc(formatMb(asset.sizeBytes))
          .addButton((btn) => btn.setButtonText(fa ? "حذف" : "Delete")
            .setWarning().onClick(async () => {
              if (this.plugin.engine.loadedModelKey === descriptor.id) await this.plugin.engine.dispose();
              await this.plugin.modelManager.deleteAsset(descriptor.id);
              new Notice(fa ? `مدل ${title} حذف شد.` : `${title} model deleted.`);
              this.display();
            }));
      }
    } else {
      details.createEl("p", { text: fa ? "بسته زبانی دیگری دانلود نشده است." : "No other language packs downloaded." });
    }

    if (cachedAssets.length) {
      new Setting(containerEl).setName(t.deleteAll).addButton((btn) =>
        btn.setButtonText(t.deleteAll).setWarning().onClick(async () => {
          await this.plugin.engine.dispose();
          await this.plugin.modelManager.deleteAllAssets();
          new Notice(fa ? "همه فایل‌های آفلاین حذف شدند." : "All offline assets deleted.");
          this.display();
        })
      );
    }
    renderCreatorSupport(containerEl, this.plugin.settings.uiLanguage || 'fa');
  }
}

// ============================================================================
// 7. UI helpers
// ============================================================================

function resolveActiveMarkdownEditor(app) {
  const view = app?.workspace?.getActiveViewOfType?.(MarkdownView);
  if (view && view.editor) return view.editor;
  const leaves = app?.workspace?.getLeavesOfType?.("markdown") || [];
  for (const leaf of leaves) {
    if (leaf?.view?.editor) return leaf.view.editor;
  }
  return null;
}

function captureEditorTarget(app) {
  const editor = resolveActiveMarkdownEditor(app);
  if (!editor) return { editor: null, from: null, to: null };
  const from = clampEditorPos(editor, editor.getCursor("from"));
  const to = clampEditorPos(editor, editor.getCursor("to"));
  return { editor, from, to };
}

function refreshEditorTarget(target, app) {
  if (!target) return { editor: null, from: null, to: null };
  const activeEditor = resolveActiveMarkdownEditor(app);
  if (activeEditor && target.editor !== activeEditor) {
    target.editor = activeEditor;
    const cursor = clampEditorPos(activeEditor, activeEditor.getCursor());
    target.from = cursor;
    target.to = cursor;
  } else if (target.editor) {
    target.from = clampEditorPos(target.editor, target.from || target.editor.getCursor());
    target.to = clampEditorPos(target.editor, target.to || target.from);
  }
  return target;
}

function insertAtCapturedTarget(target, rawText, uiLanguage = "fa", app = null) {
  const text = String(rawText || "").trim();
  if (!text) return false;
  if (app) refreshEditorTarget(target, app);
  if (!target?.editor) return false;

  const editor = target.editor;
  const { from, to } = normalizeEditorRange(editor, target.from, target.to || target.from);
  const samePosition = from.line === to.line && from.ch === to.ch;

  let prefix = "";
  let suffix = "";
  if (samePosition) {
    const line = editor.getLine(from.line) || "";
    const previous = from.ch > 0 ? line.charAt(from.ch - 1) : "";
    const next = line.charAt(from.ch) || "";
    if (previous && !/\s/.test(previous) && !/[([{«“‘]/.test(previous)) prefix = " ";
    if (next && !/\s/.test(next) && !/[.,!?;:،؛؟)}\]»”’]/.test(next)) suffix = " ";
  }

  const insertion = `${prefix}${text}${suffix}`;
  if (!safeReplaceRange(editor, insertion, from, to)) return false;

  const lines = insertion.split("\n");
  const nextCursor = lines.length === 1
    ? { line: from.line, ch: from.ch + insertion.length }
    : { line: from.line + lines.length - 1, ch: lines[lines.length - 1].length };
  const clampedCursor = clampEditorPos(editor, nextCursor);
  try { editor.setCursor(clampedCursor); } catch (_) {}
  target.from = clampedCursor;
  target.to = clampedCursor;
  return true;
}

function parseTimeTokenToSeconds(raw) {
  const s = String(raw || "").trim();
  if (!s) return NaN;
  if (/^\d+(\.\d+)?$/.test(s)) {
    return Math.max(0, Math.floor(parseFloat(s)));
  }
  const parts = s.split(":").map((p) => parseInt(p.trim(), 10));
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return NaN;
  if (parts.length === 2) {
    return parts[0] * 60 + parts[1];
  }
  if (parts.length === 3) {
    return parts[0] * 3600 + parts[1] * 60 + parts[2];
  }
  return NaN;
}

function formatSecondsReadable(sec, fa = true) {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m === 0) return fa ? `${s} ثانیه` : `${s}s`;
  return fa ? `${m}:${String(rem).padStart(2, "0")}` : `${m}:${String(rem).padStart(2, "0")}`;
}

function isRtlText(text, fallbackFa = true) {
  const t = String(text || "").trim();
  if (!t) return fallbackFa;
  const firstAlpha = t.match(/[\p{L}\p{N}]/u);
  if (!firstAlpha) return fallbackFa;
  return /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/.test(firstAlpha[0]);
}

class InlineRecorderUI {
  constructor(app, recognition, target, language, uiLanguage = "fa", options = {}) {
    this.app = app;
    this.recognition = recognition;
    this.target = target;
    this.language = language;
    this.uiLanguage = uiLanguage;
    this.options = options;
    this.fa = uiLanguage === "fa";
    this.t = getUiText(uiLanguage);
    this.currentTranscript = "";
    this.isBusy = false;
    this.isListening = false;
    this.recordAudio = Boolean(options.recordAudio);
    this.timerSeconds = 0;
    this.micButton = null;
    this.toolbar = null;
    this.previewPanel = null;
    this.previewTextEl = null;
    this.timerEl = null;
    this.statusEl = null;
    this.cursorListener = null;
    this.viewportListener = null;
  }

  open() {
    refreshEditorTarget(this.target, this.app);
    if (!this.target?.editor) {
      new Notice(this.fa ? "ابتدا یک یادداشت را در حالت ویرایش باز کنید." : "Open a note in editing mode first.");
      return;
    }
    this.refreshTargetPosition();
    this.createMicButton();

    this.cursorListener = () => this.positionMicButton();
    const cm = this.target.editor.cm;
    if (cm && cm.on) {
      cm.on("cursorActivity", this.cursorListener);
    }

    this.viewportListener = () => this.syncMobilePosition();
    if (window.visualViewport) {
      window.visualViewport.addEventListener("resize", this.viewportListener);
      window.visualViewport.addEventListener("scroll", this.viewportListener);
    }
  }

  refreshTargetPosition() {
    if (!this.target?.editor) return;
    const cursor = clampEditorPos(this.target.editor, this.target.editor.getCursor());
    this.target.from = { line: cursor.line, ch: cursor.ch };
    this.target.to = { line: cursor.line, ch: cursor.ch };
  }

  detectRtlDirection() {
    const editor = this.target?.editor;
    const cursor = this.target?.from || (editor ? clampEditorPos(editor, editor.getCursor()) : { line: 0, ch: 0 });
    const lineText = editor?.getLine ? (editor.getLine(cursor.line) || "") : "";
    if (lineText.trim()) {
      return isRtlText(lineText, this.fa);
    }
    const cmContent = document.querySelector(".workspace-leaf.mod-active .markdown-source-view .cm-content");
    if (cmContent) {
      const dirAttr = cmContent.getAttribute("dir");
      if (dirAttr === "rtl") return true;
      if (dirAttr === "ltr") return false;
      const computedDir = window.getComputedStyle(cmContent).direction;
      if (computedDir === "rtl") return true;
      if (computedDir === "ltr") return false;
    }
    return this.fa;
  }

  createMicButton() {
    this.removeMicButton();
    const button = document.createElement("button");
    button.className = "vt-inline-mic";
    button.type = "button";
    button.title = this.fa ? "شروع تایپ صوتی" : "Start voice typing";
    button.setAttribute("aria-label", button.title);
    button.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="2.5" width="6" height="12" rx="3"></rect><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3.5M9 21.5h6"></path></svg>';
    button.addEventListener("click", () => {
      this.refreshTargetPosition();
      this.startRecording();
    });
    document.body.appendChild(button);
    this.micButton = button;
    this.positionMicButton();
  }

  positionMicButton() {
    if (!this.micButton) return;
    const editor = this.target?.editor;
    const cm = editor?.cm;
    const isRtl = this.detectRtlDirection();
    this.micButton.classList.toggle("is-rtl", isRtl);

    let rect = null;
    try {
      if (cm?.coordsAtPos && cm?.state?.doc) {
        const cursor = clampEditorPos(editor, this.target.from || editor.getCursor());
        const line = editor.getLine(cursor.line) || "";
        const lineNumber = Math.min(cursor.line + 1, cm.state.doc.lines);
        const pos = cm.state.doc.line(lineNumber).from + Math.min(cursor.ch, line.length);
        rect = cm.coordsAtPos(pos);
      }
    } catch (_) { rect = null; }

    if (!rect) {
      const active = document.querySelector(".workspace-leaf.mod-active .markdown-source-view .cm-content");
      const fallback = active?.getBoundingClientRect();
      if (fallback) {
        rect = isRtl
          ? { left: fallback.right - 36, top: fallback.top + 18, bottom: fallback.top + 42, right: fallback.right - 12 }
          : { left: fallback.left + 18, top: fallback.top + 18, bottom: fallback.top + 42, right: fallback.left + 42 };
      }
    }

    if (!rect) {
      this.micButton.style.left = "50%";
      this.micButton.style.top = "50%";
      this.micButton.style.transform = "translate(-50%, -50%)";
      return;
    }

    const btnSize = 32;
    const rawX = isRtl ? (rect.left - btnSize - 8) : (rect.right + 8);
    const x = Math.min(window.innerWidth - btnSize - 8, Math.max(8, rawX));
    const y = Math.min(window.innerHeight - btnSize - 8, Math.max(8, rect.top - 5));
    this.micButton.style.left = `${x}px`;
    this.micButton.style.top = `${y}px`;
    this.micButton.style.transform = "none";
  }

  syncMobilePosition() {
    this.positionMicButton();
    if (!this.toolbar || !this.previewPanel) return;
    if (window.innerWidth > 520) {
      this.toolbar.style.bottom = "";
      this.previewPanel.style.bottom = "";
      return;
    }
    const vv = window.visualViewport;
    const keyboardOffset = vv ? Math.max(0, Math.round(window.innerHeight - (vv.height + vv.offsetTop))) : 0;
    const baseBottom = Math.max(120, keyboardOffset + 84);
    this.toolbar.style.bottom = `${baseBottom}px`;
    this.previewPanel.style.bottom = `${baseBottom + 58}px`;
  }

  removeMicButton() {
    this.micButton?.remove();
    this.micButton = null;
  }

  createToolbar() {
    this.removeMicButton();
    this.removeToolbar();

    const previewPanel = document.createElement("div");
    previewPanel.className = "vt-quickbar-preview-panel is-empty";
    previewPanel.setAttribute("dir", this.fa ? "rtl" : "ltr");

    const previewHeader = document.createElement("div");
    previewHeader.className = "vt-quickbar-preview-header";

    const previewLabel = document.createElement("div");
    previewLabel.className = "vt-quickbar-preview-label";
    previewLabel.textContent = this.fa ? "متن در حال تشخیص" : "Live transcript";

    const audioToggleBtn = document.createElement("button");
    audioToggleBtn.type = "button";
    audioToggleBtn.className = "vt-rec-audio-chip";
    if (this.recordAudio) audioToggleBtn.classList.add("is-active");
    audioToggleBtn.textContent = this.recordAudio
      ? (this.fa ? "ضبط صدا: روشن" : "Audio rec: ON")
      : (this.fa ? "ذخیره صدا" : "Save audio");
    audioToggleBtn.addEventListener("click", () => {
      this.recordAudio = !this.recordAudio;
      this.recognition.recordAudioEnabled = this.recordAudio;
      audioToggleBtn.classList.toggle("is-active", this.recordAudio);
      audioToggleBtn.textContent = this.recordAudio
        ? (this.fa ? "ضبط صدا: روشن" : "Audio rec: ON")
        : (this.fa ? "ذخیره صدا" : "Save audio");
    });

    previewHeader.append(previewLabel, audioToggleBtn);

    const previewText = document.createElement("div");
    previewText.className = "vt-quickbar-preview-text";
    previewText.setAttribute("dir", "auto");
    previewText.textContent = this.fa ? "در حال شنیدن…" : "Listening…";

    previewPanel.append(previewHeader, previewText);
    document.body.appendChild(previewPanel);

    const bar = document.createElement("div");
    bar.className = "vt-quickbar";
    bar.setAttribute("dir", this.fa ? "rtl" : "ltr");

    const status = document.createElement("span");
    status.className = "vt-quickbar-status";
    status.textContent = this.fa ? "در حال ضبط" : "Recording";

    const timer = document.createElement("span");
    timer.className = "vt-quickbar-timer";
    timer.textContent = "00:00";

    const cancel = document.createElement("button");
    cancel.className = "vt-quickbar-action vt-quickbar-cancel";
    cancel.type = "button";
    cancel.title = this.fa ? "لغو و حذف" : "Cancel and discard";
    cancel.setAttribute("aria-label", cancel.title);
    cancel.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"></path></svg>';

    const confirm = document.createElement("button");
    confirm.className = "vt-quickbar-action vt-quickbar-confirm";
    confirm.type = "button";
    confirm.title = this.fa ? "توقف، ذخیره و انتقال متن به یادداشت" : "Stop, save & transfer to note";
    confirm.setAttribute("aria-label", confirm.title);
    confirm.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 4.5 4.5L19 7"></path></svg>';

    cancel.addEventListener("click", () => this.cancelRecording());
    confirm.addEventListener("click", () => this.confirmRecording());

    bar.append(status, timer, cancel, confirm);
    document.body.appendChild(bar);

    this.toolbar = bar;
    this.previewPanel = previewPanel;
    this.previewTextEl = previewText;
    this.timerEl = timer;
    this.statusEl = status;
    this.syncMobilePosition();
  }

  async startRecording() {
    if (this.isBusy || this.isListening) return;
    this.isBusy = true;
    this.currentTranscript = "";
    this.createToolbar();
    this.statusEl.textContent = this.fa ? "آماده‌سازی…" : "Preparing…";
    this.toolbar.classList.add("is-preparing");
    try {
      this.recognition.uiLanguage = this.uiLanguage;
      await this.recognition.start(
        this.target.editor,
        this.language,
        Boolean(this.options.liveInsert),
        {
          onStatus: (status) => {
            if (this.statusEl) this.statusEl.textContent = status;
          },
          onDownloadProgress: (progress) => {
            if (!this.statusEl || !progress) return;
            const label = this.fa ? "دریافت مدل" : "Downloading model";
            this.statusEl.textContent = `${label} ${progress.percent}%`;
          },
          onStateChange: (listening) => {
            this.isListening = listening;
            if (this.toolbar) this.toolbar.classList.toggle("is-recording", listening);
          },
          onVolume: () => {},
          onDurationTick: (seconds) => {
            this.timerSeconds = seconds;
            if (this.timerEl) {
              const m = String(Math.floor(seconds / 60)).padStart(2, "0");
              const s = String(seconds % 60).padStart(2, "0");
              this.timerEl.textContent = `${m}:${s}`;
            }
          },
          onTranscriptUpdate: (committed, partial) => {
            this.currentTranscript = [committed, partial].filter(Boolean).join(" ").trim();
            if (this.previewTextEl) {
              const text = this.currentTranscript;
              this.previewTextEl.textContent = text || (this.fa ? "در حال شنیدن…" : "Listening…");
              this.previewPanel.classList.toggle("is-empty", !text);
              this.previewTextEl.scrollTop = this.previewTextEl.scrollHeight;
            }
          },
          onError: (message) => new Notice(message),
        },
        { recordAudio: this.recordAudio }
      );
      if (this.statusEl) this.statusEl.textContent = this.fa ? "در حال ضبط" : "Recording";
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      new Notice(message);
      this.removeToolbar();
      this.createMicButton();
    } finally {
      this.isBusy = false;
      this.toolbar?.classList.remove("is-preparing");
    }
  }

  async confirmRecording() {
    if (this.isBusy) return;
    this.isBusy = true;
    const confirm = this.toolbar?.querySelector(".vt-quickbar-confirm");
    if (confirm) confirm.disabled = true;
    try {
      let stoppedResult = null;
      if (this.isListening || this.recognition.isRecording) {
        stoppedResult = await this.recognition.stop({ audioFolder: this.options.audioFolder });
      }
      const textToInsert = (stoppedResult?.text || this.currentTranscript || "").trim();
      const alreadyInsertedLive = Boolean(this.options.liveInsert);
      const inserted = alreadyInsertedLive
        ? Boolean(textToInsert)
        : insertAtCapturedTarget(this.target, textToInsert, this.uiLanguage, this.app);

      const notes = [];
      if (inserted) {
        notes.push(alreadyInsertedLive
          ? (this.fa ? "متن مستقیماً در یادداشت نوشته شد" : "Text was written directly to the note")
          : (this.fa ? "متن به یادداشت منتقل شد" : "Transferred to note"));
      } else if (!textToInsert) {
        notes.push(this.fa ? "متنی تشخیص داده نشد" : "No speech recognized");
      }
      if (stoppedResult?.savedNotePath) {
        notes.push(this.fa ? `ذخیره در ${stoppedResult.savedNotePath}` : `Saved to ${stoppedResult.savedNotePath}`);
      }
      if (stoppedResult?.savedAudio) {
        notes.push(this.fa ? `فایل صوتی: ${stoppedResult.savedAudio.path}` : `Audio: ${stoppedResult.savedAudio.path}`);
      }
      if (notes.length) {
        new Notice(notes.join(" · "));
      }

      this.removeToolbar();
      this.currentTranscript = "";
      this.isListening = false;

      if (this.target?.editor) {
        this.refreshTargetPosition();
        this.createMicButton();
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      new Notice(message);
      this.removeToolbar();
      this.createMicButton();
    } finally {
      this.isBusy = false;
      this.isListening = false;
    }
  }

  async cancelRecording() {
    if (this.isBusy) return;
    this.isBusy = true;
    try {
      if (this.isListening || this.recognition.isRecording) await this.recognition.cancel();
      this.currentTranscript = "";
      this.removeToolbar();
      this.createMicButton();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      new Notice(message);
    } finally {
      this.isBusy = false;
      this.isListening = false;
    }
  }

  removeToolbar() {
    this.toolbar?.remove();
    this.toolbar = null;
    this.previewPanel?.remove();
    this.previewPanel = null;
    this.previewTextEl = null;
    this.timerEl = null;
    this.statusEl = null;
  }

  close() {
    if (this.cursorListener && this.target?.editor?.cm && this.target.editor.cm.off) {
      this.target.editor.cm.off("cursorActivity", this.cursorListener);
      this.cursorListener = null;
    }
    if (this.viewportListener && window.visualViewport) {
      window.visualViewport.removeEventListener("resize", this.viewportListener);
      window.visualViewport.removeEventListener("scroll", this.viewportListener);
      this.viewportListener = null;
    }
    this.removeMicButton();
    this.removeToolbar();
  }
}

class AudioFileTranscriptionModal extends Modal {
  constructor(app, recognition, target, language, uiLanguage = "fa", options = {}) {
    super(app);
    this.recognition = recognition;
    this.target = target;
    this.language = language;
    this.uiLanguage = uiLanguage;
    this.options = options;
    this.file = null;
    this.isBusy = false;
    this.selectedRange = null;
  }

  onOpen() {
    const fa = this.uiLanguage === "fa";
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("vt-modal", "vt-file-modal");
    contentEl.setAttribute("dir", fa ? "rtl" : "ltr");

    const header = contentEl.createDiv({ cls: "vt-header vt-shrink-0" });
    const identity = header.createDiv({ cls: "vt-identity" });
    identity.createEl("div", { text: fa ? "تبدیل فایل صوتی" : "Transcribe audio", cls: "vt-title" });
    const badges = header.createDiv({ cls: "vt-badges" });
    badges.createSpan({ text: LANGUAGE_LABELS[this.language]?.[fa ? 0 : 1] || this.language, cls: "vt-badge" });
    badges.createSpan({ text: fa ? "آفلاین" : "Offline", cls: "vt-badge vt-badge-offline" });

    const bodyScroll = contentEl.createDiv({ cls: "vt-file-body" });

    // انتخابگر فشرده فایل
    const picker = bodyScroll.createDiv({ cls: "vt-file-picker vt-file-picker-compact" });
    this.fileInput = picker.createEl("input", {
      type: "file",
      attr: { accept: "audio/*,.wav,.mp3,.m4a,.aac,.ogg,.webm,.flac" },
    });
    this.fileInput.addClass("vt-hidden-file-input");

    this.chooseBtn = picker.createEl("button", {
      type: "button",
      text: fa ? "انتخاب فایل صوتی" : "Choose audio file",
      cls: "mod-cta vt-picker-browse",
    });
    this.chooseBtn.addEventListener("click", () => this.fileInput.click());

    this.fileNameEl = picker.createDiv({
      cls: "vt-file-name",
      text: fa ? "فایلی انتخاب نشده (یا اینجا رها کنید)" : "No file selected (or drop here)",
    });

    const setDragover = (on) => picker.classList.toggle("is-dragover", on);
    picker.addEventListener("dragover", (e) => { e.preventDefault(); setDragover(true); });
    picker.addEventListener("dragleave", () => setDragover(false));
    picker.addEventListener("drop", (e) => {
      e.preventDefault();
      setDragover(false);
      const file = e.dataTransfer?.files?.[0];
      if (!file) return;
      if (!file.type.startsWith("audio/") && !/\.(wav|mp3|m4a|aac|ogg|webm|flac)$/i.test(file.name)) {
        new Notice(fa ? "فقط فایل صوتی قابل قبول است." : "Only audio files are accepted.");
        return;
      }
      this.setSelectedFile(file);
    });

    this.fileInput.addEventListener("change", () => {
      const file = this.fileInput.files?.[0];
      if (file) this.setSelectedFile(file);
    });

    // انتخاب بازه زمانی فشرده
    this.rangeEl = bodyScroll.createDiv({ cls: "vt-range-panel" });
    this.rangeEl.hide();

    const rangeRow = this.rangeEl.createDiv({ cls: "vt-range-row" });
    this.rangeStartInput = rangeRow.createEl("input", {
      type: "text",
      attr: { placeholder: fa ? "شروع (05:00)" : "Start (05:00)" },
    });
    this.rangeStartInput.addClass("vt-range-input");

    rangeRow.createSpan({ text: fa ? "تا" : "to", cls: "vt-range-sep" });

    this.rangeEndInput = rangeRow.createEl("input", {
      type: "text",
      attr: { placeholder: fa ? "پایان (10:00)" : "End (10:00)" },
    });
    this.rangeEndInput.addClass("vt-range-input");

    this.rangeApplyBtn = rangeRow.createEl("button", {
      type: "button",
      text: fa ? "اعمال" : "Apply",
      cls: "vt-range-apply",
    });
    this.rangeApplyBtn.addEventListener("click", () => this.applyRange());

    this.rangeClearBtn = rangeRow.createEl("button", {
      type: "button",
      text: fa ? "همه" : "All",
      cls: "vt-range-clear",
    });
    this.rangeClearBtn.addEventListener("click", () => this.clearRange());

    this.rangeInfoEl = this.rangeEl.createDiv({ cls: "vt-range-info" });

    // وضعیت و نوار پیشرفت
    const statusRow = bodyScroll.createDiv({ cls: "vt-status-row" });
    this.statusEl = statusRow.createDiv({ cls: "vt-status-pill", text: fa ? "آماده" : "Ready" });
    this.savedNoteBadge = statusRow.createDiv({ cls: "vt-saved-badge" });
    this.savedNoteBadge.hide();

    this.progressContainerEl = bodyScroll.createDiv({ cls: "vt-progress-container" });
    this.progressLabelEl = this.progressContainerEl.createDiv();
    const bar = this.progressContainerEl.createDiv({ cls: "vt-progress-bar" });
    this.progressFillEl = bar.createDiv({ cls: "vt-progress-fill" });
    this.progressContainerEl.hide();

    this.errorEl = bodyScroll.createDiv({ cls: "vt-error" });
    this.errorEl.hide();

    // تک‌باکس واحد برای نمایش، ویرایش و انتقال متن (بدون باز شدن باکس دوم)
    const preview = bodyScroll.createDiv({ cls: "vt-live-preview" });
    const previewTop = preview.createDiv({ cls: "vt-preview-top" });
    previewTop.createSpan({ cls: "vt-section-label", text: fa ? "متن تبدیل‌شده" : "Transcript" });

    const inlineActions = previewTop.createDiv({ cls: "vt-inline-actions" });
    this.transferBtn = inlineActions.createEl("button", {
      type: "button",
      text: fa ? "انتقال به یادداشت" : "Insert to note",
      cls: "mod-cta vt-mini-btn",
    });
    this.transferBtn.disabled = true;
    this.transferBtn.addEventListener("click", () => this.transferTextToNote());

    this.copyBtn = inlineActions.createEl("button", {
      type: "button",
      text: fa ? "کپی" : "Copy",
      cls: "vt-mini-btn",
    });
    this.copyBtn.disabled = true;
    this.copyBtn.addEventListener("click", () => this.copyTranscript());

    this.transcriptInput = preview.createEl("textarea", {
      cls: "vt-single-transcript-box",
      attr: {
        dir: "auto",
        placeholder: fa ? "متن تبدیل‌شده اینجا نمایش داده می‌شود و در پوشه یادداشت‌ها هم ذخیره می‌گردد…" : "Transcribed text appears here and is saved to your vault…",
      },
    });
    this.transcriptInput.addEventListener("input", () => {
      const hasText = Boolean(this.transcriptInput.value.trim());
      this.transferBtn.disabled = !hasText;
      this.copyBtn.disabled = !hasText;
    });

    // فوتر ثابت در پایین مودال
    const footer = contentEl.createDiv({ cls: "vt-footer-actions vt-shrink-0" });
    this.closeBtn = footer.createEl("button", { type: "button", text: fa ? "بستن" : "Close" });
    this.closeBtn.addEventListener("click", () => {
      if (this.isBusy) {
        this.recognition.cancelFileTranscription();
      }
      this.close();
    });

    this.stopBtn = footer.createEl("button", {
      type: "button",
      text: fa ? "توقف" : "Stop",
      cls: "mod-warning",
    });
    this.stopBtn.disabled = true;
    this.stopBtn.addEventListener("click", () => this.stopTranscriptionNow());

    this.transcribeBtn = footer.createEl("button", {
      type: "button",
      text: fa ? "تبدیل به متن" : "Transcribe",
      cls: "mod-cta",
    });
    this.transcribeBtn.disabled = true;
    this.transcribeBtn.addEventListener("click", () => this.transcribeSelectedFile());
  }

  async transferTextToNote() {
    const fa = this.uiLanguage === "fa";
    const value = this.transcriptInput.value.trim();
    if (!value) return;
    if (!insertAtCapturedTarget(this.target, value, this.uiLanguage, this.app)) {
      try {
        await navigator.clipboard.writeText(value);
        new Notice(fa ? "یادداشت فعالی باز نبود؛ متن کپی شد." : "No active note; transcript copied.");
      } catch (_) {
        new Notice(fa ? "یادداشت فعالی وجود ندارد." : "No active note.");
      }
      return;
    }
    new Notice(fa ? "متن به یادداشت منتقل شد." : "Transferred to note.");
  }

  async copyTranscript() {
    const fa = this.uiLanguage === "fa";
    const value = this.transcriptInput.value.trim();
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      new Notice(fa ? "متن کپی شد." : "Copied.");
    } catch (_) {
      new Notice(fa ? "خطا در کپی کردن." : "Clipboard unavailable.");
    }
  }

  stopTranscriptionNow() {
    const fa = this.uiLanguage === "fa";
    this.recognition.cancelFileTranscription();
    this.stopBtn.disabled = true;
    this.isBusy = false;
    this.chooseBtn.disabled = false;
    this.transcribeBtn.disabled = !this.file;
    this.progressFillEl.removeClass("is-indeterminate");
    this.progressContainerEl.hide();
    this.statusEl.setText(fa ? "متوقف شد" : "Stopped");
    const hasText = Boolean(this.transcriptInput.value.trim());
    this.transferBtn.disabled = !hasText;
    this.copyBtn.disabled = !hasText;
  }

  setSelectedFile(file) {
    this.file = file;
    this.selectedRange = null;
    const fa = this.uiLanguage === "fa";
    this.fileNameEl.setText(
      file ? `${file.name} · ${(file.size / 1048576).toFixed(1)} MB`
           : (fa ? "فایلی انتخاب نشده" : "No file selected")
    );
    this.fileNameEl.classList.toggle("is-selected", Boolean(file));
    this.transcribeBtn.disabled = !file || this.isBusy;

    this.rangeEl.show();
    this.rangeStartInput.value = "";
    this.rangeEndInput.value = "";
    this.rangeInfoEl.setText(
      fa ? "بازه دلخواه (مثلاً 05:00 تا 10:00) — خالی = کل فایل" : "Optional range (e.g., 05:00 to 10:00) — empty = full file"
    );
  }

  applyRange() {
    const fa = this.uiLanguage === "fa";
    if (!this.file) return;
    const start = parseTimeTokenToSeconds(this.rangeStartInput.value);
    const end = parseTimeTokenToSeconds(this.rangeEndInput.value);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
      new Notice(fa ? "بازه معتبر نیست (مثلاً 05:00 تا 10:00)." : "Invalid range (e.g., 05:00 to 10:00).");
      return;
    }
    this.selectedRange = { start, end };
    this.rangeInfoEl.setText(
      fa
        ? `بازه: ${formatSecondsReadable(start, true)} تا ${formatSecondsReadable(end, true)}`
        : `Range: ${formatSecondsReadable(start, false)} to ${formatSecondsReadable(end, false)}`
    );
  }

  clearRange() {
    const fa = this.uiLanguage === "fa";
    this.selectedRange = null;
    this.rangeStartInput.value = "";
    this.rangeEndInput.value = "";
    this.rangeInfoEl.setText(fa ? "کل فایل پردازش می‌شود." : "Full file will be transcribed.");
  }

  async transcribeSelectedFile() {
    if (!this.file || this.isBusy) return;
    this.isBusy = true;
    this.transcribeBtn.disabled = true;
    this.chooseBtn.disabled = true;
    this.stopBtn.disabled = false;
    this.transferBtn.disabled = true;
    this.copyBtn.disabled = true;
    this.errorEl.hide();
    this.savedNoteBadge.hide();
    this.transcriptInput.value = "";
    const fa = this.uiLanguage === "fa";

    this.progressLabelEl.setText(fa ? "آماده‌سازی…" : "Preparing…");
    this.progressFillEl.addClass("is-indeterminate");
    this.progressFillEl.style.width = "0%";
    this.progressContainerEl.show();

    try {
      await this.recognition.transcribeFile(this.file, this.language, this.selectedRange, {
        onStatus: (status) => {
          if (this.statusEl) this.statusEl.setText(status);
        },
        onDownloadProgress: (progress) => {
          if (!progress) { this.progressContainerEl.hide(); return; }
          this.progressFillEl.removeClass("is-indeterminate");
          const loaded = (progress.loadedBytes / 1048576).toFixed(1);
          const total = (progress.totalBytes / 1048576).toFixed(1);
          const asset = Object.values(TINYASR_ASSETS).find((item) => item.label === progress.assetLabel);
          const label = fa && asset?.labelFa ? asset.labelFa : progress.assetLabel;
          this.progressLabelEl.setText(`${label}: ${loaded}/${total} MB (${progress.percent}%)`);
          this.progressFillEl.style.width = `${progress.percent}%`;
          this.progressContainerEl.show();
        },
        onFileProgress: (progress) => {
          this.progressFillEl.removeClass("is-indeterminate");
          this.progressLabelEl.setText(
            fa
              ? `${progress.processedSeconds} از ${progress.totalSeconds} ثانیه (${progress.percent}%)`
              : `${progress.processedSeconds}s / ${progress.totalSeconds}s (${progress.percent}%)`
          );
          this.progressFillEl.style.width = `${progress.percent}%`;
          this.progressContainerEl.show();
        },
        onTranscriptUpdate: (committed, partial) => {
          const text = [committed, partial].filter(Boolean).join(" ").trim();
          this.transcriptInput.value = text;
          this.transcriptInput.scrollTop = this.transcriptInput.scrollHeight;
        },
        onError: (message) => {
          if (this.errorEl) {
            this.errorEl.setText(message);
            this.errorEl.show();
          }
        },
        onComplete: (text, savedNotePath) => {
          this.transcriptInput.value = text;
          if (savedNotePath) {
            this.savedNoteBadge.setText(fa ? `ذخیره شد: ${savedNotePath}` : `Saved: ${savedNotePath}`);
            this.savedNoteBadge.show();
          }
        },
      });
      const hasText = Boolean(this.transcriptInput.value.trim());
      this.transferBtn.disabled = !hasText;
      this.copyBtn.disabled = !hasText;
      this.statusEl.setText(hasText ? (fa ? "تکمیل شد" : "Complete") : (fa ? "متنی یافت نشد" : "No speech detected"));
      if (hasText && this.options.autoInsertToNote && this.target?.editor) {
        await this.transferTextToNote();
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message !== "cancelled" && this.errorEl) {
        this.errorEl.setText(message);
        this.errorEl.show();
      }
      this.statusEl.setText(fa ? "متوقف / خطا" : "Stopped / Failed");
      const hasText = Boolean(this.transcriptInput.value.trim());
      this.transferBtn.disabled = !hasText;
      this.copyBtn.disabled = !hasText;
    } finally {
      this.isBusy = false;
      if (this.chooseBtn) this.chooseBtn.disabled = false;
      if (this.transcribeBtn) this.transcribeBtn.disabled = !this.file;
      if (this.stopBtn) this.stopBtn.disabled = true;
      if (this.progressFillEl) this.progressFillEl.removeClass("is-indeterminate");
      if (this.progressContainerEl) this.progressContainerEl.hide();
    }
  }

  onClose() {
    if (this.isBusy) {
      this.recognition.cancelFileTranscription();
    }
    if (this.transcriptInput) {
      this.transcriptInput.value = "";
    }
    this.file = null;
    this.contentEl.empty();
  }
}

// ============================================================================
// 8. Plugin Entry Point
// ============================================================================

class AvakPlugin extends Plugin {
  async onload() {
    await this.loadSettings();

    this.modelManager = new ModelManager();
    this.engine = new TinyAsrEngine();
    this.recognition = new RecognitionManager(this.engine, this.modelManager, this.app);
    this.syncRecognitionConfig();

    this.api = this.buildApi();
    this.app.workspace.trigger("avak:api-ready", this.api);
    if (!window.AvakPlugins) window.AvakPlugins = {};
    window.AvakPlugins["avak"] = this.api;
    // Backward compatibility for integrations using the previous internal API key.
    if (!window.VoiceTypePlugins) window.VoiceTypePlugins = {};
    window.VoiceTypePlugins["voice-type"] = this.api;

    const ui = getUiText(this.settings.uiLanguage);
    this.addRibbonIcon("mic", "Avak — " + (this.settings.uiLanguage === "fa" ? "ضبط گفتار" : "Record speech"), () => {
      this.openRecorder();
    });
    this.addRibbonIcon("file-audio", this.settings.uiLanguage === "fa" ? "Avak — تبدیل فایل صوتی" : "Avak — Transcribe audio file", () => {
      this.openFileTranscriber();
    });

    this.addCommand({
      id: "open-voice-type-recorder",
      name: ui.command,
      callback: () => this.openRecorder(),
    });
    this.addCommand({
      id: "transcribe-voice-type-audio-file",
      name: this.settings.uiLanguage === "fa" ? "تبدیل فایل صوتی به متن" : "Transcribe audio file",
      callback: () => this.openFileTranscriber(),
    });

    this.addSettingTab(new AvakSettingTab(this.app, this));
  }

  syncRecognitionConfig() {
    if (!this.recognition) return;
    this.recognition.uiLanguage = this.settings.uiLanguage;
    this.recognition.autoUnloadOnIdleMobile = this.settings.autoUnloadOnIdleMobile;
    this.recognition.idleDisposeMinutes = this.settings.idleUnloadMinutes ?? 2;
    this.recognition.autoSaveTranscripts = this.settings.autoSaveTranscripts !== false;
    this.recognition.transcriptSaveFolder = this.settings.transcriptSaveFolder || "Voice Transcripts";
  }

  buildApi() {
    const plugin = this;
    let activeInputSession = null;

    const isSupportedInput = (element) => {
      if (!element || !element.tagName) return false;
      const tag = element.tagName.toLowerCase();
      if (tag === "textarea") return !element.disabled && !element.readOnly;
      if (tag !== "input" || element.disabled || element.readOnly) return false;
      return ["text", "search", "url", "tel", "email"].includes(
        String(element.type || "text").toLowerCase()
      );
    };

    const updateInputValue = (session, transcript) => {
      const input = session?.target;
      if (!input || !isSupportedInput(input)) return;
      const text = String(transcript || "");
      const nextValue = session.prefix + text + session.suffix;
      input.value = nextValue;
      const cursor = session.prefix.length + text.length;
      try { input.setSelectionRange(cursor, cursor); } catch (_) {}
      try {
        input.dispatchEvent(new Event("input", { bubbles: true }));
      } catch (_) {}
    };

    const startDictation = async (options = {}) => {
      if (plugin.recognition.isRecording) {
        throw new Error("Avak is already recording. Stop the current session first.");
      }
      const target = options.target || null;
      if (target && !isSupportedInput(target)) {
        throw new Error("Avak API supports editable text inputs and textareas. The target must not be disabled or read-only.");
      }

      plugin.syncRecognitionConfig();
      const language = options.language || plugin.settings.language;
      const session = target ? {
        target,
        originalValue: target.value,
        prefix: target.value.slice(0, target.selectionStart ?? target.value.length),
        suffix: target.value.slice(target.selectionEnd ?? target.value.length),
        onTranscript: options.onTranscript,
      } : null;
      activeInputSession = session;

      try {
        await plugin.recognition.start(
          null,
          language,
          false,
          {
            onStatus: (status) => options.onStatus?.(status),
            onDownloadProgress: (progress) => options.onDownloadProgress?.(progress),
            onStateChange: (recording) => {
              const state = recording ? "recording" : "idle";
              plugin.app.workspace.trigger("avak:state-change", { state, language });
              plugin.app.workspace.trigger("voice-type:state-change", { state, language });
              options.onStateChange?.(state);
            },
            onVolume: (volume) => options.onVolume?.(volume),
            onDurationTick: (seconds) => options.onDurationTick?.(seconds),
            onTranscriptUpdate: (committed, partial) => {
              const transcript = [committed, partial].filter(Boolean).join(" ").trim();
              if (session) updateInputValue(session, transcript);
              options.onTranscript?.(transcript, { committed, partial });
            },
            onError: (error) => options.onError?.(error),
          },
          { recordAudio: options.recordAudio ?? plugin.settings.recordMeetingAudio }
        );
        return true;
      } catch (error) {
        if (activeInputSession === session) activeInputSession = null;
        options.onError?.(error instanceof Error ? error.message : String(error));
        throw error;
      }
    };

    const stopDictation = async (options = {}) => {
      if (!plugin.recognition.isRecording) return null;
      const result = await plugin.recognition.stop({
        audioFolder: options.audioFolder || plugin.settings.audioSaveFolder,
      });
      activeInputSession = null;
      return result;
    };

    const cancelDictation = async () => {
      const session = activeInputSession;
      await plugin.recognition.cancel();
      if (session?.target && isSupportedInput(session.target)) {
        session.target.value = session.originalValue;
        try {
          session.target.setSelectionRange(session.prefix.length, session.prefix.length);
          session.target.dispatchEvent(new Event("input", { bubbles: true }));
        } catch (_) {}
      }
      activeInputSession = null;
    };

    return {
      version: 3,
      isRecording: () => plugin.recognition.isRecording,
      getState: () => plugin.engine.state,
      getSettings: () => ({ ...plugin.settings }),

      // Public, target-agnostic speech API.
      startDictation,
      stopDictation,
      cancelDictation,

      // Convenience adapter: adds a microphone button for an input/textarea.
      attachToInput: (input, options = {}) => {
        if (!isSupportedInput(input)) {
          throw new Error("attachToInput expects an editable input or textarea.");
        }
        let button = options.button || null;
        const ownsButton = !button;
        if (!button) {
          button = input.ownerDocument.createElement("button");
          button.type = "button";
          button.textContent = options.buttonText || "🎙";
          button.title = options.title || "Start voice typing with Avak";
          button.setAttribute("aria-label", button.title);
          input.insertAdjacentElement("afterend", button);
        }

        const originalText = button.textContent;
        const originalTitle = button.title;
        let destroyed = false;
        const setButtonState = (recording) => {
          if (destroyed) return;
          button.textContent = recording ? (options.stopButtonText || "■") : (options.buttonText || originalText || "🎙");
          button.title = recording ? (options.stopTitle || "Stop voice typing") : (options.title || originalTitle || "Start voice typing with Avak");
          button.setAttribute("aria-label", button.title);
        };
        const handleClick = async () => {
          if (plugin.recognition.isRecording) {
            if (activeInputSession?.target === input) {
              try { await stopDictation(options); } catch (error) { options.onError?.(error); }
            }
            return;
          }
          try {
            await startDictation({
              ...options,
              target: input,
              onStateChange: (state) => {
                setButtonState(state === "recording");
                options.onStateChange?.(state);
              },
            });
          } catch (error) {
            setButtonState(false);
            // startDictation already forwards errors through options.onError.
          }
        };
        button.addEventListener("click", handleClick);

        return {
          button,
          start: () => startDictation({
            ...options,
            target: input,
            onStateChange: (state) => {
              setButtonState(state === "recording");
              options.onStateChange?.(state);
            },
          }),
          stop: () => stopDictation(options),
          cancel: cancelDictation,
          destroy: () => {
            if (destroyed) return;
            destroyed = true;
            button.removeEventListener("click", handleClick);
            if (activeInputSession?.target === input) cancelDictation().catch(() => {});
            if (ownsButton) button.remove();
            else {
              button.textContent = originalText;
              button.title = originalTitle;
            }
          },
        };
      },

      // Backward-compatible API.
      startRecording: async (options = {}) => {
        plugin.syncRecognitionConfig();
        const target = captureEditorTarget(plugin.app);
        const lang = options.language || plugin.settings.language;
        const liveInsert = options.liveInsert !== false && Boolean(target.editor);
        await plugin.recognition.start(
          liveInsert ? target.editor : null,
          lang,
          liveInsert,
          {
            onStatus: () => {},
            onDownloadProgress: () => {},
            onStateChange: (isRecording) => {
              const state = isRecording ? "recording" : "idle";
              plugin.app.workspace.trigger("avak:state-change", { state, language: lang });
              plugin.app.workspace.trigger("voice-type:state-change", { state, language: lang });
              options.onStateChange?.(state);
            },
            onVolume: () => {},
            onDurationTick: () => {},
            onTranscriptUpdate: (committed, partial) => {
              options.onTranscript?.([committed, partial].filter(Boolean).join(" ").trim());
            },
            onError: (msg) => options.onError?.(msg),
          },
          { recordAudio: options.recordAudio ?? plugin.settings.recordMeetingAudio }
        );
      },

      stopRecording: stopDictation,
      cancelRecording: cancelDictation,

      transcribeFile: async (file, options = {}) => {
        plugin.syncRecognitionConfig();
        const lang = options.language || plugin.settings.language;
        const range = options.range || null;
        return plugin.recognition.transcribeFile(file, lang, range, {
          onStatus: (status) => options.onStatus?.(status),
          onDownloadProgress: (progress) => options.onDownloadProgress?.(progress),
          onFileProgress: (progress) => options.onProgress?.(progress),
          onTranscriptUpdate: (committed, partial) => options.onTranscript?.([committed, partial].filter(Boolean).join(" ").trim()),
          onError: (msg) => options.onError?.(msg),
        });
      },

      cancelFileTranscription: () => plugin.recognition.cancelFileTranscription(),

      releaseMemory: async () => {
        await plugin.engine.dispose();
      },

      insertAtCursor: (text) => {
        const target = captureEditorTarget(plugin.app);
        return insertAtCapturedTarget(target, text, plugin.settings.uiLanguage, plugin.app);
      },
    };
  }

  openRecorder() {
    this.syncRecognitionConfig();
    const target = captureEditorTarget(this.app);
    this.inlineRecorder?.close();
    this.inlineRecorder = new InlineRecorderUI(
      this.app,
      this.recognition,
      target,
      this.settings.language,
      this.settings.uiLanguage,
      {
        recordAudio: this.settings.recordMeetingAudio,
        audioFolder: this.settings.audioSaveFolder,
        liveInsert: this.settings.liveInsertInEditor !== false,
      }
    );
    this.inlineRecorder.open();
  }

  openFileTranscriber() {
    this.syncRecognitionConfig();
    const target = captureEditorTarget(this.app);
    new AudioFileTranscriptionModal(
      this.app,
      this.recognition,
      target,
      this.settings.language,
      this.settings.uiLanguage,
      {
        audioFolder: this.settings.audioSaveFolder,
        autoInsertToNote: this.settings.confirmBeforeInsert === false,
      }
    ).open();
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings() {
    this.syncRecognitionConfig();
    await this.saveData(this.settings);
  }

  async onunload() {
    this.inlineRecorder?.close();
    if (this.recognition) {
      this.recognition.cancelFileTranscription();
      if (this.recognition.isRecording) {
        await this.recognition.stop().catch(() => {});
      }
    }
    if (this.engine) {
      await this.engine.dispose();
    }
    this.app.workspace.trigger("avak:api-unavailable");
    if (window.AvakPlugins) {
      delete window.AvakPlugins["avak"];
    }
    if (window.VoiceTypePlugins) {
      delete window.VoiceTypePlugins["voice-type"];
    }
  }
}


// Creator channels and support section (adapted from HormuzHabit).
function renderCreatorSupport(container, language) {
  const fa = language === 'fa';
  const doc = container.ownerDocument;
  function el(parent, tag, cls, text) {
    const node = doc.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    parent.appendChild(node);
    return node;
  }
  function link(parent, cls, url, label) {
    const node = el(parent, 'a', cls);
    node.setAttribute('href', url);
    node.setAttribute('target', '_blank');
    node.setAttribute('rel', 'noopener noreferrer');
    node.setAttribute('aria-label', label);
    return node;
  }
  function logo(parent, type) {
    const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', type === 'bale' ? '0 0 64 64' : '0 0 24 24');
    svg.setAttribute('width', '28');
    svg.setAttribute('height', '28');
    svg.setAttribute('aria-hidden', 'true');
    function shape(tag, attrs) {
      const node = doc.createElementNS('http://www.w3.org/2000/svg', tag);
      for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
      svg.appendChild(node);
    }
    if (type === 'bale') {
      shape('circle', { cx: '32', cy: '32', r: '30', fill: '#22A06B' });
      shape('path', { d: 'M20 33 L28 41 L46 23', fill: 'none', stroke: '#fff', 'stroke-width': '6', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' });
    } else if (type === 'telegram') {
      shape('path', { fill: '#229ED9', d: 'M9.78 18.65l.28-4.23 7.68-6.92c.34-.31-.07-.46-.52-.19L7.74 13.3 3.64 12c-.88-.25-.89-.86.2-1.3l15.97-6.16c.73-.33 1.43.18 1.15 1.3l-2.72 12.81c-.19.91-.74 1.13-1.5.71L12.6 16.3l-1.99 1.93c-.23.23-.42.42-.83.42z' });
    } else if (type === 'youtube') {
      shape('path', { fill: '#FF0000', d: 'M23.5 6.2a3 3 0 0 0-2.1-2.1C19.5 3.5 12 3.5 12 3.5s-7.5 0-9.4.6A3 3 0 0 0 .5 6.2 31 31 0 0 0 0 12a31 31 0 0 0 .5 5.8 3 3 0 0 0 2.1 2.1c1.9.6 9.4.6 9.4.6s7.5 0 9.4-.6a3 3 0 0 0 2.1-2.1A31 31 0 0 0 24 12a31 31 0 0 0-.5-5.8z' });
      shape('path', { fill: '#fff', d: 'M9.6 8.4v7.2l6.2-3.6z' });
    } else {
      shape('path', { d: 'M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.7l-1.1-1.1a5.5 5.5 0 0 0-7.8 7.8L12 21l8.8-8.6a5.5 5.5 0 0 0 0-7.8Z', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.6', 'stroke-linejoin': 'round' });
    }
    parent.appendChild(svg);
  }
  const root = el(container, 'section', 'ot-support');
  root.setAttribute('dir', fa ? 'rtl' : 'ltr');
  root.setAttribute('aria-label', fa ? 'ارتباط با ما و حمایت' : 'Connect and support');
  el(root, 'style', '', `
    .ot-support{margin-block:32px 16px;color:var(--text-normal)}
    .ot-support .ot-contact-heading{margin:0 0 6px;font-size:1.1em;font-weight:650;color:var(--text-normal)}
    .ot-support .ot-contact-intro{margin:0 0 16px;font-size:.88em;line-height:1.8;color:var(--text-muted)}
    .ot-support .ot-channel-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}
    .ot-support a.ot-channel{display:flex;flex-direction:column;align-items:center;gap:8px;min-width:0;padding:18px 5px 12px;border:1px solid var(--background-modifier-border);border-radius:14px;background:var(--background-primary);color:var(--text-normal);text-decoration:none;box-shadow:0 3px 12px rgba(0,0,0,.025)}
    .ot-support .ot-channel-logo{display:flex;align-items:center;justify-content:center;width:46px;height:46px;border-radius:14px;background:var(--background-secondary)}
    .ot-support .ot-channel-logo svg{display:block;width:28px;height:28px;flex:none}
    .ot-support .ot-channel-name{font-size:.88em;font-weight:650;line-height:1.5;text-align:center}
    .ot-support .ot-channel-handle{font-size:clamp(9px,2.4vw,11px);color:var(--text-muted);direction:ltr;unicode-bidi:isolate;white-space:nowrap}
    .ot-support .ot-channel-join{margin-top:3px;font-size:.78em;color:var(--text-muted);line-height:1.8}
    .ot-support .ot-donation{display:flex;flex-wrap:wrap;align-items:center;gap:14px;margin-top:16px;padding:18px;border:1px solid var(--background-modifier-border);border-radius:14px;background:var(--background-secondary)}
    .ot-support .ot-donation-symbol{display:flex;align-items:center;justify-content:center;flex:0 0 42px;height:42px;border:1px solid var(--background-modifier-border);border-radius:50%;background:var(--background-primary);color:var(--text-accent)}
    .ot-support .ot-donation-symbol svg{width:21px;height:21px}
    .ot-support .ot-donation-copy{flex:1 1 150px;min-width:0}
    .ot-support .ot-donation-title{margin:0 0 4px;font-size:.95em;font-weight:650;color:var(--text-normal)}
    .ot-support .ot-donation-desc{margin:0;font-size:.82em;line-height:1.9;color:var(--text-muted)}
    .ot-support a.ot-donation-button{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:38px;padding:8px 18px;border-radius:9px;background:var(--interactive-accent);color:var(--text-on-accent);font-size:.85em;font-weight:600;text-decoration:none;white-space:nowrap;margin-inline-start:auto}
    .ot-support a:focus-visible{outline:2px solid var(--interactive-accent);outline-offset:4px}
  `);
  el(root, 'h3', 'ot-contact-heading', fa ? 'همراه ما باشید' : 'Stay connected');
  el(root, 'p', 'ot-contact-intro', fa ? 'آموزش‌ها، تازه‌ها و نکته‌های کاربردی ابسیدین را در کانال‌های ما دنبال کنید.' : 'Follow our channels for Obsidian tutorials, updates and practical tips.');
  const grid = el(root, 'div', 'ot-channel-grid');
  const channels = [
    ['bale', fa ? 'بله' : 'Bale', 'https://ble.ir/obsidiantut'],
    ['telegram', fa ? 'تلگرام' : 'Telegram', 'https://t.me/obsidiantut'],
    ['youtube', fa ? 'یوتیوب' : 'YouTube', 'https://youtube.com/@obsidiantut']
  ];
  for (const [type, name, url] of channels) {
    const card = link(grid, 'ot-channel', url, (fa ? 'عضویت در کانال ' : 'Join our ') + name);
    logo(el(card, 'span', 'ot-channel-logo'), type);
    el(card, 'span', 'ot-channel-name', name);
    const handle = el(card, 'span', 'ot-channel-handle', '@obsidiantut');
    handle.setAttribute('dir', 'ltr');
    el(card, 'span', 'ot-channel-join', fa ? 'عضویت در کانال ↗' : 'Join channel ↗');
  }
  const donate = el(root, 'div', 'ot-donation');
  logo(el(donate, 'span', 'ot-donation-symbol'), 'heart');
  const copy = el(donate, 'div', 'ot-donation-copy');
  el(copy, 'h4', 'ot-donation-title', fa ? 'با همراهی شما، ادامه می‌دهیم' : 'Help this project grow');
  el(copy, 'p', 'ot-donation-desc', fa ? 'اگر این افزونه برایتان مفید بوده، می‌توانید از ادامهٔ توسعهٔ آن حمایت کنید.' : 'If this plugin helps you, consider supporting its continued development.');
  const button = link(donate, 'ot-donation-button', 'https://reymit.ir/singhaf9270', fa ? 'حمایت مالی از سازنده در ریمیت' : 'Support the creator on Reymit');
  button.textContent = fa ? 'حمایت مالی ↗' : 'Donate ↗';
}
module.exports = AvakPlugin;