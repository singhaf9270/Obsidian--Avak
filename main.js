/*
 * Avak for Obsidian (v1.0.9)
 * Offline, live speech-to-text powered by TinyASR (https://github.com/dkaraush/tinyasr)
 * License: GPL-3.0-or-later
 */
"use strict";

const {
  Component,
  MarkdownRenderer,
  MarkdownView,
  Modal,
  Notice,
  Plugin,
  PluginSettingTab,
  Setting,
  normalizePath,
  requestUrl,
  setIcon,
} = require("obsidian");

const AVAK_GITHUB_REPO = "singhaf9270/Obsidian--Avak";
const AVAK_RAW_BASE = `https://raw.githubusercontent.com/${AVAK_GITHUB_REPO}/main`;
const AVAK_CHANGELOG_RAW_FA = `${AVAK_RAW_BASE}/CHANGELOG-FA.md`;
const AVAK_CHANGELOG_RAW_EN = `${AVAK_RAW_BASE}/CHANGELOG.md`;
const AVAK_RELEASES_PAGE_URL = `https://github.com/${AVAK_GITHUB_REPO}/releases`;
const AVAK_GUIDE_URL_EN = `https://github.com/${AVAK_GITHUB_REPO}/blob/main/README.md`;
const AVAK_GUIDE_URL_FA = `https://github.com/${AVAK_GITHUB_REPO}/blob/main/README-FA.md`;

// ============================================================================
// 0.5. Styled Notices & Cross-Vault Session Coordinator
// ============================================================================

function avakNotice(message, options = {}) {
  const text = String(message || "").trim();
  if (!text) return null;
  const duration = typeof options === "number" ? options : (options.duration ?? 4500);
  const explicitType = typeof options === "object" ? options.type : null;

  let type = explicitType;
  if (!type) {
    if (/خطا|کرش|نشد|نبود|معتبر نیست|پشتیبانی نمی‌شود|error|fail|crash|invalid|not found|unsupported/i.test(text)) {
      type = "error";
    } else if (/متوقف|لغو|حذف|هشدار|stop|cancel|delete|pause/i.test(text)) {
      type = "warning";
    } else if (/موفقیت|تکمیل|منتقل شد|درج شد|ذخیره|کپی شد|نصب شدند|complete|saved|copied|inserted|installed|transferred/i.test(text)) {
      type = "success";
    } else {
      type = "info";
    }
  }

  const iconMap = {
    success: "check-circle-2",
    error: "alert-circle",
    warning: "alert-triangle",
    info: "sparkles",
  };

  const frag = document.createDocumentFragment();
  const wrap = document.createElement("div");
  wrap.className = `vt-notice is-${type}`;
  wrap.setAttribute("dir", isRtlText(text, true) ? "rtl" : "ltr");

  const iconEl = document.createElement("span");
  iconEl.className = "vt-notice-icon";
  setIcon(iconEl, iconMap[type] || "sparkles");

  const textEl = document.createElement("span");
  textEl.className = "vt-notice-text";
  textEl.textContent = text;

  wrap.append(iconEl, textEl);
  frag.appendChild(wrap);
  const notice = new Notice(frag, duration);
  const hostEl = notice?.noticeEl || notice?.containerEl || wrap.closest?.(".notice");
  if (hostEl) hostEl.classList.add("vt-notice-host");
  return notice;
}

const AVAK_SESSION_LOCK_KEY = "avak:active-session-lock";
const AVAK_STOP_SIGNAL_KEY = "avak:remote-stop-signal";
const AVAK_LOCK_TTL_MS = 12000;

class CrossVaultCoordinator {
  constructor(app, onRemoteStop) {
    this.app = app;
    this.onRemoteStop = onRemoteStop;
    this.instanceId = `avak-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    this.vaultName = app?.vault?.getName?.() || "Obsidian";
    this.activeKind = null;
    this.heartbeatId = null;
    this.channel = null;

    try {
      if (typeof BroadcastChannel !== "undefined") {
        this.channel = new BroadcastChannel("avak-vault-sync");
        this.channel.onmessage = (ev) => this.handleMessage(ev?.data);
      }
    } catch (_) {
      this.channel = null;
    }

    this.boundStorage = (ev) => {
      if (!ev || ev.key !== AVAK_STOP_SIGNAL_KEY || !ev.newValue) return;
      try {
        const msg = JSON.parse(ev.newValue);
        this.handleMessage(msg);
      } catch (_) {}
    };
    window.addEventListener("storage", this.boundStorage);
  }

  handleMessage(msg) {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "stop-request" && msg.targetInstanceId === this.instanceId) {
      this.onRemoteStop?.(msg.fromVault || "");
    }
  }

  readRemoteLock() {
    try {
      if (typeof localStorage === "undefined") return null;
      const raw = localStorage.getItem(AVAK_SESSION_LOCK_KEY);
      if (!raw) return null;
      const data = JSON.parse(raw);
      if (!data || !data.instanceId || data.instanceId === this.instanceId) return null;
      if (Date.now() - (Number(data.updatedAt) || 0) > AVAK_LOCK_TTL_MS) return null;
      return data;
    } catch (_) {
      return null;
    }
  }

  writeLock(kind) {
    try {
      if (typeof localStorage === "undefined") return;
      localStorage.setItem(
        AVAK_SESSION_LOCK_KEY,
        JSON.stringify({
          instanceId: this.instanceId,
          vaultName: this.vaultName,
          kind,
          updatedAt: Date.now(),
        })
      );
    } catch (_) {}
  }

  clearLockIfOwned() {
    try {
      if (typeof localStorage === "undefined") return;
      const raw = localStorage.getItem(AVAK_SESSION_LOCK_KEY);
      if (!raw) return;
      const data = JSON.parse(raw);
      if (data && data.instanceId === this.instanceId) {
        localStorage.removeItem(AVAK_SESSION_LOCK_KEY);
      }
    } catch (_) {}
  }

  markActive(kind) {
    this.activeKind = kind;
    this.writeLock(kind);
    if (this.heartbeatId !== null) window.clearInterval(this.heartbeatId);
    this.heartbeatId = window.setInterval(() => {
      if (this.activeKind) this.writeLock(this.activeKind);
    }, 4000);
  }

  markIdle() {
    this.activeKind = null;
    if (this.heartbeatId !== null) {
      window.clearInterval(this.heartbeatId);
      this.heartbeatId = null;
    }
    this.clearLockIfOwned();
  }

  async requestRemoteStop(remoteLock) {
    if (!remoteLock?.instanceId) return;
    const payload = {
      type: "stop-request",
      targetInstanceId: remoteLock.instanceId,
      fromVault: this.vaultName,
      ts: Date.now(),
    };
    try { this.channel?.postMessage(payload); } catch (_) {}
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.setItem(AVAK_STOP_SIGNAL_KEY, JSON.stringify(payload));
      }
    } catch (_) {}

    // Wait up to 900ms for the other vault to release its lock
    for (let i = 0; i < 9; i++) {
      await new Promise((r) => window.setTimeout(r, 100));
      const cur = this.readRemoteLock();
      if (!cur || cur.instanceId !== remoteLock.instanceId) break;
    }
  }

  dispose() {
    this.markIdle();
    window.removeEventListener("storage", this.boundStorage);
    if (this.channel) {
      try { this.channel.close(); } catch (_) {}
      this.channel = null;
    }
  }
}


// ============================================================================
// 1. AudioCapture (Web Audio API + Inline AudioWorklet -> 16kHz Mono Float32)
// ============================================================================

const TARGET_SAMPLE_RATE = 16000;

const WORKLET_CODE = `
class PcmDownsampleProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.targetRate = (options.processorOptions && options.processorOptions.targetRate) || 16000;
    this.chunkSize = 1600;
    this.ringSize = 4096;
    this.ring = new Float32Array(this.ringSize);
    this.writePos = 0;
    this.readPos = 0;
    this.buffered = 0;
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
    const ratio = sampleRate / this.targetRate;

    let sumSq = 0;
    for (let i = 0; i < channel.length; i++) {
      sumSq += channel[i] * channel[i];
    }
    const rms = Math.sqrt(sumSq / channel.length);

    if (Math.abs(ratio - 1) < 0.001) {
      for (let i = 0; i < channel.length; i++) {
        this.pushSample(channel[i]);
      }
    } else {
      const outLen = Math.floor(channel.length / ratio);
      for (let i = 0; i < outLen; i++) {
        const idx = i * ratio;
        const idx0 = Math.floor(idx);
        const idx1 = Math.min(idx0 + 1, channel.length - 1);
        const frac = idx - idx0;
        this.pushSample(channel[idx0] * (1 - frac) + channel[idx1] * frac);
      }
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

async function ensureFolderExists(vault, folderPath) {
  const clean = normalizePath(folderPath || "");
  if (!clean || !vault?.adapter) return;
  const parts = clean.split("/").filter(Boolean);
  let current = "";
  for (const part of parts) {
    current = current ? `${current}/${part}` : part;
    if (!(await vault.adapter.exists(current))) {
      await vault.adapter.mkdir(current);
    }
  }
}

// ============================================================================
// 1.5. Persian Calendar API & Frontmatter Builder
// ============================================================================

const DEFAULT_FRONTMATTER_TEMPLATE = [
  "created: {{datetime}}",
  "date: {{jalali_date}}",
  "gregorian: {{gregorian_date}}",
  "source: {{source}}",
  "language: {{language}}",
  "tags:",
  "  - avak",
].join("\n");

const FRONTMATTER_VARIABLES = [
  "{{date}}",
  "{{jalali_date}}",
  "{{jalali_year}}",
  "{{jalali_month}}",
  "{{jalali_month_name}}",
  "{{jalali_month_name_en}}",
  "{{jalali_day}}",
  "{{season}}",
  "{{season_en}}",
  "{{gregorian_date}}",
  "{{hijri_date}}",
  "{{time}}",
  "{{datetime}}",
  "{{holiday}}",
  "{{events}}",
  "{{source}}",
  "{{language}}",
];

function getPersianCalendarApi(app) {
  try {
    return app?.plugins?.getPlugin?.("persian-calendar")?.api || null;
  } catch (_) {
    return null;
  }
}

function getDateTokens(app, date = new Date(), options = {}) {
  const pcApi = getPersianCalendarApi(app);
  const pad = (n) => String(n).padStart(2, "0");
  const gy = date.getFullYear();
  const gm = date.getMonth() + 1;
  const gd = date.getDate();
  const hh = pad(date.getHours());
  const mm = pad(date.getMinutes());
  const ss = pad(date.getSeconds());

  const gregorianDate = `${gy}-${pad(gm)}-${pad(gd)}`;
  const time = `${hh}:${mm}:${ss}`;
  const hijriOpts = options.hijriBasis === "umalqura" ? { base: "umalqura" } : undefined;

  let jy = gy;
  let jm = gm;
  let jd = gd;
  let jalaliMonthFa = "";
  let jalaliMonthEn = "";
  let seasonFa = "";
  let seasonEn = "";
  let hijriDate = "";
  let isHoliday = false;
  let events = [];

  if (pcApi && typeof pcApi.gregorianToJalali === "function") {
    try {
      const j = pcApi.gregorianToJalali(gy, gm, gd);
      if (j && Number.isFinite(j.jy)) {
        jy = j.jy;
        jm = j.jm;
        jd = j.jd;
      }
    } catch (_) {}
    if (typeof pcApi.jalaliMonthName === "function") {
      try { jalaliMonthFa = pcApi.jalaliMonthName(jm) || ""; } catch (_) {}
      try { jalaliMonthEn = pcApi.jalaliMonthName(jm, "en") || ""; } catch (_) {}
    }
    if (typeof pcApi.seasonName === "function") {
      const seasonIdx = Math.min(4, Math.max(1, Math.floor((jm - 1) / 3) + 1));
      try { seasonFa = pcApi.seasonName(seasonIdx) || ""; } catch (_) {}
      try { seasonEn = pcApi.seasonName(seasonIdx, "en") || ""; } catch (_) {}
    }
    if (typeof pcApi.gregorianToHijri === "function") {
      try {
        const h = hijriOpts ? pcApi.gregorianToHijri(gy, gm, gd, hijriOpts) : pcApi.gregorianToHijri(gy, gm, gd);
        if (h && Number.isFinite(h.hy)) {
          hijriDate = `${h.hy}-${pad(h.hm)}-${pad(h.hd)}`;
        }
      } catch (_) {}
    }
    if (typeof pcApi.checkHoliday === "function") {
      try { isHoliday = Boolean(pcApi.checkHoliday(date)); } catch (_) {}
    }
    if (typeof pcApi.dateToEvents === "function") {
      try {
        events = (hijriOpts ? pcApi.dateToEvents(date, hijriOpts) : pcApi.dateToEvents(date)) || [];
      } catch (_) {}
    }
  } else {
    try {
      const parts = new Intl.DateTimeFormat("en-u-ca-persian", {
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).formatToParts(date);
      jy = parseInt(parts.find((p) => p.type === "year")?.value || String(gy), 10);
      jm = parseInt(parts.find((p) => p.type === "month")?.value || String(gm), 10);
      jd = parseInt(parts.find((p) => p.type === "day")?.value || String(gd), 10);
    } catch (_) {}
  }

  const jalaliDateRaw = `${jy}-${pad(jm)}-${pad(jd)}`;
  const useJalali = options.calendarType !== "gregorian";
  const activeDateRaw = useJalali ? jalaliDateRaw : gregorianDate;

  const formatNum = (val) => {
    const s = String(val ?? "");
    if (options.usePersianNumbers) {
      if (pcApi && typeof pcApi.toFaNumber === "function") return pcApi.toFaNumber(s);
      return s.replace(/\d/g, (d) => "۰۱۲۳۴۵۶۷۸۹"[Number(d)]);
    }
    if (pcApi && typeof pcApi.toEnNumber === "function") return pcApi.toEnNumber(s);
    return s;
  };

  const eventTitles = events
    .map((e) => {
      if (!e) return "";
      if (typeof e.title === "string") return e.title;
      if (e.title && typeof e.title === "object") return e.title.fa || e.title.en || "";
      return "";
    })
    .filter(Boolean);

  return {
    hasPersianCalendarPlugin: Boolean(pcApi),
    date: formatNum(activeDateRaw),
    jalali_date: formatNum(jalaliDateRaw),
    jalali_year: formatNum(jy),
    jalali_month: formatNum(pad(jm)),
    jalali_month_name: jalaliMonthFa,
    jalali_month_name_en: jalaliMonthEn,
    jalali_day: formatNum(pad(jd)),
    season: seasonFa,
    season_en: seasonEn,
    gregorian_date: formatNum(gregorianDate),
    hijri_date: hijriDate ? formatNum(hijriDate) : "",
    time: formatNum(time),
    datetime: `${formatNum(activeDateRaw)} ${formatNum(time)}`,
    holiday: isHoliday ? "true" : "false",
    events: eventTitles.length
      ? `[${eventTitles.map((t) => `"${String(t).replace(/"/g, '\\"')}"`).join(", ")}]`
      : "[]",
    fileDateStamp: `${activeDateRaw}_${hh}-${mm}-${ss}`,
  };
}

function buildFrontmatterBlock(app, settings, meta = {}) {
  if (settings?.enableFrontmatter === false) return "";
  let template = String(
    settings?.frontmatterTemplate ?? DEFAULT_FRONTMATTER_TEMPLATE
  ).trim();
  if (!template) return "";

  template = template
    .replace(/^---\s*\r?\n/, "")
    .replace(/\r?\n---\s*$/, "")
    .trim();
  if (!template) return "";

  const tokens = getDateTokens(app, meta.date || new Date(), {
    calendarType: settings?.calendarType || "jalali",
    usePersianNumbers: Boolean(settings?.usePersianNumbers),
    hijriBasis: settings?.hijriBasis || "iran",
  });

  const vars = {
    ...tokens,
    source: meta.source || "voice",
    language: meta.language || settings?.language || "fa",
  };

  const rendered = template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, key) => {
    return Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key]) : "";
  });

  return `---\n${rendered}\n---\n\n`;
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
    this.paused = false;
  }

  get isCapturing() {
    return this.active;
  }

  get isPaused() {
    return this.paused;
  }

  async pause() {
    if (!this.active || this.paused) return;
    this.paused = true;
    if (this.context && this.context.state === "running") {
      try { await this.context.suspend(); } catch (_) {}
    }
  }

  async resume() {
    if (!this.active || !this.paused) return;
    if (this.context && this.context.state === "suspended") {
      try { await this.context.resume(); } catch (_) {}
    }
    this.paused = false;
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

      this.paused = false;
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
      if (!this.active || this.paused) return;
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
      if (!this.active || this.paused) return;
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
    this.paused = false;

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
    if (existing) return existing.data;

    const inflight = this.activeDownloads.get(descriptor.id);
    if (inflight) return inflight;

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
            onProgress({ assetLabel: descriptor.label, loadedBytes, totalBytes, percent });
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

    const finalBuffer = descriptor.gzipped ? await this.gunzip(rawBytes) : rawBytes.buffer;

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

function mem() { return new Uint8Array(x.memory.buffer); }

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
  if (pair && pair[0]) x.tinyasr_dealloc(pair[0], pair[1]);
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
  let raw = "";
  if (typeof arr === "string") {
    raw = arr.trim();
  } else if (Array.isArray(arr)) {
    raw = arr
      .map((w) => {
        if (typeof w === "string") return w;
        if (w && typeof w === "object") return w.text ?? w.word ?? w.w ?? w.t ?? "";
        return "";
      })
      .filter(Boolean)
      .join(" ");
  }
  return raw
    .replace(/\\s+([.,!?;:،؛؟])/g, "$1")
    .replace(/[.]+$/g, "")
    .trim();
}

function emitEvents(rawJson) {
  if (!rawJson) return;
  let ev = [];
  try { ev = JSON.parse(rawJson); } catch (_) { return; }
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

      if (!M) throw new Error(errMsg || "tinyasr_load failed");

      m.wasm = null;
      m.model = null;
      m.vad = null;

      postMessage({ type: "loaded" });
    } else if (m.type === "start") {
      if (!M) throw new Error("TinyASR model is not loaded.");
      if (S) { x.tinyasr_session_free(S); S = 0; }
      const l = putStr(m.lang);
      S = x.tinyasr_session_new(M, l[0], 0, x.tinyasr_clock(), BEAM, 0);
      free(l);
      if (!S) throw new Error("tinyasr_session_new failed");
      postMessage({ type: "started" });
    } else if (m.type === "push") {
      if (!S) {
        if (m.ack) postMessage({ type: "pushed" });
        return;
      }
      const pcm = m.pcm;
      const jsonStr = withPcm(pcm, (p) => str(x.tinyasr_session_push(S, p, pcm.length)));
      emitEvents(jsonStr);
      if (m.ack) postMessage({ type: "pushed" });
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
    postMessage({ type: "error", message: err instanceof Error ? err.message : String(err) });
  }
};
`;

function toArrayBuffer(input) {
  if (input instanceof ArrayBuffer) return input;
  if (ArrayBuffer.isView(input)) {
    if (input.byteOffset === 0 && input.byteLength === input.buffer.byteLength) return input.buffer;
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
    this.isLivePushing = false;
    this.liveQueue = [];
    this.liveQueuedSamples = 0;
  }

  get state() {
    return this._state;
  }

  async load(wasmBuffer, modelBuffer, vadBuffer, modelKey = "") {
    if (this._state === "ready" && this.loadedModelKey === modelKey) return;
    if (this._state === "listening") await this.forceReset();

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

    const wasmCopy = toArrayBuffer(wasmBuffer).slice(0);
    const modelCopy = toArrayBuffer(modelBuffer).slice(0);
    const vadCopy = toArrayBuffer(vadBuffer).slice(0);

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

  async startStream(language) {
    if (this._state !== "ready") throw new Error("TinyASR engine is not loaded.");
    this.clearLiveQueue();
    const langParam = language === "en-fa" ? "fa,en" : language;
    await this.sendAndWait({ type: "start", lang: langParam });
  }

  pushAudioChunk(pcm16kMono) {
    if (this._state !== "listening" || !this.worker) return;
    // Cap queued live audio to 1.2s so slow mobile CPUs don't build up latency
    const MAX_QUEUED_SAMPLES = Math.floor(TARGET_SAMPLE_RATE * 1.2);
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

  async pushAudioChunkAndWait(pcm16kMono, timeoutMs = 60000) {
    if (this._state !== "listening" || !this.worker) return;
    await this.sendAndWait(
      { type: "push", pcm: pcm16kMono, ack: true },
      [pcm16kMono.buffer],
      timeoutMs
    );
  }

  async stopStream(timeoutMs = 2500) {
    this.clearLiveQueue();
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

  rejectPending(err) {
    this.clearPendingTimer();
    const r = this.pendingReject;
    this.pendingResolve = null;
    this.pendingReject = null;
    if (r) r(err);
  }
}


function stripFeedTrailingPeriods(rawText) {
  let s = String(rawText || "").trim();
  if (!s) return "";
  // Remove trailing single/multiple periods or Arabic/Persian full stops at end of live feed chunks
  s = s.replace(/[.]+$/g, "").trim();
  return s;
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
    const text = stripFeedTrailingPeriods(this.normalizeSpacing(rawText));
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
    const text = stripFeedTrailingPeriods(this.normalizeSpacing(rawText));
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
    const text = stripFeedTrailingPeriods(this.normalizeSpacing(rawText));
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
    if (lines.length === 1) return { line: start.line, ch: start.ch + lines[0].length };
    return { line: start.line + lines.length - 1, ch: lines[lines.length - 1].length };
  }
}


function isEditableDomElement(el) {
  if (!el || el.nodeType !== 1) return false;
  if (el.closest?.(".vt-modal, .vt-quickbar, .vt-quickbar-preview-panel, .vt-inline-mic, .vt-api-mic-btn")) {
    return false;
  }
  if (el.closest?.(".cm-content")) return false;
  const tag = (el.tagName || "").toUpperCase();
  if (tag === "TEXTAREA") return !el.disabled && !el.readOnly;
  if (tag === "INPUT") {
    if (el.disabled || el.readOnly) return false;
    const type = (el.type || "text").toLowerCase();
    return ["text", "search", "url", "email", "tel", "number", ""].includes(type);
  }
  if (el.isContentEditable) return true;
  return false;
}

function getContentEditableCaretOffsets(el) {
  const fullText = el.textContent || "";
  const sel = window.getSelection?.();
  if (!sel || sel.rangeCount === 0) {
    return { start: fullText.length, end: fullText.length };
  }
  const range = sel.getRangeAt(0);
  if (!el.contains(range.startContainer) || !el.contains(range.endContainer)) {
    return { start: fullText.length, end: fullText.length };
  }
  try {
    const preStart = range.cloneRange();
    preStart.selectNodeContents(el);
    preStart.setEnd(range.startContainer, range.startOffset);
    const start = preStart.toString().length;

    const preEnd = range.cloneRange();
    preEnd.selectNodeContents(el);
    preEnd.setEnd(range.endContainer, range.endOffset);
    const end = preEnd.toString().length;

    return { start: Math.min(start, end), end: Math.max(start, end) };
  } catch (_) {
    return { start: fullText.length, end: fullText.length };
  }
}

function setContentEditableCaretOffset(el, targetOffset) {
  try {
    const sel = window.getSelection?.();
    if (!sel) return;
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let remaining = Math.max(0, targetOffset);
    let node = walker.nextNode();
    let lastTextNode = null;
    while (node) {
      lastTextNode = node;
      const len = node.nodeValue ? node.nodeValue.length : 0;
      if (remaining <= len) {
        const range = document.createRange();
        range.setStart(node, remaining);
        range.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range);
        return;
      }
      remaining -= len;
      node = walker.nextNode();
    }
    const range = document.createRange();
    if (lastTextNode) {
      range.setStart(lastTextNode, lastTextNode.nodeValue ? lastTextNode.nodeValue.length : 0);
    } else {
      range.selectNodeContents(el);
    }
    range.collapse(false);
    sel.removeAllRanges();
    sel.addRange(range);
  } catch (_) {}
}

class DOMInputIntegration {
  constructor() {
    this.resetSession();
  }

  resetSession() {
    this.active = false;
    this.el = null;
    this.prefix = "";
    this.suffix = "";
    this.originalValue = "";
  }

  isInputLike(el) {
    const tag = (el?.tagName || "").toUpperCase();
    return tag === "INPUT" || tag === "TEXTAREA";
  }

  getValue(el) {
    if (!el) return "";
    return this.isInputLike(el) ? (el.value || "") : (el.textContent || "");
  }

  normalizeSpacing(text) {
    return String(text || "")
      .replace(/\s+/g, " ")
      .replace(/\s+([.,!?;:،؛؟])/g, "$1")
      .trim();
  }

  ensureStart(el) {
    if (!el || !el.isConnected) return false;
    if (this.active && this.el === el) return true;
    this.el = el;
    this.originalValue = this.getValue(el);
    if (this.isInputLike(el)) {
      const start = typeof el.selectionStart === "number" ? el.selectionStart : this.originalValue.length;
      const end = typeof el.selectionEnd === "number" ? el.selectionEnd : start;
      this.prefix = this.originalValue.slice(0, start);
      this.suffix = this.originalValue.slice(end);
    } else {
      const { start, end } = getContentEditableCaretOffsets(el);
      this.prefix = this.originalValue.slice(0, start);
      this.suffix = this.originalValue.slice(end);
    }
    this.active = true;
    return true;
  }

  toWesternDigits(str) {
    return String(str || "")
      .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
      .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660));
  }

  applySessionText(el, rawText) {
    if (!this.ensureStart(el)) return;
    let text = stripFeedTrailingPeriods(this.normalizeSpacing(rawText));
    const isNumberInput =
      this.isInputLike(el) && (el.type || "").toLowerCase() === "number";

    if (isNumberInput) {
      text = this.toWesternDigits(text).replace(/[^0-9.-]/g, "");
      if (!text) return;
    }

    const prevChar = this.prefix ? this.prefix.charAt(this.prefix.length - 1) : "";
    const nextChar = this.suffix ? this.suffix.charAt(0) : "";
    const leadSpace = !isNumberInput && text && prevChar && !/\s/.test(prevChar) && !/[([{«“‘]/.test(prevChar) ? " " : "";
    const trailSpace = !isNumberInput && text && nextChar && !/\s/.test(nextChar) && !/[.,!?;:،؛؟)}\]»”’]/.test(nextChar) ? " " : "";
    const nextValue = `${this.prefix}${leadSpace}${text}${trailSpace}${this.suffix}`;
    const caretPos = (this.prefix + leadSpace + text).length;

    try {
      if (document.activeElement !== el) {
        try { el.focus({ preventScroll: true }); } catch (_) {}
      }
      if (this.isInputLike(el)) {
        el.value = nextValue;
        if (!isNumberInput) {
          try { el.setSelectionRange(caretPos, caretPos); } catch (_) {}
        }
      } else {
        el.textContent = nextValue;
        setContentEditableCaretOffset(el, caretPos);
      }
      el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
    } catch (_) {
      try { el.dispatchEvent(new Event("input", { bubbles: true })); } catch (_) {}
    }
  }

  finalizeSession(el) {
    const target = el || this.el;
    if (target && target.isConnected) {
      try { target.dispatchEvent(new Event("change", { bubbles: true })); } catch (_) {}
    }
    this.resetSession();
  }

  cancelSession(el) {
    const target = el || this.el;
    if (this.active && target && target.isConnected) {
      try {
        if (this.isInputLike(target)) {
          target.value = this.originalValue;
        } else {
          target.textContent = this.originalValue;
        }
        target.dispatchEvent(new Event("input", { bubbles: true }));
      } catch (_) {}
    }
    this.resetSession();
  }
}

// ============================================================================
// 5. RecognitionManager (Disk-backed Transcripts + Low RAM Footprint)
// ============================================================================



const PERF_BENCHMARK_KEY = "avak:last-benchmark";

function saveLastBenchmark(report) {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(PERF_BENCHMARK_KEY, JSON.stringify(report));
  } catch (_) {}
}

function loadLastBenchmark() {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(PERF_BENCHMARK_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch (_) {
    return null;
  }
}

class PerformanceTracker {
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
    } catch (_) {}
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
  recordChunk(ms, yieldMs = 0) {
    this.chunkCount++;
    this.totalChunkMs += ms;
    if (ms > this.maxChunkMs) this.maxChunkMs = ms;
    this.yieldMsTotal += yieldMs;
    if (this.chunkCount % 20 === 0) this.sampleHeap();
  }

  finish(audioDurationSec) {
    const now = performance.now();
    this.transcribeMs = this.transcribeStart ? Math.round(now - this.transcribeStart) : 0;
    const totalMs = Math.round(now - this.startedAt);
    this.sampleHeap();
    const safeDur = Math.max(0.1, Number(audioDurationSec) || 0.1);
    const rtf = Number(((totalMs / 1000) / safeDur).toFixed(3));
    const report = {
      fileName: this.meta.fileName || "audio",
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

const FILE_CHECKPOINT_KEY = "avak:last-file-checkpoint";

function saveFileCheckpoint(data) {
  try {
    if (typeof localStorage === "undefined") return;
    const payload = { ...data };
    if (typeof payload.transcript === "string" && payload.transcript.length > 180000) {
      payload.transcript = payload.transcript.slice(-180000);
      payload.transcriptTruncated = true;
    }
    localStorage.setItem(FILE_CHECKPOINT_KEY, JSON.stringify(payload));
  } catch (_) {}
}

function loadFileCheckpoint() {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(FILE_CHECKPOINT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch (_) {
    return null;
  }
}

function clearFileCheckpoint() {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.removeItem(FILE_CHECKPOINT_KEY);
  } catch (_) {}
}

class RecognitionManager {
  constructor(engine, modelManager, app = null) {
    this.app = app;
    this.engine = engine;
    this.modelManager = modelManager;
    this.audio = new AudioCapture();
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
    this.currentPartial = "";
    this.idleDisposeTimer = null;
    this.transcribeAbort = null;
    this.recordedPcmChunks = [];
    this.recordedSampleCount = 0;
    this.recordAudioEnabled = false;
    this.autoSaveTranscripts = true;
    this.transcriptSaveFolder = "Avak";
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

  async pauseRecording() {
    if (!this.isRecording || this.isPaused) return;
    this.isPaused = true;
    this.pausedAt = Date.now();
    await this.audio.pause();
    const fa = this.uiLanguage === "fa";
    this.callbacks?.onStatus?.(fa ? "توقف موقت" : "Paused");
    this.callbacks?.onPauseChange?.(true);
  }

  async resumeRecording() {
    if (!this.isRecording || !this.isPaused) return;
    if (this.pausedAt) {
      this.pausedTotalMs += Math.max(0, Date.now() - this.pausedAt);
      this.pausedAt = 0;
    }
    this.isPaused = false;
    await this.audio.resume();
    const ui = getUiText(this.uiLanguage || "fa");
    this.callbacks?.onStatus?.(ui.listening);
    this.callbacks?.onPauseChange?.(false);
  }

  async togglePauseRecording() {
    if (this.isPaused) await this.resumeRecording();
    else await this.pauseRecording();
    return this.isPaused;
  }

  cancelFileTranscription() {
    if (this.transcribeAbort) this.transcribeAbort.cancelled = true;
    this.resumeFileTranscription();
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
    this.recordedSampleCount = 0;
  }

  async saveTranscriptToVault(text, sourceLabel = "voice", language = "") {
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

    const frontmatter = buildFrontmatterBlock(this.app, this.settings, {
      date: now,
      source: safeSource,
      language: language || this.activeLanguage || this.settings?.language || "fa",
    });
    const content = `${frontmatter}${cleanText}\n`;

    try {
      await ensureFolderExists(this.app.vault, folder);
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
    const ui = getUiText(this.uiLanguage || "fa");

    await this.ensureEngineReady(language, callbacks);
    await this.engine.startStream(language);

    const getCombinedText = () =>
      [this.committedChunks.join(" "), this.currentPartial].filter(Boolean).join(" ").trim();

    this.unsubscribeEngine = this.engine.onResult((event) => {
      if (event.type === "partial") {
        this.currentPartial = event.text;
        callbacks?.onTranscriptUpdate?.(this.committedChunks.join(" "), this.currentPartial);
        if (this.liveInsertInEditor) {
          if (this.targetEditor) {
            this.editorIntegration.updateInterim(this.targetEditor, event.text);
          } else if (this.targetDomEl) {
            this.domIntegration.applySessionText(this.targetDomEl, getCombinedText());
          }
        }
      } else if (event.type === "commit") {
        if (event.text) this.committedChunks.push(event.text);
        this.currentPartial = "";
        callbacks?.onTranscriptUpdate?.(this.committedChunks.join(" "), "");
        if (this.liveInsertInEditor) {
          if (this.targetEditor && event.text) {
            this.editorIntegration.commitChunk(this.targetEditor, event.text);
          } else if (this.targetDomEl) {
            this.domIntegration.applySessionText(this.targetDomEl, getCombinedText());
          }
        }
      } else if (event.type === "replace") {
        this.committedChunks = event.text ? [event.text] : [];
        this.currentPartial = "";
        callbacks?.onTranscriptUpdate?.(this.committedChunks.join(" "), "");
        if (this.liveInsertInEditor) {
          if (this.targetEditor) {
            this.editorIntegration.replaceSessionText(this.targetEditor, event.text);
          } else if (this.targetDomEl) {
            this.domIntegration.applySessionText(this.targetDomEl, getCombinedText());
          }
        }
      } else if (event.type === "error") {
        callbacks?.onError?.(event.errorMessage || "TinyASR error.");
      }
    });

    try {
      const maxRecordSamples = TARGET_SAMPLE_RATE * 3600;
      await this.audio.start({
        onPcmChunk: (chunk) => {
          if (this.recordAudioEnabled && this.recordedSampleCount < maxRecordSamples) {
            this.recordedPcmChunks.push(new Float32Array(chunk));
            this.recordedSampleCount += chunk.length;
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

    this.isPaused = false;
    this.pausedAt = 0;
    this.pausedTotalMs = 0;
    this.startedAt = Date.now();
    this.timerId = window.setInterval(() => {
      const activePause = this.isPaused && this.pausedAt ? Math.max(0, Date.now() - this.pausedAt) : 0;
      const elapsed = Math.max(0, Math.floor((Date.now() - this.startedAt - this.pausedTotalMs - activePause) / 1000));
      callbacks?.onDurationTick?.(elapsed);
    }, 500);

    this.coordinator?.markActive("live");
    callbacks?.onStatus?.(ui.listening);
    callbacks?.onStateChange?.(true);
  }

  async saveRecordedAudioIfNeeded(folderPath = "Avak/Audio") {
    if (!this.recordAudioEnabled || !this.recordedPcmChunks.length) {
      this.recordedPcmChunks = [];
      this.recordedSampleCount = 0;
      return null;
    }

    const chunksToSave = this.recordedPcmChunks;
    this.recordedPcmChunks = [];
    this.recordedSampleCount = 0;
    const wavBuffer = encodeWavFromChunks(chunksToSave, TARGET_SAMPLE_RATE);
    chunksToSave.length = 0;

    const tokens = getDateTokens(this.app, new Date(), {
      calendarType: this.settings?.calendarType || "jalali",
      usePersianNumbers: false,
      hijriBasis: this.settings?.hijriBasis || "iran",
    });
    const stamp = tokens.fileDateStamp;
    const cleanFolder = normalizePath(folderPath || "Avak/Audio");
    const filePath = normalizePath(`${cleanFolder}/avak-${stamp}.wav`);

    if (this.app && this.app.vault && typeof this.app.vault.adapter?.writeBinary === "function") {
      try {
        await ensureFolderExists(this.app.vault, cleanFolder);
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
      this.isPaused = false;
      this.pausedAt = 0;
      this.pausedTotalMs = 0;
      await this.audio.stop();

      if (this.engine.state === "listening") {
        this.callbacks?.onStatus?.(ui.finalizing);
        await this.engine.stopStream(2500);
      }

      if (this.unsubscribeEngine) {
        this.unsubscribeEngine();
        this.unsubscribeEngine = null;
      }

      const fullText = stripFeedTrailingPeriods([this.committedChunks.join(" "), this.currentPartial].filter(Boolean).join(" ").trim());
      if (this.liveInsertInEditor && this.targetDomEl) {
        this.domIntegration.finalizeSession(this.targetDomEl);
      }
      const savedAudio = await this.saveRecordedAudioIfNeeded(options.audioFolder);
      const skipNoteSave = Boolean(options.skipAutoSave) || Boolean(this.targetDomEl);
      const savedNotePath = skipNoteSave
        ? null
        : await this.saveTranscriptToVault(fullText, "live", this.activeLanguage);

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

    try {
      persistCheckpoint("in_progress");

      await this.ensureEngineReady(language, callbacks);
      if (abort.cancelled) throw new Error("cancelled");

      stage = "decoding";
      perf.startDecode();
      persistCheckpoint("in_progress");
      callbacks?.onStatus?.(fa ? "در حال آماده‌سازی فایل…" : "Preparing media file…");

      let bytes = await file.arrayBuffer();
      if (abort.cancelled) { bytes = null; throw new Error("cancelled"); }

      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      decodeContext = new AudioCtx({ sampleRate: TARGET_SAMPLE_RATE });
      let decoded;
      try {
        decoded = await decodeContext.decodeAudioData(bytes);
      } catch (_) {
        bytes = null;
        throw new Error(fa
          ? "فرمت فایل پشتیبانی نمی‌شود یا فایل خراب است. از WAV، MP3، M4A، AAC، OGG، WebM، MP4 یا MOV استفاده کن."
          : "Unsupported or damaged media file. Try WAV, MP3, M4A, AAC, OGG, WebM, MP4, or MOV.");
      }
      bytes = null;

      if (abort.cancelled) { decoded = null; throw new Error("cancelled"); }

      const srcRate = decoded.sampleRate || TARGET_SAMPLE_RATE;
      fileDurationSec = Math.max(1, Math.floor(decoded.duration || (decoded.length / srcRate)));
      let startSample = 0;
      let endSample = decoded.length;
      effectiveRangeStartSec = 0;
      effectiveRangeEndSec = fileDurationSec;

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
        }
      }
      lastPositionSec = effectiveRangeStartSec;

      const channelCount = Math.max(1, decoded.numberOfChannels);
      const sliceLength = Math.max(1, endSample - startSample);
      const needsResample = Math.abs(srcRate - TARGET_SAMPLE_RATE) > 1;
      let monoData = null;

      // روش بهینه: استفاده از OfflineAudioContext برای Resample و میکس مونو با موتور بومی خارج از Main Thread
      const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
      if (OfflineCtx && (needsResample || channelCount > 1)) {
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

      // فال‌بک تک‌پاسه بدون ساخت آرایه واسط rawMono (کاهش مصرف RAM)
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
          if (!needsResample) {
            for (let i = 0; i < outLen; i++) {
              const srcIdx = startSample + i;
              let sum = 0;
              for (let ch = 0; ch < channelCount; ch++) sum += channels[ch][srcIdx];
              monoData[i] = sum * invCh;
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
            }
          }
          channels.length = 0;
        }
      }

      const outLength = monoData.length;

      // آزادسازی فوری بافر استریو و AudioContext پیش از شروع پردازش
      decoded = null;
      try { await decodeContext.close(); } catch (_) {}
      decodeContext = null;
      perf.endDecode();

      const chunkSize = 8000;
      const SEGMENT_SECONDS = 180; // تقسیم فایل‌های طولانی به بخش‌های ۳ دقیقه‌ای برای جلوگیری از پر شدن رم WASM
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

        currentSegCommitted = "";
        partialText = "";
        let segCommitCount = 0;
        let segPartialCount = 0;

        await this.engine.startStream(language);
        streamStarted = true;

        this.unsubscribeEngine = this.engine.onResult((event) => {
          if (event.type === "partial") {
            partialText = event.text;
            if (++segPartialCount % 25 === 0) {
              const combinedCommitted = [transcriptSoFar, currentSegCommitted].filter(Boolean).join(" ").trim();
              callbacks?.onTranscriptUpdate?.(combinedCommitted, partialText);
            }
          } else if (event.type === "commit") {
            const cleanCommit = stripFeedTrailingPeriods(event.text);
            if (cleanCommit) {
              currentSegCommitted = currentSegCommitted ? `${currentSegCommitted} ${cleanCommit}` : cleanCommit;
              callbacks?.onCommitChunk?.(cleanCommit);
            }
            partialText = "";
            if (++segCommitCount % 2 === 0) {
              const combinedCommitted = [transcriptSoFar, currentSegCommitted].filter(Boolean).join(" ").trim();
              callbacks?.onTranscriptUpdate?.(combinedCommitted, "");
            }
          } else if (event.type === "replace") {
            currentSegCommitted = event.text || "";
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
          const chunk = monoData.slice(offset, offset + count);
          const t0 = performance.now();
          await this.engine.pushAudioChunkAndWait(chunk, 60000);
          const chunkMs = performance.now() - t0;

          let yieldMs = 0;
          const isBalancedMode = (this.settings?.processingMode || "performance") === "balanced";
          if (isBalancedMode) {
            // مکث واقعی و تطبیقی (۴۵ تا ۱۵۰ میلی‌ثانیه) تا تفاوت مصرف CPU در مک و موبایل محسوس باشد
            yieldMs = Math.max(45, Math.min(150, Math.round(chunkMs * 1.5)));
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
          try { await this.engine.stopStream(15000); } catch (_) {}
        }
        streamStarted = false;
        if (this.unsubscribeEngine) {
          this.unsubscribeEngine();
          this.unsubscribeEngine = null;
        }

        // اگر در پایان بخش، متن partial باقی‌مانده داشت که commit نشد، آن را هم زنده ارسال کن
        const cleanLeftoverPartial = stripFeedTrailingPeriods(partialText);
        if (cleanLeftoverPartial) {
          callbacks?.onCommitChunk?.(cleanLeftoverPartial);
        }

        const segFinal = stripFeedTrailingPeriods([currentSegCommitted, cleanLeftoverPartial].filter(Boolean).join(" ").trim());
        if (segFinal) {
          transcriptSoFar = transcriptSoFar ? `${transcriptSoFar} ${segFinal}` : segFinal;
        }
        currentSegCommitted = "";
        partialText = "";
        persistCheckpoint("in_progress");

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
      const savedNotePath = await this.saveTranscriptToVault(transcript, baseName, language);

      perf.finish(totalSeconds);
      clearFileCheckpoint();

      callbacks?.onTranscriptUpdate?.(transcript, "");
      callbacks?.onStatus?.(fa ? "تبدیل فایل تمام شد" : "File transcription complete");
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
      const isCancelled = message === "cancelled";
      const partialTranscript = stripFeedTrailingPeriods(
        [transcriptSoFar, currentSegCommitted, partialText].filter(Boolean).join(" ").trim()
      );

      let savedPartialPath = null;
      if (partialTranscript) {
        const baseName = (file.name || "audio").replace(/\.[^.]+$/, "");
        const stamp = formatSecondsClock(lastPositionSec).replace(/:/g, "-");
        savedPartialPath = await this.saveTranscriptToVault(
          partialTranscript,
          `${baseName}_until_${stamp}`,
          language
        );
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
      this.coordinator?.markIdle();
      this.resumeFileTranscription();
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

// ============================================================================
// 6. Settings Tab
// ============================================================================

const DEFAULT_SETTINGS = {
  language: "fa",
  uiLanguage: "fa",
  directInsertMode: true,
  fileDirectInsertMode: true,
  micButtonPosition: "cursor",
  workEverywhere: true,
  autoShowMicOnFocus: true,
  autoUnloadOnIdleMobile: false,
  processingMode: "performance",
  idleUnloadMinutes: 2,
  recordMeetingAudio: false,
  audioSaveFolder: "Avak/Audio",
  autoSaveTranscripts: true,
  transcriptSaveFolder: "Avak",
  calendarType: "jalali",
  usePersianNumbers: false,
  hijriBasis: "iran",
  enableFrontmatter: true,
  frontmatterTemplate: DEFAULT_FRONTMATTER_TEMPLATE,
  migratedAvakFolder: true,
  lastSeenVersion: "",
};

const UI_TEXT = {
  fa: {
    settings: "تنظیمات Avak",
    uiLanguage: "زبان رابط کاربری",
    recognitionLanguage: "زبان تشخیص گفتار",
    recognitionDesc: "مدل زبان انتخابی فقط هنگام اولین استفاده دانلود می‌شود و بعداً آفلاین در دسترس است.",
    directInsert: "تایپ مستقیم در یادداشت (بدون باکس تأیید)",
    directInsertDesc: "روشن (پیش‌فرض): با زدن آیکون ضبط، متن مستقیم در محل نشانگر نوشته می‌شود و با زدن دوباره متوقف می‌گردد. خاموش: باکس پیش‌نمایش و تأیید باز می‌شود.",
    fileDirectInsert: "درج مستقیم متن فایل صوتی در یادداشت (بدون نیاز به تأیید)",
    fileDirectInsertDesc: "روشن (پیش‌فرض): پس از پایان تبدیل فایل صوتی، متن خودکار در محل نشانگر یادداشت فعال درج می‌شود و پنجره بسته می‌گردد. خاموش: متن در کادر پیش‌نمایش می‌ماند تا خودتان تأیید و منتقل کنید.",
    micPosition: "محل دکمهٔ ضبط",
    micPositionDesc: "تعیین کنید دکمهٔ میکروفون کنار نشانگر متن شناور باشد یا در گوشهٔ پایین صفحه ثابت بماند.",
    micPosCursor: "شناور کنار نشانگر متن",
    micPosBottomRight: "ثابت در گوشهٔ پایین راست",
    micPosBottomLeft: "ثابت در گوشهٔ پایین چپ",
    autoSaveTranscripts: "ذخیره خودکار متن‌ها در فایل یادداشت",
    autoSaveTranscriptsDesc: "متن‌های تبدیل‌شده بلافاصله در یک فایل Markdown ذخیره می‌شوند تا هم از بین نروند و هم حافظه رم اشغال نشود.",
    transcriptFolder: "پوشه ذخیره متن‌های تبدیل‌شده",
    transcriptFolderDesc: "مسیر نسبی داخل Vault (پیش‌فرض: Avak).",
    autoUnload: "آزادسازی خودکار حافظه در موبایل",
    autoDesc: "پس از توقف ضبط، منابع موتور تشخیص آزاد می‌شوند.",
    idleUnload: "آزادسازی خودکار RAM پس از بیکاری (دقیقه)",
    idleUnloadDesc: "موتور پس از این مدت بیکاری از حافظه خارج می‌شود (۰ = فوری پس از اتمام).",
    recordAudio: "ذخیره فایل صوتی هم‌زمان با ضبط",
    recordAudioDesc: "در جلسات، صدای ضبط‌شده را به صورت فایل WAV ذخیره می‌کند.",
    audioFolder: "پوشه ذخیره فایل‌های صوتی",
    audioFolderDesc: "مسیر نسبی داخل Vault (پیش‌فرض: Avak/Audio).",
    storage: "مدیریت فایل‌های آفلاین",
    deleteAll: "حذف همه فایل‌های آفلاین",
    downloading: "در حال دریافت",
    ready: "آماده",
    offline: "آفلاین",
    cancel: "لغو",
    start: "شروع ضبط",
    stop: "توقف",
    finalizing: "در حال نهایی‌سازی…",
    command: "شروع / توقف تایپ صوتی",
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
    directInsert: "Direct dictation into note (no confirmation box)",
    directInsertDesc: "On (default): clicking the mic icon types directly at the cursor and clicking again stops it. Off: shows a preview and confirmation bar before inserting.",
    fileDirectInsert: "Auto-insert audio file transcript into note (no confirmation)",
    fileDirectInsertDesc: "On (default): automatically inserts the transcribed text into the active note and closes the modal when finished. Off: keeps the text in the preview box for manual confirmation.",
    micPosition: "Record button position",
    micPositionDesc: "Choose whether the mic button floats near the text cursor or stays fixed in a bottom corner.",
    micPosCursor: "Floating near cursor",
    micPosBottomRight: "Fixed bottom-right",
    micPosBottomLeft: "Fixed bottom-left",
    autoSaveTranscripts: "Auto-save transcripts to Markdown notes",
    autoSaveTranscriptsDesc: "Saves transcribed text immediately to a Markdown note so it is never lost and doesn't stay in RAM.",
    transcriptFolder: "Transcripts folder",
    transcriptFolderDesc: "Vault-relative folder path (default: Avak).",
    autoUnload: "Release engine memory on mobile",
    autoDesc: "Recognition resources are released after recording stops.",
    idleUnload: "Auto-release RAM after idle (minutes)",
    idleUnloadDesc: "Unloads the engine from RAM after idle time (0 = immediately after finish).",
    recordAudio: "Save audio file while transcribing",
    recordAudioDesc: "Saves a WAV recording alongside live transcription for meetings.",
    audioFolder: "Audio recording folder",
    audioFolderDesc: "Vault-relative folder path (default: Avak/Audio).",
    storage: "Offline asset management",
    deleteAll: "Delete all offline assets",
    downloading: "Downloading",
    ready: "Ready",
    offline: "Offline",
    cancel: "Cancel",
    start: "Start recording",
    stop: "Stop",
    finalizing: "Finalizing…",
    command: "Start / Stop Avak dictation",
    checking: "Checking offline assets…",
    loading: "Loading recognition engine…",
    listening: "Listening",
    stopped: "Stopped",
    cancelled: "Cancelled",
  }
};
function getUiText(language) { return UI_TEXT[language] || UI_TEXT.en; }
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
    const settingsHeader = containerEl.createDiv({ cls: "vt-settings-header" });
    const titleGroup = settingsHeader.createDiv({ cls: "vt-settings-title-group" });
    titleGroup.createEl("h2", { text: t.settings, cls: "vt-settings-title" });
    if (this.plugin.manifest?.version) {
      titleGroup.createSpan({
        text: `v${this.plugin.manifest.version}`,
        cls: "vt-settings-version",
        attr: { dir: "ltr" },
      });
    }

    const headerActions = settingsHeader.createDiv({ cls: "vt-settings-header-actions" });

    const updatesBtn = headerActions.createEl("button", {
      type: "button",
      cls: "vt-header-pill-btn",
      attr: {
        title: fa ? "مشاهده تغییرات و آپدیت‌های جدید" : "View What's New & Releases",
        "aria-label": fa ? "آپدیت‌ها" : "Updates",
      },
    });
    const updatesIcon = updatesBtn.createSpan({ cls: "vt-header-pill-icon" });
    setIcon(updatesIcon, "sparkles");
    updatesBtn.createSpan({ text: fa ? "آپدیت‌ها" : "Updates" });
    updatesBtn.addEventListener("click", () => {
      this.plugin.openWhatsNewModal({ isAutoPopup: false });
    });

    const guideUrl = fa ? AVAK_GUIDE_URL_FA : AVAK_GUIDE_URL_EN;
    const guideBtn = headerActions.createEl("a", {
      cls: "vt-header-pill-btn",
      attr: {
        href: guideUrl,
        target: "_blank",
        rel: "noopener noreferrer",
        title: fa ? "آموزش کامل استفاده از Avak" : "Full Avak User Guide",
        "aria-label": fa ? "آموزش" : "Guide",
      },
    });
    const guideIcon = guideBtn.createSpan({ cls: "vt-header-pill-icon" });
    setIcon(guideIcon, "book-open");
    guideBtn.createSpan({ text: fa ? "آموزش" : "Guide" });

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
    new Setting(containerEl).setName(t.directInsert).setDesc(t.directInsertDesc).addToggle((toggle) =>
      toggle.setValue(this.plugin.settings.directInsertMode !== false).onChange(async (value) => {
        this.plugin.settings.directInsertMode = value;
        if (this.plugin.inlineRecorder) {
          this.plugin.inlineRecorder.directMode = value;
        }
        await this.plugin.saveSettings();
      })
    );
    new Setting(containerEl).setName(t.fileDirectInsert).setDesc(t.fileDirectInsertDesc).addToggle((toggle) =>
      toggle.setValue(this.plugin.settings.fileDirectInsertMode !== false).onChange(async (value) => {
        this.plugin.settings.fileDirectInsertMode = value;
        await this.plugin.saveSettings();
      })
    );
    new Setting(containerEl).setName(t.micPosition).setDesc(t.micPositionDesc).addDropdown((dropdown) =>
      dropdown
        .addOption("cursor", t.micPosCursor)
        .addOption("bottom-right", t.micPosBottomRight)
        .addOption("bottom-left", t.micPosBottomLeft)
        .setValue(this.plugin.settings.micButtonPosition || "cursor")
        .onChange(async (value) => {
          this.plugin.settings.micButtonPosition = value;
          if (this.plugin.inlineRecorder) {
            this.plugin.inlineRecorder.micPosition = value;
            this.plugin.inlineRecorder.positionMicButton();
          }
          await this.plugin.saveSettings();
        })
    );
    new Setting(containerEl)
      .setName(fa ? "فعال بودن در همه بخش‌های ابسیدین (فرانت‌متر، عنوان، جستجو و...)" : "Work everywhere in Obsidian (Properties, Title, Search, etc.)")
      .setDesc(fa
        ? "امکان تایپ صوتی در فیلدهای فرانت‌متر (Properties)، عنوان یادداشت، کادر جستجو، مودال‌ها و سایر ورودی‌های متنی ابسیدین."
        : "Allow voice dictation inside Frontmatter Properties, note title, search bars, modals, and other text inputs across Obsidian.")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.workEverywhere !== false).onChange(async (value) => {
          this.plugin.settings.workEverywhere = value;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName(fa ? "نمایش خودکار دکمه میکروفون روی فیلدهای متنی (موبایل و دسکتاپ)" : "Auto-show mic button on text fields (mobile & desktop)")
      .setDesc(fa
        ? "با لمس یا کلیک روی فرانت‌متر، عنوان یادداشت، کادر جستجو یا مودال‌ها، دکمه میکروفون خودکار ظاهر می‌شود."
        : "Automatically show the floating mic button when tapping/clicking Properties, title, search, or modal inputs.")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.autoShowMicOnFocus !== false).onChange(async (value) => {
          this.plugin.settings.autoShowMicOnFocus = value;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl).setName(t.autoSaveTranscripts).setDesc(t.autoSaveTranscriptsDesc).addToggle((toggle) =>
      toggle.setValue(this.plugin.settings.autoSaveTranscripts !== false).onChange(async (value) => {
        this.plugin.settings.autoSaveTranscripts = value;
        await this.plugin.saveSettings();
      })
    );
    new Setting(containerEl).setName(t.transcriptFolder).setDesc(t.transcriptFolderDesc).addText((text) =>
      text.setValue(this.plugin.settings.transcriptSaveFolder || "Avak").onChange(async (value) => {
        this.plugin.settings.transcriptSaveFolder = (value || "Avak").trim();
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
      text.setValue(this.plugin.settings.audioSaveFolder || "Avak/Audio").onChange(async (value) => {
        this.plugin.settings.audioSaveFolder = (value || "Avak/Audio").trim();
        await this.plugin.saveSettings();
      })
    );
    new Setting(containerEl)
      .setName(fa ? "حالت پردازش فایل صوتی" : "Audio file processing mode")
      .setDesc(fa
        ? "Performance: حداکثر سرعت تبدیل. Balanced: مدیریت تطبیقی سرعت برای کاهش فشار پیوسته CPU و حرارت در فایل‌های طولانی."
        : "Performance: maximum transcription speed. Balanced: adaptive pacing to reduce sustained CPU load and heat on long files.")
      .addDropdown((dropdown) =>
        dropdown
          .addOption("performance", fa ? "سریع (Performance)" : "Performance")
          .addOption("balanced", fa ? "متعادل (Balanced)" : "Balanced")
          .setValue(this.plugin.settings.processingMode || "performance")
          .onChange(async (value) => {
            this.plugin.settings.processingMode = value;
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

    // --- بخش تقویم فارسی (Persian Calendar API) ---
    containerEl.createEl("h3", { text: fa ? "تقویم فارسی و فرانت‌متر" : "Persian Calendar & Frontmatter" });

    const pcApi = getPersianCalendarApi(this.app);
    const statusBox = containerEl.createDiv({ cls: "vt-calendar-status" });
    statusBox.addClass(pcApi ? "is-connected" : "is-fallback");
    statusBox.setText(
      pcApi
        ? (fa ? "متصل به پلاگین Persian Calendar (API فعال است)" : "Connected to Persian Calendar plugin (API active)")
        : (fa ? "پلاگین Persian Calendar نصب/فعال نیست — استفاده از تقویم شمسی داخلی مرورگر" : "Persian Calendar plugin not detected — using built-in Jalali fallback")
    );

    let fmPreviewEl = null;
    const refreshFrontmatterPreview = () => {
      if (!fmPreviewEl) return;
      const preview = buildFrontmatterBlock(this.app, this.plugin.settings, {
        source: "live",
        language: this.plugin.settings.language,
      });
      fmPreviewEl.setText(preview ? preview.trim() : (fa ? "(فرانت‌متر غیرفعال است)" : "(Frontmatter disabled)"));
    };

    new Setting(containerEl)
      .setName(fa ? "نوع تقویم پیش‌فرض" : "Default calendar")
      .setDesc(fa ? "تاریخ استفاده‌شده در نام فایل و متغیر {{date}}." : "Calendar used for file names and the {{date}} variable.")
      .addDropdown((dropdown) =>
        dropdown
          .addOption("jalali", fa ? "شمسی (تقویم فارسی)" : "Jalali (Persian)")
          .addOption("gregorian", fa ? "میلادی" : "Gregorian")
          .setValue(this.plugin.settings.calendarType || "jalali")
          .onChange(async (value) => {
            this.plugin.settings.calendarType = value;
            await this.plugin.saveSettings();
            refreshFrontmatterPreview();
          })
      );

    new Setting(containerEl)
      .setName(fa ? "استفاده از اعداد فارسی در فرانت‌متر" : "Use Persian digits in frontmatter")
      .setDesc(fa ? "تبدیل اعداد تاریخ و ساعت به ارقام فارسی (۱۲۳) از طریق API تقویم فارسی." : "Convert date/time digits to Persian numerals using the Persian Calendar API.")
      .addToggle((toggle) =>
        toggle.setValue(Boolean(this.plugin.settings.usePersianNumbers)).onChange(async (value) => {
          this.plugin.settings.usePersianNumbers = value;
          await this.plugin.saveSettings();
          refreshFrontmatterPreview();
        })
      );

    new Setting(containerEl)
      .setName(fa ? "مبنای تقویم هجری قمری و مناسبت‌ها" : "Hijri calendar & events basis")
      .setDesc(fa ? "برای متغیرهای {{hijri_date}} و {{events}}." : "Used for {{hijri_date}} and {{events}}.")
      .addDropdown((dropdown) =>
        dropdown
          .addOption("iran", fa ? "مبنای ایران" : "Iran basis")
          .addOption("umalqura", fa ? "مبنای ام‌القری" : "Umm al-Qura basis")
          .setValue(this.plugin.settings.hijriBasis || "iran")
          .onChange(async (value) => {
            this.plugin.settings.hijriBasis = value;
            await this.plugin.saveSettings();
            refreshFrontmatterPreview();
          })
      );

    new Setting(containerEl)
      .setName(fa ? "افزودن فرانت‌متر به یادداشت‌های ذخیره‌شده" : "Add frontmatter to saved transcripts")
      .setDesc(fa ? "درج خودکار پراپرتی‌های YAML در ابتدای یادداشت‌های ذخیره‌شده در پوشه Avak." : "Automatically prepend YAML properties to notes saved in the Avak folder.")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.enableFrontmatter !== false).onChange(async (value) => {
          this.plugin.settings.enableFrontmatter = value;
          await this.plugin.saveSettings();
          refreshFrontmatterPreview();
        })
      );

    const fmSetting = new Setting(containerEl)
      .setName(fa ? "قالب فرانت‌متر (YAML)" : "Frontmatter template (YAML)")
      .setDesc(fa
        ? "هر کلید و مقدار دلخواه را وارد کنید (بدون نیاز به ---). برای افزودن متغیر روی دکمه‌های زیر کلیک کنید."
        : "Enter any custom YAML fields (without ---). Click any variable chip below to insert it.");
    fmSetting.settingEl.addClass("vt-fm-setting");

    let fmTextarea = null;
    fmSetting.addTextArea((ta) => {
      fmTextarea = ta.inputEl;
      ta.inputEl.addClass("vt-fm-textarea");
      ta.inputEl.setAttribute("dir", "ltr");
      ta.inputEl.rows = 7;
      ta.setValue(this.plugin.settings.frontmatterTemplate ?? DEFAULT_FRONTMATTER_TEMPLATE).onChange(async (value) => {
        this.plugin.settings.frontmatterTemplate = value;
        await this.plugin.saveSettings();
        refreshFrontmatterPreview();
      });
    });

    const chipsWrap = containerEl.createDiv({ cls: "vt-fm-chips", attr: { dir: "ltr" } });
    for (const token of FRONTMATTER_VARIABLES) {
      const chip = chipsWrap.createEl("button", { type: "button", text: token, cls: "vt-fm-chip" });
      chip.addEventListener("click", async () => {
        if (!fmTextarea) return;
        const start = fmTextarea.selectionStart ?? fmTextarea.value.length;
        const end = fmTextarea.selectionEnd ?? start;
        const val = fmTextarea.value;
        fmTextarea.value = val.slice(0, start) + token + val.slice(end);
        const pos = start + token.length;
        fmTextarea.setSelectionRange(pos, pos);
        fmTextarea.focus();
        this.plugin.settings.frontmatterTemplate = fmTextarea.value;
        await this.plugin.saveSettings();
        refreshFrontmatterPreview();
      });
    }

    const previewBox = containerEl.createDiv({ cls: "vt-fm-preview-wrap" });
    const previewHeader = previewBox.createDiv({ cls: "vt-fm-preview-header" });
    previewHeader.createSpan({ text: fa ? "پیش‌نمایش زنده فرانت‌متر:" : "Live frontmatter preview:", cls: "vt-section-label" });
    const resetFmBtn = previewHeader.createEl("button", {
      type: "button",
      text: fa ? "بازنشانی پیش‌فرض" : "Reset default",
      cls: "vt-mini-btn",
    });
    resetFmBtn.addEventListener("click", async () => {
      this.plugin.settings.frontmatterTemplate = DEFAULT_FRONTMATTER_TEMPLATE;
      if (fmTextarea) fmTextarea.value = DEFAULT_FRONTMATTER_TEMPLATE;
      await this.plugin.saveSettings();
      refreshFrontmatterPreview();
    });

    fmPreviewEl = previewBox.createEl("pre", { cls: "vt-fm-preview", attr: { dir: "ltr" } });
    refreshFrontmatterPreview();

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
          avakNotice(fa ? "بسته زبان حذف شد." : "Language pack deleted.");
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
              avakNotice(fa ? `مدل ${title} حذف شد.` : `${title} model deleted.`);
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
          avakNotice(fa ? "همه فایل‌های آفلاین حذف شدند." : "All offline assets deleted.");
          this.display();
        })
      );
    }
    const lastBench = loadLastBenchmark();
    if (lastBench) {
      containerEl.createEl("h3", { text: fa ? "گزارش عملکرد آخرین تبدیل (Benchmark)" : "Last Transcription Benchmark" });
      const benchBox = containerEl.createDiv({ cls: "vt-bench-box" });
      const rows = [
        [fa ? "فایل" : "File", `${lastBench.fileName} (${formatSecondsClock(lastBench.audioDurationSec)})`],
        [fa ? "حالت / Resampler" : "Mode / Resampler", `${lastBench.processingMode} · ${lastBench.resampler}`],
        [fa ? "زمان کل / نسبت RTF" : "Total time / RTF", `${(lastBench.totalMs / 1000).toFixed(2)}s · RTF ${lastBench.rtf}x`],
        [fa ? "زمان دیکود" : "Decode time", `${lastBench.decodeMs} ms`],
        [fa ? "میانگین / حداکثر هر چانک" : "Avg / Max chunk", `${lastBench.avgChunkMs} ms / ${lastBench.maxChunkMs} ms (${lastBench.chunkCount} chunks)`],
      ];
      if (lastBench.peakHeapMb !== null && lastBench.peakHeapMb !== undefined) {
        rows.push([fa ? "اوج مصرف JS Heap" : "Peak JS Heap", `${lastBench.peakHeapMb} MB`]);
      }
      for (const [k, v] of rows) {
        const row = benchBox.createDiv({ cls: "vt-bench-row" });
        row.createSpan({ text: k, cls: "vt-bench-key" });
        row.createSpan({ text: v, cls: "vt-bench-val", attr: { dir: "ltr" } });
      }
    }
    renderCreatorSupport(containerEl, this.plugin.settings.uiLanguage || "fa");
  }
}

// ============================================================================
// 7. UI helpers
// ============================================================================

function resolveActiveMarkdownView(app) {
  const view = app?.workspace?.getActiveViewOfType?.(MarkdownView);
  if (view && view.editor) return view;
  const leaves = app?.workspace?.getLeavesOfType?.("markdown") || [];
  for (const leaf of leaves) {
    if (leaf?.view?.editor) return leaf.view;
  }
  return null;
}

function resolveActiveMarkdownEditor(app) {
  return resolveActiveMarkdownView(app)?.editor || null;
}

function captureEditorTarget(app, options = {}) {
  const workEverywhere = options.workEverywhere !== false;
  const activeEl = document.activeElement;
  if (workEverywhere && isEditableDomElement(activeEl)) {
    return { type: "dom", domEl: activeEl, editor: null, from: null, to: null, filePath: null, fileName: null };
  }
  const view = resolveActiveMarkdownView(app);
  const editor = view?.editor || null;
  const filePath = view?.file?.path || null;
  const fileName = view?.file?.basename || null;
  if (activeEl && activeEl.closest?.(".cm-content") && editor) {
    const from = clampEditorPos(editor, editor.getCursor("from"));
    const to = clampEditorPos(editor, editor.getCursor("to"));
    return { type: "editor", domEl: null, editor, from, to, filePath, fileName };
  }
  if (workEverywhere && options.fallbackDomEl && options.fallbackDomEl.isConnected && isEditableDomElement(options.fallbackDomEl)) {
    return { type: "dom", domEl: options.fallbackDomEl, editor: null, from: null, to: null, filePath: null, fileName: null };
  }
  if (!editor) return { type: "none", domEl: null, editor: null, from: null, to: null, filePath: null, fileName: null };
  const from = clampEditorPos(editor, editor.getCursor("from"));
  const to = clampEditorPos(editor, editor.getCursor("to"));
  return { type: "editor", domEl: null, editor, from, to, filePath, fileName };
}

function insertTextIntoMarkdownString(content, text, from, to) {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.split(/\r?\n/);
  if (from && Number.isFinite(from.line) && from.line >= 0 && from.line < lines.length) {
    const lineIdx = Math.floor(from.line);
    const lineStr = lines[lineIdx];
    const ch = Math.max(0, Math.min(lineStr.length, Math.floor(from.ch || 0)));
    const toLine = (to && Number.isFinite(to.line))
      ? Math.max(lineIdx, Math.min(lines.length - 1, Math.floor(to.line)))
      : lineIdx;
    const toCh = (to && Number.isFinite(to.ch))
      ? Math.max(0, Math.min(lines[toLine].length, Math.floor(to.ch)))
      : ch;
    const samePos = lineIdx === toLine && ch === toCh;
    const before = lineStr.slice(0, ch);
    const after = lines[toLine].slice(toCh);
    let prefix = "";
    let suffix = "";
    if (samePos) {
      const prev = before.length > 0 ? before.charAt(before.length - 1) : "";
      const next = after.length > 0 ? after.charAt(0) : "";
      if (prev && !/\s/.test(prev) && !/[([{«“‘]/.test(prev)) prefix = " ";
      if (next && !/\s/.test(next) && !/[.,!?;:،؛؟)}\]»”’]/.test(next)) suffix = " ";
    }
    lines.splice(lineIdx, toLine - lineIdx + 1, `${before}${prefix}${text}${suffix}${after}`);
    return lines.join(eol);
  }
  const trimmed = content.trimEnd();
  return trimmed ? `${trimmed}${eol}${eol}${text}${eol}` : `${text}${eol}`;
}

async function insertIntoPinnedTarget(app, target, rawText) {
  const text = stripFeedTrailingPeriods(rawText);
  if (!text || !target) return { inserted: false, targetName: "" };

  // ۱) اگر یادداشت مقصد مشخص است، بدون مزاحمت برای کار فعلی کاربر، دقیقاً در همان یادداشت درج کن
  if (target.filePath && app) {
    const targetName = target.fileName || target.filePath;
    const leaves = app.workspace?.getLeavesOfType?.("markdown") || [];
    const matchingLeaf = leaves.find((leaf) => leaf?.view?.file?.path === target.filePath && leaf?.view?.editor);

    if (matchingLeaf) {
      const editor = matchingLeaf.view.editor;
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
      if (safeReplaceRange(editor, insertion, from, to)) {
        const lines = insertion.split("\n");
        const nextCursor = lines.length === 1
          ? { line: from.line, ch: from.ch + insertion.length }
          : { line: from.line + lines.length - 1, ch: lines[lines.length - 1].length };
        const clampedCursor = clampEditorPos(editor, nextCursor);
        target.from = clampedCursor;
        target.to = clampedCursor;

        // فقط اگر کاربر هنوز در همین یادداشت است مکان‌نما را جابجا کن تا مزاحم کارش در تب‌های دیگر نشود
        const activeView = app.workspace?.getActiveViewOfType?.(MarkdownView);
        if (activeView === matchingLeaf.view) {
          try { editor.setCursor(clampedCursor); } catch (_) {}
        }
        return { inserted: true, targetName };
      }
    }

    // اگر کاربر تب یادداشت را بسته یا به یادداشت دیگری رفته، مستقیم روی فایل در پس‌زمینه درج کن
    const tfile = app.vault?.getAbstractFileByPath?.(target.filePath);
    if (tfile) {
      try {
        if (typeof app.vault.process === "function") {
          await app.vault.process(tfile, (content) => insertTextIntoMarkdownString(content, text, target.from, target.to));
        } else {
          const content = await app.vault.read(tfile);
          const updated = insertTextIntoMarkdownString(content, text, target.from, target.to);
          await app.vault.modify(tfile, updated);
        }
        return { inserted: true, targetName: target.fileName || tfile.basename || target.filePath };
      } catch (_) {}
    }
  }

  // ۲) اگر هدف یک فیلد متنی متصل در DOM بود
  if (target.type === "dom" && target.domEl && target.domEl.isConnected) {
    const domInt = new DOMInputIntegration();
    domInt.applySessionText(target.domEl, text);
    domInt.finalizeSession(target.domEl);
    return { inserted: true, targetName: "" };
  }

  return { inserted: false, targetName: "" };
}

function refreshEditorTarget(target, app, options = {}) {
  if (!target) return { type: "none", domEl: null, editor: null, from: null, to: null };
  const workEverywhere = options.workEverywhere !== false;
  const activeEl = document.activeElement;

  if (workEverywhere && isEditableDomElement(activeEl)) {
    target.type = "dom";
    target.domEl = activeEl;
    target.editor = null;
    target.from = null;
    target.to = null;
    return target;
  }

  if (activeEl && activeEl.closest?.(".cm-content")) {
    const activeEditor = resolveActiveMarkdownEditor(app);
    if (activeEditor) {
      target.type = "editor";
      target.domEl = null;
      target.editor = activeEditor;
      const cursor = clampEditorPos(activeEditor, activeEditor.getCursor());
      target.from = cursor;
      target.to = cursor;
      return target;
    }
  }

  if (target.type === "dom" && target.domEl && target.domEl.isConnected) {
    return target;
  }

  const activeEditor = resolveActiveMarkdownEditor(app);
  if (activeEditor) {
    target.type = "editor";
    target.domEl = null;
    if (target.editor !== activeEditor) {
      target.editor = activeEditor;
      const cursor = clampEditorPos(activeEditor, activeEditor.getCursor());
      target.from = cursor;
      target.to = cursor;
    } else {
      target.from = clampEditorPos(target.editor, target.from || target.editor.getCursor());
      target.to = clampEditorPos(target.editor, target.to || target.from);
    }
  }
  return target;
}

function insertAtCapturedTarget(target, rawText, uiLanguage = "fa", app = null) {
  const text = stripFeedTrailingPeriods(rawText);
  if (!text) return false;
  if (app) refreshEditorTarget(target, app);

  if (target?.type === "dom" && target.domEl && target.domEl.isConnected) {
    const domInt = new DOMInputIntegration();
    domInt.applySessionText(target.domEl, text);
    domInt.finalizeSession(target.domEl);
    return true;
  }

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

function normalizeDigitsToWestern(str) {
  return String(str || "")
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660));
}

function parseTimeTokenToSeconds(raw) {
  const s = normalizeDigitsToWestern(raw).trim().replace(/[؛،]/g, ":");
  if (!s) return NaN;
  if (/^\d+(\.\d+)?$/.test(s)) return Math.max(0, Math.floor(parseFloat(s)));
  const parts = s.split(":").map((p) => {
    const t = p.trim();
    return /^\d+(\.\d+)?$/.test(t) ? parseFloat(t) : NaN;
  });
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return NaN;
  if (parts.length === 2) return Math.floor(parts[0] * 60 + parts[1]);
  if (parts.length === 3) return Math.floor(parts[0] * 3600 + parts[1] * 60 + parts[2]);
  return NaN;
}

function formatSecondsClock(sec) {
  const total = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function formatSecondsReadable(sec, fa = true) {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  if (m === 0) return fa ? `${s} ثانیه` : `${s}s`;
  return formatSecondsClock(s);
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
    this.directMode = options.directMode !== false;
    this.micPosition = options.micPosition || "cursor";
    this.fa = uiLanguage === "fa";
    this.t = getUiText(uiLanguage);
    this.currentTranscript = "";
    this.isBusy = false;
    this.isListening = false;
    this.recordAudio = Boolean(options.recordAudio);
    this.micButton = null;
    this.pauseButton = null;
    this.toolbar = null;
    this.toolbarPauseBtn = null;
    this.isPaused = false;
    this.previewPanel = null;
    this.previewTextEl = null;
    this.timerEl = null;
    this.statusEl = null;
    this.downloadBar = null;
    this.didDownloadAssets = false;
    this.rafId = null;
    this.isCloseMode = false;
    this.longPressTimer = null;
    this.closeModeRevertTimer = null;
    this.suppressNextClick = false;
    this.pointerStartPos = null;
    this.workEverywhere = options.workEverywhere !== false;
    this.boundReposition = () => this.scheduleReposition();
    this.boundFocusIn = (e) => {
      if (this.isListening || !this.workEverywhere) return;
      const el = e.target;
      if (isEditableDomElement(el)) {
        this.target.type = "dom";
        this.target.domEl = el;
        this.target.editor = null;
        this.scheduleReposition();
      } else if (el && el.closest?.(".cm-content")) {
        this.refreshTargetPosition();
        this.scheduleReposition();
      }
    };
    this.viewportListener = () => this.syncMobilePosition();
    this.boundOutsidePointerDown = (e) => {
      if (this.isCloseMode && this.micButton && !this.micButton.contains(e.target)) {
        this.exitCloseMode();
      }
    };
  }

  open() {
    refreshEditorTarget(this.target, this.app, { workEverywhere: this.workEverywhere });
    if (!this.target?.editor && !this.target?.domEl) {
      avakNotice(
        this.fa
          ? "ابتدا روی یک یادداشت، فرانت‌متر یا کادر متنی کلیک کنید."
          : "Click inside a note, frontmatter property, or text input first."
      );
      return;
    }
    this.refreshTargetPosition();
    this.createMicButton();

    document.addEventListener("focusin", this.boundFocusIn, true);
    document.addEventListener("selectionchange", this.boundReposition);
    document.addEventListener("keyup", this.boundReposition);
    document.addEventListener("mouseup", this.boundReposition);
    document.addEventListener("pointerdown", this.boundOutsidePointerDown, true);
    window.addEventListener("scroll", this.boundReposition, true);
    window.addEventListener("resize", this.boundReposition);
    this.workspaceResizeRef = this.app.workspace.on("resize", this.boundReposition);

    if (window.visualViewport) {
      window.visualViewport.addEventListener("resize", this.viewportListener);
      window.visualViewport.addEventListener("scroll", this.viewportListener);
    }
  }

  scheduleReposition() {
    if (this.rafId !== null) return;
    this.rafId = window.requestAnimationFrame(() => {
      this.rafId = null;
      if (!this.isListening) this.refreshTargetPosition();
      this.positionMicButton();
    });
  }

  refreshTargetPosition() {
    refreshEditorTarget(this.target, this.app, { workEverywhere: this.workEverywhere });
    if (this.target?.type === "dom" && this.target.domEl) return;
    if (!this.target?.editor) return;
    const cursor = clampEditorPos(this.target.editor, this.target.editor.getCursor());
    this.target.from = { line: cursor.line, ch: cursor.ch };
    this.target.to = { line: cursor.line, ch: cursor.ch };
  }

  detectRtlDirection() {
    if (this.target?.type === "dom" && this.target.domEl) {
      const el = this.target.domEl;
      const val = ("value" in el ? el.value : el.textContent) || "";
      if (val.trim()) return isRtlText(val, this.fa);
      const dirAttr = el.getAttribute("dir");
      if (dirAttr === "rtl") return true;
      if (dirAttr === "ltr") return false;
      const computed = window.getComputedStyle(el).direction;
      if (computed === "rtl") return true;
      if (computed === "ltr") return false;
      return this.fa;
    }
    const editor = this.target?.editor;
    const cursor = this.target?.from || (editor ? clampEditorPos(editor, editor.getCursor()) : { line: 0, ch: 0 });
    const lineText = editor?.getLine ? (editor.getLine(cursor.line) || "") : "";
    if (lineText.trim()) return isRtlText(lineText, this.fa);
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
    this.isCloseMode = false;
    this.suppressNextClick = false;
    this.pointerStartPos = null;

    const button = document.createElement("button");
    button.className = "vt-inline-mic";
    button.type = "button";
    this.updateMicButtonVisual(button, "idle");

    const cancelLongPress = () => {
      this.pointerStartPos = null;
      if (this.longPressTimer !== null) {
        window.clearTimeout(this.longPressTimer);
        this.longPressTimer = null;
      }
    };

    button.addEventListener("mousedown", (e) => {
      if (!this.isCloseMode) e.preventDefault();
    });

    button.addEventListener("pointerdown", (e) => {
      if (e.button !== undefined && e.button !== 0) return;
      if (this.isCloseMode) return;

      cancelLongPress();
      this.pointerStartPos = { x: e.clientX, y: e.clientY };
      this.longPressTimer = window.setTimeout(() => {
        this.longPressTimer = null;
        this.pointerStartPos = null;
        this.suppressNextClick = true;
        try { navigator.vibrate?.(15); } catch (_) {}
        this.enterCloseMode();
      }, 550);
    });

    button.addEventListener("pointermove", (e) => {
      if (!this.pointerStartPos) return;
      const dx = e.clientX - this.pointerStartPos.x;
      const dy = e.clientY - this.pointerStartPos.y;
      if (dx * dx + dy * dy > 100) {
        cancelLongPress();
      }
    });

    button.addEventListener("pointerup", cancelLongPress);
    button.addEventListener("pointercancel", cancelLongPress);
    button.addEventListener("pointerleave", cancelLongPress);
    button.addEventListener("contextmenu", (e) => e.preventDefault());

    button.addEventListener("click", () => {
      if (this.suppressNextClick) {
        this.suppressNextClick = false;
        return;
      }
      if (this.isCloseMode) {
        this.dismiss();
        return;
      }
      if (this.directMode && this.isListening) {
        this.confirmRecording();
        return;
      }
      this.refreshTargetPosition();
      this.startRecording();
    });

    document.body.appendChild(button);
    this.micButton = button;
    this.positionMicButton();
  }

  enterCloseMode() {
    if (!this.micButton) return;
    this.isCloseMode = true;
    this.updateMicButtonVisual(this.micButton, "close");

    if (this.closeModeRevertTimer !== null) {
      window.clearTimeout(this.closeModeRevertTimer);
    }
    this.closeModeRevertTimer = window.setTimeout(() => {
      this.exitCloseMode();
    }, 4000);
  }

  exitCloseMode() {
    if (this.closeModeRevertTimer !== null) {
      window.clearTimeout(this.closeModeRevertTimer);
      this.closeModeRevertTimer = null;
    }
    if (!this.isCloseMode) return;
    this.isCloseMode = false;
    if (this.micButton) {
      this.updateMicButtonVisual(this.micButton, this.isListening ? "recording" : "idle");
    }
  }

  async dismiss() {
    this.exitCloseMode();
    if (this.isListening || this.recognition.isRecording) {
      await this.recognition.cancel().catch(() => {});
    }
    this.isListening = false;
    this.isBusy = false;
    this.close();
    this.options.onDismiss?.();
  }

  updateMicButtonVisual(button, state, statusText = "") {
    if (!button) return;
    button.classList.toggle("is-recording", state === "recording");
    button.classList.toggle("is-preparing", state === "preparing");
    button.classList.toggle("is-close-mode", state === "close");
    button.empty();
    if (state === "close") {
      setIcon(button, "x");
      button.title = this.fa ? "بستن دکمه تایپ صوتی" : "Close voice typing button";
    } else if (state === "recording") {
      setIcon(button, "square");
      button.title = statusText || (this.fa ? "توقف ضبط (نگه‌دارید برای بستن)" : "Stop recording (hold to close)");
    } else if (state === "preparing") {
      setIcon(button, "loader");
      button.title = statusText || (this.fa ? "آماده‌سازی…" : "Preparing…");
    } else {
      setIcon(button, "mic");
      button.title = this.fa ? "شروع تایپ صوتی (نگه‌دارید برای بستن)" : "Start voice typing (hold to close)";
    }
    button.setAttribute("aria-label", button.title);
  }

  positionMicButton() {
    if (!this.micButton) return;

   if (this.micPosition === "bottom-right" || this.micPosition === "bottom-left") {
      this.micButton.classList.toggle("is-fixed-br", this.micPosition === "bottom-right");
      this.micButton.classList.toggle("is-fixed-bl", this.micPosition === "bottom-left");
      const noteEl =
        document.querySelector(".workspace-leaf.mod-active .markdown-source-view") ||
        document.querySelector(".workspace-leaf.mod-active .view-content");
      const rect = noteEl?.getBoundingClientRect();
      if (rect && rect.width > 0 && rect.height > 0) {
        const isMobile = window.innerWidth <= 520;
        const size = 44;
        const padX = isMobile ? 30 : 18;
        const padBottom = isMobile ? 105 : 18;
        const x = this.micPosition === "bottom-right"
          ? rect.right - size - padX
          : rect.left + padX;
        const y = rect.bottom - size - padBottom;
        this.micButton.style.left = `${Math.max(8, Math.min(window.innerWidth - size - 8, x))}px`;
        this.micButton.style.top = `${Math.max(8, Math.min(window.innerHeight - size - 8, y))}px`;
        this.micButton.style.right = "auto";
        this.micButton.style.bottom = "auto";
        this.micButton.style.transform = "none";
      } else {
        this.micButton.style.left = "";
        this.micButton.style.top = "";
        this.micButton.style.right = "";
        this.micButton.style.bottom = "";
        this.micButton.style.transform = "";
      }
      this.positionDirectPauseButton();
      return;
    }

    this.micButton.classList.remove("is-fixed-br", "is-fixed-bl");
    this.micButton.style.right = "";
    this.micButton.style.bottom = "";

    this.micButton.classList.remove("is-fixed-br", "is-fixed-bl");

    const isRtl = this.detectRtlDirection();
    this.micButton.classList.toggle("is-rtl", isRtl);

    let rect = null;
    if (this.target?.type === "dom" && this.target.domEl && this.target.domEl.isConnected) {
      const el = this.target.domEl;
      const elRect = el.getBoundingClientRect();
      if (elRect && (elRect.width > 0 || elRect.height > 0)) {
        rect = elRect;
      }
    }

    const editor = this.target?.editor;
    const cm = editor?.cm;
    if (!rect) try {
      if (cm?.coordsAtPos && cm?.state?.doc) {
        const cursor = clampEditorPos(editor, editor.getCursor());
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

    const btnSize = 34;
    const vv = window.visualViewport;
    const vpWidth = vv ? vv.width : window.innerWidth;
    const vpHeight = vv ? vv.height : window.innerHeight;
    const vpTop = vv ? vv.offsetTop : 0;
    const vpLeft = vv ? vv.offsetLeft : 0;
    const rawX = isRtl ? (rect.left - btnSize - 8) : (rect.right + 8);
    const x = Math.min(vpLeft + vpWidth - btnSize - 8, Math.max(vpLeft + 8, rawX));
    const y = Math.min(vpTop + vpHeight - btnSize - 8, Math.max(vpTop + 8, rect.top - 5));
    this.micButton.style.left = `${x}px`;
    this.micButton.style.top = `${y}px`;
    this.micButton.style.transform = "none";
    this.positionDirectPauseButton();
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

  showDownloadBar(label, percent = null, loadedBytes = 0, totalBytes = 0) {
    if (!this.downloadBar) {
      const bar = document.createElement("div");
      bar.className = "vt-download-bar";
      bar.setAttribute("dir", this.fa ? "rtl" : "ltr");

      const top = document.createElement("div");
      top.className = "vt-download-bar-top";

      const title = document.createElement("span");
      title.className = "vt-download-bar-title";

      const meta = document.createElement("span");
      meta.className = "vt-download-bar-meta";

      top.append(title, meta);

      const track = document.createElement("div");
      track.className = "vt-download-bar-track";
      const fill = document.createElement("div");
      fill.className = "vt-download-bar-fill";
      track.appendChild(fill);

      bar.append(top, track);
      document.body.appendChild(bar);
      this.downloadBar = bar;
    }

    const titleEl = this.downloadBar.querySelector(".vt-download-bar-title");
    const metaEl = this.downloadBar.querySelector(".vt-download-bar-meta");
    const fillEl = this.downloadBar.querySelector(".vt-download-bar-fill");

    if (titleEl) titleEl.textContent = label;
    if (percent === null) {
      if (metaEl) metaEl.textContent = "";
      if (fillEl) {
        fillEl.classList.add("is-indeterminate");
        fillEl.style.width = "30%";
      }
    } else {
      const loadedMb = (loadedBytes / 1048576).toFixed(1);
      const totalMb = (totalBytes / 1048576).toFixed(1);
      if (metaEl) {
        metaEl.textContent = totalBytes > 0 ? `${loadedMb}/${totalMb} MB (${percent}%)` : `${percent}%`;
      }
      if (fillEl) {
        fillEl.classList.remove("is-indeterminate");
        fillEl.style.width = `${Math.max(0, Math.min(100, percent))}%`;
      }
    }
  }

  hideDownloadBar() {
    if (this.downloadBar) {
      this.downloadBar.remove();
      this.downloadBar = null;
    }
  }

  createDirectPauseButton() {
    this.removeDirectPauseButton();
    if (!this.micButton || !this.directMode) return;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "vt-inline-pause";
    this.updateDirectPauseVisual(btn, false);
    btn.addEventListener("mousedown", (e) => e.preventDefault());
    btn.addEventListener("click", () => this.togglePause());
    document.body.appendChild(btn);
    this.pauseButton = btn;
    this.positionDirectPauseButton();
  }

  updateDirectPauseVisual(btn, paused) {
    if (!btn) return;
    btn.classList.toggle("is-paused", paused);
    btn.empty();
    setIcon(btn, paused ? "play" : "pause");
    btn.title = paused
      ? (this.fa ? "ادامه ضبط" : "Resume recording")
      : (this.fa ? "توقف موقت (Pause)" : "Pause recording");
    btn.setAttribute("aria-label", btn.title);
  }

  positionDirectPauseButton() {
    if (!this.pauseButton || !this.micButton) return;
    const r = this.micButton.getBoundingClientRect();
    if (!r || (r.width === 0 && r.height === 0)) return;
    const size = 32;
    const gap = 8;
    const preferLeft = r.left > size + gap + 12;
    const x = preferLeft ? (r.left - size - gap) : (r.right + gap);
    const y = r.top + (r.height - size) / 2;
    this.pauseButton.style.left = `${Math.max(8, Math.min(window.innerWidth - size - 8, x))}px`;
    this.pauseButton.style.top = `${Math.max(8, Math.min(window.innerHeight - size - 8, y))}px`;
  }

  removeDirectPauseButton() {
    this.pauseButton?.remove();
    this.pauseButton = null;
  }

  async togglePause() {
    if (!this.isListening || this.isBusy) return;
    const paused = await this.recognition.togglePauseRecording();
    this.isPaused = paused;
    this.updateDirectPauseVisual(this.pauseButton, paused);
    if (this.micButton && this.directMode) {
      this.micButton.classList.toggle("is-paused", paused);
    }
    if (this.toolbarPauseBtn) {
      this.toolbarPauseBtn.classList.toggle("is-paused", paused);
      this.toolbarPauseBtn.empty();
      setIcon(this.toolbarPauseBtn, paused ? "play" : "pause");
      this.toolbarPauseBtn.title = paused
        ? (this.fa ? "ادامه ضبط" : "Resume recording")
        : (this.fa ? "توقف موقت" : "Pause recording");
      this.toolbarPauseBtn.setAttribute("aria-label", this.toolbarPauseBtn.title);
    }
    if (this.toolbar) {
      this.toolbar.classList.toggle("is-paused", paused);
    }
  }

  removeMicButton() {
    this.removeDirectPauseButton();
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

    const pauseBtn = document.createElement("button");
    pauseBtn.className = "vt-quickbar-action vt-quickbar-pause";
    pauseBtn.type = "button";
    pauseBtn.title = this.fa ? "توقف موقت" : "Pause recording";
    pauseBtn.setAttribute("aria-label", pauseBtn.title);
    setIcon(pauseBtn, "pause");

    const cancel = document.createElement("button");
    cancel.className = "vt-quickbar-action vt-quickbar-cancel";
    cancel.type = "button";
    cancel.title = this.fa ? "لغو و حذف" : "Cancel and discard";
    cancel.setAttribute("aria-label", cancel.title);
    setIcon(cancel, "x");

    const confirm = document.createElement("button");
    confirm.className = "vt-quickbar-action vt-quickbar-confirm";
    confirm.type = "button";
    confirm.title = this.fa ? "توقف، ذخیره و انتقال متن به یادداشت" : "Stop, save & transfer to note";
    confirm.setAttribute("aria-label", confirm.title);
    setIcon(confirm, "check");

    pauseBtn.addEventListener("mousedown", (e) => e.preventDefault());
    cancel.addEventListener("mousedown", (e) => e.preventDefault());
    confirm.addEventListener("mousedown", (e) => e.preventDefault());
    pauseBtn.addEventListener("click", () => this.togglePause());
    cancel.addEventListener("click", () => this.cancelRecording());
    confirm.addEventListener("click", () => this.confirmRecording());

    bar.append(status, timer, pauseBtn, cancel, confirm);
    document.body.appendChild(bar);

    this.toolbar = bar;
    this.toolbarPauseBtn = pauseBtn;
    this.previewPanel = previewPanel;
    this.previewTextEl = previewText;
    this.timerEl = timer;
    this.statusEl = status;
    this.syncMobilePosition();
  }

  async startRecording() {
    if (this.isBusy || this.isListening) return;
    if (typeof this.options.onBeforeStart === "function") {
      const ok = await this.options.onBeforeStart();
      if (!ok) return;
    }
    this.isBusy = true;
    this.isPaused = false;
    this.currentTranscript = "";

    if (this.directMode) {
      if (!this.micButton) this.createMicButton();
      this.updateMicButtonVisual(this.micButton, "preparing");
    } else {
      this.createToolbar();
      this.statusEl.textContent = this.fa ? "آماده‌سازی…" : "Preparing…";
      this.toolbar.classList.add("is-preparing");
    }

    try {
      this.recognition.uiLanguage = this.uiLanguage;
      await this.recognition.start(
        this.target,
        this.language,
        this.directMode,
        {
          onStatus: (status) => {
            if (this.directMode) {
              this.updateMicButtonVisual(this.micButton, this.isListening ? "recording" : "preparing", status);
            } else if (this.statusEl) {
              this.statusEl.textContent = status;
            }
          },
          onDownloadProgress: (progress) => {
            if (!progress) {
              if (this.didDownloadAssets) {
                this.showDownloadBar(
                  this.fa ? "در حال بارگذاری موتور تشخیص…" : "Loading recognition engine…",
                  null
                );
              }
              return;
            }
            this.didDownloadAssets = true;
            const asset = Object.values(TINYASR_ASSETS).find((item) => item.label === progress.assetLabel);
            const assetLabel = this.fa && asset?.labelFa ? asset.labelFa : progress.assetLabel;
            const title = this.fa
              ? `در حال دانلود فایل‌های تبدیل متن: ${assetLabel}`
              : `Downloading speech files: ${assetLabel}`;
            this.showDownloadBar(title, progress.percent, progress.loadedBytes, progress.totalBytes);
            if (!this.directMode && this.statusEl) {
              this.statusEl.textContent = `${this.fa ? "دریافت مدل" : "Downloading"} ${progress.percent}%`;
            }
          },
          onStateChange: (listening) => {
            this.isListening = listening;
            if (listening) {
              this.hideDownloadBar();
              if (this.didDownloadAssets) {
                this.didDownloadAssets = false;
                avakNotice(
                  this.fa
                    ? "فایل‌های تبدیل متن با موفقیت نصب شدند و آماده استفاده آفلاین هستند."
                    : "Speech files installed and ready for offline use."
                );
              }
            }
            if (this.directMode) {
              this.updateMicButtonVisual(this.micButton, listening ? "recording" : "idle");
              if (listening) this.createDirectPauseButton();
              else this.removeDirectPauseButton();
            } else if (this.toolbar) {
              this.toolbar.classList.toggle("is-recording", listening);
            }
          },
          onVolume: () => {},
          onDurationTick: (seconds) => {
            if (this.timerEl) {
              const m = String(Math.floor(seconds / 60)).padStart(2, "0");
              const s = String(seconds % 60).padStart(2, "0");
              this.timerEl.textContent = `${m}:${s}`;
            }
          },
          onTranscriptUpdate: (committed, partial) => {
            this.currentTranscript = stripFeedTrailingPeriods([committed, partial].filter(Boolean).join(" ").trim());
            if (this.directMode) {
              if (this.micPosition === "cursor") this.scheduleReposition();
            } else if (this.previewTextEl) {
              const text = this.currentTranscript;
              this.previewTextEl.textContent = text || (this.fa ? "در حال شنیدن…" : "Listening…");
              this.previewPanel.classList.toggle("is-empty", !text);
              this.previewTextEl.scrollTop = this.previewTextEl.scrollHeight;
            }
          },
          onError: (message) => avakNotice(message),
        },
        { recordAudio: this.recordAudio }
      );
      if (this.directMode) {
        this.updateMicButtonVisual(this.micButton, "recording");
      } else if (this.statusEl) {
        this.statusEl.textContent = this.fa ? "در حال ضبط" : "Recording";
      }
    } catch (error) {
      this.hideDownloadBar();
      this.didDownloadAssets = false;
      const message = error instanceof Error ? error.message : String(error);
      avakNotice(message);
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
    if (this.directMode && this.micButton) {
      this.updateMicButtonVisual(this.micButton, "preparing", this.fa ? "در حال نهایی‌سازی…" : "Finalizing…");
    }
    try {
      let stoppedResult = null;
      if (this.isListening || this.recognition.isRecording) {
        stoppedResult = await this.recognition.stop({ audioFolder: this.options.audioFolder });
      }
      const textToInsert = (stoppedResult?.text || this.currentTranscript || "").trim();
      const inserted = this.directMode
        ? Boolean(textToInsert)
        : insertAtCapturedTarget(this.target, textToInsert, this.uiLanguage, this.app);

      const notes = [];
      if (inserted && !this.directMode) {
        notes.push(this.fa ? "متن به یادداشت منتقل شد" : "Transferred to note");
      } else if (!textToInsert) {
        notes.push(this.fa ? "متنی تشخیص داده نشد" : "No speech recognized");
      }
      if (stoppedResult?.savedNotePath) {
        notes.push(this.fa ? `ذخیره در ${stoppedResult.savedNotePath}` : `Saved to ${stoppedResult.savedNotePath}`);
      }
      if (stoppedResult?.savedAudio) {
        notes.push(this.fa ? `فایل صوتی: ${stoppedResult.savedAudio.path}` : `Audio: ${stoppedResult.savedAudio.path}`);
      }
      if (notes.length) avakNotice(notes.join(" · "));

      this.removeToolbar();
      this.currentTranscript = "";
      this.isListening = false;

      if (this.target?.editor || this.target?.domEl) {
        this.refreshTargetPosition();
        if (this.directMode && this.micButton) {
          this.updateMicButtonVisual(this.micButton, "idle");
          this.positionMicButton();
        } else {
          this.createMicButton();
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      avakNotice(message);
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
      avakNotice(message);
    } finally {
      this.isBusy = false;
      this.isListening = false;
    }
  }

  removeToolbar() {
    this.toolbar?.remove();
    this.toolbar = null;
    this.toolbarPauseBtn = null;
    this.previewPanel?.remove();
    this.previewPanel = null;
    this.previewTextEl = null;
    this.timerEl = null;
    this.statusEl = null;
  }

  close() {
    if (this.longPressTimer !== null) {
      window.clearTimeout(this.longPressTimer);
      this.longPressTimer = null;
    }
    if (this.closeModeRevertTimer !== null) {
      window.clearTimeout(this.closeModeRevertTimer);
      this.closeModeRevertTimer = null;
    }
    this.isCloseMode = false;
    if (this.rafId !== null) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    document.removeEventListener("focusin", this.boundFocusIn, true);
    document.removeEventListener("selectionchange", this.boundReposition);
    document.removeEventListener("keyup", this.boundReposition);
    document.removeEventListener("mouseup", this.boundReposition);
    document.removeEventListener("pointerdown", this.boundOutsidePointerDown, true);
    window.removeEventListener("scroll", this.boundReposition, true);
    window.removeEventListener("resize", this.boundReposition);
    if (this.workspaceResizeRef) {
      this.app.workspace.offref(this.workspaceResizeRef);
      this.workspaceResizeRef = null;
    }
    if (window.visualViewport) {
      window.visualViewport.removeEventListener("resize", this.viewportListener);
      window.visualViewport.removeEventListener("scroll", this.viewportListener);
    }
    this.hideDownloadBar();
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
    this.fileDuration = 0;
    this.rangeStart = 0;
    this.rangeEnd = 0;
    this.previewAudio = null;
    this.previewUrl = null;
    this.isPreviewPlaying = false;
    this.dragState = null;
    this.activeCheckpoint = null;
    this.crashPositionSec = null;
  }

  onOpen() {
    const fa = this.uiLanguage === "fa";
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("vt-modal", "vt-file-modal");
    contentEl.setAttribute("dir", fa ? "rtl" : "ltr");

    const header = contentEl.createDiv({ cls: "vt-header vt-shrink-0" });
    const identity = header.createDiv({ cls: "vt-identity" });
    identity.createEl("div", { text: fa ? "تبدیل فایل صوتی / ویدیویی" : "Transcribe audio / video", cls: "vt-title" });
    const badges = header.createDiv({ cls: "vt-badges" });
    badges.createSpan({ text: LANGUAGE_LABELS[this.language]?.[fa ? 0 : 1] || this.language, cls: "vt-badge" });
    badges.createSpan({
      text: this.options.autoInsertToNote
        ? (fa ? "درج مستقیم" : "Auto-insert")
        : (fa ? "با تأیید" : "Manual"),
      cls: "vt-badge",
    });
    badges.createSpan({ text: fa ? "آفلاین" : "Offline", cls: "vt-badge vt-badge-offline" });

    const bodyScroll = contentEl.createDiv({ cls: "vt-file-body" });

    const picker = bodyScroll.createDiv({ cls: "vt-file-picker vt-file-picker-compact" });
    this.fileInput = picker.createEl("input", {
      type: "file",
      attr: { accept: "audio/*,video/*,.wav,.mp3,.m4a,.aac,.ogg,.webm,.flac,.mp4,.mov,.m4v,.mkv" },
    });
    this.fileInput.addClass("vt-hidden-file-input");

    this.chooseBtn = picker.createEl("button", {
      type: "button",
      text: fa ? "انتخاب فایل صوتی یا ویدیویی" : "Choose audio or video file",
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
      if (!file.type.startsWith("audio/") && !file.type.startsWith("video/") && !/\.(wav|mp3|m4a|aac|ogg|webm|flac|mp4|mov|m4v|mkv)$/i.test(file.name)) {
        avakNotice(fa ? "فقط فایل صوتی یا ویدیویی قابل قبول است." : "Only audio or video files are accepted.");
        return;
      }
      this.setSelectedFile(file);
    });

    this.fileInput.addEventListener("change", () => {
      const file = this.fileInput.files?.[0];
      if (file) this.setSelectedFile(file);
    });

    // --- بنر گزارش کرش / بازیابی نقطه توقف ---
    this.checkpointBannerEl = bodyScroll.createDiv({ cls: "vt-crash-banner" });
    this.checkpointBannerEl.hide();

    // --- پنل انتخاب بازه با نوار لغزان تعاملی ---
    this.rangeEl = bodyScroll.createDiv({ cls: "vt-range-panel" });
    this.rangeEl.hide();

    const rangeHeader = this.rangeEl.createDiv({ cls: "vt-range-header" });
    rangeHeader.createSpan({
      text: fa ? "بازه زمانی تبدیل" : "Time range",
      cls: "vt-section-label",
    });

    const rangeHeaderMeta = rangeHeader.createDiv({ cls: "vt-range-header-meta" });
    this.rangeDurationBadge = rangeHeaderMeta.createSpan({ cls: "vt-range-badge" });
    this.rangeClearBtn = rangeHeaderMeta.createEl("button", {
      type: "button",
      text: fa ? "کل فایل" : "Full file",
      cls: "vt-mini-btn vt-range-clear",
    });
    this.rangeClearBtn.addEventListener("click", () => this.clearRange());

    // نوار لغزان دوطرفه با پشتیبانی از کشیدن دستگیره‌ها، کشیدن کل بازه و کلیک روی نوار
    this.sliderSection = this.rangeEl.createDiv({ cls: "vt-range-slider-section", attr: { dir: "ltr" } });
    this.sliderTrackWrap = this.sliderSection.createDiv({ cls: "vt-range-slider-wrap" });
    this.sliderTrack = this.sliderTrackWrap.createDiv({ cls: "vt-range-track" });
    this.sliderFill = this.sliderTrack.createDiv({
      cls: "vt-range-fill",
      attr: { title: fa ? "برای جابجایی کل بازه بکشید" : "Drag to shift range" },
    });
    this.sliderCrashMarker = this.sliderTrack.createDiv({
      cls: "vt-range-crash-marker",
      attr: { title: fa ? "نقطه آخرین توقف / کرش" : "Last crash/stop position" },
    });
    this.sliderCrashMarker.hide();
    this.sliderPlayhead = this.sliderTrack.createDiv({ cls: "vt-range-playhead" });
    this.sliderPlayhead.hide();

    this.startHandle = this.sliderTrackWrap.createDiv({
      cls: "vt-range-handle vt-range-handle-start",
      attr: { role: "slider", tabindex: "0", "aria-label": fa ? "شروع بازه" : "Range start" },
    });
    this.startTooltip = this.startHandle.createSpan({ cls: "vt-range-tooltip", text: "00:00" });

    this.endHandle = this.sliderTrackWrap.createDiv({
      cls: "vt-range-handle vt-range-handle-end",
      attr: { role: "slider", tabindex: "0", "aria-label": fa ? "پایان بازه" : "Range end" },
    });
    this.endTooltip = this.endHandle.createSpan({ cls: "vt-range-tooltip", text: "00:00" });

    const sliderScale = this.sliderSection.createDiv({ cls: "vt-range-scale" });
    this.scaleStartEl = sliderScale.createSpan({ text: "00:00" });
    this.scaleMidEl = sliderScale.createSpan({ cls: "vt-range-scale-mid" });
    this.scaleEndEl = sliderScale.createSpan({ text: "00:00" });

    this.bindSliderEvents();

    // ردیف پخش پیش‌نمایش و کادرهای شروع / پایان
    const rangeRow = this.rangeEl.createDiv({ cls: "vt-range-row" });

    this.previewPlayBtn = rangeRow.createEl("button", {
      type: "button",
      cls: "vt-range-play-btn",
      attr: { title: fa ? "پخش بازه انتخابی" : "Preview selected range" },
    });
    setIcon(this.previewPlayBtn, "play");
    this.previewPlayBtn.addEventListener("click", () => this.togglePreviewPlayback());

    const startGroup = rangeRow.createDiv({ cls: "vt-range-field" });
    startGroup.createSpan({ text: fa ? "از" : "From", cls: "vt-range-sep" });
    this.rangeStartInput = startGroup.createEl("input", {
      type: "text",
      cls: "vt-range-input",
      attr: { dir: "ltr", placeholder: "00:00" },
    });

    const endGroup = rangeRow.createDiv({ cls: "vt-range-field" });
    endGroup.createSpan({ text: fa ? "تا" : "To", cls: "vt-range-sep" });
    this.rangeEndInput = endGroup.createEl("input", {
      type: "text",
      cls: "vt-range-input",
      attr: { dir: "ltr", placeholder: "05:00" },
    });

    const onInputCommit = () => this.syncRangeFromInputs(false);
    const onInputKeydown = (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        this.syncRangeFromInputs(true);
      }
    };
    this.rangeStartInput.addEventListener("change", onInputCommit);
    this.rangeEndInput.addEventListener("change", onInputCommit);
    this.rangeStartInput.addEventListener("keydown", onInputKeydown);
    this.rangeEndInput.addEventListener("keydown", onInputKeydown);

    this.rangeInfoEl = this.rangeEl.createDiv({ cls: "vt-range-info" });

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

    const preview = bodyScroll.createDiv({ cls: "vt-live-preview" });
    this.previewSection = preview;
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
        placeholder: fa
          ? "متن تبدیل‌شده اینجا نمایش داده می‌شود و در پوشه یادداشت‌ها هم ذخیره می‌گردد…"
          : "Transcribed text appears here and is saved to your vault…",
      },
    });
    this.transcriptInput.addEventListener("input", () => {
      const hasText = Boolean(this.transcriptInput.value.trim());
      this.transferBtn.disabled = !hasText;
      this.copyBtn.disabled = !hasText;
    });

    const footer = contentEl.createDiv({ cls: "vt-footer-actions vt-shrink-0" });
    this.closeBtn = footer.createEl("button", { type: "button", text: fa ? "بستن" : "Close" });
    this.closeBtn.addEventListener("click", () => {
      if (this.isBusy) this.recognition.cancelFileTranscription();
      this.close();
    });

    this.pauseBtn = footer.createEl("button", {
      type: "button",
      text: fa ? "توقف موقت" : "Pause",
    });
    this.pauseBtn.disabled = true;
    this.pauseBtn.addEventListener("click", () => this.togglePauseTranscription());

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

    // در حالت درج مستقیم، کادر پیش‌نمایش و دکمه‌های توقف داخل مودال مخفی می‌شوند
    if (this.options.autoInsertToNote && typeof this.options.onStartBackground === "function") {
      this.previewSection.hide();
      this.pauseBtn.hide();
      this.stopBtn.hide();
    }

    // بررسی وجود تبدیل ناتمام یا کرش قبلی
    const existingCp = loadFileCheckpoint();
    if (existingCp) {
      this.activeCheckpoint = existingCp;
      this.renderCheckpointBanner(existingCp);
    }
  }

  isCheckpointMatchingFile(cp, file) {
    if (!cp || !file) return false;
    return cp.fileName === file.name && (!cp.fileSize || cp.fileSize === file.size);
  }

  renderCheckpointBanner(cp) {
    if (!this.checkpointBannerEl) return;
    if (!cp) {
      this.checkpointBannerEl.empty();
      this.checkpointBannerEl.hide();
      return;
    }

    const fa = this.uiLanguage === "fa";
    this.checkpointBannerEl.empty();

    const posSec = Math.max(0, Number(cp.lastPositionSec) || 0);
    const posClock = formatSecondsClock(posSec);
    const endSec = Number(cp.rangeEnd) || Number(cp.fileDuration) || 0;
    const endClock = endSec > 0 ? formatSecondsClock(endSec) : "";
    const pct = Number.isFinite(cp.percent) ? cp.percent : 0;

    let titleText;
    if (cp.status === "in_progress") {
      titleText = fa
        ? "تبدیل قبلی به‌طور ناگهانی کرش کرد"
        : "Previous transcription crashed unexpectedly";
    } else if (cp.status === "stopped") {
      titleText = fa ? "آخرین تبدیل متوقف شد" : "Last transcription was stopped";
    } else {
      titleText = fa ? "آخرین تبدیل با خطا متوقف شد" : "Last transcription failed";
    }

    let detailText;
    if (cp.stage === "decoding" || cp.stage === "loading") {
      detailText = fa
        ? `فایل «${cp.fileName || "—"}» در مرحله آماده‌سازی/دیکود متوقف شد (پیش از شروع تبدیل).`
        : `File "${cp.fileName || "—"}" stopped while decoding (before transcription started).`;
    } else {
      detailText = fa
        ? `فایل «${cp.fileName || "—"}» تا زمان ${posClock}${endClock ? ` از ${endClock}` : ""} (${pct}٪) تبدیل شده بود.`
        : `File "${cp.fileName || "—"}" was transcribed up to ${posClock}${endClock ? ` / ${endClock}` : ""} (${pct}%).`;
    }

    const top = this.checkpointBannerEl.createDiv({ cls: "vt-crash-banner-top" });
    top.createSpan({ text: titleText, cls: "vt-crash-banner-title" });
    const dismissBtn = top.createEl("button", {
      type: "button",
      cls: "vt-crash-dismiss",
      attr: { title: fa ? "پاک کردن این گزارش" : "Dismiss" },
    });
    setIcon(dismissBtn, "x");
    dismissBtn.addEventListener("click", () => {
      clearFileCheckpoint();
      this.activeCheckpoint = null;
      this.crashPositionSec = null;
      this.updateCrashMarker();
      this.renderCheckpointBanner(null);
    });

    this.checkpointBannerEl.createDiv({ text: detailText, cls: "vt-crash-banner-desc" });

    if (cp.savedNotePath) {
      this.checkpointBannerEl.createDiv({
        text: fa ? `ذخیره‌شده در: ${cp.savedNotePath}` : `Saved partial note: ${cp.savedNotePath}`,
        cls: "vt-crash-banner-note",
      });
    }

    const actions = this.checkpointBannerEl.createDiv({ cls: "vt-crash-banner-actions" });

    if (cp.transcript) {
      const loadTextBtn = actions.createEl("button", {
        type: "button",
        text: fa ? "بازیابی متن قبلی" : "Restore partial text",
        cls: "vt-mini-btn",
      });
      loadTextBtn.addEventListener("click", () => {
        if (this.previewSection) this.previewSection.show();
        this.transcriptInput.value = cp.transcript;
        this.transferBtn.disabled = false;
        this.copyBtn.disabled = false;
        avakNotice(fa ? "متن تبدیل‌شده تا نقطه توقف بازیابی شد." : "Partial transcript restored.");
      });
    }

    const canResumePos = posSec > 0 && cp.stage !== "decoding" && cp.stage !== "loading";
    if (canResumePos) {
      const matchesCurrent = this.isCheckpointMatchingFile(cp, this.file);
      const resumeBtn = actions.createEl("button", {
        type: "button",
        text: matchesCurrent
          ? (fa ? `ادامه از ${posClock}` : `Resume from ${posClock}`)
          : (fa ? `شروع از ${posClock} (پس از انتخاب فایل)` : `Resume at ${posClock} (select file)`),
        cls: "mod-cta vt-mini-btn",
      });
      resumeBtn.addEventListener("click", () => {
        if (!this.file) {
          this.fileInput.click();
          return;
        }
        this.applyResumeFromPosition(posSec, endSec);
      });
    }

    this.checkpointBannerEl.show();
  }

  applyResumeFromPosition(posSec, endSec = 0) {
    const fa = this.uiLanguage === "fa";
    const dur = this.fileDuration;
    if (dur > 0) {
      const nextStart = Math.max(0, Math.min(dur - 1, Math.floor(posSec)));
      const nextEnd = endSec > nextStart ? Math.min(dur, Math.floor(endSec)) : dur;
      this.rangeStart = nextStart;
      this.rangeEnd = Math.max(nextStart + 1, nextEnd);
      this.updateRangeUI(true);
    } else {
      this.rangeStartInput.value = formatSecondsClock(posSec);
      this.rangeEndInput.value = endSec > posSec ? formatSecondsClock(endSec) : "";
      this.syncRangeFromInputs(false);
    }
    avakNotice(
      fa
        ? `بازه از ${formatSecondsClock(posSec)} تنظیم شد. «تبدیل به متن» را بزن.`
        : `Range set from ${formatSecondsClock(posSec)}. Click Transcribe to continue.`
    );
  }

  updateCrashMarker() {
    if (!this.sliderCrashMarker) return;
    if (this.fileDuration > 0 && Number.isFinite(this.crashPositionSec) && this.crashPositionSec > 0) {
      const pct = Math.max(0, Math.min(100, (this.crashPositionSec / this.fileDuration) * 100));
      this.sliderCrashMarker.style.left = `${pct}%`;
      this.sliderCrashMarker.show();
    } else {
      this.sliderCrashMarker.hide();
    }
  }

  bindSliderEvents() {
    const clientXToSeconds = (clientX) => {
      const rect = this.sliderTrack.getBoundingClientRect();
      if (!rect.width || this.fileDuration <= 0) return 0;
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      return Math.round(ratio * this.fileDuration);
    };

    const startDrag = (mode, e) => {
      if (this.fileDuration <= 0 || this.isBusy) return;
      if (e.button !== undefined && e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();

      const pointerSec = clientXToSeconds(e.clientX);
      const minGap = this.fileDuration >= 2 ? 1 : 0;

      if (mode === "track") {
        const distStart = Math.abs(pointerSec - this.rangeStart);
        const distEnd = Math.abs(pointerSec - this.rangeEnd);
        mode = distStart <= distEnd ? "start" : "end";
      }

      this.dragState = {
        mode,
        pointerId: e.pointerId,
        originSec: pointerSec,
        initStart: this.rangeStart,
        initEnd: this.rangeEnd,
        minGap,
      };

      this.sliderTrackWrap.classList.add("is-dragging");
      this.startHandle.classList.toggle("is-active", mode === "start");
      this.endHandle.classList.toggle("is-active", mode === "end");

      try { this.sliderTrackWrap.setPointerCapture(e.pointerId); } catch (_) {}
      applyDrag(e.clientX);
    };

    const applyDrag = (clientX) => {
      if (!this.dragState || this.fileDuration <= 0) return;
      const sec = clientXToSeconds(clientX);
      const { mode, originSec, initStart, initEnd, minGap } = this.dragState;

      if (mode === "start") {
        this.rangeStart = Math.max(0, Math.min(this.rangeEnd - minGap, sec));
        if (this.previewAudio && (this.previewAudio.currentTime < this.rangeStart || this.previewAudio.currentTime > this.rangeEnd)) {
          try { this.previewAudio.currentTime = this.rangeStart; } catch (_) {}
        }
      } else if (mode === "end") {
        this.rangeEnd = Math.min(this.fileDuration, Math.max(this.rangeStart + minGap, sec));
        if (this.previewAudio && this.isPreviewPlaying && this.previewAudio.currentTime >= this.rangeEnd) {
          this.stopPreviewPlayback();
        }
      } else if (mode === "window") {
        const span = initEnd - initStart;
        const delta = sec - originSec;
        const nextStart = Math.max(0, Math.min(this.fileDuration - span, initStart + delta));
        this.rangeStart = nextStart;
        this.rangeEnd = nextStart + span;
      }

      this.updateRangeUI(true);
    };

    const endDrag = (e) => {
      if (!this.dragState) return;
      try {
        if (e && e.pointerId !== undefined) this.sliderTrackWrap.releasePointerCapture(e.pointerId);
      } catch (_) {}
      this.dragState = null;
      this.sliderTrackWrap.classList.remove("is-dragging");
      this.startHandle.classList.remove("is-active");
      this.endHandle.classList.remove("is-active");
    };

    this.startHandle.addEventListener("pointerdown", (e) => startDrag("start", e));
    this.endHandle.addEventListener("pointerdown", (e) => startDrag("end", e));
    this.sliderFill.addEventListener("pointerdown", (e) => {
      const isFull = this.rangeStart <= 0 && this.rangeEnd >= this.fileDuration;
      startDrag(isFull ? "track" : "window", e);
    });
    this.sliderTrackWrap.addEventListener("pointerdown", (e) => {
      if (e.target === this.startHandle || e.target === this.endHandle || e.target === this.sliderFill) return;
      startDrag("track", e);
    });

    this.sliderTrackWrap.addEventListener("pointermove", (e) => {
      if (!this.dragState) return;
      applyDrag(e.clientX);
    });
    this.sliderTrackWrap.addEventListener("pointerup", endDrag);
    this.sliderTrackWrap.addEventListener("pointercancel", endDrag);

    // پشتیبانی از کلیدهای جهت‌نما برای تنظیم دقیق ثانیه‌به‌ثانیه
    const onHandleKeydown = (which, e) => {
      if (this.fileDuration <= 0 || this.isBusy) return;
      const step = e.shiftKey ? 10 : 1;
      const minGap = this.fileDuration >= 2 ? 1 : 0;
      let delta = 0;
      if (e.key === "ArrowRight" || e.key === "ArrowUp") delta = step;
      else if (e.key === "ArrowLeft" || e.key === "ArrowDown") delta = -step;
      else return;
      e.preventDefault();
      if (which === "start") {
        this.rangeStart = Math.max(0, Math.min(this.rangeEnd - minGap, this.rangeStart + delta));
      } else {
        this.rangeEnd = Math.min(this.fileDuration, Math.max(this.rangeStart + minGap, this.rangeEnd + delta));
      }
      this.updateRangeUI(true);
    };
    this.startHandle.addEventListener("keydown", (e) => onHandleKeydown("start", e));
    this.endHandle.addEventListener("keydown", (e) => onHandleKeydown("end", e));
  }

  cleanupPreviewAudio() {
    this.stopPreviewPlayback();
    if (this.previewAudio) {
      try {
        this.previewAudio.pause();
        this.previewAudio.removeAttribute("src");
        this.previewAudio.load();
      } catch (_) {}
      this.previewAudio = null;
    }
    if (this.previewUrl) {
      try { URL.revokeObjectURL(this.previewUrl); } catch (_) {}
      this.previewUrl = null;
    }
  }

  stopPreviewPlayback() {
    this.isPreviewPlaying = false;
    if (this.previewAudio) {
      try { this.previewAudio.pause(); } catch (_) {}
    }
    if (this.previewPlayBtn) {
      this.previewPlayBtn.classList.remove("is-playing");
      this.previewPlayBtn.empty();
      setIcon(this.previewPlayBtn, "play");
    }
    if (this.sliderPlayhead) this.sliderPlayhead.hide();
  }

  togglePreviewPlayback() {
    if (!this.previewAudio || this.fileDuration <= 0) return;
    if (this.isPreviewPlaying) {
      this.stopPreviewPlayback();
      return;
    }
    this.syncRangeFromInputs(false);
    const cur = this.previewAudio.currentTime || 0;
    if (cur < this.rangeStart || cur >= this.rangeEnd - 0.15) {
      try { this.previewAudio.currentTime = this.rangeStart; } catch (_) {}
    }
    this.previewAudio.play().then(() => {
      this.isPreviewPlaying = true;
      if (this.previewPlayBtn) {
        this.previewPlayBtn.classList.add("is-playing");
        this.previewPlayBtn.empty();
        setIcon(this.previewPlayBtn, "pause");
      }
      if (this.sliderPlayhead) {
        const pct = Math.max(0, Math.min(100, ((this.previewAudio.currentTime || this.rangeStart) / this.fileDuration) * 100));
        this.sliderPlayhead.style.left = `${pct}%`;
        this.sliderPlayhead.show();
      }
    }).catch(() => {
      this.stopPreviewPlayback();
    });
  }

  loadAudioMetadata(file) {
    this.cleanupPreviewAudio();
    this.fileDuration = 0;
    this.rangeStart = 0;
    this.rangeEnd = 0;
    this.selectedRange = null;

    if (!file) return;
    const fa = this.uiLanguage === "fa";

    this.sliderSection.hide();
    this.previewPlayBtn.disabled = true;
    this.rangeDurationBadge.setText(fa ? "در حال خواندن مدت فایل…" : "Reading duration…");

    const url = URL.createObjectURL(file);
    this.previewUrl = url;
    const isVideo = file.type.startsWith("video/") || /\.(mp4|mov|m4v|webm|mkv)$/i.test(file.name);
    const audio = document.createElement(isVideo ? "video" : "audio");
    audio.preload = "metadata";
    audio.src = url;
    this.previewAudio = audio;

    audio.addEventListener("loadedmetadata", () => {
      if (this.previewAudio !== audio) return;
      const dur = audio.duration;
      if (!Number.isFinite(dur) || dur <= 0) {
        this.rangeDurationBadge.setText(fa ? "ورود دستی بازه" : "Manual range");
        this.updateRangeUI(false);
        return;
      }
      this.fileDuration = Math.max(1, Math.floor(dur));
      this.rangeStart = 0;
      this.rangeEnd = this.fileDuration;

      this.scaleStartEl.setText("00:00");
      this.scaleMidEl.setText(formatSecondsClock(Math.floor(this.fileDuration / 2)));
      this.scaleEndEl.setText(formatSecondsClock(this.fileDuration));

      this.sliderSection.show();
      this.previewPlayBtn.disabled = false;
      this.updateRangeUI(true);
      this.updateCrashMarker();
    });

    audio.addEventListener("timeupdate", () => {
      if (this.previewAudio !== audio || !this.isPreviewPlaying || this.fileDuration <= 0) return;
      const cur = audio.currentTime || 0;
      const pct = Math.max(0, Math.min(100, (cur / this.fileDuration) * 100));
      if (this.sliderPlayhead) this.sliderPlayhead.style.left = `${pct}%`;
      if (cur >= this.rangeEnd) {
        this.stopPreviewPlayback();
        try { audio.currentTime = this.rangeStart; } catch (_) {}
      }
    });

    audio.addEventListener("ended", () => {
      if (this.previewAudio === audio) this.stopPreviewPlayback();
    });

    audio.addEventListener("error", () => {
      if (this.previewAudio !== audio) return;
      this.sliderSection.hide();
      this.previewPlayBtn.disabled = true;
      this.rangeDurationBadge.setText(fa ? "ورود دستی بازه" : "Manual range");
      this.updateRangeUI(false);
    });
  }

  updateRangeUI(syncInputs = true) {
    const fa = this.uiLanguage === "fa";
    const dur = this.fileDuration;

    if (dur > 0) {
      const start = Math.max(0, Math.min(dur, this.rangeStart));
      const end = Math.max(start, Math.min(dur, this.rangeEnd));
      const isFull = start <= 0 && end >= dur;

      this.selectedRange = isFull ? null : { start, end };

      const leftPct = (start / dur) * 100;
      const rightPct = (end / dur) * 100;
      this.sliderFill.style.left = `${leftPct}%`;
      this.sliderFill.style.width = `${Math.max(0, rightPct - leftPct)}%`;
      this.sliderFill.classList.toggle("is-draggable", !isFull);

      this.startHandle.style.left = `${leftPct}%`;
      this.endHandle.style.left = `${rightPct}%`;
      this.startHandle.classList.toggle("is-top", start > dur * 0.85);

      const startClock = formatSecondsClock(start);
      const endClock = formatSecondsClock(end);
      this.startTooltip.setText(startClock);
      this.endTooltip.setText(endClock);
      this.startHandle.setAttribute("aria-valuenow", String(start));
      this.endHandle.setAttribute("aria-valuenow", String(end));

      if (syncInputs) {
        this.rangeStartInput.value = startClock;
        this.rangeEndInput.value = endClock;
      }

      const spanSec = Math.max(0, end - start);
      if (isFull) {
        this.rangeDurationBadge.setText(
          fa ? `کل فایل · ${formatSecondsClock(dur)}` : `Full · ${formatSecondsClock(dur)}`
        );
        this.rangeClearBtn.disabled = true;
      } else {
        this.rangeDurationBadge.setText(
          fa
            ? `${startClock} تا ${endClock} (مدت ${formatSecondsClock(spanSec)})`
            : `${startClock}–${endClock} (${formatSecondsClock(spanSec)})`
        );
        this.rangeClearBtn.disabled = false;
      }

      const largeWarning = this.file && this.file.size > 40 * 1024 * 1024
        ? (fa ? " · فایل حجیم است؛ انتخاب بازه کوتاه‌تر پیشنهاد می‌شود." : " · Large file; a shorter range is recommended.")
        : "";
      this.rangeInfoEl.setText(
        (fa
          ? "دستگیره‌ها یا بخش رنگی را بکشید، یا روی نوار کلیک کنید · ▶ فقط بازه انتخابی را پخش می‌کند."
          : "Drag handles or the highlighted bar, or click track · ▶ previews selected range.") + largeWarning
      );
    } else {
      const hasRange = Boolean(this.selectedRange);
      this.rangeClearBtn.disabled = !hasRange;
      this.rangeInfoEl.setText(
        hasRange
          ? (fa
              ? `بازه: ${formatSecondsClock(this.selectedRange.start)} تا ${formatSecondsClock(this.selectedRange.end)}`
              : `Range: ${formatSecondsClock(this.selectedRange.start)} to ${formatSecondsClock(this.selectedRange.end)}`)
          : (fa
              ? "زمان شروع و پایان را بنویسید (مثلاً 01:30 تا 04:00) — خالی = کل فایل"
              : "Type start and end (e.g., 01:30 to 04:00) — empty = full file")
      );
    }
  }

  syncRangeFromInputs(showError = false) {
    const fa = this.uiLanguage === "fa";
    const startRaw = this.rangeStartInput.value.trim();
    const endRaw = this.rangeEndInput.value.trim();

    if (!startRaw && !endRaw) {
      this.clearRange();
      return true;
    }

    let start = startRaw ? parseTimeTokenToSeconds(startRaw) : 0;
    let end = endRaw ? parseTimeTokenToSeconds(endRaw) : (this.fileDuration > 0 ? this.fileDuration : NaN);

    if (this.fileDuration > 0) {
      if (!Number.isFinite(start)) start = this.rangeStart;
      if (!Number.isFinite(end)) end = this.rangeEnd;
      start = Math.max(0, Math.min(this.fileDuration - 1, start));
      end = Math.max(start + 1, Math.min(this.fileDuration, end));
      this.rangeStart = start;
      this.rangeEnd = end;
      this.updateRangeUI(true);
      return true;
    }

    if (!Number.isFinite(start) || (endRaw && (!Number.isFinite(end) || end <= start))) {
      if (showError) {
        avakNotice(fa ? "بازه معتبر نیست (مثلاً 01:30 تا 04:00)." : "Invalid range (e.g., 01:30 to 04:00).");
      }
      return false;
    }

    this.selectedRange = Number.isFinite(end) ? { start, end } : { start, end: Infinity };
    this.updateRangeUI(false);
    return true;
  }

  clearRange() {
    this.stopPreviewPlayback();
    if (this.fileDuration > 0) {
      this.rangeStart = 0;
      this.rangeEnd = this.fileDuration;
      this.selectedRange = null;
      this.updateRangeUI(true);
    } else {
      this.selectedRange = null;
      this.rangeStartInput.value = "";
      this.rangeEndInput.value = "";
      this.updateRangeUI(false);
    }
  }

  setSelectedFile(file) {
    this.file = file;
    this.selectedRange = null;
    const fa = this.uiLanguage === "fa";
    const sizeMb = file ? (file.size / 1048576).toFixed(1) : "0";
    this.fileNameEl.setText(
      file ? `${file.name} · ${sizeMb} MB` : (fa ? "فایلی انتخاب نشده" : "No file selected")
    );
    this.fileNameEl.classList.toggle("is-selected", Boolean(file));
    this.transcribeBtn.disabled = !file || this.isBusy;

    this.rangeEl.show();
    this.rangeStartInput.value = "";
    this.rangeEndInput.value = "";

    if (this.activeCheckpoint && this.isCheckpointMatchingFile(this.activeCheckpoint, file)) {
      this.crashPositionSec = Number(this.activeCheckpoint.lastPositionSec) || null;
      this.renderCheckpointBanner(this.activeCheckpoint);
    } else {
      this.crashPositionSec = null;
    }

    this.loadAudioMetadata(file);
  }

  async transferTextToNote() {
    const fa = this.uiLanguage === "fa";
    const value = this.transcriptInput.value.trim();
    if (!value) return;
    if (!insertAtCapturedTarget(this.target, value, this.uiLanguage, this.app)) {
      try {
        await navigator.clipboard.writeText(value);
        avakNotice(fa ? "یادداشت فعالی باز نبود؛ متن کپی شد." : "No active note; transcript copied.");
      } catch (_) {
        avakNotice(fa ? "یادداشت فعالی وجود ندارد." : "No active note.");
      }
      return;
    }
    avakNotice(fa ? "متن به یادداشت منتقل شد." : "Transferred to note.");
  }

  async copyTranscript() {
    const fa = this.uiLanguage === "fa";
    const value = this.transcriptInput.value.trim();
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      avakNotice(fa ? "متن کپی شد." : "Copied.");
    } catch (_) {
      avakNotice(fa ? "خطا در کپی کردن." : "Clipboard unavailable.");
    }
  }

  togglePauseTranscription() {
    if (!this.isBusy) return;
    const fa = this.uiLanguage === "fa";
    const paused = this.recognition.toggleFilePause();
    if (this.pauseBtn) {
      this.pauseBtn.setText(paused ? (fa ? "ادامه" : "Resume") : (fa ? "توقف موقت" : "Pause"));
    }
    if (this.statusEl) {
      this.statusEl.setText(paused ? (fa ? "متوقف موقت" : "Paused") : (fa ? "در حال تبدیل…" : "Transcribing…"));
    }
  }

  stopTranscriptionNow() {
    const fa = this.uiLanguage === "fa";
    this.recognition.cancelFileTranscription();
    if (this.pauseBtn) {
      this.pauseBtn.disabled = true;
      this.pauseBtn.setText(fa ? "توقف موقت" : "Pause");
    }
    this.stopBtn.disabled = true;
    this.isBusy = false;
    this.chooseBtn.disabled = false;
    this.transcribeBtn.disabled = !this.file;
    this.progressFillEl.removeClass("is-indeterminate");
    this.statusEl.setText(fa ? "متوقف شد" : "Stopped");
    const hasText = Boolean(this.transcriptInput.value.trim());
    this.transferBtn.disabled = !hasText;
    this.copyBtn.disabled = !hasText;
  }

  async transcribeSelectedFile() {
    if (!this.file || this.isBusy) return;
    this.stopPreviewPlayback();
    if (!this.syncRangeFromInputs(true)) return;

    // در حالت درج مستقیم: مودال فوراً بسته می‌شود و تبدیل با نوار شناور کوچک در پس‌زمینه ادامه می‌یابد
    if (this.options.autoInsertToNote && typeof this.options.onStartBackground === "function") {
      const fileToRun = this.file;
      const rangeToRun = this.selectedRange ? { ...this.selectedRange } : null;
      const langToRun = this.language;
      const targetToRun = this.target;
      const onStartBg = this.options.onStartBackground;
      this.close();
      onStartBg(fileToRun, langToRun, rangeToRun, targetToRun);
      return;
    }

    this.isBusy = true;
    this.transcribeBtn.disabled = true;
    this.chooseBtn.disabled = true;
    if (this.pauseBtn) {
      this.pauseBtn.disabled = false;
      this.pauseBtn.setText(this.uiLanguage === "fa" ? "توقف موقت" : "Pause");
    }
    this.stopBtn.disabled = false;
    this.transferBtn.disabled = true;
    this.copyBtn.disabled = true;
    this.errorEl.hide();
    this.savedNoteBadge.hide();
    this.renderCheckpointBanner(null);
    this.crashPositionSec = null;
    this.updateCrashMarker();
    this.transcriptInput.value = "";
    const fa = this.uiLanguage === "fa";

    this.progressLabelEl.setText(fa ? "آماده‌سازی…" : "Preparing…");
    this.progressFillEl.addClass("is-indeterminate");
    this.progressFillEl.style.width = "0%";
    this.progressContainerEl.show();

    let failedWithCrash = false;
    let completedSavedPath = null;

    try {
      await this.recognition.transcribeFile(this.file, this.language, this.selectedRange, {
        onStatus: (status) => { if (this.statusEl) this.statusEl.setText(status); },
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
          const curClock = formatSecondsClock(progress.currentPositionSec ?? progress.processedSeconds);
          const endClock = formatSecondsClock(progress.rangeEndSec ?? progress.totalSeconds);
          this.progressLabelEl.setText(
            fa
              ? `تبدیل تا ${curClock} از ${endClock} (${progress.percent}٪)`
              : `Transcribed to ${curClock} / ${endClock} (${progress.percent}%)`
          );
          this.progressFillEl.style.width = `${progress.percent}%`;
          this.progressContainerEl.show();
        },
        onTranscriptUpdate: (committed, partial) => {
          const text = [committed, partial].filter(Boolean).join(" ").trim();
          this.transcriptInput.value = text;
          this.transcriptInput.scrollTop = this.transcriptInput.scrollHeight;
        },
        onError: (message, crashInfo) => {
          failedWithCrash = true;
          if (this.errorEl) {
            this.errorEl.setText(message);
            this.errorEl.show();
          }
          if (crashInfo) {
            this.activeCheckpoint = crashInfo;
            this.crashPositionSec = Number(crashInfo.lastPositionSec) || null;
            this.updateCrashMarker();
            this.renderCheckpointBanner(crashInfo);
            if (crashInfo.savedNotePath && this.savedNoteBadge) {
              this.savedNoteBadge.setText(
                fa ? `متن ناقص ذخیره شد: ${crashInfo.savedNotePath}` : `Partial saved: ${crashInfo.savedNotePath}`
              );
              this.savedNoteBadge.show();
            }
          }
        },
        onComplete: (text, savedNotePath) => {
          this.transcriptInput.value = text;
          completedSavedPath = savedNotePath || null;
          this.activeCheckpoint = null;
          this.crashPositionSec = null;
          this.updateCrashMarker();
          this.renderCheckpointBanner(null);
          if (savedNotePath) {
            this.savedNoteBadge.setText(fa ? `ذخیره شد: ${savedNotePath}` : `Saved: ${savedNotePath}`);
            this.savedNoteBadge.show();
          }
        },
      });
      const finalValue = this.transcriptInput.value.trim();
      const hasText = Boolean(finalValue);
      this.transferBtn.disabled = !hasText;
      this.copyBtn.disabled = !hasText;
      this.statusEl.setText(hasText ? (fa ? "تکمیل شد" : "Complete") : (fa ? "متنی یافت نشد" : "No speech detected"));
      if (hasText && this.options.autoInsertToNote) {
        const inserted = insertAtCapturedTarget(this.target, finalValue, this.uiLanguage, this.app);
        if (inserted) {
          const notes = [fa ? "متن مستقیم به یادداشت منتقل شد" : "Transcript inserted into note"];
          if (completedSavedPath) {
            notes.push(fa ? `ذخیره در ${completedSavedPath}` : `Saved to ${completedSavedPath}`);
          }
          avakNotice(notes.join(" · "));
          this.close();
          return;
        } else {
          avakNotice(
            fa
              ? "یادداشت فعالی باز نبود؛ متن در کادر پیش‌نمایش باقی ماند."
              : "No active note found; transcript kept in preview box."
          );
        }
      }
    } catch (error) {
      failedWithCrash = true;
      const message = error instanceof Error ? error.message : String(error);
      if (message !== "cancelled" && this.errorEl && !this.errorEl.textContent) {
        this.errorEl.setText(message);
        this.errorEl.show();
      }
      const posClock = Number.isFinite(this.crashPositionSec) ? formatSecondsClock(this.crashPositionSec) : "";
      this.statusEl.setText(
        posClock
          ? (fa ? `متوقف در ${posClock}` : `Stopped at ${posClock}`)
          : (fa ? "متوقف / خطا" : "Stopped / Failed")
      );
      const hasText = Boolean(this.transcriptInput.value.trim());
      this.transferBtn.disabled = !hasText;
      this.copyBtn.disabled = !hasText;
    } finally {
      this.isBusy = false;
      if (this.chooseBtn) this.chooseBtn.disabled = false;
      if (this.transcribeBtn) this.transcribeBtn.disabled = !this.file;
      if (this.pauseBtn) {
        this.pauseBtn.disabled = true;
        this.pauseBtn.setText(this.uiLanguage === "fa" ? "توقف موقت" : "Pause");
      }
      if (this.stopBtn) this.stopBtn.disabled = true;
      if (this.progressFillEl) this.progressFillEl.removeClass("is-indeterminate");
      if (this.progressContainerEl && !failedWithCrash) this.progressContainerEl.hide();
    }
  }

  onClose() {
    this.cleanupPreviewAudio();
    if (this.isBusy) this.recognition.cancelFileTranscription();
    if (this.transcriptInput) this.transcriptInput.value = "";
    this.file = null;
    this.contentEl.empty();
  }
}

class AvakDictationModal extends Modal {
  constructor(app, plugin, options = {}, resolve = null) {
    super(app);
    this.plugin = plugin;
    this.options = options;
    this.resolve = resolve;
    this.resolved = false;
    this.language = options.language || plugin.settings.language;
    this.uiLanguage = options.uiLanguage || plugin.settings.uiLanguage || "fa";
    this.fa = this.uiLanguage === "fa";
    this.isListening = false;
    this.isBusy = false;
    this.baseText = String(options.initialText || "").trim();
  }

  finish(value) {
    if (this.resolved) return;
    this.resolved = true;
    const cb = this.resolve;
    this.resolve = null;
    if (cb) cb(value);
  }

  onOpen() {
    const fa = this.fa;
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("vt-modal", "vt-dictate-modal");
    contentEl.setAttribute("dir", fa ? "rtl" : "ltr");

    const header = contentEl.createDiv({ cls: "vt-header vt-shrink-0" });
    const identity = header.createDiv({ cls: "vt-identity" });
    identity.createEl("div", {
      text: this.options.title || (fa ? "تایپ صوتی Avak" : "Avak Dictation"),
      cls: "vt-title",
    });
    const badges = header.createDiv({ cls: "vt-badges" });
    badges.createSpan({
      text: LANGUAGE_LABELS[this.language]?.[fa ? 0 : 1] || this.language,
      cls: "vt-badge",
    });

    const statusRow = contentEl.createDiv({ cls: "vt-status-row" });
    this.statusEl = statusRow.createDiv({ cls: "vt-status-pill", text: fa ? "آماده" : "Ready" });
    this.timerEl = statusRow.createDiv({ cls: "vt-badge", text: "00:00" });

    const preview = contentEl.createDiv({ cls: "vt-live-preview" });
    this.textarea = preview.createEl("textarea", {
      cls: "vt-single-transcript-box",
      attr: {
        dir: "auto",
        placeholder: this.options.placeholder || (fa ? "صحبت کنید تا متن اینجا نوشته شود…" : "Speak to dictate text…"),
      },
    });
    this.textarea.value = this.baseText;

    const footer = contentEl.createDiv({ cls: "vt-footer-actions vt-shrink-0" });

    this.cancelBtn = footer.createEl("button", {
      type: "button",
      text: fa ? "لغو" : "Cancel",
    });
    this.cancelBtn.addEventListener("click", async () => {
      await this.stopIfNeeded(true);
      this.finish(null);
      this.close();
    });

    this.toggleBtn = footer.createEl("button", {
      type: "button",
      text: fa ? "شروع ضبط" : "Start",
    });
    this.toggleBtn.addEventListener("click", () => {
      if (this.isListening) this.stopIfNeeded(false);
      else this.startDictation();
    });

    this.confirmBtn = footer.createEl("button", {
      type: "button",
      text: this.options.confirmText || (fa ? "تأیید" : "Done"),
      cls: "mod-cta",
    });
    this.confirmBtn.addEventListener("click", async () => {
      await this.stopIfNeeded(false);
      const finalText = this.textarea.value.trim();
      this.finish(finalText);
      this.close();
    });

    if (this.options.autoStart !== false) {
      this.startDictation();
    }
  }

  async startDictation() {
    if (this.isBusy || this.isListening) return;
    this.isBusy = true;
    const fa = this.fa;
    this.baseText = this.textarea.value.trim();
    this.toggleBtn.disabled = true;
    this.statusEl.setText(fa ? "آماده‌سازی…" : "Preparing…");

    try {
      this.plugin.syncRecognitionConfig();
      await this.plugin.recognition.start(
        null,
        this.language,
        false,
        {
          onStatus: (status) => { if (this.statusEl) this.statusEl.setText(status); },
          onDownloadProgress: (p) => {
            if (!p || !this.statusEl) return;
            this.statusEl.setText(`${fa ? "دریافت مدل" : "Downloading"} ${p.percent}%`);
          },
          onStateChange: (listening) => {
            this.isListening = listening;
            if (this.toggleBtn) {
              this.toggleBtn.setText(listening ? (fa ? "توقف" : "Stop") : (fa ? "ادامه ضبط" : "Resume"));
              this.toggleBtn.classList.toggle("mod-warning", listening);
            }
          },
          onVolume: () => {},
          onDurationTick: (sec) => {
            if (!this.timerEl) return;
            const m = String(Math.floor(sec / 60)).padStart(2, "0");
            const s = String(sec % 60).padStart(2, "0");
            this.timerEl.setText(`${m}:${s}`);
          },
          onTranscriptUpdate: (committed, partial) => {
            const spoken = stripFeedTrailingPeriods([committed, partial].filter(Boolean).join(" ").trim());
            if (!this.textarea) return;
            this.textarea.value = [this.baseText, spoken].filter(Boolean).join(" ").trim();
            this.textarea.scrollTop = this.textarea.scrollHeight;
            this.options.onTranscript?.(this.textarea.value);
          },
          onError: (msg) => avakNotice(msg),
        },
        { recordAudio: false }
      );
    } catch (err) {
      avakNotice(err instanceof Error ? err.message : String(err));
      if (this.statusEl) this.statusEl.setText(fa ? "خطا" : "Error");
    } finally {
      this.isBusy = false;
      if (this.toggleBtn) this.toggleBtn.disabled = false;
    }
  }

  async stopIfNeeded(cancel = false) {
    if (!this.isListening && !this.plugin.recognition.isRecording) return;
    try {
      if (cancel) {
        await this.plugin.recognition.cancel();
      } else {
        const res = await this.plugin.recognition.stop({ audioFolder: this.plugin.settings.audioSaveFolder });
        if (res?.text && this.textarea) {
          this.textarea.value = [this.baseText, res.text].filter(Boolean).join(" ").trim();
        }
      }
    } catch (_) {}
    this.isListening = false;
  }

  async onClose() {
    await this.stopIfNeeded(true);
    this.finish(null);
    this.contentEl.empty();
  }
}

function attachAvakToInput(plugin, inputEl, options = {}) {
  if (!inputEl) throw new Error("attachToInput requires a valid input, textarea, or contenteditable element.");

  const fa = (options.uiLanguage || plugin.settings.uiLanguage) === "fa";
  const mode = options.mode || "append"; // "append" | "replace" | "cursor"
  const isContentEditable = Boolean(inputEl.isContentEditable) && !("value" in inputEl);

  const button = document.createElement("button");
  button.type = "button";
  button.className = "vt-api-mic-btn" + (options.buttonClass ? ` ${options.buttonClass}` : "");
  setIcon(button, "mic");
  button.title = fa ? "تایپ صوتی با Avak" : "Voice input with Avak";
  button.setAttribute("aria-label", button.title);

  if (options.buttonContainer) {
    options.buttonContainer.appendChild(button);
  } else if (inputEl.parentElement) {
    inputEl.insertAdjacentElement("afterend", button);
  }

  let active = false;
  let busy = false;
  let prefixText = "";
  let suffixText = "";

  const getValue = () => (isContentEditable ? (inputEl.textContent || "") : (inputEl.value || ""));
  const setValue = (val) => {
    if (isContentEditable) {
      inputEl.textContent = val;
    } else {
      inputEl.value = val;
    }
    inputEl.dispatchEvent(new Event("input", { bubbles: true }));
  };

  const setBtnState = (state) => {
    button.classList.toggle("is-recording", state === "recording");
    button.classList.toggle("is-preparing", state === "preparing");
    button.empty();
    if (state === "recording") {
      setIcon(button, "square");
      button.title = fa ? "توقف ضبط" : "Stop recording";
    } else if (state === "preparing") {
      setIcon(button, "loader");
      button.title = fa ? "آماده‌سازی…" : "Preparing…";
    } else {
      setIcon(button, "mic");
      button.title = fa ? "تایپ صوتی با Avak" : "Voice input with Avak";
    }
    button.setAttribute("aria-label", button.title);
  };

  const stripPeriodsInFeed = options.stripFeedPeriods !== false;
  const applySpokenText = (spoken) => {
    const rawTrimmed = String(spoken || "").trim();
    const clean = stripPeriodsInFeed ? stripFeedTrailingPeriods(rawTrimmed) : rawTrimmed;
    if (mode === "replace") {
      setValue(clean);
    } else if (mode === "cursor" && !isContentEditable) {
      const sepBefore = prefixText && !/\s$/.test(prefixText) && clean ? " " : "";
      const sepAfter = suffixText && !/^\s/.test(suffixText) && clean ? " " : "";
      const next = `${prefixText}${sepBefore}${clean}${sepAfter}${suffixText}`;
      setValue(next);
      const caret = (prefixText + sepBefore + clean).length;
      try { inputEl.setSelectionRange(caret, caret); } catch (_) {}
    } else {
      const sep = prefixText && !/\s$/.test(prefixText) && clean ? " " : "";
      setValue(`${prefixText}${sep}${clean}`);
    }
  };

  const start = async () => {
    if (busy || active) return;
    busy = true;
    setBtnState("preparing");

    const current = getValue();
    if (mode === "cursor" && !isContentEditable && typeof inputEl.selectionStart === "number") {
      prefixText = current.slice(0, inputEl.selectionStart);
      suffixText = current.slice(inputEl.selectionEnd ?? inputEl.selectionStart);
    } else if (mode === "append") {
      prefixText = current;
      suffixText = "";
    } else {
      prefixText = "";
      suffixText = "";
    }

    try {
      await plugin.api.startRecording({
        language: options.language || plugin.settings.language,
        liveInsert: false,
        recordAudio: false,
        onStateChange: (state) => {
          active = state === "recording";
          setBtnState(active ? "recording" : "idle");
          if (active) options.onStart?.();
        },
        onTranscript: (text) => {
          applySpokenText(text);
          options.onTranscript?.(text, getValue());
        },
        onError: (err) => {
          avakNotice(err);
          options.onError?.(err);
        },
      });
    } catch (err) {
      active = false;
      setBtnState("idle");
      const msg = err instanceof Error ? err.message : String(err);
      avakNotice(msg);
      options.onError?.(msg);
    } finally {
      busy = false;
    }
  };

  const stop = async () => {
    if (!active && !plugin.recognition.isRecording) return null;
    busy = true;
    setBtnState("preparing");
    try {
      const res = await plugin.api.stopRecording();
      if (res?.text) applySpokenText(res.text);
      active = false;
      setBtnState("idle");
      inputEl.dispatchEvent(new Event("change", { bubbles: true }));
      options.onStop?.(res?.text || "", getValue());
      return res;
    } finally {
      busy = false;
    }
  };

  const toggle = () => (active ? stop() : start());
  button.addEventListener("click", toggle);

  const destroy = () => {
    if (active) plugin.api.cancelRecording().catch(() => {});
    button.removeEventListener("click", toggle);
    button.remove();
  };

  return {
    button,
    start,
    stop,
    toggle,
    isRecording: () => active,
    destroy,
  };
}


function compareSemver(a, b) {
  const pa = String(a || "").replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
  const pb = String(b || "").replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

function parseChangelogMarkdown(rawMd) {
  const cleaned = String(rawMd || "")
    .replace(/^---[\s\S]*?---\s*/, "")
    .trim();
  if (!cleaned) return [];

  const lines = cleaned.split(/\r?\n/);
  const entries = [];
  let current = null;

  for (const line of lines) {
    // Match headings like: ## [1.0.8] - 1405/09/16  OR  ## v1.0.8 — 2026-12-07  OR  ## 1.0.8
    const h2Match = line.match(/^##\s+\[?v?([0-9]+(?:\.[0-9]+)+)\]?(?:\s*[-—–|·]\s*(.+))?$/i);
    if (h2Match) {
      if (current) {
        current.body = current.lines.join("\n").trim();
        entries.push(current);
      }
      current = {
        version: h2Match[1].trim(),
        date: (h2Match[2] || "").trim(),
        lines: [],
      };
    } else if (current) {
      current.lines.push(line);
    }
  }

  if (current) {
    current.body = current.lines.join("\n").trim();
    entries.push(current);
  }

  if (!entries.length && cleaned) {
    entries.push({ version: "", date: "", body: cleaned });
  }
  return entries;
}

function parseChangelogSections(bodyMd) {
  const lines = String(bodyMd || "").split(/\r?\n/);
  const sections = [];
  let current = null;
  let hasStructured = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || /^---+$/.test(line)) continue;

    const h3 = line.match(/^###\s+(.+)$/);
    if (h3) {
      hasStructured = true;
      current = { title: h3[1].trim(), items: [] };
      sections.push(current);
      continue;
    }

    const bullet = line.match(/^[-*+]\s+(.+)$/);
    if (bullet) {
      hasStructured = true;
      if (!current) {
        current = { title: "", items: [] };
        sections.push(current);
      }
      const content = bullet[1].trim();
      const boldSplit = content.match(/^\*\*(.+?)\*\*\s*[:：]?\s*(.*)$/);
      if (boldSplit) {
        current.items.push({
          title: boldSplit[1].replace(/[:：]+$/, "").trim(),
          desc: boldSplit[2].trim(),
        });
      } else {
        current.items.push({ title: "", desc: content });
      }
    } else if (current && current.items.length > 0) {
      const last = current.items[current.items.length - 1];
      last.desc = last.desc ? `${last.desc} ${line}` : line;
    }
  }

  return hasStructured && sections.some((s) => s.items.length > 0) ? sections : null;
}

function classifyChangelogSection(title) {
  const t = String(title || "").toLowerCase();
  if (/جدید|امکانات|new|feature|✨/.test(t)) return { type: "feature", icon: "sparkles" };
  if (/سرعت|بهینه|عملکرد|perf|speed|optim|⚡/.test(t)) return { type: "perf", icon: "zap" };
  if (/اصلاح|باگ|رفع|fix|bug|🛠/.test(t)) return { type: "fix", icon: "wrench" };
  return { type: "general", icon: "check-circle" };
}

function appendFormattedInlineText(el, text) {
  const str = String(text || "");
  const parts = str.split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
  for (const part of parts) {
    if (!part) continue;
    if (part.startsWith("`") && part.endsWith("`") && part.length > 2) {
      el.createEl("code", { text: part.slice(1, -1), cls: "vt-wn-inline-code", attr: { dir: "ltr" } });
    } else if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
      el.createEl("strong", { text: part.slice(2, -2) });
    } else {
      el.appendText(part);
    }
  }
}

async function fetchAvakChangelog(uiLanguage = "fa", forceRefresh = false) {
  const isFa = uiLanguage === "fa";
  const primaryUrl = isFa ? AVAK_CHANGELOG_RAW_FA : AVAK_CHANGELOG_RAW_EN;
  const fallbackUrl = isFa ? AVAK_CHANGELOG_RAW_EN : AVAK_CHANGELOG_RAW_FA;
  const cacheBust = forceRefresh ? `?t=${Date.now()}` : "";

  const fetchText = async (url) => {
    if (typeof requestUrl === "function") {
      const res = await requestUrl({ url: url + cacheBust, method: "GET", throw: false });
      if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status}`);
      return res.text;
    }
    const res = await fetch(url + cacheBust);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  };

  let markdown = "";
  try {
    markdown = await fetchText(primaryUrl);
  } catch (_) {
    markdown = await fetchText(fallbackUrl);
  }
  return parseChangelogMarkdown(markdown);
}

class AvakWhatsNewModal extends Modal {
  constructor(app, plugin, options = {}) {
    super(app);
    this.plugin = plugin;
    this.options = options;
    this.uiLanguage = plugin.settings?.uiLanguage || "fa";
    this.fa = this.uiLanguage === "fa";
    this.renderComponent = null;
    this.entries = [];
    this.selectedIndex = 0;
  }

  onOpen() {
    const fa = this.fa;
    const { contentEl, modalEl } = this;

    // تنظیم مستقیم پوسته اصلی مودال ابسیدین برای حذف اسکرول دوتایی و نمایش عریض و حرفه‌ای
    modalEl.addClass("vt-wn-shell");
    modalEl.setAttribute("dir", fa ? "rtl" : "ltr");

    contentEl.empty();
    contentEl.addClass("vt-wn-container");
    contentEl.setAttribute("dir", fa ? "rtl" : "ltr");

    this.renderComponent = new Component();
    this.renderComponent.load();

    const currentVer = this.plugin.manifest?.version || "";
    const isFreshInstall = Boolean(this.options.isFreshInstall);
    const isAutoPopup = Boolean(this.options.isAutoPopup);

    // هدر مدرن و مینیمال
    const header = contentEl.createDiv({ cls: "vt-wn-header" });
    const headerLeft = header.createDiv({ cls: "vt-wn-header-left" });
    const logoBadge = headerLeft.createDiv({ cls: "vt-wn-logo-badge" });
    setIcon(logoBadge, "sparkles");

    const titleWrap = headerLeft.createDiv({ cls: "vt-wn-title-wrap" });
    const heading = isAutoPopup
      ? (isFreshInstall
          ? (fa ? "به افزونه آواک خوش آمدید" : "Welcome to Avak")
          : (fa ? `آواک به نسخه ${currentVer} به‌روزرسانی شد` : `Avak updated to v${currentVer}`))
      : (fa ? "تازه‌ها و تاریخچه تغییرات آواک" : "What's New in Avak");
    titleWrap.createEl("div", { text: heading, cls: "vt-wn-title" });
    titleWrap.createEl("div", {
      text: fa
        ? "تایپ صوتی و تبدیل فایل‌های صوتی به متن ۱۰۰٪ آفلاین"
        : "100% offline live dictation & audio transcription",
      cls: "vt-wn-subtitle",
    });

    const headerRight = header.createDiv({ cls: "vt-wn-header-right" });
    const refreshBtn = headerRight.createEl("button", {
      type: "button",
      cls: "vt-wn-icon-btn",
      attr: { title: fa ? "بروزرسانی از گیت‌هاب" : "Refresh from GitHub", "aria-label": fa ? "بروزرسانی" : "Refresh" },
    });
    setIcon(refreshBtn, "refresh-cw");
    refreshBtn.addEventListener("click", () => this.loadChangelog(true));

    // بنر اطلاع‌رسانی در صورت وجود نسخه جدیدتر
    this.updateNoticeEl = contentEl.createDiv({ cls: "vt-wn-update-banner" });
    this.updateNoticeEl.hide();

    // نوار انتخاب نسخه (تب‌های مینیمال)
    this.tabsEl = contentEl.createDiv({ cls: "vt-wn-tabs" });
    this.tabsEl.hide();

    // بدنه اصلی محتوا (تنها ناحیه اسکرول‌پذیر در صورت طولانی بودن متن)
    this.bodyEl = contentEl.createDiv({ cls: "vt-wn-body" });

    // فوتر تمیز
    const footer = contentEl.createDiv({ cls: "vt-wn-footer" });
    const linksGroup = footer.createDiv({ cls: "vt-wn-links" });

    const guideLink = linksGroup.createEl("a", {
      cls: "vt-wn-footer-link",
      attr: {
        href: fa ? AVAK_GUIDE_URL_FA : AVAK_GUIDE_URL_EN,
        target: "_blank",
        rel: "noopener noreferrer",
      },
    });
    const guideIcon = guideLink.createSpan({ cls: "vt-wn-link-icon" });
    setIcon(guideIcon, "book-open");
    guideLink.createSpan({ text: fa ? "آموزش کامل" : "User Guide" });

    const relLink = linksGroup.createEl("a", {
      cls: "vt-wn-footer-link",
      attr: {
        href: AVAK_RELEASES_PAGE_URL,
        target: "_blank",
        rel: "noopener noreferrer",
      },
    });
    const relIcon = relLink.createSpan({ cls: "vt-wn-link-icon" });
    setIcon(relIcon, "external-link");
    relLink.createSpan({ text: fa ? "صفحه ریلیزها" : "Releases" });

    const closeBtn = footer.createEl("button", {
      type: "button",
      text: fa ? "متوجه شدم" : "Got it",
      cls: "mod-cta vt-wn-close-btn",
    });
    closeBtn.addEventListener("click", () => this.close());

    this.loadChangelog(false);
  }

  async loadChangelog(forceRefresh = false) {
    const fa = this.fa;
    const currentVer = this.plugin.manifest?.version || "";
    const cacheKey = `changelog:${this.uiLanguage}`;
    this.bodyEl.empty();
    this.tabsEl.empty();
    this.tabsEl.hide();
    this.updateNoticeEl.hide();

    const loadingEl = this.bodyEl.createDiv({ cls: "vt-wn-state" });
    const spinner = loadingEl.createSpan({ cls: "vt-whatsnew-spinner" });
    setIcon(spinner, "loader");
    loadingEl.createSpan({ text: fa ? "در حال دریافت لیست تغییرات…" : "Loading changelog…" });

    try {
      let entries = !forceRefresh && this.plugin._changelogCache?.[cacheKey]
        ? this.plugin._changelogCache[cacheKey]
        : null;
      if (!entries) {
        entries = await fetchAvakChangelog(this.uiLanguage, forceRefresh);
        if (!this.plugin._changelogCache) this.plugin._changelogCache = {};
        this.plugin._changelogCache[cacheKey] = entries;
      }

      this.entries = entries;
      this.selectedIndex = 0;

      if (!entries.length) {
        this.bodyEl.empty();
        this.bodyEl.createDiv({
          cls: "vt-wn-state",
          text: fa ? "اطلاعاتی در فایل تغییرات یافت نشد." : "No changelog entries found.",
        });
        return;
      }

      const latestVer = entries[0]?.version || "";
      if (currentVer && latestVer && compareSemver(latestVer, currentVer) > 0) {
        this.updateNoticeEl.empty();
        this.updateNoticeEl.createSpan({
          text: fa
            ? `نسخه جدیدتر (v${latestVer}) در گیت‌هاب منتشر شده است.`
            : `A newer version (v${latestVer}) is available on GitHub.`,
        });
        this.updateNoticeEl.createEl("a", {
          text: fa ? "دریافت آپدیت ↗" : "Download ↗",
          cls: "vt-wn-update-link",
          attr: {
            href: AVAK_RELEASES_PAGE_URL,
            target: "_blank",
            rel: "noopener noreferrer",
          },
        });
        this.updateNoticeEl.show();
      }

      this.renderVersionTabs();
      await this.renderSelectedEntry();
    } catch (_) {
      this.bodyEl.empty();
      const errWrap = this.bodyEl.createDiv({ cls: "vt-wn-state is-error" });
      errWrap.createDiv({
        text: fa
          ? "فایل تغییرات از گیت‌هاب بارگذاری نشد. اتصال اینترنت را بررسی کنید."
          : "Could not load changelog from GitHub. Please check your internet connection.",
      });
      const retryBtn = errWrap.createEl("button", {
        type: "button",
        text: fa ? "تلاش مجدد" : "Retry",
        cls: "vt-mini-btn",
      });
      retryBtn.addEventListener("click", () => this.loadChangelog(true));
    }
  }

  renderVersionTabs() {
    const fa = this.fa;
    const currentVer = this.plugin.manifest?.version || "";
    this.tabsEl.empty();

    if (this.entries.length <= 1) {
      this.tabsEl.hide();
      return;
    }

    this.entries.forEach((item, idx) => {
      const btn = this.tabsEl.createEl("button", {
        type: "button",
        cls: "vt-wn-tab" + (idx === this.selectedIndex ? " is-active" : ""),
      });
      btn.createSpan({
        text: item.version ? `v${item.version}` : (fa ? "تغییرات" : "Changelog"),
        cls: "vt-wn-tab-ver",
        attr: { dir: "ltr" },
      });
      if (idx === 0) {
        btn.createSpan({ text: fa ? "جدید" : "New", cls: "vt-wn-tab-dot" });
      } else if (currentVer && item.version && compareSemver(item.version, currentVer) === 0) {
        btn.createSpan({ text: fa ? "فعلی" : "Current", cls: "vt-wn-tab-dot is-current" });
      }
      btn.addEventListener("click", () => {
        if (this.selectedIndex === idx) return;
        this.selectedIndex = idx;
        this.renderVersionTabs();
        this.renderSelectedEntry();
      });
    });

    this.tabsEl.show();
  }

  async renderSelectedEntry() {
    const fa = this.fa;
    const currentVer = this.plugin.manifest?.version || "";
    const item = this.entries[this.selectedIndex];
    this.bodyEl.empty();
    if (!item) return;

    const isLatest = this.selectedIndex === 0;
    const isInstalled = Boolean(currentVer && item.version && compareSemver(item.version, currentVer) === 0);

    // نوار متادیتای نسخه انتخاب‌شده
    const metaBar = this.bodyEl.createDiv({ cls: "vt-wn-meta-bar" });
    const metaLeft = metaBar.createDiv({ cls: "vt-wn-meta-left" });
    if (item.version) {
      metaLeft.createSpan({ text: `v${item.version}`, cls: "vt-wn-meta-ver", attr: { dir: "ltr" } });
    }
    if (isLatest) {
      metaLeft.createSpan({ text: fa ? "جدیدترین نسخه" : "Latest Release", cls: "vt-release-pill is-latest" });
    }
    if (isInstalled) {
      metaLeft.createSpan({ text: fa ? "نصب‌شده" : "Installed", cls: "vt-release-pill is-installed" });
    }
    if (item.date) {
      metaBar.createSpan({ text: item.date, cls: "vt-wn-meta-date" });
    }

    // رندر ساختاریافته و شکیل بخش‌ها
    const sections = parseChangelogSections(item.body);
    if (sections) {
      const grid = this.bodyEl.createDiv({ cls: "vt-wn-sections" });
      for (const sec of sections) {
        const { type, icon } = classifyChangelogSection(sec.title);
        const card = grid.createDiv({ cls: `vt-wn-sec-card is-${type}` });

        if (sec.title) {
          const cleanTitle = sec.title.replace(/^[✨⚡🛠🚀🐛🔧]+\s*/, "").trim();
          const secHead = card.createDiv({ cls: "vt-wn-sec-head" });
          const iconEl = secHead.createSpan({ cls: "vt-wn-sec-icon" });
          setIcon(iconEl, icon);
          secHead.createSpan({ text: cleanTitle, cls: "vt-wn-sec-title" });
        }

        const list = card.createDiv({ cls: "vt-wn-sec-list" });
        for (const row of sec.items) {
          const itemEl = list.createDiv({ cls: "vt-wn-item" });
          itemEl.createSpan({ cls: "vt-wn-item-bullet" });
          const textWrap = itemEl.createDiv({ cls: "vt-wn-item-text" });
          if (row.title) {
            textWrap.createSpan({ text: row.title, cls: "vt-wn-item-title" });
            if (row.desc) {
              const descEl = textWrap.createDiv({ cls: "vt-wn-item-desc" });
              appendFormattedInlineText(descEl, row.desc);
            }
          } else {
            const descEl = textWrap.createDiv({ cls: "vt-wn-item-desc" });
            appendFormattedInlineText(descEl, row.desc);
          }
        }
      }
    } else if (item.body) {
      const fallbackWrap = this.bodyEl.createDiv({ cls: "vt-wn-markdown-fallback markdown-rendered" });
      if (MarkdownRenderer && typeof MarkdownRenderer.render === "function") {
        await MarkdownRenderer.render(this.app, item.body, fallbackWrap, "", this.renderComponent);
      } else {
        fallbackWrap.createEl("pre", { text: item.body });
      }
    }
  }

  onClose() {
    this.modalEl.removeClass("vt-wn-shell");
    if (this.renderComponent) {
      this.renderComponent.unload();
      this.renderComponent = null;
    }
    this.contentEl.empty();
  }
}


class AvakConfirmModal extends Modal {
  constructor(app, options = {}, resolve = null) {
    super(app);
    this.options = options;
    this.resolve = resolve;
    this.resolved = false;
  }

  finish(answer) {
    if (this.resolved) return;
    this.resolved = true;
    const cb = this.resolve;
    this.resolve = null;
    if (cb) cb(Boolean(answer));
  }

  onOpen() {
    const fa = this.options.fa !== false;
    const { contentEl, modalEl } = this;
    modalEl.addClass("vt-confirm-shell");
    modalEl.setAttribute("dir", fa ? "rtl" : "ltr");

    contentEl.empty();
    contentEl.addClass("vt-confirm-container");
    contentEl.setAttribute("dir", fa ? "rtl" : "ltr");

    const top = contentEl.createDiv({ cls: "vt-confirm-top" });
    const iconBadge = top.createDiv({ cls: "vt-confirm-icon" });
    setIcon(iconBadge, this.options.icon || "alert-triangle");

    const headText = top.createDiv({ cls: "vt-confirm-head-text" });
    const title = this.options.title || (fa ? "ضبط در حال اجراست" : "Recording in progress");
    headText.createEl("div", { text: title, cls: "vt-confirm-title" });

    if (this.options.badge) {
      headText.createSpan({ text: this.options.badge, cls: "vt-confirm-badge" });
    }

    contentEl.createEl("p", {
      text: this.options.message || "",
      cls: "vt-confirm-desc",
    });

    const footer = contentEl.createDiv({ cls: "vt-confirm-footer" });
    const cancelBtn = footer.createEl("button", {
      type: "button",
      text: this.options.cancelText || (fa ? "ادامه قبلی" : "Keep current"),
      cls: "vt-confirm-btn-cancel",
    });
    cancelBtn.addEventListener("click", () => {
      this.finish(false);
      this.close();
    });

    const confirmBtn = footer.createEl("button", {
      type: "button",
      text: this.options.confirmText || (fa ? "توقف قبلی و شروع جدید" : "Stop current & start new"),
      cls: "mod-cta vt-confirm-btn-ok",
    });
    confirmBtn.addEventListener("click", () => {
      this.finish(true);
      this.close();
    });
  }

  onClose() {
    this.modalEl.removeClass("vt-confirm-shell");
    this.finish(false);
    this.contentEl.empty();
  }
}

// ============================================================================
// 8. Plugin Entry Point
// ============================================================================

class AvakPlugin extends Plugin {
  async onload() {
    await this.loadSettings();

    this.lastFocusedDomEl = null;
    this.registerDomEvent(document, "focusin", (e) => {
      if (this.settings?.workEverywhere === false) return;
      const el = e.target;
      if (isEditableDomElement(el)) {
        this.lastFocusedDomEl = el;
        if (this.settings?.autoShowMicOnFocus !== false && !this.inlineRecorder) {
          this.openFloatingMicForTarget({
            type: "dom",
            domEl: el,
            editor: null,
            from: null,
            to: null,
          });
        }
      } else if (el && el.closest?.(".cm-content")) {
        this.lastFocusedDomEl = null;
      }
    });

    this.modelManager = new ModelManager();
    this.engine = new TinyAsrEngine();
    this.recognition = new RecognitionManager(this.engine, this.modelManager, this.app);
    this.coordinator = new CrossVaultCoordinator(this.app, (fromVault) => {
      this.handleRemoteStopRequest(fromVault);
    });
    this.recognition.coordinator = this.coordinator;
    this.syncRecognitionConfig();

    this.api = this.buildApi();
    window.AvakAPI = this.api;
    if (!window.AvakPlugins) window.AvakPlugins = {};
    window.AvakPlugins["avak"] = this.api;
    if (!window.VoiceTypePlugins) window.VoiceTypePlugins = {};
    window.VoiceTypePlugins["voice-type"] = this.api;

    const ui = getUiText(this.settings.uiLanguage);
    this.addRibbonIcon("mic", "Avak — " + (this.settings.uiLanguage === "fa" ? "ضبط گفتار" : "Record speech"), () => {
      this.toggleOrOpenRecorder();
    });
    this.addRibbonIcon("file-audio", this.settings.uiLanguage === "fa" ? "Avak — تبدیل فایل صوتی و ویدیویی" : "Avak — Transcribe audio/video file", () => {
      this.openFileTranscriber();
    });

    this.addCommand({
      id: "open-voice-type-recorder",
      name: ui.command,
      callback: () => this.toggleOrOpenRecorder(),
    });
    this.addCommand({
      id: "transcribe-voice-type-audio-file",
      name: this.settings.uiLanguage === "fa" ? "تبدیل فایل صوتی / ویدیویی به متن" : "Transcribe audio / video file",
      callback: () => this.openFileTranscriber(),
    });

    this.addCommand({
      id: "show-avak-whats-new",
      name: this.settings.uiLanguage === "fa" ? "مشاهده تازه‌ها و آپدیت‌های Avak" : "Show Avak What's New & Updates",
      callback: () => this.openWhatsNewModal({ isAutoPopup: false }),
    });

    this.addSettingTab(new AvakSettingTab(this.app, this));

    this.app.workspace.onLayoutReady(() => {
      this.checkAndShowWhatsNewOnUpdate();
    });
  }

  async checkAndShowWhatsNewOnUpdate() {
    const currentVersion = this.manifest?.version || "";
    if (!currentVersion) return;
    const lastSeen = this.settings?.lastSeenVersion || "";
    if (lastSeen === currentVersion) return;

    const isFreshInstall = !lastSeen;
    this.settings.lastSeenVersion = currentVersion;
    await this.saveSettings();

    window.setTimeout(() => {
      this.openWhatsNewModal({ isAutoPopup: true, isFreshInstall });
    }, 900);
  }

  openWhatsNewModal(options = {}) {
    new AvakWhatsNewModal(this.app, this, options).open();
  }

  syncRecognitionConfig() {
    if (!this.recognition) return;
    this.recognition.settings = this.settings;
    this.recognition.uiLanguage = this.settings.uiLanguage;
    this.recognition.autoUnloadOnIdleMobile = this.settings.autoUnloadOnIdleMobile;
    this.recognition.idleDisposeMinutes = this.settings.idleUnloadMinutes ?? 2;
    this.recognition.autoSaveTranscripts = this.settings.autoSaveTranscripts !== false;
    this.recognition.transcriptSaveFolder = this.settings.transcriptSaveFolder || "Avak";
  }

  buildApi() {
    const plugin = this;
    return {
      version: 3,
      isRecording: () => plugin.recognition.isRecording,
      isRecorderOpen: () => Boolean(plugin.inlineRecorder?.micButton || plugin.inlineRecorder?.toolbar),
      getState: () => plugin.engine.state,
      getSettings: () => ({ ...plugin.settings }),
      getLanguages: () =>
        LANGUAGE_OPTIONS.map((code) => ({
          code,
          labelFa: LANGUAGE_LABELS[code]?.[0] || code,
          labelEn: LANGUAGE_LABELS[code]?.[1] || code,
          modelId: LANGUAGE_MODEL_MAP[code],
        })),

      calendar: {
        getApi: () => getPersianCalendarApi(plugin.app),
        getDateTokens: (date = new Date(), opts = {}) =>
          getDateTokens(plugin.app, date, {
            calendarType: opts.calendarType || plugin.settings.calendarType || "jalali",
            usePersianNumbers: opts.usePersianNumbers ?? Boolean(plugin.settings.usePersianNumbers),
            hijriBasis: opts.hijriBasis || plugin.settings.hijriBasis || "iran",
          }),
        buildFrontmatter: (meta = {}) => buildFrontmatterBlock(plugin.app, plugin.settings, meta),
      },

      startRecording: async (options = {}) => {
        plugin.syncRecognitionConfig();
        const target = captureEditorTarget(plugin.app, {
          workEverywhere: plugin.settings.workEverywhere !== false,
          fallbackDomEl: plugin.lastFocusedDomEl,
        });
        const lang = options.language || plugin.settings.language;
        const hasTarget = Boolean(target.editor || target.domEl);
        const liveInsert = options.liveInsert !== false && hasTarget;
        await plugin.recognition.start(
          liveInsert ? target : null,
          lang,
          liveInsert,
          {
            onStatus: (status) => options.onStatus?.(status),
            onDownloadProgress: (p) => options.onDownloadProgress?.(p),
            onStateChange: (isRecording) => {
              const payload = {
                state: isRecording ? "recording" : "idle",
                language: lang,
              };
              plugin.app.workspace.trigger("avak:state-change", payload);
              plugin.app.workspace.trigger("voice-type:state-change", payload);
              options.onStateChange?.(payload.state);
            },
            onVolume: (rms) => options.onVolume?.(rms),
            onDurationTick: (sec) => options.onDurationTick?.(sec),
            onTranscriptUpdate: (committed, partial) => {
              const rawText = [committed, partial].filter(Boolean).join(" ").trim();
              const stripPeriods = options.stripFeedPeriods !== false;
              const text = stripPeriods ? stripFeedTrailingPeriods(rawText) : rawText;
              const cleanCommitted = stripPeriods ? stripFeedTrailingPeriods(committed) : committed;
              const cleanPartial = stripPeriods ? stripFeedTrailingPeriods(partial) : partial;
              plugin.app.workspace.trigger("avak:transcript", {
                text,
                committed: cleanCommitted,
                partial: cleanPartial,
                language: lang,
              });
              options.onTranscript?.(text, { committed: cleanCommitted, partial: cleanPartial });
            },
            onError: (msg) => options.onError?.(msg),
          },
          { recordAudio: options.recordAudio ?? plugin.settings.recordMeetingAudio }
        );
      },

      stopRecording: async (options = {}) => {
        const result = await plugin.recognition.stop({
          audioFolder: options.audioFolder || plugin.settings.audioSaveFolder,
        });
        if (result?.text) {
          plugin.app.workspace.trigger("avak:complete", result);
        }
        return result;
      },

      cancelRecording: async () => {
        await plugin.recognition.cancel();
      },

      toggleRecording: async (options = {}) => {
        if (plugin.recognition.isRecording) {
          return plugin.api.stopRecording(options);
        }
        await plugin.api.startRecording(options);
        return null;
      },

      dictate: (options = {}) => {
        return new Promise((resolve) => {
          const modal = new AvakDictationModal(plugin.app, plugin, options, resolve);
          modal.open();
        });
      },

      attachToInput: (inputEl, options = {}) => {
        return attachAvakToInput(plugin, inputEl, options);
      },

      openRecorder: (options = {}) => {
        plugin.toggleOrOpenRecorder(options);
      },

      closeRecorder: async () => {
        if (plugin.inlineRecorder) {
          await plugin.inlineRecorder.dismiss();
        }
      },

      openFileTranscriber: () => {
        plugin.openFileTranscriber();
      },

      transcribeFile: async (file, options = {}) => {
        plugin.syncRecognitionConfig();
        const lang = options.language || plugin.settings.language;
        const range = options.range || null;
        return plugin.recognition.transcribeFile(file, lang, range, {
          onStatus: (s) => options.onStatus?.(s),
          onDownloadProgress: (p) => options.onDownloadProgress?.(p),
          onFileProgress: (p) => options.onProgress?.(p),
          onTranscriptUpdate: (committed, partial) => {
            const text = [committed, partial].filter(Boolean).join(" ").trim();
            options.onTranscript?.(text, { committed, partial });
          },
          onError: (msg) => options.onError?.(msg),
        });
      },

      transcribeVaultFile: async (fileOrPath, options = {}) => {
        const tfile =
          typeof fileOrPath === "string"
            ? plugin.app.vault.getAbstractFileByPath(normalizePath(fileOrPath))
            : fileOrPath;
        if (!tfile || typeof plugin.app.vault.readBinary !== "function") {
          throw new Error("Vault audio file not found.");
        }
        const buffer = await plugin.app.vault.readBinary(tfile);
        const file = new File([buffer], tfile.name || "audio.wav");
        return plugin.api.transcribeFile(file, options);
      },

      cancelFileTranscription: () => {
        plugin.recognition.cancelFileTranscription();
      },

      on: (eventName, callback) => {
        const fullName = eventName.startsWith("avak:") ? eventName : `avak:${eventName}`;
        const ref = plugin.app.workspace.on(fullName, callback);
        return () => plugin.app.workspace.offref(ref);
      },

      releaseMemory: async () => {
        await plugin.engine.dispose();
      },

      insertAtCursor: (text) => {
        const target = captureEditorTarget(plugin.app, {
          workEverywhere: plugin.settings.workEverywhere !== false,
          fallbackDomEl: plugin.lastFocusedDomEl,
        });
        return insertAtCapturedTarget(target, text, plugin.settings.uiLanguage, plugin.app);
      },
    };
  }

  getActiveTaskKind() {
    if (this.recognition?.isRecording || this.inlineRecorder?.isListening) return "live";
    if (this.recognition?.transcribeAbort || this.fileProgressBarEl) return "file";
    return null;
  }

  async handleRemoteStopRequest(fromVault = "") {
    const active = this.getActiveTaskKind();
    if (!active) {
      this.coordinator?.markIdle();
      return;
    }
    const fa = this.settings.uiLanguage === "fa";
    if (active === "live") {
      if (this.inlineRecorder?.isListening) {
        await this.inlineRecorder.confirmRecording().catch(() => {});
      } else if (this.recognition?.isRecording) {
        await this.recognition.stop().catch(() => {});
      }
    } else if (active === "file") {
      this.recognition.cancelFileTranscription();
    }
    this.coordinator?.markIdle();
    avakNotice(
      fromVault
        ? (fa ? `ضبط/تبدیل به درخواست والت «${fromVault}» متوقف شد.` : `Stopped at the request of vault "${fromVault}".`)
        : (fa ? "ضبط/تبدیل از والت دیگری متوقف شد." : "Stopped from another vault."),
      { type: "warning", duration: 5000 }
    );
  }

  async confirmStopActiveTask(nextKind = "live") {
    const localActive = this.getActiveTaskKind();
    const remoteLock = !localActive ? this.coordinator?.readRemoteLock() : null;
    if (!localActive && !remoteLock) return true;

    const fa = this.settings.uiLanguage === "fa";
    const activeKind = localActive || remoteLock.kind || "live";
    const activeLabel = activeKind === "live"
      ? (fa ? "ضبط صوتی زنده" : "live dictation")
      : (fa ? "تبدیل فایل صوتی" : "audio file transcription");
    const nextLabel = nextKind === "live"
      ? (fa ? "ضبط جدید" : "a new recording")
      : (fa ? "تبدیل فایل جدید" : "a new file transcription");

    const isRemote = Boolean(remoteLock);
    const remoteVaultName = remoteLock?.vaultName || (fa ? "والت دیگر" : "another vault");

    const confirmed = await new Promise((resolve) => {
      new AvakConfirmModal(
        this.app,
        {
          fa,
          icon: isRemote ? "layers" : "alert-triangle",
          title: isRemote
            ? (fa ? "ضبط در والت دیگری فعال است" : "Active session in another vault")
            : (fa ? "فرآیند قبلی هنوز فعال است" : "Another session is active"),
          badge: isRemote
            ? (fa ? `والت فعال: ${remoteVaultName}` : `Vault: ${remoteVaultName}`)
            : (fa ? `فعال: ${activeLabel}` : `Active: ${activeLabel}`),
          message: isRemote
            ? (fa
                ? `در حال حاضر در والت «${remoteVaultName}» یک «${activeLabel}» در حال اجراست. آیا می‌خواهید آن را متوقف کنید و «${nextLabel}» را در این والت شروع کنید؟`
                : `A ${activeLabel} is currently running in vault "${remoteVaultName}". Do you want to stop it and start ${nextLabel} here?`)
            : (fa
                ? `در حال حاضر یک «${activeLabel}» فعال است. آیا می‌خواهید آن را متوقف کنید و «${nextLabel}» را شروع کنید؟`
                : `A ${activeLabel} is currently running. Do you want to stop it and start ${nextLabel}?`),
          confirmText: isRemote
            ? (fa ? "توقف در والت دیگر و شروع اینجا" : "Stop other vault & start here")
            : (fa ? "توقف قبلی و شروع جدید" : "Stop current & start new"),
          cancelText: fa ? "ادامه قبلی" : "Keep current",
        },
        resolve
      ).open();
    });

    if (!confirmed) return false;

    if (isRemote) {
      await this.coordinator.requestRemoteStop(remoteLock);
      return true;
    }

    if (localActive === "live") {
      if (this.inlineRecorder?.isListening) {
        await this.inlineRecorder.confirmRecording().catch(() => {});
      } else if (this.recognition?.isRecording) {
        await this.recognition.stop().catch(() => {});
      }
    } else if (localActive === "file") {
      this.recognition.cancelFileTranscription();
      await new Promise((r) => window.setTimeout(r, 180));
    }
    return true;
  }

  isDifferentTarget(a, b) {
    if (!a || !b) return false;
    if (a.type !== b.type) return true;
    if (a.type === "dom") return a.domEl !== b.domEl;
    if (a.type === "editor") {
      if (a.filePath && b.filePath && a.filePath !== b.filePath) return true;
      return a.editor !== b.editor;
    }
    return false;
  }

  openFloatingMicForTarget(target) {
    this.syncRecognitionConfig();
    if (this.inlineRecorder) return;
    const directMode = this.settings.directInsertMode !== false;
    this.inlineRecorder = new InlineRecorderUI(
      this.app,
      this.recognition,
      target,
      this.settings.language,
      this.settings.uiLanguage,
      {
        recordAudio: this.settings.recordMeetingAudio,
        audioFolder: this.settings.audioSaveFolder,
        directMode,
        workEverywhere: this.settings.workEverywhere !== false,
        micPosition: this.settings.micButtonPosition || "cursor",
        onBeforeStart: () => this.confirmStopActiveTask("live"),
        onDismiss: () => {
          this.inlineRecorder = null;
        },
      }
    );
    this.inlineRecorder.open();
  }

  async toggleOrOpenRecorder(options = {}) {
    this.syncRecognitionConfig();
    const workEverywhere = this.settings.workEverywhere !== false;
    const target = captureEditorTarget(this.app, {
      workEverywhere,
      fallbackDomEl: this.lastFocusedDomEl,
    });

    // اگر ضبط زنده در جای دیگری فعال است، از کاربر بپرس که آیا قبلی را متوقف کند یا نه
    if (this.inlineRecorder?.isListening) {
      if (this.isDifferentTarget(this.inlineRecorder.target, target)) {
        const ok = await this.confirmStopActiveTask("live");
        if (!ok) return;
      } else {
        await this.inlineRecorder.confirmRecording();
        return;
      }
    } else if (this.getActiveTaskKind() || this.coordinator?.readRemoteLock()) {
      const ok = await this.confirmStopActiveTask("live");
      if (!ok) return;
    }

    this.inlineRecorder?.close();
    const directMode = options.directMode ?? (this.settings.directInsertMode !== false);
    this.inlineRecorder = new InlineRecorderUI(
      this.app,
      this.recognition,
      target,
      options.language || this.settings.language,
      this.settings.uiLanguage,
      {
        recordAudio: options.recordAudio ?? this.settings.recordMeetingAudio,
        audioFolder: this.settings.audioSaveFolder,
        directMode,
        workEverywhere,
        micPosition: options.micPosition || this.settings.micButtonPosition || "cursor",
        onBeforeStart: () => this.confirmStopActiveTask("live"),
        onDismiss: () => {
          this.inlineRecorder = null;
        },
      }
    );
    this.inlineRecorder.open();
    if ((options.autoStart ?? directMode) && (target.editor || target.domEl)) {
      this.inlineRecorder.startRecording();
    }
  }

  async openFileTranscriber() {
    this.syncRecognitionConfig();
    if (this.getActiveTaskKind() || this.coordinator?.readRemoteLock()) {
      const ok = await this.confirmStopActiveTask("file");
      if (!ok) return;
    }
    const target = captureEditorTarget(this.app, {
      workEverywhere: false,
      fallbackDomEl: null,
    });
    new AudioFileTranscriptionModal(
      this.app,
      this.recognition,
      target,
      this.settings.language,
      this.settings.uiLanguage,
      {
        audioFolder: this.settings.audioSaveFolder,
        autoInsertToNote: this.settings.fileDirectInsertMode !== false,
        onStartBackground: (file, lang, range, capturedTarget) => {
          this.startBackgroundFileTranscription(file, lang, range, capturedTarget);
        },
      }
    ).open();
  }

  removeFileProgressBar() {
    if (this.fileProgressBarEl) {
      this.fileProgressBarEl.remove();
      this.fileProgressBarEl = null;
    }
  }

  async startBackgroundFileTranscription(file, language, range, target) {
    this.removeFileProgressBar();
    const fa = this.settings.uiLanguage === "fa";
    const pinnedNoteName = target?.fileName || "";

    const bar = document.createElement("div");
    bar.className = "vt-file-quickbar";
    bar.setAttribute("dir", fa ? "rtl" : "ltr");

    const info = document.createElement("div");
    info.className = "vt-file-quickbar-info";

    const topLine = document.createElement("div");
    topLine.className = "vt-file-quickbar-top";

    const statusEl = document.createElement("div");
    statusEl.className = "vt-file-quickbar-status";
    statusEl.textContent = fa ? "آماده‌سازی فایل…" : "Preparing media file…";
    topLine.appendChild(statusEl);

    if (pinnedNoteName) {
      const targetPill = document.createElement("span");
      targetPill.className = "vt-file-quickbar-target";
      targetPill.textContent = `→ ${pinnedNoteName}`;
      targetPill.title = fa ? `متن هم‌زمان در یادداشت «${pinnedNoteName}» درج می‌شود` : `Inserting live into "${pinnedNoteName}"`;
      topLine.appendChild(targetPill);
    }

    const track = document.createElement("div");
    track.className = "vt-file-quickbar-track";
    const fill = document.createElement("div");
    fill.className = "vt-file-quickbar-fill is-indeterminate";
    track.appendChild(fill);

    info.append(topLine, track);

    const actionsWrap = document.createElement("div");
    actionsWrap.className = "vt-file-quickbar-actions";

    const pauseBtn = document.createElement("button");
    pauseBtn.type = "button";
    pauseBtn.className = "vt-file-quickbar-pause";
    pauseBtn.title = fa ? "توقف موقت (Pause)" : "Pause transcription";
    pauseBtn.setAttribute("aria-label", pauseBtn.title);
    setIcon(pauseBtn, "pause");
    pauseBtn.addEventListener("click", () => {
      const paused = this.recognition.toggleFilePause();
      pauseBtn.classList.toggle("is-paused", paused);
      pauseBtn.empty();
      setIcon(pauseBtn, paused ? "play" : "pause");
      pauseBtn.title = paused
        ? (fa ? "ادامه تبدیل" : "Resume transcription")
        : (fa ? "توقف موقت (Pause)" : "Pause transcription");
      pauseBtn.setAttribute("aria-label", pauseBtn.title);
      bar.classList.toggle("is-paused", paused);
      if (paused) {
        statusEl.textContent = fa ? "متوقف موقت (Pause)" : "Paused";
      }
    });

    const stopBtn = document.createElement("button");
    stopBtn.type = "button";
    stopBtn.className = "vt-file-quickbar-stop";
    stopBtn.title = fa ? "توقف تبدیل" : "Stop transcription";
    stopBtn.setAttribute("aria-label", stopBtn.title);
    setIcon(stopBtn, "square");
    stopBtn.addEventListener("click", () => {
      stopBtn.disabled = true;
      pauseBtn.disabled = true;
      statusEl.textContent = fa ? "در حال توقف…" : "Stopping…";
      this.recognition.cancelFileTranscription();
    });

    actionsWrap.append(pauseBtn, stopBtn);
    bar.append(info, actionsWrap);
    document.body.appendChild(bar);
    this.fileProgressBarEl = bar;

    let completedSavedPath = null;
    let finalTranscript = "";
    let lastCrashInfo = null;
    let liveInsertedAny = false;
    let lastInsertedTargetName = pinnedNoteName;
    let insertQueue = Promise.resolve();

    const enqueueLiveInsert = (chunkText) => {
      const clean = stripFeedTrailingPeriods(chunkText);
      if (!clean) return;
      insertQueue = insertQueue
        .then(async () => {
          const res = await insertIntoPinnedTarget(this.app, target, clean);
          if (res.inserted) {
            liveInsertedAny = true;
            if (res.targetName) lastInsertedTargetName = res.targetName;
          }
        })
        .catch(() => {});
    };

    try {
      finalTranscript = await this.recognition.transcribeFile(file, language, range, {
        onStatus: (status) => {
          if (statusEl && !this.recognition.isFilePaused) statusEl.textContent = status;
        },
        onDownloadProgress: (progress) => {
          if (!progress) return;
          fill.classList.remove("is-indeterminate");
          fill.style.width = `${progress.percent}%`;
          const label = fa ? "دریافت مدل" : "Downloading";
          statusEl.textContent = `${label} (${progress.percent}%)`;
        },
        onFileProgress: (progress) => {
          fill.classList.remove("is-indeterminate");
          fill.style.width = `${progress.percent}%`;
          if (this.recognition.isFilePaused) return;
          const curClock = formatSecondsClock(progress.currentPositionSec ?? progress.processedSeconds);
          const endClock = formatSecondsClock(progress.rangeEndSec ?? progress.totalSeconds);
          const segPrefix = progress.totalSegments > 1
            ? (fa ? `بخش ${progress.segmentIndex}/${progress.totalSegments} · ` : `Part ${progress.segmentIndex}/${progress.totalSegments} · `)
            : "";
          statusEl.textContent = fa
            ? `${segPrefix}${curClock} از ${endClock} (${progress.percent}٪)`
            : `${segPrefix}${curClock} / ${endClock} (${progress.percent}%)`;
        },
        onCommitChunk: (chunkText) => {
          enqueueLiveInsert(chunkText);
        },
        onTranscriptUpdate: () => {},
        onError: (msg, crashInfo) => {
          lastCrashInfo = crashInfo || null;
          if (!crashInfo?.isCancelled) {
            avakNotice(msg, 7000);
          }
        },
        onComplete: (text, savedNotePath) => {
          finalTranscript = text || "";
          completedSavedPath = savedNotePath || null;
        },
      });

      await insertQueue;
      const cleanText = String(finalTranscript || "").trim();
      if (!cleanText && !liveInsertedAny) {
        avakNotice(fa ? "متنی در فایل صوتی تشخیص داده نشد." : "No speech detected in audio file.");
      } else {
        const notes = [];
        if (liveInsertedAny) {
          notes.push(
            lastInsertedTargetName
              ? (fa ? `تبدیل کامل شد و در «${lastInsertedTargetName}» درج گردید` : `Finished & inserted into "${lastInsertedTargetName}"`)
              : (fa ? "تبدیل فایل کامل شد" : "File transcription complete")
          );
        } else {
          const res = await insertIntoPinnedTarget(this.app, target, cleanText);
          if (res.inserted) {
            notes.push(
              res.targetName
                ? (fa ? `متن در «${res.targetName}» درج شد` : `Inserted into "${res.targetName}"`)
                : (fa ? "متن فایل به یادداشت منتقل شد" : "Transcript inserted into note")
            );
          } else {
            try {
              await navigator.clipboard.writeText(cleanText);
              notes.push(fa ? "یادداشتی برای درج انتخاب نبود؛ متن کپی شد" : "No target note; copied to clipboard");
            } catch (_) {
              notes.push(fa ? "یادداشتی برای درج متن پیدا نشد" : "No target note found");
            }
          }
        }
        if (completedSavedPath) {
          notes.push(fa ? `بکاپ: ${completedSavedPath}` : `Backup: ${completedSavedPath}`);
        }
        avakNotice(notes.join(" · "), 6000);
      }
    } catch (error) {
      await insertQueue;
      const partialText = String(lastCrashInfo?.transcript || "").trim();
      const posClock = formatSecondsClock(lastCrashInfo?.lastPositionSec || 0);
      if (liveInsertedAny) {
        const notes = [
          lastInsertedTargetName
            ? (fa ? `تبدیل در ${posClock} متوقف شد (متن تا اینجا در «${lastInsertedTargetName}» درج شده است)` : `Stopped at ${posClock} (transcribed text inserted into "${lastInsertedTargetName}")`)
            : (fa ? `تبدیل در ${posClock} متوقف شد` : `Stopped at ${posClock}`),
        ];
        if (lastCrashInfo?.savedNotePath) {
          notes.push(fa ? `بکاپ: ${lastCrashInfo.savedNotePath}` : `Backup: ${lastCrashInfo.savedNotePath}`);
        }
        avakNotice(notes.join(" · "), 7000);
      } else if (partialText) {
        const res = await insertIntoPinnedTarget(this.app, target, partialText);
        const notes = [];
        if (res.inserted) {
          notes.push(
            res.targetName
              ? (fa ? `متن تا ${posClock} در «${res.targetName}» درج شد` : `Partial up to ${posClock} inserted into "${res.targetName}"`)
              : (fa ? `متن تا ${posClock} به یادداشت منتقل شد` : `Partial transcript up to ${posClock} inserted`)
          );
        }
        if (lastCrashInfo?.savedNotePath) {
          notes.push(fa ? `ذخیره در ${lastCrashInfo.savedNotePath}` : `Saved to ${lastCrashInfo.savedNotePath}`);
        }
        if (notes.length) avakNotice(notes.join(" · "), 7000);
      } else if (lastCrashInfo?.isCancelled) {
        avakNotice(fa ? `تبدیل در ${posClock} متوقف شد.` : `Transcription stopped at ${posClock}.`);
      }
    } finally {
      this.removeFileProgressBar();
    }
  }

  async loadSettings() {
    const saved = (await this.loadData()) || {};
    this.settings = Object.assign({}, DEFAULT_SETTINGS, saved);
    if (typeof saved.directInsertMode !== "boolean" && typeof saved.confirmBeforeInsert === "boolean") {
      this.settings.directInsertMode = !saved.confirmBeforeInsert;
    }
    let needsSave = false;
    if (!saved.migratedAvakFolder) {
      if (!saved.transcriptSaveFolder || saved.transcriptSaveFolder === "Voice Transcripts") {
        this.settings.transcriptSaveFolder = "Avak";
        needsSave = true;
      }
      if (!saved.audioSaveFolder || saved.audioSaveFolder === "Voice Recordings") {
        this.settings.audioSaveFolder = "Avak/Audio";
        needsSave = true;
      }
      this.settings.migratedAvakFolder = true;
      needsSave = true;
    }
    if (needsSave) {
      await this.saveData(this.settings);
    }
  }

  async saveSettings() {
    this.syncRecognitionConfig();
    await this.saveData(this.settings);
  }

  async onunload() {
    this.coordinator?.dispose();
    this.inlineRecorder?.close();
    this.removeFileProgressBar();
    if (this.recognition) {
      this.recognition.cancelFileTranscription();
      if (this.recognition.isRecording) {
        await this.recognition.stop().catch(() => {});
      }
    }
    if (this.engine) await this.engine.dispose();
    if (window.AvakAPI === this.api) delete window.AvakAPI;
    if (window.AvakPlugins) delete window.AvakPlugins["avak"];
    if (window.VoiceTypePlugins) delete window.VoiceTypePlugins["voice-type"];
  }
}

function renderCreatorSupport(container, language) {
  const fa = language === "fa";
  const doc = container.ownerDocument;
  function el(parent, tag, cls, text) {
    const node = doc.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    parent.appendChild(node);
    return node;
  }
  function link(parent, cls, url, label) {
    const node = el(parent, "a", cls);
    node.setAttribute("href", url);
    node.setAttribute("target", "_blank");
    node.setAttribute("rel", "noopener noreferrer");
    node.setAttribute("aria-label", label);
    return node;
  }
  function logo(parent, type) {
    const svg = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", type === "bale" ? "0 0 64 64" : "0 0 24 24");
    svg.setAttribute("width", "28");
    svg.setAttribute("height", "28");
    svg.setAttribute("aria-hidden", "true");
    function shape(tag, attrs) {
      const node = doc.createElementNS("http://www.w3.org/2000/svg", tag);
      for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
      svg.appendChild(node);
    }
    if (type === "bale") {
      shape("circle", { cx: "32", cy: "32", r: "30", fill: "#22A06B" });
      shape("path", { d: "M20 33 L28 41 L46 23", fill: "none", stroke: "#fff", "stroke-width": "6", "stroke-linecap": "round", "stroke-linejoin": "round" });
    } else if (type === "telegram") {
      shape("path", { fill: "#229ED9", d: "M9.78 18.65l.28-4.23 7.68-6.92c.34-.31-.07-.46-.52-.19L7.74 13.3 3.64 12c-.88-.25-.89-.86.2-1.3l15.97-6.16c.73-.33 1.43.18 1.15 1.3l-2.72 12.81c-.19.91-.74 1.13-1.5.71L12.6 16.3l-1.99 1.93c-.23.23-.42.42-.83.42z" });
    } else if (type === "youtube") {
      shape("path", { fill: "#FF0000", d: "M23.5 6.2a3 3 0 0 0-2.1-2.1C19.5 3.5 12 3.5 12 3.5s-7.5 0-9.4.6A3 3 0 0 0 .5 6.2 31 31 0 0 0 0 12a31 31 0 0 0 .5 5.8 3 3 0 0 0 2.1 2.1c1.9.6 9.4.6 9.4.6s7.5 0 9.4-.6a3 3 0 0 0 2.1-2.1A31 31 0 0 0 24 12a31 31 0 0 0-.5-5.8z" });
      shape("path", { fill: "#fff", d: "M9.6 8.4v7.2l6.2-3.6z" });
    } else {
      shape("path", { d: "M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.7l-1.1-1.1a5.5 5.5 0 0 0-7.8 7.8L12 21l8.8-8.6a5.5 5.5 0 0 0 0-7.8Z", fill: "none", stroke: "currentColor", "stroke-width": "1.6", "stroke-linejoin": "round" });
    }
    parent.appendChild(svg);
  }
  const root = el(container, "section", "ot-support");
  root.setAttribute("dir", fa ? "rtl" : "ltr");
  root.setAttribute("aria-label", fa ? "ارتباط با ما و حمایت" : "Connect and support");
  el(root, "h3", "ot-contact-heading", fa ? "همراه ما باشید" : "Stay connected");
  el(root, "p", "ot-contact-intro", fa ? "آموزش‌ها، تازه‌ها و نکته‌های کاربردی ابسیدین را در کانال‌های ما دنبال کنید." : "Follow our channels for Obsidian tutorials, updates and practical tips.");
  const grid = el(root, "div", "ot-channel-grid");
  const channels = [
    ["bale", fa ? "بله" : "Bale", "https://ble.ir/obsidiantut"],
    ["telegram", fa ? "تلگرام" : "Telegram", "https://t.me/obsidiantut"],
    ["youtube", fa ? "یوتیوب" : "YouTube", "https://youtube.com/@obsidiantut"],
  ];
  for (const [type, name, url] of channels) {
    const card = link(grid, "ot-channel", url, (fa ? "عضویت در کانال " : "Join our ") + name);
    logo(el(card, "span", "ot-channel-logo"), type);
    el(card, "span", "ot-channel-name", name);
    const handle = el(card, "span", "ot-channel-handle", "@obsidiantut");
    handle.setAttribute("dir", "ltr");
    el(card, "span", "ot-channel-join", fa ? "عضویت در کانال ↗" : "Join channel ↗");
  }
  const donate = el(root, "div", "ot-donation");
  logo(el(donate, "span", "ot-donation-symbol"), "heart");
  const copy = el(donate, "div", "ot-donation-copy");
  el(copy, "h4", "ot-donation-title", fa ? "با همراهی شما، ادامه می‌دهیم" : "Help this project grow");
  el(copy, "p", "ot-donation-desc", fa ? "اگر این افزونه برایتان مفید بوده، می‌توانید از ادامهٔ توسعهٔ آن حمایت کنید." : "If this plugin helps you, consider supporting its continued development.");
  const button = link(donate, "ot-donation-button", "https://reymit.ir/singhaf9270", fa ? "حمایت مالی از سازنده در ریمیت" : "Support the creator on Reymit");
  button.textContent = fa ? "حمایت مالی ↗" : "Donate ↗";
}

module.exports = AvakPlugin;
/* nosourcemap */
/* nosourcemap */