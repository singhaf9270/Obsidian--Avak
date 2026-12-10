/*
 * Avak for Obsidian (v1.1.0)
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
  Platform,
  Plugin,
  PluginSettingTab,
  Setting,
  editorLivePreviewField,
  normalizePath,
  requestUrl,
  setIcon,
} = require("obsidian");

function isMobilePlatform() {
  try {
    if (Platform && typeof Platform.isMobile === "boolean") return Platform.isMobile;
  } catch (_) {}
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  if (/Android|iPhone|iPad|iPod/i.test(ua)) return true;
  if (navigator.maxTouchPoints > 1 && /Macintosh/.test(ua)) return true;
  return typeof window !== "undefined" && window.innerWidth <= 600 && ("ontouchstart" in window);
}

function getMobileSafeRect() {
  const vv = window.visualViewport;
  const docH = document.documentElement?.clientHeight || window.innerHeight || 640;
  const docW = document.documentElement?.clientWidth || window.innerWidth || 360;
  const visTop = vv ? Math.max(0, Math.round(vv.offsetTop)) : 0;
  const visLeft = vv ? Math.max(0, Math.round(vv.offsetLeft)) : 0;
  const visH = vv ? Math.round(vv.height) : docH;
  const visW = vv ? Math.round(vv.width) : docW;

  // Bottom of actual visible viewport (already above keyboard on iOS & Android adjustResize)
  let safeBottom = visTop + visH;

  // Fallback for Capacitor/Android overlay WebViews that set --keyboard-height without shrinking viewport
  try {
    const bodyKb = parseFloat(window.getComputedStyle(document.body).getPropertyValue("--keyboard-height") || "0") || 0;
    const rootKb = parseFloat(window.getComputedStyle(document.documentElement).getPropertyValue("--keyboard-height") || "0") || 0;
    const kbCss = Math.max(bodyKb, rootKb);
    if (kbCss > 80 && Math.abs(visH - docH) < 40) {
      safeBottom = Math.min(safeBottom, docH - kbCss);
    }
  } catch (_) {}

  // Respect Obsidian Mobile's .mobile-toolbar (above keyboard) and .mobile-navbar (bottom bar)
  try {
    const bars = document.querySelectorAll(".mobile-toolbar, .mobile-navbar");
    for (const el of bars) {
      const st = window.getComputedStyle(el);
      if (st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity) === 0) continue;
      const r = el.getBoundingClientRect();
      if (r.height >= 20 && r.width >= 80 && r.top > visTop + 80 && r.top < safeBottom) {
        safeBottom = Math.round(r.top);
      }
    }
  } catch (_) {}

  const safeTop = visTop + 52;
  safeBottom = Math.max(safeTop + 72, Math.min(visTop + visH, safeBottom));
  return { visTop, visLeft, visH, visW, safeTop, safeBottom };
}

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
    if (isMobilePlatform()) return;
    this.writeLock(kind);
    if (this.heartbeatId !== null) window.clearInterval(this.heartbeatId);
    this.heartbeatId = window.setInterval(() => {
      if (this.activeKind) this.writeLock(this.activeKind);
    }, 6000);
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
    this.port.onmessage = (ev) => {
      const d = ev.data;
      if (!d) return;
      if (d.type === "setDirectPort") {
        this.directPort = d.port || null;
        this.sendToMain = Boolean(d.sendToMain);
      } else if (d.type === "clearDirectPort") {
        if (this.directPort) {
          try { this.directPort.close(); } catch (_) {}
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
      const mobile = isMobilePlatform();
      // echoCancellation: false avoids Android MODE_IN_COMMUNICATION + heavy WebRTC DSP buffer delay
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: false,
          noiseSuppression: !mobile,
          autoGainControl: true,
        },
        video: false,
      });

      // Use native hardware sample rate (never force 16kHz on Android/iOS HAL which adds huge buffer latency)
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      try {
        this.context = new AudioCtx({ latencyHint: "interactive" });
      } catch (_) {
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
      try { this.workletNode.port.postMessage({ type: "clearDirectPort" }); } catch (_) {}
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
let pcmPtr = 0;
let pcmCap = 0;
let sessionClock0 = 0;
let sessionPushedSamples = 0;
let audioPort = null;
let directQueue = [];
let directQueuedSamples = 0;
let directDrainScheduled = false;
let lastDirectPushEnd = 0;
const MAX_DIRECT_QUEUE_SAMPLES = 13600; // 0.85s strict latency ceiling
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

function ensurePcmBuffer(byteLen) {
  if (pcmPtr && pcmCap >= byteLen) return pcmPtr;
  if (pcmPtr) {
    x.tinyasr_dealloc(pcmPtr, pcmCap);
    pcmPtr = 0;
    pcmCap = 0;
  }
  const allocSize = Math.max(byteLen, 32768);
  const p = x.tinyasr_alloc(allocSize);
  if (!p) throw new Error("tinyasr_alloc failed for PCM buffer.");
  pcmPtr = p;
  pcmCap = allocSize;
  return pcmPtr;
}

function withPcm(f32, fn) {
  const byteLen = f32.length * 4;
  const p = ensurePcmBuffer(byteLen);
  new Float32Array(x.memory.buffer, p, f32.length).set(f32);
  return fn(p);
}

function extractWordText(w) {
  if (typeof w === "string") return w;
  if (w && typeof w === "object") {
    for (const k of ["text", "word", "w", "t"]) {
      if (typeof w[k] === "string" && w[k]) return w[k];
    }
  }
  return "";
}

function extractNumField(obj, keys) {
  if (!obj || typeof obj !== "object") return null;
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "number" && Number.isFinite(v)) return v;
  }
  return null;
}

function normalizeWorkerAudioSec(rawTs, clock0, maxAudioSec) {
  if (typeof rawTs !== "number" || !Number.isFinite(rawTs)) return null;
  const maxSec = Math.max(1, maxAudioSec || 0);
  // 1) Relative to sessionClock0 (seconds)
  if (clock0 > 10 && rawTs >= clock0 - 2 && rawTs <= clock0 + maxSec + 6) {
    return Math.max(0, rawTs - clock0);
  }
  // 2) Relative to sessionClock0 (milliseconds)
  const clock0Ms = clock0 * 1000;
  if (clock0 > 10 && rawTs >= clock0Ms - 2000 && rawTs <= clock0Ms + (maxSec + 6) * 1000) {
    return Math.max(0, (rawTs - clock0Ms) / 1000);
  }
  // 3) 0-based seconds
  if (rawTs >= 0 && rawTs <= maxSec + 3) {
    return rawTs;
  }
  // 4) 0-based milliseconds
  if (rawTs > maxSec + 3 && rawTs >= 50 && rawTs <= (maxSec + 3) * 1000) {
    return rawTs / 1000;
  }
  return null;
}

const START_TS_KEYS = ["start", "t0", "start_sec", "startSec", "from", "s", "begin", "start_ms", "ts", "offset"];
const END_TS_KEYS = ["end", "t1", "end_sec", "endSec", "to", "e", "end_ms", "te"];

function extractTimedWords(arr, clock0, maxAudioSec) {
  if (!Array.isArray(arr) || !arr.length) return null;
  const result = [];
  let hasAnyTs = false;
  for (const w of arr) {
    const txt = extractWordText(w).trim();
    if (!txt) continue;
    const rawS = extractNumField(w, START_TS_KEYS);
    const rawE = extractNumField(w, END_TS_KEYS);
    const startSec = normalizeWorkerAudioSec(rawS, clock0, maxAudioSec);
    const endSec = normalizeWorkerAudioSec(rawE, clock0, maxAudioSec);
    if (startSec !== null) hasAnyTs = true;
    result.push({ text: txt, startSec, endSec });
  }
  return hasAnyTs ? result : null;
}

function wordsToText(arr) {
  if (!arr) return "";
  let raw = "";
  if (typeof arr === "string") {
    raw = arr.trim();
  } else if (Array.isArray(arr)) {
    raw = arr
      .map(extractWordText)
      .filter(Boolean)
      .join(" ");
  }
  return raw
    .replace(/\\s+([.,!?;:،؛؟])/g, "$1")
    .replace(/[.]+$/g, "")
    .trim();
}

function parseEvents(rawJson, clock0, maxAudioSec) {
  if (!rawJson) return [];
  let ev = [];
  try { ev = JSON.parse(rawJson); } catch (_) { return []; }
  const out = [];
  for (const e of ev) {
    if (e.type === "commit") {
      const words = extractTimedWords(e.words, clock0, maxAudioSec);
      const firstWordTs = words ? (words.find((w) => w.startSec !== null)?.startSec ?? null) : null;
      const lastWordTs = words ? ([...words].reverse().find((w) => w.endSec !== null || w.startSec !== null) || null) : null;
      const evStart = firstWordTs !== null
        ? firstWordTs
        : normalizeWorkerAudioSec(extractNumField(e, START_TS_KEYS), clock0, maxAudioSec);
      const evEnd = lastWordTs
        ? (lastWordTs.endSec ?? lastWordTs.startSec)
        : normalizeWorkerAudioSec(extractNumField(e, END_TS_KEYS), clock0, maxAudioSec);
      out.push({
        type: "commit",
        text: wordsToText(e.words),
        startSec: evStart,
        endSec: evEnd,
        words,
      });
    } else if (e.type === "replace") {
      const words = extractTimedWords(e.words, clock0, maxAudioSec);
      const firstWordTs = words ? (words.find((w) => w.startSec !== null)?.startSec ?? null) : null;
      out.push({
        type: "replace",
        text: wordsToText(e.words),
        startSec: firstWordTs !== null
          ? firstWordTs
          : normalizeWorkerAudioSec(extractNumField(e, START_TS_KEYS), clock0, maxAudioSec),
        words,
      });
    } else if (e.type === "partial") {
      const openText = wordsToText(e.open);
      const tailText = wordsToText(e.tail);
      const combined = [openText, tailText].filter(Boolean).join(" ").trim();
      const openTimed = extractTimedWords(e.open, clock0, maxAudioSec);
      const tailTimed = !openTimed ? extractTimedWords(e.tail, clock0, maxAudioSec) : null;
      const firstTimed = openTimed || tailTimed;
      const startSec = firstTimed
        ? (firstTimed.find((w) => w.startSec !== null)?.startSec ?? null)
        : normalizeWorkerAudioSec(extractNumField(e, START_TS_KEYS), clock0, maxAudioSec);
      out.push({ type: "partial", text: combined, startSec });
    } else if (e.type === "language") {
      out.push({ type: "language", text: "", language: e.lang });
    }
  }
  return out;
}

function clearDirectQueue() {
  directQueue.length = 0;
  directQueuedSamples = 0;
  directDrainScheduled = false;
}

function flushDirectBatch() {
  if (!S || directQueue.length === 0) {
    clearDirectQueue();
    return;
  }
  let pcm;
  if (directQueue.length === 1) {
    pcm = directQueue.shift();
  } else {
    pcm = new Float32Array(directQueuedSamples);
    let offset = 0;
    for (let i = 0; i < directQueue.length; i++) {
      pcm.set(directQueue[i], offset);
      offset += directQueue[i].length;
    }
    directQueue.length = 0;
  }
  directQueuedSamples = 0;

  sessionPushedSamples += pcm.length;
  const audioSecNow = sessionPushedSamples / 16000;
  const jsonStr = withPcm(pcm, (p) => str(x.tinyasr_session_push(S, p, pcm.length)));
  const events = parseEvents(jsonStr, sessionClock0, audioSecNow);
  if (events.length) {
    postMessage({ type: "push_result", events, ack: false });
  }
  lastDirectPushEnd = performance.now();
}

function detachAudioPort() {
  clearDirectQueue();
  if (audioPort) {
    try {
      audioPort.onmessage = null;
      audioPort.close();
    } catch (_) {}
    audioPort = null;
  }
}

self.onmessage = (msg) => {
  const m = msg.data;
  try {
    if (m.type === "attachAudioPort") {
      detachAudioPort();
      audioPort = m.port || null;
      if (audioPort) {
        audioPort.onmessage = (ev) => {
          try {
            const chunk = ev.data;
            if (!S || !(chunk instanceof Float32Array) || chunk.length === 0) return;
            if (directQueuedSamples + chunk.length > MAX_DIRECT_QUEUE_SAMPLES) {
              while (directQueue.length > 0 && directQueuedSamples + chunk.length > MAX_DIRECT_QUEUE_SAMPLES) {
                const dropped = directQueue.shift();
                directQueuedSamples -= dropped.length;
              }
            }
            directQueue.push(chunk);
            directQueuedSamples += chunk.length;
            if (!directDrainScheduled) {
              if (performance.now() - lastDirectPushEnd > 4) {
                flushDirectBatch();
              } else {
                directDrainScheduled = true;
                setTimeout(() => {
                  directDrainScheduled = false;
                  try { flushDirectBatch(); } catch (e) {
                    postMessage({ type: "error", message: e instanceof Error ? e.message : String(e) });
                  }
                }, 0);
              }
            }
          } catch (e) {
            postMessage({ type: "error", message: e instanceof Error ? e.message : String(e) });
          }
        };
        if (typeof audioPort.start === "function") audioPort.start();
      }
      return;
    } else if (m.type === "detachAudioPort") {
      detachAudioPort();
      return;
    } else if (m.type === "load") {
      detachAudioPort();
      pcmPtr = 0;
      pcmCap = 0;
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
      clearDirectQueue();
      if (S) { x.tinyasr_session_free(S); S = 0; }
      const l = putStr(m.lang);
      sessionPushedSamples = 0;
      sessionClock0 = x.tinyasr_clock();
      S = x.tinyasr_session_new(M, l[0], 0, sessionClock0, BEAM, 0);
      free(l);
      if (!S) throw new Error("tinyasr_session_new failed");
      postMessage({ type: "started" });
    } else if (m.type === "push") {
      if (!S) {
        if (m.ack) postMessage({ type: "push_result", events: [], ack: true });
        return;
      }
      const pcm = m.pcm;
      sessionPushedSamples += pcm.length;
      const audioSecNow = sessionPushedSamples / 16000;
      const jsonStr = withPcm(pcm, (p) => str(x.tinyasr_session_push(S, p, pcm.length)));
      const events = parseEvents(jsonStr, sessionClock0, audioSecNow);
      if (events.length || m.ack) {
        postMessage({ type: "push_result", events, ack: Boolean(m.ack) });
      }
    } else if (m.type === "stop") {
      let events = [];
      if (S) {
        if (directQueue.length > 0) flushDirectBatch();
        const audioSecNow = sessionPushedSamples / 16000;
        const jsonStr = str(x.tinyasr_session_finish(S));
        events = parseEvents(jsonStr, sessionClock0, audioSecNow);
        x.tinyasr_session_free(S);
        S = 0;
      }
      postMessage({ type: "stopped", events });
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

  async startStream(language) {
    if (this._state !== "ready") throw new Error("TinyASR engine is not loaded.");
    this.clearLiveQueue();
    const langParam = language === "en-fa" ? "fa,en" : language;
    await this.sendAndWait({ type: "start", lang: langParam });
  }

  attachDirectAudioPort(port) {
    if (!this.worker || !port) return false;
    try {
      this.worker.postMessage({ type: "attachAudioPort", port }, [port]);
      return true;
    } catch (_) {
      return false;
    }
  }

  detachDirectAudioPort() {
    if (!this.worker) return;
    try {
      this.worker.postMessage({ type: "detachAudioPort" });
    } catch (_) {}
  }

  pushAudioChunk(pcm16kMono) {
    if (this._state !== "listening" || !this.worker) return;
    // Keep fallback queue capped at 0.85s so live dictation never enters a multi-second lag spiral
    const MAX_QUEUED_SAMPLES = Math.floor(TARGET_SAMPLE_RATE * 0.85);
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
// 3.5. Voice Commands, Revision Window, Timestamps, API Provider & Mini Player
// ============================================================================

const DELETE_WORD_TOKEN = "\uE001";

const DEFAULT_VOICE_COMMANDS_TEXT = [
  "نقطه => .",
  "ویرگول => ،",
  "کاما => ،",
  "علامت سوال => ؟",
  "علامت سؤال => ؟",
  "علامت تعجب => !",
  "دو نقطه => :",
  "نقطه ویرگول => ؛",
  "خط جدید => {{NEWLINE}}",
  "برو خط بعد => {{NEWLINE}}",
  "پاراگراف جدید => {{PARAGRAPH}}",
  "تورفتگی => {{TAB}}",
  "ایندنت => {{TAB}}",
  "حذف کلمه قبلی => {{DELETE_WORD}}",
  "پاک کن کلمه قبلی => {{DELETE_WORD}}",
  "period => .",
  "full stop => .",
  "comma => ,",
  "question mark => ?",
  "exclamation mark => !",
  "colon => :",
  "semicolon => ;",
  "new line => {{NEWLINE}}",
  "new paragraph => {{PARAGRAPH}}",
  "indent => {{TAB}}",
  "delete last word => {{DELETE_WORD}}",
].join("\n");

const DEFAULT_API_PROFILES = [
  {
    id: "groq-whisper",
    name: "Groq — Whisper Large v3 Turbo",
    endpoint: "https://api.groq.com/openai/v1/audio/transcriptions",
    apiKey: "",
    model: "whisper-large-v3-turbo",
    responseFormat: "verbose_json",
    prompt: "",
    extraHeaders: "",
    liveChunkSeconds: 5,
  },
  {
    id: "openai-whisper",
    name: "OpenAI — GPT-4o / Whisper",
    endpoint: "https://api.openai.com/openai/v1/audio/transcriptions",
    apiKey: "",
    model: "gpt-4o-mini-transcribe",
    responseFormat: "json",
    prompt: "",
    extraHeaders: "",
    liveChunkSeconds: 5,
  },
  {
    id: "local-whisper",
    name: "Local Whisper Server (مدل سنگین آفلاین)",
    endpoint: "http://127.0.0.1:8080/v1/audio/transcriptions",
    apiKey: "",
    model: "whisper-large-v3",
    responseFormat: "verbose_json",
    prompt: "",
    extraHeaders: "",
    liveChunkSeconds: 6,
  },
];

function normalizePersianMatch(str) {
  return String(str || "")
    .replace(/ي/g, "ی")
    .replace(/ك/g, "ک")
    .replace(/\u200c/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

let _cachedVoiceCommandsKey = null;
let _cachedVoiceCommandsRules = [];

function parseVoiceCommands(rawText) {
  const key = String(rawText ?? DEFAULT_VOICE_COMMANDS_TEXT);
  if (key === _cachedVoiceCommandsKey) return _cachedVoiceCommandsRules;
  const lines = key.split(/\r?\n/);
  const rules = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const sepIdx = trimmed.indexOf("=>");
    if (sepIdx <= 0) continue;
    const rawPhrase = trimmed.slice(0, sepIdx).trim();
    const rawAction = trimmed.slice(sepIdx + 2).trim();
    const normPhrase = normalizePersianMatch(rawPhrase);
    if (!normPhrase || !rawAction) continue;
    let output = rawAction;
    if (rawAction === "{{NEWLINE}}") output = "\n";
    else if (rawAction === "{{PARAGRAPH}}") output = "\n\n";
    else if (rawAction === "{{TAB}}") output = "\t";
    else if (rawAction === "{{DELETE_WORD}}") output = DELETE_WORD_TOKEN;
    rules.push({
      phrase: normPhrase,
      words: normPhrase.split(" ").filter(Boolean),
      output,
      isMultiWord: normPhrase.includes(" "),
    });
  }
  rules.sort((a, b) => b.words.length - a.words.length || b.phrase.length - a.phrase.length);
  _cachedVoiceCommandsKey = key;
  _cachedVoiceCommandsRules = rules;
  return rules;
}

function processVoiceCommandsOnChunk(rawText, settings) {
  const clean = String(rawText || "").trim();
  if (!clean) return [];
  if (!settings?.enableVoiceCommands) {
    return [{ type: "text", value: clean }];
  }

  const rules = parseVoiceCommands(settings.voiceCommandsCustom);
  if (!rules.length) return [{ type: "text", value: clean }];

  const mode = settings.voiceCommandMode || "smart";
  const rawTokens = clean.split(/\s+/).filter(Boolean);
  const normTokens = rawTokens.map((tok) =>
    normalizePersianMatch(tok.replace(/^[.,!?;:،؛؟]+|[.,!?;:،؛؟]+$/g, ""))
  );

  const ops = [];
  const pushText = (val) => {
    if (!val) return;
    if (ops.length && ops[ops.length - 1].type === "text") {
      const prev = ops[ops.length - 1].value;
      const isAttachPunct = /^[.,!?;:،؛؟]+$/.test(val);
      const isControl = val === "\n" || val === "\n\n" || val === "\t";
      const prevEndsSpace = /\s$/.test(prev);
      if (isAttachPunct || isControl || prevEndsSpace) {
        ops[ops.length - 1].value = prev.replace(/[ ]+$/, "") + val;
      } else {
        ops[ops.length - 1].value = prev + " " + val;
      }
    } else {
      ops.push({ type: "text", value: val });
    }
  };

  let i = 0;
  while (i < rawTokens.length) {
    let matchedRule = null;
    for (const rule of rules) {
      const len = rule.words.length;
      if (i + len > normTokens.length) continue;

      let ok = true;
      for (let k = 0; k < len; k++) {
        if (normTokens[i + k] !== rule.words[k]) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;

      // Smart mode: multi-word commands match anywhere; single-word commands match
      // when spoken standalone or at the end of the utterance (to avoid false triggers).
      if (mode === "smart" && !rule.isMultiWord) {
        const atEnd = i + len === normTokens.length;
        const isStandalone = normTokens.length === 1;
        if (!atEnd && !isStandalone) continue;
      }

      matchedRule = rule;
      break;
    }

    if (matchedRule) {
      if (matchedRule.output === DELETE_WORD_TOKEN) {
        ops.push({ type: "delete_word" });
      } else {
        pushText(matchedRule.output);
      }
      i += matchedRule.words.length;
    } else {
      pushText(rawTokens[i]);
      i += 1;
    }
  }

  return ops;
}

function removeLastWordFromString(str) {
  const s = String(str || "");
  if (!s.trim()) return "";
  return s.replace(/\s*\S+\s*$/, "").trimEnd();
}

function applyRevisionWindow(previousText, nextText, maxWords) {
  const limit = Number(maxWords) || 0;
  const prev = String(previousText || "").trim();
  const next = String(nextText || "").trim();
  if (!prev || limit === 0) return next;

  const prevWords = prev.split(/\s+/).filter(Boolean);
  const nextWords = next ? next.split(/\s+/).filter(Boolean) : [];

  if (limit < 0) {
    // Commit-only / never rewrite earlier committed words
    if (nextWords.length <= prevWords.length) return prev;
    return [...prevWords, ...nextWords.slice(prevWords.length)].join(" ");
  }

  if (prevWords.length <= limit) return next;

  const lockCount = prevWords.length - limit;
  const locked = prevWords.slice(0, lockCount);
  const revisedTail = nextWords.length > lockCount
    ? nextWords.slice(lockCount)
    : prevWords.slice(lockCount);
  return [...locked, ...revisedTail].join(" ");
}

const AVAK_LRI = "\u2066";
const AVAK_PDI = "\u2069";
const AVAK_RLM = "\u200F";

// Clean, zero-clutter timestamp format: [01:20] with NO invisible Unicode control characters.
// Rendered as a single unified, LTR-isolated pill widget in both Live Preview and Reading View.
function buildTimestampMarkdown(seconds) {
  const sec = Math.max(0, Math.floor(Number(seconds) || 0));
  return `[${formatSecondsClock(sec)}]`;
}

function hasAvakTimestamps(text) {
  const s = String(text || "");
  if (!s) return false;
  if (/\u200F?\u2066?\[\u2066?(?:▶\s*)?\d{1,2}:\d{2}(?::\d{2})?\u2069?\]\(obsidian:\/\/avak-play\?[^)]+\)\u2069?/.test(s)) {
    return true;
  }
  return /(?:^|[^\[])\u200F?\u2066?\[\u2066?(?:▶\s*)?\d{1,2}:\d{2}(?::\d{2})?\u2069?\]\u2069?(?!\]|\()/.test(s);
}

function shiftAvakTimestamps(text, deltaSec) {
  const input = String(text || "");
  const delta = Math.round(Number(deltaSec) || 0);
  if (!input || delta === 0) return { text: input, updated: 0 };

  let updated = 0;

  // 1) Legacy clickable link timestamps: [▶ 01:20](obsidian://avak-play?t=80&...)
  const linkRe = /(\u200F?\u2066?\[\u2066?(?:▶\s*)?)(\d{1,2}:\d{2}(?::\d{2})?)(\u2069?\]\(obsidian:\/\/avak-play\?)([^)]+)(\)\u2069?)/g;
  let out = input.replace(linkRe, (full, pre, clockStr, mid, query, post) => {
    const tMatch = query.match(/(?:^|&)t=(\d+(?:\.\d+)?)/);
    const baseSec = tMatch ? Math.floor(parseFloat(tMatch[1])) : parseTimeTokenToSeconds(clockStr);
    if (!Number.isFinite(baseSec)) return full;
    const nextSec = Math.max(0, baseSec + delta);
    const nextClock = formatSecondsClock(nextSec);
    const nextQuery = tMatch
      ? query.replace(/(^|&)t=\d+(?:\.\d+)?/, `$1t=${nextSec}`)
      : `t=${nextSec}&${query}`;
    updated++;
    return `${pre}${nextClock}${mid}${nextQuery}${post}`;
  });

  // 2) Clean timestamps: [01:20] or [1:02:15] (never touches [[wikilinks]] or [md](links))
  // Also strips any legacy invisible LRI/PDI/RLM characters around plain timestamps.
  const plainRe = /(^|[^\[])(\u200F?\u2066?\[\u2066?(?:▶\s*)?)(\d{1,2}:\d{2}(?::\d{2})?)(\u2069?\]\u2069?)(?!\]|\()/g;
  out = out.replace(plainRe, (full, lead, pre, clockStr, post) => {
    const baseSec = parseTimeTokenToSeconds(clockStr);
    if (!Number.isFinite(baseSec)) return full;
    const nextSec = Math.max(0, baseSec + delta);
    updated++;
    return `${lead}[${formatSecondsClock(nextSec)}]`;
  });

  return { text: out, updated };
}

function stripAvakTimestamps(text) {
  const input = String(text || "");
  if (!input) return { text: "", removed: 0 };
  let removed = 0;
  const linkRe = /\u200F?\u2066?\[\u2066?(?:▶\s*)?\d{1,2}:\d{2}(?::\d{2})?\u2069?\]\(obsidian:\/\/avak-play\?[^)]+\)\u2069?[ \t]*/g;
  const plainRe = /(^|[^\[])\u200F?\u2066?\[\u2066?(?:▶\s*)?\d{1,2}:\d{2}(?::\d{2})?\u2069?\]\u2069?(?!\]|\()[ \t]*/g;
  const eol = input.includes("\r\n") ? "\r\n" : "\n";
  const cleanedLines = input.split(/\r?\n/).map((line) => {
    let lineRemoved = 0;
    let next = line.replace(linkRe, () => {
      lineRemoved++;
      return "";
    });
    next = next.replace(plainRe, (_, lead) => {
      lineRemoved++;
      return lead;
    });
    if (lineRemoved > 0) {
      removed += lineRemoved;
      next = next.replace(/[ \t]{2,}/g, " ").replace(/^[ \t]+|[ \t]+$/g, "");
    }
    return next;
  });
  return { text: cleanedLines.join(eol), removed };
}

function getActiveApiProfile(settings) {
  const profiles = Array.isArray(settings?.apiProfiles) && settings.apiProfiles.length
    ? settings.apiProfiles
    : DEFAULT_API_PROFILES;
  const activeId = settings?.activeApiProfileId || profiles[0]?.id;
  return profiles.find((p) => p.id === activeId) || profiles[0];
}

function mapLanguageForWhisperApi(langCode) {
  if (!langCode || langCode === "en-fa") return "";
  return String(langCode).split("-")[0].trim();
}

function buildMultipartFormData(fields, filePart) {
  const boundary = `----AvakBoundary${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const enc = new TextEncoder();
  const chunks = [];

  for (const [name, value] of Object.entries(fields || {})) {
    if (value === undefined || value === null || value === "") continue;
    chunks.push(
      enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${String(value)}\r\n`)
    );
  }

  if (filePart && filePart.data) {
    const fileName = String(filePart.fileName || "audio.wav").replace(/"/g, "");
    const mime = filePart.mimeType || "audio/wav";
    chunks.push(
      enc.encode(
        `--${boundary}\r\nContent-Disposition: form-data; name="${filePart.name || "file"}"; filename="${fileName}"\r\nContent-Type: ${mime}\r\n\r\n`
      )
    );
    chunks.push(new Uint8Array(filePart.data));
    chunks.push(enc.encode("\r\n"));
  }

  chunks.push(enc.encode(`--${boundary}--\r\n`));

  let totalLen = 0;
  for (const c of chunks) totalLen += c.byteLength;
  const out = new Uint8Array(totalLen);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return {
    boundary,
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: out.buffer,
  };
}

class ApiTranscriptionClient {
  static parseExtraHeaders(raw) {
    const text = String(raw || "").trim();
    if (!text) return {};
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const clean = {};
        for (const [k, v] of Object.entries(parsed)) {
          if (k && v !== undefined && v !== null) clean[String(k)] = String(v);
        }
        return clean;
      }
    } catch (_) {}
    return {};
  }

  static async transcribeWav(wavBuffer, profile, options = {}) {
    if (!profile || !profile.endpoint) {
      throw new Error("API endpoint URL is not configured.");
    }

    const doRequest = async (respFormat) => {
      const fields = {
        model: profile.model || "whisper-1",
        response_format: respFormat || "json",
      };
      const apiLang = mapLanguageForWhisperApi(options.language);
      if (apiLang) fields.language = apiLang;
      if (profile.prompt && profile.prompt.trim()) {
        fields.prompt = profile.prompt.trim();
      }

      const form = buildMultipartFormData(fields, {
        name: "file",
        fileName: options.fileName || "audio.wav",
        mimeType: "audio/wav",
        data: wavBuffer,
      });

      const headers = {
        ...ApiTranscriptionClient.parseExtraHeaders(profile.extraHeaders),
      };
      if (profile.apiKey && profile.apiKey.trim()) {
        headers["Authorization"] = `Bearer ${profile.apiKey.trim()}`;
      }

      if (typeof requestUrl === "function") {
        const res = await requestUrl({
          url: profile.endpoint.trim(),
          method: "POST",
          contentType: form.contentType,
          headers,
          body: form.body,
          throw: false,
        });
        return { status: res.status, text: res.text || "", json: res.json };
      }

      const fetchHeaders = { ...headers, "Content-Type": form.contentType };
      const res = await fetch(profile.endpoint.trim(), {
        method: "POST",
        headers: fetchHeaders,
        body: form.body,
      });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch (_) {}
      return { status: res.status, text, json };
    };

    let fmt = profile.responseFormat || "verbose_json";
    let res = await doRequest(fmt);

    // Fallback: some endpoints (e.g., gpt-4o-mini-transcribe) reject verbose_json with 400
    if (res.status === 400 && fmt === "verbose_json") {
      fmt = "json";
      res = await doRequest(fmt);
    }

    if (res.status < 200 || res.status >= 300) {
      let errDetail = res.text || `HTTP ${res.status}`;
      if (res.json?.error?.message) errDetail = res.json.error.message;
      throw new Error(`API Error (${res.status}): ${String(errDetail).slice(0, 240)}`);
    }

    if (fmt === "text") {
      return { text: String(res.text || "").trim(), segments: [] };
    }

    let data = res.json;
    if (!data && res.text) {
      try { data = JSON.parse(res.text); } catch (_) {
        return { text: String(res.text).trim(), segments: [] };
      }
    }

    const segments = Array.isArray(data?.segments)
      ? data.segments
          .map((s) => ({
            start: Number(s.start) || 0,
            end: Number(s.end) || 0,
            text: String(s.text || "").trim(),
          }))
          .filter((s) => s.text)
      : [];

    const text = String(data?.text || segments.map((s) => s.text).join(" ") || "").trim();
    return { text, segments };
  }

  static async testProfile(profile, language = "fa") {
    // Generate 0.6s of low-level silent WAV to test endpoint connectivity & authentication
    const silence = new Float32Array(Math.floor(TARGET_SAMPLE_RATE * 0.6));
    const wav = encodeWavFromChunks([silence], TARGET_SAMPLE_RATE);
    return await ApiTranscriptionClient.transcribeWav(wav, profile, {
      language,
      fileName: "avak-test.wav",
    });
  }
}

class AvakMiniPlayer {
  constructor(app, plugin) {
    this.app = app;
    this.plugin = plugin;
    this.barEl = null;
    this.mediaEl = null;
    this.objectUrl = null;
    this.currentKey = "";
    this.playbackRates = [1, 1.25, 1.5, 2];
    this.rateIndex = 0;
    this.pendingSeekSec = 0;
  }

  get fa() {
    return (this.plugin?.settings?.uiLanguage || "fa") === "fa";
  }

  async openAndPlay({ file = "", sid = "", time = 0, title = "" } = {}) {
    const fa = this.fa;
    const targetSec = Math.max(0, Number(time) || 0);
    let srcUrl = "";
    let displayTitle = title || "";
    let isVideo = false;
    let resolvedKey = "";

    if (file) {
      const normalized = normalizePath(file);
      const tfile = this.app?.vault?.getAbstractFileByPath?.(normalized);
      if (tfile && typeof this.app.vault.getResourcePath === "function") {
        srcUrl = this.app.vault.getResourcePath(tfile);
        displayTitle = displayTitle || tfile.name || normalized;
        isVideo = /\.(mp4|mov|m4v|webm|mkv)$/i.test(tfile.name || normalized);
        resolvedKey = `vault:${normalized}`;
      }
    }

    if (!srcUrl && sid && this.plugin?.sessionMediaMap?.has(sid)) {
      const entry = this.plugin.sessionMediaMap.get(sid);
      srcUrl = entry.url;
      displayTitle = displayTitle || entry.name || "Media";
      isVideo = Boolean(entry.isVideo);
      resolvedKey = `sid:${sid}`;
    }

    this.ensureBarUI();

    if (!srcUrl) {
      this.showMissingSourceState(displayTitle || file || (fa ? "فایل صوتی" : "Audio file"), targetSec, sid);
      return;
    }

    this.mountMediaAndSeek(srcUrl, displayTitle, isVideo, targetSec, resolvedKey);
  }

  ensureBarUI() {
    if (this.barEl) return;
    const fa = this.fa;

    const bar = document.createElement("div");
    bar.className = "vt-mini-player";
    bar.setAttribute("dir", fa ? "rtl" : "ltr");

    const topRow = document.createElement("div");
    topRow.className = "vt-mini-player-top";

    const titleWrap = document.createElement("div");
    titleWrap.className = "vt-mini-player-title";

    const timeEl = document.createElement("span");
    timeEl.className = "vt-mini-player-time";
    timeEl.setAttribute("dir", "ltr");
    timeEl.textContent = "00:00 / 00:00";

    const stripBtn = document.createElement("button");
    stripBtn.type = "button";
    stripBtn.className = "vt-mini-player-icon-btn";
    stripBtn.title = fa ? "حذف همه برچسب‌های زمانی از یادداشت فعال" : "Remove all timestamps from active note";
    stripBtn.setAttribute("aria-label", stripBtn.title);
    setIcon(stripBtn, "eraser");
    stripBtn.addEventListener("click", () => this.plugin?.stripTimestampsInActiveNote?.());

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "vt-mini-player-icon-btn";
    closeBtn.title = fa ? "بستن پخش‌کننده" : "Close player";
    setIcon(closeBtn, "x");
    closeBtn.addEventListener("click", () => this.close());

    topRow.append(titleWrap, timeEl, stripBtn, closeBtn);

    const controlsRow = document.createElement("div");
    controlsRow.className = "vt-mini-player-controls";
    controlsRow.setAttribute("dir", "ltr");

    const playBtn = document.createElement("button");
    playBtn.type = "button";
    playBtn.className = "vt-mini-player-play";
    setIcon(playBtn, "play");
    playBtn.addEventListener("click", () => this.togglePlay());

    const backBtn = document.createElement("button");
    backBtn.type = "button";
    backBtn.className = "vt-mini-player-step";
    backBtn.textContent = "-5s";
    backBtn.addEventListener("click", () => this.seekRelative(-5));

    const fwdBtn = document.createElement("button");
    fwdBtn.type = "button";
    fwdBtn.className = "vt-mini-player-step";
    fwdBtn.textContent = "+5s";
    fwdBtn.addEventListener("click", () => this.seekRelative(5));

    const seekInput = document.createElement("input");
    seekInput.type = "range";
    seekInput.className = "vt-mini-player-seek";
    seekInput.min = "0";
    seekInput.max = "100";
    seekInput.step = "0.5";
    seekInput.value = "0";
    seekInput.addEventListener("input", () => {
      if (this.mediaEl && Number.isFinite(this.mediaEl.duration)) {
        try { this.mediaEl.currentTime = parseFloat(seekInput.value) || 0; } catch (_) {}
      }
    });

    const speedBtn = document.createElement("button");
    speedBtn.type = "button";
    speedBtn.className = "vt-mini-player-step";
    speedBtn.textContent = "1×";
    speedBtn.title = fa ? "سرعت پخش" : "Playback speed";
    speedBtn.addEventListener("click", () => {
      this.rateIndex = (this.rateIndex + 1) % this.playbackRates.length;
      const rate = this.playbackRates[this.rateIndex];
      speedBtn.textContent = `${rate}×`;
      if (this.mediaEl) this.mediaEl.playbackRate = rate;
    });

    controlsRow.append(playBtn, backBtn, seekInput, fwdBtn, speedBtn);

    const syncRow = document.createElement("div");
    syncRow.className = "vt-mini-player-sync";

    const syncLabel = document.createElement("span");
    syncLabel.className = "vt-mini-player-sync-label";
    syncLabel.textContent = fa ? "تنظیم زمان‌ها:" : "Sync times:";

    const shiftGroup = document.createElement("div");
    shiftGroup.className = "vt-mini-player-shift-group";
    shiftGroup.setAttribute("dir", "ltr");

    const makeShiftBtn = (label, delta) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "vt-mini-player-step";
      b.textContent = label;
      b.title = fa
        ? `جابجایی همه زمان‌های یادداشت به اندازه ${delta > 0 ? `+${delta}` : delta} ثانیه`
        : `Shift all timestamps in note by ${delta > 0 ? `+${delta}` : delta}s`;
      b.addEventListener("click", () => this.plugin?.shiftTimestampsInActiveNote?.(delta));
      return b;
    };

    shiftGroup.append(
      makeShiftBtn("-5s", -5),
      makeShiftBtn("-1s", -1),
      makeShiftBtn("+1s", 1),
      makeShiftBtn("+5s", 5)
    );

    const clearAllBtn = document.createElement("button");
    clearAllBtn.type = "button";
    clearAllBtn.className = "vt-mini-player-step vt-mini-player-clear";
    clearAllBtn.textContent = fa ? "حذف همه زمان‌ها" : "Remove all";
    clearAllBtn.title = fa ? "حذف همه برچسب‌های زمانی پس از بازبینی" : "Remove all timestamps after review";
    clearAllBtn.addEventListener("click", () => this.plugin?.stripTimestampsInActiveNote?.());

    syncRow.append(syncLabel, shiftGroup, clearAllBtn);

    const missingRow = document.createElement("div");
    missingRow.className = "vt-mini-player-missing";
    missingRow.style.display = "none";

    bar.append(topRow, controlsRow, syncRow, missingRow);
    document.body.appendChild(bar);

    this.barEl = bar;
    this.titleEl = titleWrap;
    this.timeEl = timeEl;
    this.playBtn = playBtn;
    this.seekInput = seekInput;
    this.speedBtn = speedBtn;
    this.controlsRow = controlsRow;
    this.missingRow = missingRow;
  }

  showMissingSourceState(label, targetSec, sid) {
    const fa = this.fa;
    this.titleEl.textContent = label;
    this.timeEl.textContent = formatSecondsClock(targetSec);
    this.controlsRow.style.display = "none";
    this.missingRow.style.display = "flex";
    this.missingRow.empty();

    const msg = document.createElement("span");
    msg.className = "vt-mini-player-missing-text";
    msg.textContent = fa
      ? `فایل اصلی در دسترس نیست. برای پخش از ${formatSecondsClock(targetSec)} فایل را دوباره انتخاب کنید:`
      : `Source file not cached. Re-select it to play from ${formatSecondsClock(targetSec)}:`;

    const fileInput = document.createElement("input");
    fileInput.type = "file";
    fileInput.accept = "audio/*,video/*";
    fileInput.style.display = "none";

    const pickBtn = document.createElement("button");
    pickBtn.type = "button";
    pickBtn.className = "mod-cta vt-mini-btn";
    pickBtn.textContent = fa ? "انتخاب فایل" : "Locate file";
    pickBtn.addEventListener("click", () => fileInput.click());

    fileInput.addEventListener("change", () => {
      const f = fileInput.files?.[0];
      if (!f) return;
      if (this.objectUrl) {
        try { URL.revokeObjectURL(this.objectUrl); } catch (_) {}
        this.objectUrl = null;
      }
      const isVideo = f.type.startsWith("video/") || /\.(mp4|mov|m4v|webm|mkv)$/i.test(f.name);
      const regSid = this.plugin?.rememberAudioSession?.(f)?.sessionId || sid || "";
      const entry = regSid ? this.plugin?.sessionMediaMap?.get(regSid) : null;
      const url = entry?.url || URL.createObjectURL(f);
      if (!entry) this.objectUrl = url;
      const activeFilePath = this.app?.workspace?.getActiveFile?.()?.path || "";
      if (activeFilePath && regSid) {
        this.plugin?.bindAudioToNote?.(activeFilePath, { sessionId: regSid, title: f.name });
      }
      this.mountMediaAndSeek(url, f.name, isVideo, targetSec, regSid ? `sid:${regSid}` : `manual:${f.name}`);
    });

    this.missingRow.append(msg, pickBtn, fileInput);
  }

  mountMediaAndSeek(srcUrl, displayTitle, isVideo, targetSec, resolvedKey) {
    this.controlsRow.style.display = "flex";
    this.missingRow.style.display = "none";
    this.titleEl.textContent = displayTitle;

    if (this.mediaEl && this.currentKey === resolvedKey) {
      try {
        this.mediaEl.currentTime = targetSec;
        this.mediaEl.play().catch(() => {});
      } catch (_) {}
      return;
    }

    this.disposeMedia();
    this.currentKey = resolvedKey;
    const media = document.createElement(isVideo ? "video" : "audio");
    media.preload = "metadata";
    media.src = srcUrl;
    media.playbackRate = this.playbackRates[this.rateIndex] || 1;
    this.mediaEl = media;
    this.pendingSeekSec = targetSec;

    const syncUi = () => {
      if (this.mediaEl !== media) return;
      const cur = media.currentTime || 0;
      const dur = Number.isFinite(media.duration) ? media.duration : 0;
      if (this.seekInput) {
        if (dur > 0) this.seekInput.max = String(dur);
        this.seekInput.value = String(cur);
      }
      if (this.timeEl) {
        this.timeEl.textContent = `${formatSecondsClock(cur)} / ${formatSecondsClock(dur)}`;
      }
    };

    const syncPlayIcon = () => {
      if (!this.playBtn || this.mediaEl !== media) return;
      this.playBtn.empty();
      setIcon(this.playBtn, media.paused ? "play" : "pause");
    };

    media.addEventListener("loadedmetadata", () => {
      if (this.mediaEl !== media) return;
      const dur = Number.isFinite(media.duration) ? media.duration : 0;
      const clamped = dur > 0 ? Math.min(dur, Math.max(0, this.pendingSeekSec)) : this.pendingSeekSec;
      try { media.currentTime = clamped; } catch (_) {}
      syncUi();
      media.play().catch(() => {});
    });
    media.addEventListener("timeupdate", syncUi);
    media.addEventListener("play", syncPlayIcon);
    media.addEventListener("pause", syncPlayIcon);
    media.addEventListener("ended", syncPlayIcon);
    media.addEventListener("error", () => {
      if (this.mediaEl === media) {
        avakNotice(this.fa ? "پخش فایل صوتی با خطا مواجه شد." : "Could not play audio file.", { type: "error" });
      }
    });
  }

  togglePlay() {
    if (!this.mediaEl) return;
    if (this.mediaEl.paused) this.mediaEl.play().catch(() => {});
    else this.mediaEl.pause();
  }

  seekRelative(deltaSec) {
    if (!this.mediaEl) return;
    const dur = Number.isFinite(this.mediaEl.duration) ? this.mediaEl.duration : Infinity;
    const next = Math.max(0, Math.min(dur, (this.mediaEl.currentTime || 0) + deltaSec));
    try { this.mediaEl.currentTime = next; } catch (_) {}
  }

  disposeMedia() {
    if (this.mediaEl) {
      try {
        this.mediaEl.pause();
        this.mediaEl.removeAttribute("src");
        this.mediaEl.load();
      } catch (_) {}
      this.mediaEl = null;
    }
    this.currentKey = "";
  }

  close() {
    this.disposeMedia();
    if (this.objectUrl) {
      try { URL.revokeObjectURL(this.objectUrl); } catch (_) {}
      this.objectUrl = null;
    }
    if (this.barEl) {
      this.barEl.remove();
      this.barEl = null;
    }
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

// Zero-reflow CM6 Live Partial Widget: displays live interim dictation right at the cursor
// via in-place DOM textContent updates (0ms doc mutations, 0 Markdown re-parses, 0 plugin triggers!).
let _avakLivePartialExt = null;
function getAvakLivePartialExtension() {
  if (_avakLivePartialExt !== null) return _avakLivePartialExt;
  try {
    const cmView = require("@codemirror/view");
    const cmState = require("@codemirror/state");
    if (!cmView?.EditorView || !cmView?.Decoration || !cmView?.WidgetType || !cmState?.StateEffect || !cmState?.StateField) {
      _avakLivePartialExt = false;
      return false;
    }
    const { EditorView, Decoration, WidgetType } = cmView;
    const { StateEffect, StateField } = cmState;

    const setEffect = StateEffect.define();

    class LiveInterimWidget extends WidgetType {
      constructor(controller) {
        super();
        this.controller = controller;
      }
      eq(other) {
        return other instanceof LiveInterimWidget && other.controller === this.controller;
      }
      toDOM() {
        const span = document.createElement("span");
        span.className = "vt-live-interim";
        span.setAttribute("dir", "auto");
        span.textContent = this.controller.text || "";
        this.controller.domEl = span;
        return span;
      }
      destroy() {
        if (this.controller) this.controller.domEl = null;
      }
      ignoreEvent() {
        return false;
      }
    }

    const field = StateField.define({
      create() {
        return Decoration.none;
      },
      update(decos, tr) {
        let sawEffect = false;
        for (const e of tr.effects) {
          if (e.is(setEffect)) {
            sawEffect = true;
            const payload = e.value;
            if (!payload || !payload.controller) {
              decos = Decoration.none;
            } else {
              const safePos = Math.max(0, Math.min(tr.state.doc.length, payload.pos));
              decos = Decoration.set([
                Decoration.widget({
                  widget: new LiveInterimWidget(payload.controller),
                  side: 1,
                }).range(safePos),
              ]);
            }
          }
        }
        if (!sawEffect) {
          if (tr.docChanged) {
            decos = Decoration.none;
          } else {
            decos = decos.map(tr.changes);
          }
        }
        return decos;
      },
      provide: (f) => EditorView.decorations.from(f),
    });

    _avakLivePartialExt = { setEffect, field };
    return _avakLivePartialExt;
  } catch (_) {
    _avakLivePartialExt = false;
    return false;
  }
}

function editorPosToOffset(cm, pos) {
  const doc = cm.state.doc;
  const line = doc.line(Math.min(Math.max(1, (pos?.line || 0) + 1), doc.lines));
  return Math.min(line.from + Math.max(0, pos?.ch || 0), line.to);
}

// Single atomic CodeMirror 6 transaction: replaces text, clears live widget, & advances selection
// without extra reflows or forcing soft-keyboard focus on mobile.
function safeAtomicReplaceAndCursor(editor, text, fromPos, toPos, scrollIntoView = false, clearLiveWidget = false) {
  if (!editor) return null;
  const { from, to } = normalizeEditorRange(editor, fromPos, toPos);
  const cm = editor.cm;
  if (cm && cm.state && cm.state.doc && typeof cm.dispatch === "function") {
    try {
      const doc = cm.state.doc;
      const fromLine = doc.line(Math.min(from.line + 1, doc.lines));
      const toLine = doc.line(Math.min(to.line + 1, doc.lines));
      const fromOff = Math.min(fromLine.from + from.ch, fromLine.to);
      const toOff = Math.min(toLine.from + to.ch, toLine.to);
      const insertStr = String(text ?? "");
      const anchor = fromOff + insertStr.length;
      const spec = {
        changes: { from: fromOff, to: toOff, insert: insertStr },
        selection: { anchor },
        scrollIntoView: Boolean(scrollIntoView),
      };
      if (clearLiveWidget) {
        const ext = getAvakLivePartialExtension();
        if (ext && cm.state.field(ext.field, false) !== undefined) {
          spec.effects = [ext.setEffect.of(null)];
        }
      }
      cm.dispatch(spec);
      const newDoc = cm.state.doc;
      const clampedAnchor = Math.max(0, Math.min(newDoc.length, anchor));
      const newLine = newDoc.lineAt(clampedAnchor);
      return { line: newLine.number - 1, ch: clampedAnchor - newLine.from };
    } catch (_) {}
  }
  if (!safeReplaceRange(editor, text, from, to)) return null;
  const lines = String(text || "").split("\n");
  const nextPos = lines.length === 1
    ? { line: from.line, ch: from.ch + lines[0].length }
    : { line: from.line + lines.length - 1, ch: lines[lines.length - 1].length };
  const clamped = clampEditorPos(editor, nextPos);
  try { editor.setCursor(clamped); } catch (_) {}
  return clamped;
}

class EditorIntegration {
  constructor() {
    this.resetSession();
  }

  resetSession(editor = null) {
    this.clearLiveWidget(editor || this.liveWidgetCtrl?.editor || null);
    this.sessionStart = null;
    this.committedEnd = null;
    this.interimEnd = null;
    this.lastCursorPos = null;
    this.lastPartialRaw = "";
    this.lastInsertedInterimText = "";
    this.frozenUtteranceText = "";
  }

  canUseLiveWidget(editor) {
    const ext = getAvakLivePartialExtension();
    const cm = editor?.cm;
    return Boolean(ext && cm && cm.state && typeof cm.dispatch === "function" && cm.state.field(ext.field, false) !== undefined);
  }

  clearLiveWidget(editor = null) {
    const targetEd = editor || this.liveWidgetCtrl?.editor;
    if (this.liveWidgetCtrl) {
      if (this.liveWidgetCtrl.domEl) {
        try { this.liveWidgetCtrl.domEl.textContent = ""; } catch (_) {}
      }
      this.liveWidgetCtrl = null;
    }
    const ext = getAvakLivePartialExtension();
    const cm = targetEd?.cm;
    if (ext && cm && cm.state && typeof cm.dispatch === "function" && cm.state.field(ext.field, false) !== undefined) {
      try {
        cm.dispatch({ effects: [ext.setEffect.of(null)] });
      } catch (_) {}
    }
  }

  finalizeLiveWidget(editor) {
    if (!editor) {
      this.clearLiveWidget();
      return;
    }
    const pendingText = this.liveWidgetCtrl?.text || "";
    const hasWidget = Boolean(this.liveWidgetCtrl);
    this.clearLiveWidget(editor);
    if (hasWidget && pendingText && this.committedEnd) {
      const start = clampEditorPos(editor, this.committedEnd);
      const nextCur = safeAtomicReplaceAndCursor(editor, pendingText, start, start, true, true);
      if (nextCur) {
        this.committedEnd = nextCur;
        this.interimEnd = null;
        this.lastInsertedInterimText = "";
        this.lastCursorPos = { line: nextCur.line, ch: nextCur.ch };
      }
    }
  }

  isSamePos(a, b) {
    return Boolean(a && b && a.line === b.line && a.ch === b.ch);
  }

  detectUserIntervention(editor) {
    if (!editor || !this.lastCursorPos) return false;
    const cur = clampEditorPos(editor, editor.getCursor());
    if (this.isSamePos(cur, this.lastCursorPos)) return false;

    // User moved cursor, pressed Enter/Tab, or typed manually!
    // If a zero-reflow live partial widget was showing, flush it cleanly at the old spot before moving.
    if (this.liveWidgetCtrl) {
      const widgetText = this.liveWidgetCtrl.text || "";
      const oldEnd = this.committedEnd ? clampEditorPos(editor, this.committedEnd) : null;
      this.clearLiveWidget(editor);
      if (widgetText && oldEnd) {
        safeReplaceRange(editor, widgetText, oldEnd, oldEnd);
        try { editor.setCursor(clampEditorPos(editor, editor.getCursor())); } catch (_) {}
      }
    }
    if (this.lastPartialRaw) {
      this.frozenUtteranceText = this.frozenUtteranceText
        ? `${this.frozenUtteranceText} ${this.lastPartialRaw}`.trim()
        : this.lastPartialRaw;
      this.lastPartialRaw = "";
    }
    const freshCur = clampEditorPos(editor, editor.getCursor());
    this.sessionStart = { line: freshCur.line, ch: freshCur.ch };
    this.committedEnd = { line: freshCur.line, ch: freshCur.ch };
    this.interimEnd = null;
    this.lastInsertedInterimText = "";
    this.lastCursorPos = { line: freshCur.line, ch: freshCur.ch };
    return true;
  }

  stripFrozenPrefix(rawText) {
    const clean = this.normalizeSpacing(rawText);
    if (!this.frozenUtteranceText || !clean) return clean;
    const frozenWords = normalizePersianMatch(this.frozenUtteranceText).split(" ").filter(Boolean);
    const incomingWords = clean.split(/\s+/).filter(Boolean);
    if (!frozenWords.length || !incomingWords.length) return clean;

    let matched = 0;
    const maxCheck = Math.min(frozenWords.length, incomingWords.length);
    for (let i = 0; i < maxCheck; i++) {
      const normIn = normalizePersianMatch(incomingWords[i].replace(/^[.,!?;:،؛؟]+|[.,!?;:،؛؟]+$/g, ""));
      if (normIn === frozenWords[i]) matched++;
      else break;
    }

    if (matched >= Math.max(1, frozenWords.length - 1)) {
      return incomingWords.slice(matched).join(" ").trim();
    }
    return clean;
  }

  clearUtteranceFreeze() {
    this.frozenUtteranceText = "";
    this.lastPartialRaw = "";
  }

  updateInterim(editor, rawText) {
    if (!editor) return;
    this.ensureStart(editor);
    this.detectUserIntervention(editor);
    if (!this.committedEnd) return;

    const stripped = this.stripFrozenPrefix(rawText);
    const text = stripFeedTrailingPeriods(stripped);
    this.lastPartialRaw = text;

    const start = clampEditorPos(editor, this.committedEnd);
    const end = clampEditorPos(editor, this.interimEnd || start);
    const needsSpace = text.length > 0 && this.shouldInsertLeadingSpace(editor, start, text);
    const insertText = needsSpace ? ` ${text}` : text;

    // FAST PATH: Zero-reflow CM6 inline widget (updates DOM textContent in-place: ~0.05ms, ZERO doc mutation!)
    if (this.canUseLiveWidget(editor)) {
      if (!insertText) {
        if (this.liveWidgetCtrl) this.clearLiveWidget(editor);
        this.lastInsertedInterimText = "";
        return;
      }
      if (insertText === this.lastInsertedInterimText && this.liveWidgetCtrl?.domEl?.isConnected) {
        return;
      }
      const cm = editor.cm;
      const offset = editorPosToOffset(cm, start);
      if (
        this.liveWidgetCtrl &&
        this.liveWidgetCtrl.editor === editor &&
        this.liveWidgetCtrl.pos === offset &&
        this.liveWidgetCtrl.domEl &&
        this.liveWidgetCtrl.domEl.isConnected
      ) {
        this.liveWidgetCtrl.text = insertText;
        this.liveWidgetCtrl.domEl.textContent = insertText;
        this.lastInsertedInterimText = insertText;
        return;
      }
      const ext = getAvakLivePartialExtension();
      const ctrl = { editor, pos: offset, text: insertText, domEl: null };
      this.liveWidgetCtrl = ctrl;
      this.lastInsertedInterimText = insertText;
      this.committedEnd = start;
      this.interimEnd = null;
      this.lastCursorPos = { line: start.line, ch: start.ch };
      try {
        cm.dispatch({ effects: [ext.setEffect.of({ pos: offset, text: insertText, controller: ctrl })] });
      } catch (_) {}
      return;
    }

    // Fallback path when CM6 StateField is unavailable
    if (this.interimEnd && insertText === this.lastInsertedInterimText) {
      return;
    }
    if (!this.interimEnd && !insertText) {
      return;
    }

    const prevText = this.interimEnd ? (this.lastInsertedInterimText || "") : "";
    let common = 0;
    const minLen = Math.min(prevText.length, insertText.length);
    while (common < minLen && prevText.charCodeAt(common) === insertText.charCodeAt(common)) {
      common++;
    }

    const patchFrom = common > 0
      ? clampEditorPos(editor, this.advancePosition(start, insertText.slice(0, common)))
      : start;
    const patchText = insertText.slice(common);

    const nextCur = safeAtomicReplaceAndCursor(editor, patchText, patchFrom, end, false);
    if (nextCur) {
      this.committedEnd = start;
      this.lastInsertedInterimText = insertText;
      this.interimEnd = insertText ? nextCur : null;
      this.lastCursorPos = { line: nextCur.line, ch: nextCur.ch };
    }
  }

  commitChunk(editor, rawText, options = {}) {
    if (!editor) return;
    this.ensureStart(editor);
    this.detectUserIntervention(editor);
    if (!this.committedEnd) return;

    const preserveRaw = Boolean(options.preserveRaw);
    const stripped = preserveRaw ? String(rawText || "") : this.stripFrozenPrefix(rawText);
    const text = preserveRaw
      ? stripped
      : (options.keepPunctuation ? stripped : stripFeedTrailingPeriods(stripped));
    if (!options.keepFreeze) {
      this.clearUtteranceFreeze();
    } else {
      this.lastPartialRaw = "";
    }

    const start = clampEditorPos(editor, this.committedEnd);
    const end = clampEditorPos(editor, this.interimEnd || start);

    const hadWidget = Boolean(this.liveWidgetCtrl);
    if (hadWidget) {
      this.liveWidgetCtrl = null;
    }

    if (!text) {
      if (hadWidget) this.clearLiveWidget(editor);
      if (this.interimEnd) {
        const cur = safeAtomicReplaceAndCursor(editor, "", start, end, false, true);
        this.interimEnd = null;
        this.lastInsertedInterimText = "";
        if (cur) this.lastCursorPos = { line: cur.line, ch: cur.ch };
      }
      return;
    }

    const needsSpace = this.shouldInsertLeadingSpace(editor, start, text);
    const finalText = needsSpace ? ` ${text}` : text;

    // If committed text already matches displayed doc interim text, lock it in with zero reflow
    if (!hadWidget && this.interimEnd && finalText === this.lastInsertedInterimText) {
      this.committedEnd = end;
      this.interimEnd = null;
      this.lastInsertedInterimText = "";
      this.lastCursorPos = { line: this.committedEnd.line, ch: this.committedEnd.ch };
      return;
    }

    // Atomically clear the live partial widget AND write finalized sentence into the doc in 1 dispatch!
    const nextCur = safeAtomicReplaceAndCursor(editor, finalText, start, end, true, true);
    if (nextCur) {
      this.committedEnd = nextCur;
      this.interimEnd = null;
      this.lastInsertedInterimText = "";
      this.lastCursorPos = { line: nextCur.line, ch: nextCur.ch };
    }
  }

  deleteLastWord(editor) {
    if (!editor) return;
    this.ensureStart(editor);
    this.detectUserIntervention(editor);
    if (!this.committedEnd) return;

    // First clear any un-committed interim text
    const start = clampEditorPos(editor, this.committedEnd);
    const end = clampEditorPos(editor, this.interimEnd || start);
    if (this.interimEnd) {
      safeReplaceRange(editor, "", start, end);
      this.interimEnd = null;
      this.lastInsertedInterimText = "";
    }

    const pos = clampEditorPos(editor, this.committedEnd);
    const lineText = editor.getLine(pos.line) || "";
    const before = lineText.slice(0, pos.ch);
    const match = before.match(/\s*\S+\s*$/);
    if (match) {
      const from = { line: pos.line, ch: pos.ch - match[0].length };
      if (safeReplaceRange(editor, "", from, pos)) {
        this.committedEnd = clampEditorPos(editor, from);
        this.lastCursorPos = { line: this.committedEnd.line, ch: this.committedEnd.ch };
        try { editor.setCursor(this.committedEnd); } catch (_) {}
      }
    } else if (pos.line > 0 && pos.ch === 0) {
      const prevLineLen = (editor.getLine(pos.line - 1) || "").length;
      const from = { line: pos.line - 1, ch: prevLineLen };
      if (safeReplaceRange(editor, "", from, pos)) {
        this.committedEnd = clampEditorPos(editor, from);
        this.lastCursorPos = { line: this.committedEnd.line, ch: this.committedEnd.ch };
        try { editor.setCursor(this.committedEnd); } catch (_) {}
      }
    }
    this.clearUtteranceFreeze();
  }

  replaceSessionText(editor, rawText) {
    if (!editor) return;
    this.ensureStart(editor);
    const intervened = this.detectUserIntervention(editor);
    if (!this.sessionStart) return;

    const text = stripFeedTrailingPeriods(intervened ? this.stripFrozenPrefix(rawText) : this.normalizeSpacing(rawText));
    this.clearUtteranceFreeze();

    const start = clampEditorPos(editor, this.sessionStart);
    const end = clampEditorPos(editor, this.interimEnd || this.committedEnd || start);
    const needsSpace = text.length > 0 && this.shouldInsertLeadingSpace(editor, start, text);
    const finalText = needsSpace ? ` ${text}` : text;

    if (safeReplaceRange(editor, finalText, start, end)) {
      this.sessionStart = start;
      this.committedEnd = clampEditorPos(editor, this.advancePosition(start, finalText));
      this.interimEnd = null;
      this.lastInsertedInterimText = "";
      this.lastCursorPos = { line: this.committedEnd.line, ch: this.committedEnd.ch };
      try { editor.setCursor(this.committedEnd); } catch (_) {}
    }
  }

  cancelSession(editor) {
    this.clearLiveWidget(editor);
    if (editor && this.sessionStart) {
      const start = clampEditorPos(editor, this.sessionStart);
      const end = clampEditorPos(editor, this.interimEnd || this.committedEnd || start);
      safeReplaceRange(editor, "", start, end);
      try { editor.setCursor(start); } catch (_) {}
    }
    this.resetSession(editor);
  }

  anchorToCurrentCursor(editor) {
    this.resetSession();
    if (!editor) return;
    const cursor = clampEditorPos(editor, editor.getCursor());
    this.sessionStart = { line: cursor.line, ch: cursor.ch };
    this.committedEnd = { line: cursor.line, ch: cursor.ch };
    this.interimEnd = null;
    this.lastCursorPos = { line: cursor.line, ch: cursor.ch };
  }

  ensureStart(editor) {
    if (!this.sessionStart && editor) {
      const cursor = clampEditorPos(editor, editor.getCursor());
      this.sessionStart = { line: cursor.line, ch: cursor.ch };
      this.committedEnd = { line: cursor.line, ch: cursor.ch };
      this.interimEnd = null;
      this.lastCursorPos = { line: cursor.line, ch: cursor.ch };
    }
  }

  shouldInsertLeadingSpace(editor, pos, nextText = "") {
    if (!nextText) return false;
    if (/^[\s.,!?;:،؛؟)\]}»”’]/.test(nextText)) return false;
    const safePos = clampEditorPos(editor, pos);
    if (safePos.ch === 0) return false;
    const line = editor.getLine(safePos.line) || "";
    if (!line.length || safePos.ch > line.length) return false;
    const prevChar = line.charAt(safePos.ch - 1);
    return prevChar !== "" && !/\s/.test(prevChar) && !/[([{«“‘]/.test(prevChar);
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
    this.lastAppliedValue = null;
    this.lastCaretPos = null;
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
    if (this.active && this.el === el) {
      // Detect if user manually moved caret or edited the input while dictating
      const curVal = this.getValue(el);
      let curCaret = null;
      if (this.isInputLike(el) && typeof el.selectionStart === "number") {
        curCaret = el.selectionStart;
      } else if (!this.isInputLike(el)) {
        curCaret = getContentEditableCaretOffsets(el).start;
      }
      const valueChanged = this.lastAppliedValue !== null && curVal !== this.lastAppliedValue;
      const caretMoved = this.lastCaretPos !== null && curCaret !== null && curCaret !== this.lastCaretPos;
      if (!valueChanged && !caretMoved) return true;
    }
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
    this.lastAppliedValue = this.originalValue;
    this.lastCaretPos = this.prefix.length;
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

    if (this.lastAppliedValue === nextValue && this.lastCaretPos === caretPos) {
      return;
    }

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
      this.lastAppliedValue = nextValue;
      this.lastCaretPos = caretPos;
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
      } catch (_) {}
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
    if (typeof navigator === "undefined") return false;
    const ua = navigator.userAgent || "";
    if (/Android|iPhone|iPad|iPod/i.test(ua)) return true;
    if (navigator.maxTouchPoints > 1 && /Macintosh/.test(ua)) return true;
    return false;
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

    // Pre-allocate audio file path so live timestamps point to the exact WAV saved at Stop
    this.pendingAudioFilePath = "";
    if (this.recordAudioEnabled) {
      const tokens = getDateTokens(this.app, new Date(), {
        calendarType: this.settings?.calendarType || "jalali",
        usePersianNumbers: false,
        hijriBasis: this.settings?.hijriBasis || "iran",
      });
      const cleanFolder = normalizePath(options.audioFolder || this.settings?.audioSaveFolder || "Avak/Audio");
      this.pendingAudioFilePath = normalizePath(`${cleanFolder}/avak-${tokens.fileDateStamp}.wav`);
    }

    const liveSourceMeta = this.pendingAudioFilePath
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

      const wantsLiveTs = this.shouldEmitTimestamps(Boolean(liveSourceMeta && liveSourceMeta.vaultPath));

      this.unsubscribeEngine = this.engine.onResult((event) => {
        const revLimit = Number(this.settings?.maxRevisionWords) || 0;

        if (event.type === "partial") {
          let nextPartial = String(event.text || "").trim();

          // Deduplicate identical partial emissions FIRST (zero allocations/word splits)
          if (nextPartial === this.liveUtteranceDisplayed) {
            return;
          }

          if (wantsLiveTs) {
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
            this.handleCommittedSpeechPiece(commitText, callbacks, utteranceTs, liveSourceMeta);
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
            try { ch.port1.close(); ch.port2.close(); } catch (_) {}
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
                this.flushApiLiveBuffer(activeProfile, language, callbacks, liveSourceMeta);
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
      } catch (_) {}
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
      const savedNotePath = skipNoteSave
        ? null
        : await this.saveTranscriptToVault(fullText, "live", this.activeLanguage);
      if (savedAudio?.mode === "vault" && savedAudio.path && this.plugin?.bindAudioToNote) {
        const meta = { vaultPath: savedAudio.path, title: savedAudio.path.split("/").pop() || "audio.wav" };
        const activePath = this.app?.workspace?.getActiveFile?.()?.path || "";
        if (activePath) this.plugin.bindAudioToNote(activePath, meta);
        if (savedNotePath) this.plugin.bindAudioToNote(savedNotePath, meta);
      }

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

    const remembered = this.plugin?.rememberAudioSession?.(file, range, includeTimestamps);
    const sessionId = remembered?.sessionId || this.plugin?.registerSessionMedia?.(file) || "";
    const mediaSourceMeta = {
      vaultPath: callbacks?.vaultFilePath || "",
      sessionId,
      title: file.name || "audio",
    };
    if (callbacks?.targetNotePath && this.plugin?.bindAudioToNote) {
      this.plugin.bindAudioToNote(callbacks.targetNotePath, mediaSourceMeta);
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
      } else {
        await this.ensureEngineReady(language, callbacks);
      }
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
        const savedNotePath = await this.saveTranscriptToVault(transcript, baseName, language);
        if (savedNotePath && this.plugin?.bindAudioToNote) {
          this.plugin.bindAudioToNote(savedNotePath, mediaSourceMeta);
        }

        perf.finish(totalSeconds);
        clearFileCheckpoint();

        callbacks?.onTranscriptUpdate?.(transcript, "");
        callbacks?.onStatus?.(fa ? "تبدیل فایل تمام شد" : "File transcription complete");
        callbacks?.onComplete?.(transcript, savedNotePath);
        return transcript;
      }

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

        const emitTimedWordsOrChunk = (cleanCommit, timedWords, fallbackStartSec) => {
          if (!cleanCommit) return;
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

            emitTimedWordsOrChunk(cleanCommit, event.words, stampSec);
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
        let decoratedLeftover = "";
        if (cleanLeftoverPartial) {
          const leftoverWords = cleanLeftoverPartial.split(/\s+/).filter(Boolean).length;
          const leftoverSec = partialWordTimes.length > 0
            ? partialWordTimes[0]
            : Math.max(segLastEmittedSec, segStartExactSec, currentChunkEndSec - Math.min(10, leftoverWords * 0.36 + 0.5));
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
      if (savedNotePath && this.plugin?.bindAudioToNote) {
        this.plugin.bindAudioToNote(savedNotePath, mediaSourceMeta);
      }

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
  engineMode: "offline",
  activeApiProfileId: "groq-whisper",
  apiProfiles: DEFAULT_API_PROFILES.map((p) => ({ ...p })),
  timestampMode: "auto",
  timestampIntervalSec: 30,
  enableVoiceCommands: true,
  voiceCommandMode: "smart",
  voiceCommandsCustom: DEFAULT_VOICE_COMMANDS_TEXT,
  maxRevisionWords: 0,
  noteAudioBindings: {},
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
      .setName(fa ? "نمایش خودکار دکمه میکروفون روی فیلدهای اصلی ابسیدین" : "Auto-show mic button on core Obsidian fields")
      .setDesc(fa
        ? "فقط روی عنوان یادداشت، فرانت‌متر و جستجوی ابسیدین ظاهر می‌شود و در سایر پلاگین‌های متصل به API آواک مزاحمت ایجاد نمی‌کند."
        : "Only appears on Obsidian's title, Properties, and search inputs — stays hidden in other plugins using Avak API.")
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


    // --- بخش موتور تشخیص و پروفایل‌های آنلاین / مدل سنگین (شبیه Sync Engine) ---
    containerEl.createEl("h3", {
      text: fa ? "موتور تشخیص گفتار و پروفایل‌های API / مدل سنگین" : "Speech Engine & API / Heavy Model Profiles",
    });

    new Setting(containerEl)
      .setName(fa ? "حالت موتور تشخیص" : "Recognition engine mode")
      .setDesc(fa
        ? "آفلاین سبک (TinyASR) برای استفاده سریع بدون اینترنت؛ یا پرووایدر خارجی/سرور محلی برای مدل‌های سنگین ۱ تا ۳ گیگابایتی (مثل Whisper Large v3 روی Groq، OpenAI یا سرور محلی)."
        : "Offline TinyASR for fast local use without internet; or External API / Local Whisper Server for heavy 1–3GB models (Groq, OpenAI, faster-whisper, whisper.cpp).")
      .addDropdown((dropdown) =>
        dropdown
          .addOption("offline", fa ? "آفلاین سبک (TinyASR داخلی)" : "Offline lightweight (Built-in TinyASR)")
          .addOption("api", fa ? "پرووایدر آنلاین / سرور مدل سنگین (API)" : "Online API / Local heavy model server")
          .setValue(this.plugin.settings.engineMode || "offline")
          .onChange(async (value) => {
            this.plugin.settings.engineMode = value;
            await this.plugin.saveSettings();
            this.display();
          })
      );

    if ((this.plugin.settings.engineMode || "offline") === "api") {
      if (!Array.isArray(this.plugin.settings.apiProfiles) || !this.plugin.settings.apiProfiles.length) {
        this.plugin.settings.apiProfiles = DEFAULT_API_PROFILES.map((p) => ({ ...p }));
      }
      const profiles = this.plugin.settings.apiProfiles;
      const activeProfile = getActiveApiProfile(this.plugin.settings);
      this.plugin.settings.activeApiProfileId = activeProfile.id;

      const profileCard = containerEl.createDiv({ cls: "vt-api-profile-box" });

      new Setting(profileCard)
        .setName(fa ? "پروفایل فعال" : "Active profile")
        .setDesc(fa ? "می‌توانید چند کانفیگ مختلف (مثل Groq، OpenAI، AvalAI یا سرور محلی) ذخیره و سریع جابجا کنید." : "Save multiple provider configs (Groq, OpenAI, custom proxy, or local Whisper) and switch anytime.")
        .addDropdown((dropdown) => {
          profiles.forEach((p) => dropdown.addOption(p.id, p.name || p.id));
          dropdown.setValue(activeProfile.id).onChange(async (val) => {
            this.plugin.settings.activeApiProfileId = val;
            await this.plugin.saveSettings();
            this.display();
          });
        })
        .addButton((btn) =>
          btn.setButtonText(fa ? "+ پروفایل جدید" : "+ New").onClick(async () => {
            const newId = `custom-${Date.now().toString(36)}`;
            profiles.push({
              id: newId,
              name: fa ? `پروفایل سفارشی ${profiles.length + 1}` : `Custom Profile ${profiles.length + 1}`,
              endpoint: "https://api.openai.com/v1/audio/transcriptions",
              apiKey: "",
              model: "whisper-1",
              responseFormat: "verbose_json",
              prompt: "",
              extraHeaders: "",
              liveChunkSeconds: 5,
            });
            this.plugin.settings.activeApiProfileId = newId;
            await this.plugin.saveSettings();
            this.display();
          })
        )
        .addButton((btn) =>
          btn
            .setButtonText(fa ? "تست اتصال" : "Test")
            .setCta()
            .onClick(async () => {
              btn.setDisabled(true);
              try {
                await ApiTranscriptionClient.testProfile(activeProfile, this.plugin.settings.language);
                avakNotice(fa ? `اتصال به «${activeProfile.name}» با موفقیت برقرار شد.` : `Connected to "${activeProfile.name}" successfully.`, { type: "success" });
              } catch (err) {
                avakNotice(err instanceof Error ? err.message : String(err), { type: "error", duration: 7000 });
              } finally {
                btn.setDisabled(false);
              }
            })
        );

      new Setting(profileCard)
        .setName(fa ? "نام پروفایل" : "Profile name")
        .addText((text) =>
          text.setValue(activeProfile.name || "").onChange(async (val) => {
            activeProfile.name = val.trim() || activeProfile.id;
            await this.plugin.saveSettings();
          })
        );

      new Setting(profileCard)
        .setName(fa ? "آدرس Endpoint" : "Endpoint URL")
        .setDesc(fa ? "آدرس کامل سازگار با OpenAI Audio Transcriptions (مثلاً .../v1/audio/transcriptions)." : "Full OpenAI-compatible audio transcriptions endpoint URL.")
        .addText((text) => {
          text.inputEl.setAttribute("dir", "ltr");
          text.setPlaceholder("https://api.groq.com/openai/v1/audio/transcriptions")
            .setValue(activeProfile.endpoint || "")
            .onChange(async (val) => {
              activeProfile.endpoint = val.trim();
              await this.plugin.saveSettings();
            });
        });

      new Setting(profileCard)
        .setName(fa ? "کلید API (برای سرور محلی خالی بگذارید)" : "API Key (leave empty for local server)")
        .addText((text) => {
          text.inputEl.type = "password";
          text.inputEl.setAttribute("dir", "ltr");
          text.setPlaceholder("sk-... / gsk_...")
            .setValue(activeProfile.apiKey || "")
            .onChange(async (val) => {
              activeProfile.apiKey = val.trim();
              await this.plugin.saveSettings();
            });
        });

      new Setting(profileCard)
        .setName(fa ? "نام مدل" : "Model name")
        .setDesc(fa ? "مثلاً whisper-large-v3-turbo، whisper-1، gpt-4o-mini-transcribe یا large-v3." : "e.g., whisper-large-v3-turbo, whisper-1, gpt-4o-mini-transcribe, or large-v3.")
        .addText((text) => {
          text.inputEl.setAttribute("dir", "ltr");
          text.setValue(activeProfile.model || "").onChange(async (val) => {
            activeProfile.model = val.trim();
            await this.plugin.saveSettings();
          });
        });

      new Setting(profileCard)
        .setName(fa ? "فرمت پاسخ API" : "Response format")
        .setDesc(fa ? "verbose_json شامل زمان‌بندی دقیق هر جمله برای همگام‌سازی صوت و متن است." : "verbose_json includes segment timestamps for accurate audio-text sync.")
        .addDropdown((dropdown) =>
          dropdown
            .addOption("verbose_json", "verbose_json (با زمان‌بندی)")
            .addOption("json", "json")
            .addOption("text", "text")
            .setValue(activeProfile.responseFormat || "verbose_json")
            .onChange(async (val) => {
              activeProfile.responseFormat = val;
              await this.plugin.saveSettings();
            })
        );

      new Setting(profileCard)
        .setName(fa ? "بازه ارسال در ضبط زنده (ثانیه)" : "Live dictation chunk interval (seconds)")
        .setDesc(fa ? "در حالت API، صدا هنگام مکث یا حداکثر پس از این مدت ارسال می‌شود (پیش‌فرض ۵ ثانیه)." : "In API mode, audio is sent on pause or at most every N seconds (default 5s).")
        .addText((text) =>
          text.setValue(String(activeProfile.liveChunkSeconds ?? 5)).onChange(async (val) => {
            activeProfile.liveChunkSeconds = Math.max(3, Math.min(20, parseInt(val || "5", 10) || 5));
            await this.plugin.saveSettings();
          })
        );

      new Setting(profileCard)
        .setName(fa ? "پرامپت کمکی (اختیاری)" : "Vocabulary / style prompt (optional)")
        .setDesc(fa ? "کلمات تخصصی، اسامی خاص یا راهنمای نگارش برای دقت بیشتر مدل." : "Domain terms, proper nouns, or punctuation hints for higher accuracy.")
        .addText((text) =>
          text.setValue(activeProfile.prompt || "").onChange(async (val) => {
            activeProfile.prompt = val;
            await this.plugin.saveSettings();
          })
        );

      new Setting(profileCard)
        .setName(fa ? "هدرهای سفارشی JSON (اختیاری)" : "Custom headers JSON (optional)")
        .addText((text) => {
          text.inputEl.setAttribute("dir", "ltr");
          text.setPlaceholder('{"X-Custom-Header": "value"}')
            .setValue(activeProfile.extraHeaders || "")
            .onChange(async (val) => {
              activeProfile.extraHeaders = val.trim();
              await this.plugin.saveSettings();
            });
        });

      if (profiles.length > 1) {
        new Setting(profileCard)
          .setName(fa ? "حذف این پروفایل" : "Delete this profile")
          .addButton((btn) =>
            btn.setButtonText(fa ? "حذف پروفایل" : "Delete").setWarning().onClick(async () => {
              const idx = profiles.findIndex((p) => p.id === activeProfile.id);
              if (idx >= 0) profiles.splice(idx, 1);
              this.plugin.settings.activeApiProfileId = profiles[0]?.id || "";
              await this.plugin.saveSettings();
              this.display();
            })
          );
      }
    }

    // --- بخش همگام‌سازی زمان‌دار صوت و متن (شبیه OneNote) ---
    containerEl.createEl("h3", {
      text: fa ? "همگام‌سازی زمان‌دار صوت و متن (شبیه OneNote)" : "Audio-Synced Timestamps (OneNote-style)",
    });

    new Setting(containerEl)
      .setName(fa ? "درج دکمه‌های پخش زمان‌دار کنار متن" : "Insert clickable audio-sync timestamps")
      .setDesc(fa
        ? "درج نشانگر ساده و تمیز [01:20] بدون کد اضافه در متن؛ با کلیک روی آن پخش‌کننده مینی باز می‌شود و می‌توانید زمان‌ها را جلو/عقب ببرید یا یکجا حذف کنید."
        : "Insert clean [01:20] markers (no URL clutter in text); click to jump in Avak's mini player, shift all times, or remove them in one click.")
      .addDropdown((dropdown) =>
        dropdown
          .addOption("auto", fa ? "هوشمند (در تبدیل فایل و ضبط جلسه با ذخیره صدا)" : "Auto (file transcription & recorded meetings)")
          .addOption("always", fa ? "همیشه (در تمام حالت‌ها)" : "Always")
          .addOption("off", fa ? "خاموش" : "Off")
          .setValue(this.plugin.settings.timestampMode || "auto")
          .onChange(async (val) => {
            this.plugin.settings.timestampMode = val;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName(fa ? "فاصله زمانی برچسب‌ها" : "Timestamp interval")
      .setDesc(fa ? "هر چند ثانیه یک برچسب زمانی جدید در متن درج شود." : "How often to insert a new clickable timestamp marker.")
      .addDropdown((dropdown) =>
        dropdown
          .addOption("0", fa ? "ابتدای هر جمله / بخش" : "Every segment / sentence")
          .addOption("15", fa ? "هر ۱۵ ثانیه" : "Every 15 seconds")
          .addOption("30", fa ? "هر ۳۰ ثانیه (پیشنهادی)" : "Every 30 seconds (recommended)")
          .addOption("60", fa ? "هر ۱ دقیقه" : "Every 1 minute")
          .addOption("120", fa ? "هر ۲ دقیقه" : "Every 2 minutes")
          .setValue(String(this.plugin.settings.timestampIntervalSec ?? 30))
          .onChange(async (val) => {
            this.plugin.settings.timestampIntervalSec = Math.max(0, parseInt(val || "30", 10) || 0);
            await this.plugin.saveSettings();
          })
      );

    // --- بخش دستورات صوتی و کنترل ویرایش عقب‌گرد ---
    containerEl.createEl("h3", {
      text: fa ? "دستورات صوتی و کنترل ویرایش زنده" : "Voice Commands & Live Revision Control",
    });

    new Setting(containerEl)
      .setName(fa ? "محدودیت برگشت و اصلاح کلمات قبلی" : "Retroactive word-revision limit")
      .setDesc(fa
        ? "تعیین کنید موتور تشخیص حین تایپ زنده تا چند کلمه قبل اجازه تغییر و اصلاح داشته باشد. در حالت «فقط متن قطعی»، کلمات نوشته‌شده هرگز تغییر نمی‌کنند."
        : "Control how many previous words the engine may revise during live dictation. 'Commit-only' prevents any retroactive edits.")
      .addDropdown((dropdown) =>
        dropdown
          .addOption("0", fa ? "نامحدود (رفتار پیش‌فرض مدل — بیشترین دقت)" : "Unlimited (default model behavior)")
          .addOption("2", fa ? "حداکثر ۲ کلمه قبل" : "At most 2 previous words")
          .addOption("4", fa ? "حداکثر ۴ کلمه قبل" : "At most 4 previous words")
          .addOption("6", fa ? "حداکثر ۶ کلمه قبل" : "At most 6 previous words")
          .addOption("10", fa ? "حداکثر ۱۰ کلمه قبل" : "At most 10 previous words")
          .addOption("-1", fa ? "فقط متن قطعی (بدون تغییر کلمات قبلی)" : "Commit-only (never rewrite earlier words)")
          .setValue(String(this.plugin.settings.maxRevisionWords ?? 0))
          .onChange(async (val) => {
            this.plugin.settings.maxRevisionWords = parseInt(val || "0", 10) || 0;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName(fa ? "فعال‌سازی دستورات صوتی (نگارش و ویرایش)" : "Enable voice commands (punctuation & editing)")
      .setDesc(fa
        ? "تبدیل دستورات گفتاری مثل «نقطه»، «ویرگول»، «علامت سوال»، «خط جدید»، «پاراگراف جدید»، «تورفتگی» و «حذف کلمه قبلی» حین تایپ زنده."
        : "Convert spoken commands like period, comma, question mark, new line, new paragraph, indent, and delete last word during live dictation.")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.enableVoiceCommands !== false).onChange(async (val) => {
          this.plugin.settings.enableVoiceCommands = val;
          await this.plugin.saveSettings();
          this.display();
        })
      );

    if (this.plugin.settings.enableVoiceCommands !== false) {
      new Setting(containerEl)
        .setName(fa ? "حالت تشخیص دستورات صوتی" : "Voice command matching mode")
        .setDesc(fa
          ? "هوشمند: دستورات تک‌کلمه‌ای (مثل «نقطه») فقط در انتهای عبارت یا به‌صورت مستقل اعمال می‌شوند تا وسط جمله عادی خراب نشود."
          : "Smart: single-word commands (like 'period') only trigger standalone or at the end of a phrase to avoid false matches.")
        .addDropdown((dropdown) =>
          dropdown
            .addOption("smart", fa ? "هوشمند (پیشنهادی)" : "Smart (recommended)")
            .addOption("always", fa ? "همیشه (در هر جای جمله)" : "Always (anywhere in phrase)")
            .setValue(this.plugin.settings.voiceCommandMode || "smart")
            .onChange(async (val) => {
              this.plugin.settings.voiceCommandMode = val;
              await this.plugin.saveSettings();
            })
        );

      const vcSetting = new Setting(containerEl)
        .setName(fa ? "لیست دستورات صوتی (قابل ویرایش)" : "Voice commands list (customizable)")
        .setDesc(fa
          ? "هر خط به شکل «عبارت گفتاری => خروجی». مقادیر ویژه: {{NEWLINE}}، {{PARAGRAPH}}، {{TAB}}، {{DELETE_WORD}}."
          : "One rule per line: phrase => output. Special tokens: {{NEWLINE}}, {{PARAGRAPH}}, {{TAB}}, {{DELETE_WORD}}.");
      vcSetting.settingEl.addClass("vt-fm-setting");

      let vcTextarea = null;
      vcSetting.addTextArea((ta) => {
        vcTextarea = ta.inputEl;
        ta.inputEl.addClass("vt-fm-textarea");
        ta.inputEl.rows = 8;
        ta.setValue(this.plugin.settings.voiceCommandsCustom ?? DEFAULT_VOICE_COMMANDS_TEXT).onChange(async (val) => {
          this.plugin.settings.voiceCommandsCustom = val;
          await this.plugin.saveSettings();
        });
      });

      const vcActions = containerEl.createDiv({ cls: "vt-vc-actions" });
      const resetVcBtn = vcActions.createEl("button", {
        type: "button",
        text: fa ? "بازنشانی دستورات پیش‌فرض" : "Reset default commands",
        cls: "vt-mini-btn",
      });
      resetVcBtn.addEventListener("click", async () => {
        this.plugin.settings.voiceCommandsCustom = DEFAULT_VOICE_COMMANDS_TEXT;
        if (vcTextarea) vcTextarea.value = DEFAULT_VOICE_COMMANDS_TEXT;
        await this.plugin.saveSettings();
        avakNotice(fa ? "دستورات صوتی به حالت پیش‌فرض برگشت." : "Default voice commands restored.");
      });
    }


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
      const fromCur = clampEditorPos(target.editor, target.editor.getCursor("from"));
      const toCur = clampEditorPos(target.editor, target.editor.getCursor("to"));
      target.from = fromCur;
      target.to = toCur;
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
    this.directBar = null;
    this.directTimerEl = null;
    this.directPauseBtn = null;
    this.directStopBtn = null;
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
    this._lastRepositionAt = 0;
    this.isMobile = isMobilePlatform();
    this.mobileSyncTimers = [];
    this.mobileBodyObserver = null;
    this.suppressed = false;
    this.isCloseMode = false;
    this.longPressTimer = null;
    this.closeModeRevertTimer = null;
    this.suppressNextClick = false;
    this.pointerStartPos = null;
    this.workEverywhere = options.workEverywhere !== false;
    this.boundReposition = () => this.scheduleReposition();
    this.boundFocusIn = (e) => {
      if ((this.isListening && !this.isPaused) || !this.workEverywhere) return;
      const el = e.target;
      if (this.options.isElementApiManaged?.(el)) {
        this.setSuppressed(true);
        return;
      }
      if (this.suppressed && !this.options.isApiBusy?.()) {
        this.setSuppressed(false);
      }
      if (isEditableDomElement(el)) {
        this.target.type = "dom";
        this.target.domEl = el;
        this.target.editor = null;
        if (this.isMobile) this.scheduleMobileKeyboardSync(true);
        else this.scheduleReposition();
      } else if (el && el.closest?.(".cm-content")) {
        this.refreshTargetPosition();
        if (this.isMobile) this.scheduleMobileKeyboardSync(true);
        else this.scheduleReposition();
      }
    };
    this.boundFocusOut = () => {
      if (this.isMobile) this.scheduleMobileKeyboardSync(true);
    };
    this.viewportResizeListener = () => this.scheduleMobileKeyboardSync(false);
    this.orientationListener = () => {
      this.scheduleMobileKeyboardSync(true);
    };
    this.boundOutsidePointerDown = (e) => {
      if (this.isCloseMode && this.micButton && !this.micButton.contains(e.target)) {
        this.exitCloseMode();
      }
    };
  }

  setSuppressed(hidden) {
    const next = Boolean(hidden);
    if (this.suppressed === next) return;
    this.suppressed = next;
    const disp = next ? "none" : "";
    if (this.micButton) this.micButton.style.display = disp;
    if (this.pauseButton) this.pauseButton.style.display = disp;
    if (this.directBar) this.directBar.style.display = disp;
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
    document.addEventListener("pointerdown", this.boundOutsidePointerDown, true);

    if (this.isMobile) {
      document.addEventListener("focusout", this.boundFocusOut, true);
      window.addEventListener("orientationchange", this.orientationListener);
      window.addEventListener("resize", this.viewportResizeListener);
      if (window.visualViewport) {
        window.visualViewport.addEventListener("resize", this.viewportResizeListener);
        window.visualViewport.addEventListener("scroll", this.viewportResizeListener);
      }
      // Watch Obsidian Mobile body keyboard height/class changes only (ignore unrelated class noise)
      if (typeof MutationObserver !== "undefined" && document.body) {
        this._lastBodyKbVal = "";
        this.mobileBodyObserver = new MutationObserver(() => {
          const kbVal = document.body.style.getPropertyValue("--keyboard-height") || "";
          const kbClass = document.body.classList.contains("is-mobile-keyboard-open") ? "1" : "0";
          const sig = `${kbVal}|${kbClass}`;
          if (sig === this._lastBodyKbVal) return;
          this._lastBodyKbVal = sig;
          this.scheduleMobileKeyboardSync(false);
        });
        this.mobileBodyObserver.observe(document.body, { attributes: true, attributeFilter: ["class", "style"] });
      }
      this.scheduleMobileKeyboardSync(true);
    } else {
      document.addEventListener("selectionchange", this.boundReposition);
      document.addEventListener("keyup", this.boundReposition);
      document.addEventListener("mouseup", this.boundReposition);
      window.addEventListener("scroll", this.boundReposition, true);
      window.addEventListener("resize", this.boundReposition);
      this.workspaceResizeRef = this.app.workspace.on("resize", this.boundReposition);
    }
  }

  clearMobileSyncTimers() {
    for (const id of this.mobileSyncTimers) {
      window.clearTimeout(id);
    }
    this.mobileSyncTimers.length = 0;
  }

  scheduleMobileKeyboardSync(multiPass = false) {
    if (!this.isMobile) return;
    this.clearMobileSyncTimers();
    const delays = multiPass ? [40, 180, 360] : [50, 220];
    for (const ms of delays) {
      const id = window.setTimeout(() => {
        this.syncMobilePosition();
      }, ms);
      this.mobileSyncTimers.push(id);
    }
  }

  dismissMobileEditorKeyboard() {
    if (!this.isMobile) return;
    // Close soft keyboard when dictating into Markdown editor so the full note & controls stay visible
    const active = document.activeElement;
    if (active && active.closest?.(".cm-content") && typeof active.blur === "function") {
      try { active.blur(); } catch (_) {}
      this.scheduleMobileKeyboardSync(true);
    }
  }

  scheduleReposition() {
    if (this.isMobile) return;
    const now = performance.now();
    if (this.isListening && this._lastRepositionAt && (now - this._lastRepositionAt < 220)) {
      return;
    }
    if (this.rafId !== null) return;
    this.rafId = window.requestAnimationFrame(() => {
      this.rafId = null;
      this._lastRepositionAt = performance.now();
      if (!this.isListening || this.isPaused) this.refreshTargetPosition();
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
      e.stopPropagation();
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

    // On mobile: ALWAYS anchor via exact visual viewport + Obsidian mobile-toolbar geometry (top-based)
    // so it NEVER falls behind the keyboard and NEVER escapes off the top of the screen.
    if (this.isMobile) {
      const bounds = getMobileSafeRect();
      const btnSize = 46;
      const sideLeft = this.micPosition === "bottom-left";
      const topPx = Math.max(bounds.safeTop, bounds.safeBottom - btnSize - 14);

      this.micButton.classList.add("is-mobile-fixed");
      this.micButton.classList.remove("is-fixed-br", "is-fixed-bl");
      this.micButton.style.top = `${topPx}px`;
      this.micButton.style.bottom = "auto";
      this.micButton.style.transform = "none";
      this.micButton.style.left = sideLeft ? `${bounds.visLeft + 16}px` : "auto";
      this.micButton.style.right = sideLeft ? "auto" : "16px";
      if (this.suppressed || this.directBar) {
        this.micButton.style.display = "none";
      } else {
        this.micButton.style.display = "";
      }
      this.positionDirectPauseButton();
      return;
    }

    if (this.micPosition === "bottom-right" || this.micPosition === "bottom-left") {
      this.micButton.classList.remove("is-mobile-fixed");
      this.micButton.classList.toggle("is-fixed-br", this.micPosition === "bottom-right");
      this.micButton.classList.toggle("is-fixed-bl", this.micPosition === "bottom-left");
      const noteEl =
        document.querySelector(".workspace-leaf.mod-active .markdown-source-view") ||
        document.querySelector(".workspace-leaf.mod-active .view-content");
      const rect = noteEl?.getBoundingClientRect();
      if (rect && rect.width > 0 && rect.height > 0) {
        const size = 44;
        const padX = 18;
        const padBottom = 18;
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

    this.micButton.classList.remove("is-mobile-fixed", "is-fixed-br", "is-fixed-bl");
    this.micButton.style.right = "";
    this.micButton.style.bottom = "";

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
    if (this.isMobile) {
      const bounds = getMobileSafeRect();

      if (this.directBar) {
        const barH = this.directBar.offsetHeight || 48;
        const barTop = Math.max(bounds.safeTop, bounds.safeBottom - barH - 12);
        this.directBar.style.top = `${barTop}px`;
        this.directBar.style.bottom = "auto";
        this.directBar.style.left = "50%";
        this.directBar.style.transform = "translateX(-50%)";
      }

      if (this.toolbar && this.previewPanel) {
        const barH = this.toolbar.offsetHeight || 50;
        const barTop = Math.max(bounds.safeTop + 76, bounds.safeBottom - barH - 10);
        this.toolbar.style.top = `${barTop}px`;
        this.toolbar.style.bottom = "auto";
        this.toolbar.style.left = `${bounds.visLeft + 10}px`;
        this.toolbar.style.right = "10px";
        this.toolbar.style.transform = "none";

        const availAbove = Math.max(76, barTop - bounds.safeTop - 10);
        const maxPanelH = Math.min(220, availAbove);
        this.previewPanel.style.maxHeight = `${maxPanelH}px`;
        const panelH = Math.min(maxPanelH, this.previewPanel.offsetHeight || maxPanelH);
        const panelTop = Math.max(bounds.safeTop, barTop - panelH - 8);
        this.previewPanel.style.top = `${panelTop}px`;
        this.previewPanel.style.bottom = "auto";
        this.previewPanel.style.left = `${bounds.visLeft + 10}px`;
        this.previewPanel.style.right = "10px";
        this.previewPanel.style.transform = "none";
      }

      if (this.downloadBar) {
        const dlH = this.downloadBar.offsetHeight || 56;
        const dlTop = Math.max(bounds.safeTop, bounds.safeBottom - dlH - 12);
        this.downloadBar.style.top = `${dlTop}px`;
        this.downloadBar.style.bottom = "auto";
      }
      return;
    }

    if (!this.toolbar || !this.previewPanel) return;
    if (window.innerWidth > 520) {
      this.toolbar.style.top = "";
      this.toolbar.style.bottom = "";
      this.previewPanel.style.top = "";
      this.previewPanel.style.bottom = "";
      this.previewPanel.style.maxHeight = "";
      return;
    }
    const bounds = getMobileSafeRect();
    const barH = this.toolbar.offsetHeight || 50;
    const barTop = Math.max(bounds.safeTop + 76, bounds.safeBottom - barH - 10);
    this.toolbar.style.top = `${barTop}px`;
    this.toolbar.style.bottom = "auto";
    const maxPanelH = Math.min(220, Math.max(76, barTop - bounds.safeTop - 10));
    this.previewPanel.style.maxHeight = `${maxPanelH}px`;
    const panelH = Math.min(maxPanelH, this.previewPanel.offsetHeight || maxPanelH);
    this.previewPanel.style.top = `${Math.max(bounds.safeTop, barTop - panelH - 8)}px`;
    this.previewPanel.style.bottom = "auto";
  }

  createMobileDirectBar() {
    this.removeMobileDirectBar();
    if (!this.isMobile || !this.directMode) return;
    if (this.micButton) this.micButton.style.display = "none";
    this.removeDirectPauseButton();

    const bar = document.createElement("div");
    bar.className = "vt-direct-bar is-recording";
    bar.setAttribute("dir", this.fa ? "rtl" : "ltr");
    bar.addEventListener("pointerdown", (e) => e.stopPropagation());
    bar.addEventListener("mousedown", (e) => e.preventDefault());

    const dot = document.createElement("span");
    dot.className = "vt-direct-dot";

    const timer = document.createElement("span");
    timer.className = "vt-direct-timer";
    timer.setAttribute("dir", "ltr");
    timer.textContent = "00:00";

    const pauseBtn = document.createElement("button");
    pauseBtn.type = "button";
    pauseBtn.className = "vt-quickbar-action vt-quickbar-pause";
    pauseBtn.title = this.fa ? "توقف موقت" : "Pause";
    pauseBtn.setAttribute("aria-label", pauseBtn.title);
    setIcon(pauseBtn, "pause");
    pauseBtn.addEventListener("mousedown", (e) => e.preventDefault());
    pauseBtn.addEventListener("click", (e) => { e.stopPropagation(); this.togglePause(); });

    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "vt-quickbar-action vt-quickbar-cancel";
    cancelBtn.title = this.fa ? "لغو و پاک کردن متن این ضبط" : "Cancel and discard";
    cancelBtn.setAttribute("aria-label", cancelBtn.title);
    setIcon(cancelBtn, "x");
    cancelBtn.addEventListener("mousedown", (e) => e.preventDefault());
    cancelBtn.addEventListener("click", (e) => { e.stopPropagation(); this.cancelRecording(); });

    const stopBtn = document.createElement("button");
    stopBtn.type = "button";
    stopBtn.className = "vt-quickbar-action vt-direct-stop";
    stopBtn.title = this.fa ? "توقف و ذخیره" : "Stop and keep text";
    stopBtn.setAttribute("aria-label", stopBtn.title);
    setIcon(stopBtn, "square");
    stopBtn.addEventListener("mousedown", (e) => e.preventDefault());
    stopBtn.addEventListener("click", (e) => { e.stopPropagation(); this.confirmRecording(); });

    bar.append(dot, timer, pauseBtn, cancelBtn, stopBtn);
    document.body.appendChild(bar);

    this.directBar = bar;
    this.directTimerEl = timer;
    this.directPauseBtn = pauseBtn;
    this.directStopBtn = stopBtn;
    this.syncMobilePosition();
    this.scheduleMobileKeyboardSync(true);
  }

  removeMobileDirectBar() {
    this.directBar?.remove();
    this.directBar = null;
    this.directTimerEl = null;
    this.directPauseBtn = null;
    this.directStopBtn = null;
    if (this.micButton && !this.suppressed) {
      this.micButton.style.display = "";
      this.positionMicButton();
    }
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
    if (this.suppressed) {
      this.pauseButton.style.display = "none";
      return;
    }
    if (this.isMobile) {
      if (this.directBar) {
        this.pauseButton.style.display = "none";
        return;
      }
      const bounds = getMobileSafeRect();
      const sideLeft = this.micPosition === "bottom-left";
      const topPx = Math.max(bounds.safeTop, bounds.safeBottom - 46 - 14 + 7);
      this.pauseButton.classList.add("is-mobile-fixed");
      this.pauseButton.style.top = `${topPx}px`;
      this.pauseButton.style.bottom = "auto";
      this.pauseButton.style.left = sideLeft ? `${bounds.visLeft + 70}px` : "auto";
      this.pauseButton.style.right = sideLeft ? "auto" : "70px";
      return;
    }
    this.pauseButton.classList.remove("is-mobile-fixed");
    this.pauseButton.style.right = "";
    this.pauseButton.style.bottom = "";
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
    if (this.isPaused) {
      // Refresh target right before resuming so Avak writes at the user's NEW cursor position
      this.refreshTargetPosition();
    }
    const paused = await this.recognition.togglePauseRecording(this.isPaused ? this.target : null);
    this.isPaused = paused;
    if (!paused) {
      this.positionMicButton();
    }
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
    if (this.directPauseBtn) {
      this.directPauseBtn.classList.toggle("is-paused", paused);
      this.directPauseBtn.empty();
      setIcon(this.directPauseBtn, paused ? "play" : "pause");
    }
    if (this.directBar) {
      this.directBar.classList.toggle("is-paused", paused);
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

    // On mobile, close editor soft keyboard when starting dictation so controls & text stay clear
    this.dismissMobileEditorKeyboard();

    if (this.directMode) {
      if (!this.micButton) this.createMicButton();
      if (this.isMobile) {
        this.createMobileDirectBar();
        if (this.directBar) this.directBar.classList.add("is-preparing");
      } else {
        this.updateMicButtonVisual(this.micButton, "preparing");
      }
    } else {
      this.createToolbar();
      this.statusEl.textContent = this.fa ? "آماده‌سازی…" : "Preparing…";
      this.toolbar.classList.add("is-preparing");
      if (this.isMobile) this.scheduleMobileKeyboardSync(true);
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
              if (this.isMobile) {
                if (listening) {
                  if (!this.directBar) this.createMobileDirectBar();
                  this.directBar?.classList.remove("is-preparing");
                  this.directBar?.classList.add("is-recording");
                } else {
                  this.removeMobileDirectBar();
                }
              } else {
                this.updateMicButtonVisual(this.micButton, listening ? "recording" : "idle");
                if (listening) this.createDirectPauseButton();
                else this.removeDirectPauseButton();
              }
            } else if (this.toolbar) {
              this.toolbar.classList.toggle("is-recording", listening);
              if (this.isMobile) this.syncMobilePosition();
            }
          },
          onVolume: () => {},
          onDurationTick: (seconds) => {
            const m = String(Math.floor(seconds / 60)).padStart(2, "0");
            const s = String(seconds % 60).padStart(2, "0");
            const clock = `${m}:${s}`;
            if (this.timerEl) this.timerEl.textContent = clock;
            if (this.directTimerEl) this.directTimerEl.textContent = clock;
          },
          onTranscriptUpdate: (committed, partial) => {
            if (this.directMode) {
              // Fast path in Direct Mode: skip O(N) full-string rebuild on every partial tick
              if (!this.isMobile && this.micPosition === "cursor") this.scheduleReposition();
              return;
            }
            this.currentTranscript = stripFeedTrailingPeriods([committed, partial].filter(Boolean).join(" ").trim());
            if (this.previewTextEl) {
              const text = this.currentTranscript;
              this.previewTextEl.textContent = text || (this.fa ? "در حال شنیدن…" : "Listening…");
              this.previewPanel.classList.toggle("is-empty", !text);
              this.previewTextEl.scrollTop = this.previewTextEl.scrollHeight;
            }
          },
          onError: (message) => avakNotice(message),
        },
        { recordAudio: this.recordAudio, audioFolder: this.options.audioFolder }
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
      this.removeMobileDirectBar();
      this.createMicButton();
    } finally {
      this.isBusy = false;
      this.toolbar?.classList.remove("is-preparing");
      this.directBar?.classList.remove("is-preparing");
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
      this.removeMobileDirectBar();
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
      this.removeMobileDirectBar();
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
      this.removeMobileDirectBar();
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
    this.clearMobileSyncTimers();
    if (this.mobileBodyObserver) {
      try { this.mobileBodyObserver.disconnect(); } catch (_) {}
      this.mobileBodyObserver = null;
    }
    document.removeEventListener("focusin", this.boundFocusIn, true);
    document.removeEventListener("focusout", this.boundFocusOut, true);
    document.removeEventListener("selectionchange", this.boundReposition);
    document.removeEventListener("keyup", this.boundReposition);
    document.removeEventListener("mouseup", this.boundReposition);
    document.removeEventListener("pointerdown", this.boundOutsidePointerDown, true);
    window.removeEventListener("scroll", this.boundReposition, true);
    window.removeEventListener("resize", this.boundReposition);
    window.removeEventListener("resize", this.viewportResizeListener);
    window.removeEventListener("orientationchange", this.orientationListener);
    if (this.workspaceResizeRef) {
      this.app.workspace.offref(this.workspaceResizeRef);
      this.workspaceResizeRef = null;
    }
    if (window.visualViewport) {
      window.visualViewport.removeEventListener("resize", this.viewportResizeListener);
      window.visualViewport.removeEventListener("scroll", this.viewportResizeListener);
    }
    this.hideDownloadBar();
    this.removeMobileDirectBar();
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
    this.plugin = options.plugin || recognition?.plugin || null;
    this.pendingRestoredRange = null;
    this.includeTimestamps = (recognition?.settings?.timestampMode || "auto") !== "off";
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
    const isApi = (this.recognition?.settings?.engineMode || "offline") === "api";
    const apiProf = isApi ? getActiveApiProfile(this.recognition?.settings) : null;
    badges.createSpan({
      text: isApi ? (`API: ${apiProf?.name || "Custom"}`) : (fa ? "آفلاین" : "Offline"),
      cls: isApi ? "vt-badge vt-badge-api" : "vt-badge vt-badge-offline",
    });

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
    this.tsToggleBtn = statusRow.createEl("button", {
      type: "button",
      cls: "vt-ts-toggle-chip" + (this.includeTimestamps ? " is-active" : ""),
      text: this.includeTimestamps
        ? (fa ? "زمان‌دار (OneNote): روشن" : "Timestamps: ON")
        : (fa ? "زمان‌دار: خاموش" : "Timestamps: OFF"),
    });
    this.tsToggleBtn.addEventListener("click", () => {
      this.includeTimestamps = !this.includeTimestamps;
      this.tsToggleBtn.classList.toggle("is-active", this.includeTimestamps);
      this.tsToggleBtn.setText(
        this.includeTimestamps
          ? (fa ? "زمان‌دار (OneNote): روشن" : "Timestamps: ON")
          : (fa ? "زمان‌دار: خاموش" : "Timestamps: OFF")
      );
      if (this.file && this.plugin?.rememberAudioSession) {
        this.plugin.rememberAudioSession(this.file, this.selectedRange, this.includeTimestamps);
      }
    });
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

    this.stripTsBtn = inlineActions.createEl("button", {
      type: "button",
      text: fa ? "حذف زمان‌ها" : "Strip times",
      cls: "vt-mini-btn",
      attr: { title: fa ? "حذف همه برچسب‌های زمانی از متن" : "Remove all timestamps from transcript" },
    });
    this.stripTsBtn.disabled = true;
    this.stripTsBtn.addEventListener("click", () => this.stripTimestampsInPreview());

    this.copyBtn = inlineActions.createEl("button", {
      type: "button",
      text: fa ? "کپی" : "Copy",
      cls: "vt-mini-btn",
    });
    this.copyBtn.disabled = true;
    this.copyBtn.addEventListener("click", () => this.copyTranscript());

    this.previewTsRow = preview.createDiv({ cls: "vt-preview-ts-row" });
    this.previewTsRow.createSpan({
      text: fa ? "تنظیم زمان‌ها:" : "Shift times:",
      cls: "vt-preview-ts-label",
    });
    const previewShiftWrap = this.previewTsRow.createDiv({
      cls: "vt-mini-player-shift-group",
      attr: { dir: "ltr" },
    });
    this.previewShiftBtns = [];
    for (const [lbl, d] of [["-5s", -5], ["-1s", -1], ["+1s", 1], ["+5s", 5]]) {
      const b = previewShiftWrap.createEl("button", {
        type: "button",
        text: lbl,
        cls: "vt-mini-player-step",
      });
      b.disabled = true;
      b.addEventListener("click", () => this.shiftTimestampsInPreview(d));
      this.previewShiftBtns.push(b);
    }
    this.previewTsRow.hide();

    this.transcriptInput = preview.createEl("textarea", {
      cls: "vt-single-transcript-box",
      attr: {
        dir: "auto",
        placeholder: fa
          ? "متن تبدیل‌شده اینجا نمایش داده می‌شود و در پوشه یادداشت‌ها هم ذخیره می‌گردد…"
          : "Transcribed text appears here and is saved to your vault…",
      },
    });
    this.transcriptInput.addEventListener("input", () => this.syncPreviewActionButtons());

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

    // بازیابی خودکار آخرین فایل انتخاب‌شده از حافظه
    const remembered = this.plugin?.lastAudioSession;
    if (remembered?.file) {
      if (typeof remembered.includeTimestamps === "boolean") {
        this.includeTimestamps = remembered.includeTimestamps;
        this.tsToggleBtn.classList.toggle("is-active", this.includeTimestamps);
        this.tsToggleBtn.setText(
          this.includeTimestamps
            ? (fa ? "زمان‌دار (OneNote): روشن" : "Timestamps: ON")
            : (fa ? "زمان‌دار: خاموش" : "Timestamps: OFF")
        );
      }
      this.setSelectedFile(remembered.file, {
        restored: true,
        savedRange: remembered.selectedRange ? { ...remembered.selectedRange } : null,
      });
    }
  }

  syncPreviewActionButtons() {
    const val = this.transcriptInput?.value || "";
    const hasText = Boolean(val.trim());
    const hasTs = hasAvakTimestamps(val);
    if (this.transferBtn) this.transferBtn.disabled = !hasText;
    if (this.copyBtn) this.copyBtn.disabled = !hasText;
    if (this.stripTsBtn) this.stripTsBtn.disabled = !hasTs;
    if (this.previewShiftBtns) {
      for (const b of this.previewShiftBtns) b.disabled = !hasTs;
    }
    if (this.previewTsRow) {
      if (hasTs) this.previewTsRow.show();
      else this.previewTsRow.hide();
    }
  }

  shiftTimestampsInPreview(deltaSec) {
    const fa = this.uiLanguage === "fa";
    const val = this.transcriptInput?.value || "";
    const { text, updated } = shiftAvakTimestamps(val, deltaSec);
    if (!updated) return;
    this.transcriptInput.value = text;
    this.syncPreviewActionButtons();
    avakNotice(
      fa
        ? `${updated} زمان به اندازه ${deltaSec > 0 ? `+${deltaSec}` : deltaSec} ثانیه تنظیم شد.`
        : `Shifted ${updated} timestamp(s) by ${deltaSec > 0 ? `+${deltaSec}` : deltaSec}s.`,
      { duration: 2500 }
    );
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
        this.syncPreviewActionButtons();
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
      if (this.pendingRestoredRange && Number.isFinite(this.pendingRestoredRange.start)) {
        const rs = Math.max(0, Math.min(this.fileDuration - 1, Math.floor(this.pendingRestoredRange.start)));
        const re = Number.isFinite(this.pendingRestoredRange.end) && this.pendingRestoredRange.end !== Infinity
          ? Math.max(rs + 1, Math.min(this.fileDuration, Math.floor(this.pendingRestoredRange.end)))
          : this.fileDuration;
        this.rangeStart = rs;
        this.rangeEnd = re;
      } else {
        this.rangeStart = 0;
        this.rangeEnd = this.fileDuration;
      }
      this.pendingRestoredRange = null;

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
      if (this.file && this.plugin?.rememberAudioSession) {
        this.plugin.rememberAudioSession(this.file, this.selectedRange, this.includeTimestamps);
      }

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

  setSelectedFile(file, opts = {}) {
    this.file = file;
    this.selectedRange = opts.savedRange ? { ...opts.savedRange } : null;
    this.pendingRestoredRange = opts.savedRange ? { ...opts.savedRange } : null;
    const fa = this.uiLanguage === "fa";
    const sizeMb = file ? (file.size / 1048576).toFixed(1) : "0";
    const restoredTag = opts.restored ? (fa ? " · فایل قبلی" : " · previous") : "";
    this.fileNameEl.setText(
      file ? `${file.name} · ${sizeMb} MB${restoredTag}` : (fa ? "فایلی انتخاب نشده" : "No file selected")
    );
    this.fileNameEl.classList.toggle("is-selected", Boolean(file));
    this.transcribeBtn.disabled = !file || this.isBusy;

    if (file && this.plugin?.rememberAudioSession) {
      this.plugin.rememberAudioSession(file, this.selectedRange, this.includeTimestamps);
    }

    this.rangeEl.show();
    this.rangeStartInput.value = this.selectedRange ? formatSecondsClock(this.selectedRange.start) : "";
    this.rangeEndInput.value = (this.selectedRange && Number.isFinite(this.selectedRange.end) && this.selectedRange.end !== Infinity)
      ? formatSecondsClock(this.selectedRange.end)
      : "";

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
    const targetPath = this.target?.filePath || this.app?.workspace?.getActiveFile?.()?.path || "";
    if (targetPath && this.file && this.plugin?.rememberAudioSession && this.plugin?.bindAudioToNote) {
      const rem = this.plugin.rememberAudioSession(this.file, this.selectedRange, this.includeTimestamps);
      if (rem?.sessionId) {
        this.plugin.bindAudioToNote(targetPath, { sessionId: rem.sessionId, title: this.file.name || "audio" });
      }
    }
    avakNotice(fa ? "متن به یادداشت منتقل شد." : "Transferred to note.");
  }

  stripTimestampsInPreview() {
    const fa = this.uiLanguage === "fa";
    const val = this.transcriptInput?.value || "";
    const { text, removed } = stripAvakTimestamps(val);
    if (!removed) {
      avakNotice(fa ? "برچسب زمانی‌ای در متن پیدا نشد." : "No timestamps found in text.");
      return;
    }
    this.transcriptInput.value = text;
    this.syncPreviewActionButtons();
    avakNotice(
      fa ? `${removed} برچسب زمانی از متن حذف شد.` : `Removed ${removed} timestamp(s) from text.`,
      { type: "success" }
    );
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
    this.syncPreviewActionButtons();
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
      const includeTs = this.includeTimestamps;
      const onStartBg = this.options.onStartBackground;
      this.close();
      onStartBg(fileToRun, langToRun, rangeToRun, targetToRun, { includeTimestamps: includeTs });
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
    if (this.stripTsBtn) this.stripTsBtn.disabled = true;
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
        includeTimestamps: this.includeTimestamps,
        targetNotePath: this.target?.filePath || this.app?.workspace?.getActiveFile?.()?.path || "",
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
      this.syncPreviewActionButtons();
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
      this.syncPreviewActionButtons();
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

  inputEl.dataset.avakApiInput = "1";
  plugin.markApiContainer?.(inputEl);

  const button = document.createElement("button");
  button.type = "button";
  button.className = "vt-api-mic-btn" + (options.buttonClass ? ` ${options.buttonClass}` : "");
  setIcon(button, "mic");
  button.title = fa ? "تایپ صوتی با Avak" : "Voice input with Avak";
  button.setAttribute("aria-label", button.title);
  button.addEventListener("mousedown", (e) => e.preventDefault());

  if (options.buttonContainer) {
    options.buttonContainer.appendChild(button);
  } else if (inputEl.parentElement) {
    inputEl.insertAdjacentElement("afterend", button);
  }

  let active = false;
  let busy = false;
  let prefixText = "";
  let suffixText = "";
  let lastWrittenVal = null;

  const getValue = () => (isContentEditable ? (inputEl.textContent || "") : (inputEl.value || ""));
  const setValue = (val) => {
    if (val === lastWrittenVal && getValue() === val) return;
    lastWrittenVal = val;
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
    lastWrittenVal = null;
    plugin.markApiContainer?.(inputEl);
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
    try { delete inputEl.dataset.avakApiInput; } catch (_) {}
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

function createAvakTimestampEditorExtension(plugin) {
  try {
    const cmView = require("@codemirror/view");
    const cmState = require("@codemirror/state");
    if (!cmView?.ViewPlugin || !cmView?.Decoration || !cmView?.WidgetType || !cmState?.RangeSetBuilder) return null;

    const { ViewPlugin, Decoration, WidgetType } = cmView;
    const { RangeSetBuilder } = cmState;
    const tsRe = /(^|[^\[])(\u200F?\u2066?\[\u2066?(?:▶\s*)?(\d{1,2}:\d{2}(?::\d{2})?)\u2069?\]\u2069?)(?!\]|\()/g;

    class AvakTimestampWidget extends WidgetType {
      constructor(clock, sec) {
        super();
        this.clock = clock;
        this.sec = sec;
      }

      eq(other) {
        return other instanceof AvakTimestampWidget && other.clock === this.clock && other.sec === this.sec;
      }

      toDOM() {
        const span = document.createElement("span");
        span.className = "vt-ts-pill vt-ts-widget";
        span.setAttribute("dir", "ltr");
        span.setAttribute("contenteditable", "false");
        span.dataset.avakSec = String(this.sec);
        span.textContent = this.clock;
        span.title = plugin?.settings?.uiLanguage === "fa"
          ? `پخش از ${this.clock} (آواک)`
          : `Play from ${this.clock} (Avak)`;

        // Prevent editor cursor from jumping into raw [MM:SS] when tapping/clicking the pill
        span.addEventListener("mousedown", (e) => {
          e.preventDefault();
          e.stopPropagation();
        });
        span.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          const notePath = plugin?.app?.workspace?.getActiveFile?.()?.path || "";
          plugin?.playTimestampFromNote?.(this.sec, notePath);
        });
        return span;
      }

      ignoreEvent(event) {
        return Boolean(
          event &&
          (event.type === "mousedown" ||
            event.type === "mouseup" ||
            event.type === "click" ||
            event.type === "pointerdown" ||
            event.type === "pointerup" ||
            event.type === "touchstart" ||
            event.type === "touchend")
        );
      }
    }

    return ViewPlugin.fromClass(
      class {
        constructor(view) {
          this.hasAnyPills = false;
          this.decorations = this.buildDecorations(view);
        }
        update(update) {
          if (update.docChanged || update.viewportChanged) {
            this.decorations = this.buildDecorations(update.view);
          } else if (update.selectionSet && this.hasAnyPills) {
            this.decorations = this.buildDecorations(update.view);
          }
        }
        buildDecorations(view) {
          const builder = new RangeSetBuilder();
          // Only render unified widget pills in Live Preview; keep Source Mode raw & clean
          if (editorLivePreviewField) {
            try {
              const isLive = view.state.field(editorLivePreviewField, false);
              if (isLive === false) return builder.finish();
            } catch (_) {}
          }

          const selRanges = view.state.selection?.ranges || [];
          const doc = view.state.doc;

          for (const { from, to } of view.visibleRanges) {
            const slice = doc.sliceString(from, to);
            if (!slice.includes("[") || !slice.includes(":")) continue;
            tsRe.lastIndex = 0;
            let m;
            while ((m = tsRe.exec(slice)) !== null) {
              const leadLen = m[1] ? m[1].length : 0;
              const start = from + m.index + leadLen;
              const end = start + m[2].length;
              if (start >= end) continue;
              if (doc.lineAt(start).number !== doc.lineAt(end).number) continue;

              // If the user explicitly placed their cursor inside this timestamp, show raw text for editing
              let touchesSelection = false;
              for (const r of selRanges) {
                if (r.from <= end && r.to >= start) {
                  touchesSelection = true;
                  break;
                }
              }
              if (touchesSelection) continue;

              const sec = parseTimeTokenToSeconds(m[3]);
              if (Number.isFinite(sec)) {
                builder.add(
                  start,
                  end,
                  Decoration.replace({
                    widget: new AvakTimestampWidget(m[3], sec),
                  })
                );
              }
            }
          }
          const res = builder.finish();
          this.hasAnyPills = res.size > 0;
          return res;
        }
      },
      { decorations: (v) => v.decorations }
    );
  } catch (_) {
    return null;
  }
}

class AvakPlugin extends Plugin {
  async onload() {
    await this.loadSettings();

    this.apiSessionCount = 0;
    this.apiManagedContainers = new WeakSet();
    this.noteMediaMap = new Map();
    this.lastAudioSession = null;
    this.lastFocusedDomEl = null;

    this.registerDomEvent(document, "focusin", (e) => {
      if (this.settings?.workEverywhere === false) return;
      const el = e.target;
      if (this.isElementInApiManagedContext(el)) {
        // Never annoy user with floating mic inside other plugins using Avak API
        if (this.inlineRecorder && !this.inlineRecorder.isListening) {
          this.inlineRecorder.setSuppressed(true);
        }
        return;
      }
      if (this.inlineRecorder && this.inlineRecorder.suppressed && this.apiSessionCount === 0) {
        this.inlineRecorder.setSuppressed(false);
      }
      if (isEditableDomElement(el)) {
        this.lastFocusedDomEl = el;
        if (
          this.settings?.autoShowMicOnFocus !== false &&
          this.apiSessionCount === 0 &&
          !this.inlineRecorder &&
          this.isCoreObsidianInput(el)
        ) {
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

    this.sessionMediaMap = new Map();
    this.miniPlayer = new AvakMiniPlayer(this.app, this);
    this.modelManager = new ModelManager();
    this.engine = new TinyAsrEngine();
    this.recognition = new RecognitionManager(this.engine, this.modelManager, this.app);
    this.recognition.plugin = this;
    this.coordinator = new CrossVaultCoordinator(this.app, (fromVault) => {
      this.handleRemoteStopRequest(fromVault);
    });
    this.recognition.coordinator = this.coordinator;
    this.syncRecognitionConfig();

    // Protocol handler for legacy clickable OneNote-style timestamps: obsidian://avak-play?t=84&file=...
    this.registerObsidianProtocolHandler("avak-play", (params) => {
      const sec = Math.max(0, parseFloat(params?.t || "0") || 0);
      this.miniPlayer?.openAndPlay({
        file: params?.file || "",
        sid: params?.sid || "",
        time: sec,
        title: params?.title || "",
      });
    });

    // Render clean [01:20] timestamps cleanly with LTR isolation & click-to-play in Reading View
    this.registerMarkdownPostProcessor((el, ctx) => {
      const links = el.querySelectorAll('a[href^="obsidian://avak-play"]');
      links.forEach((a) => {
        a.classList.add("vt-ts-link");
        a.setAttribute("dir", "ltr");
      });

      const sourcePath = ctx?.sourcePath || "";
      const tsRe = /(^|[^\[])(\u200F?\u2066?\[\u2066?(?:▶\s*)?(\d{1,2}:\d{2}(?::\d{2})?)\u2069?\]\u2069?)(?!\]|\()/g;
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      const textNodes = [];
      let n;
      while ((n = walker.nextNode())) {
        if (!n.nodeValue || !n.nodeValue.includes(":") || !n.nodeValue.includes("[")) continue;
        const p = n.parentElement;
        if (!p || p.closest("code, pre, a, script, style, .vt-ts-pill")) continue;
        textNodes.push(n);
      }

      for (const node of textNodes) {
        const raw = node.nodeValue;
        tsRe.lastIndex = 0;
        let lastIdx = 0;
        let m;
        let frag = null;
        while ((m = tsRe.exec(raw)) !== null) {
          const lead = m[1] || "";
          const fullToken = m[2];
          const clockStr = m[3];
          const sec = parseTimeTokenToSeconds(clockStr);
          if (!Number.isFinite(sec)) continue;
          if (!frag) frag = document.createDocumentFragment();
          const tokenStart = m.index + lead.length;
          if (tokenStart > lastIdx) {
            frag.appendChild(document.createTextNode(raw.slice(lastIdx, tokenStart)));
          }
          const pill = document.createElement("span");
          pill.className = "vt-ts-pill";
          pill.setAttribute("dir", "ltr");
          pill.dataset.avakSec = String(sec);
          if (sourcePath) pill.dataset.avakNote = sourcePath;
          pill.textContent = clockStr;
          pill.title = this.settings.uiLanguage === "fa"
            ? `پخش از ${clockStr} (آواک)`
            : `Play from ${clockStr} (Avak)`;
          frag.appendChild(pill);
          lastIdx = tokenStart + fullToken.length;
        }
        if (frag) {
          if (lastIdx < raw.length) {
            frag.appendChild(document.createTextNode(raw.slice(lastIdx)));
          }
          node.parentNode?.replaceChild(frag, node);
        }
      }
    });

    // Live Preview / Editor: isolate [01:20] as LTR pill without adding URL clutter to the note
    const cmExt = createAvakTimestampEditorExtension(this);
    if (cmExt) {
      this.registerEditorExtension(cmExt);
    }
    // Zero-reflow inline live partial widget for instant mobile & desktop dictation
    const livePartialExt = getAvakLivePartialExtension();
    if (livePartialExt && livePartialExt.field) {
      this.registerEditorExtension(livePartialExt.field);
    }

    // Delegated click handler for clean [01:20] timestamps in Reading View
    this.registerDomEvent(document, "click", (e) => {
      const pill = e.target?.closest?.(".vt-ts-pill:not(.vt-ts-widget)");
      if (!pill) return;
      const sel = window.getSelection?.();
      if (sel && !sel.isCollapsed) return;
      const sec = parseFloat(pill.dataset.avakSec || "");
      if (!Number.isFinite(sec)) return;
      e.preventDefault();
      e.stopPropagation();
      const notePath = pill.dataset.avakNote || this.app?.workspace?.getActiveFile?.()?.path || "";
      this.playTimestampFromNote(sec, notePath);
    });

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
      id: "remove-avak-timestamps",
      name: this.settings.uiLanguage === "fa"
        ? "حذف همه برچسب‌های زمانی آواک از یادداشت فعال"
        : "Remove all Avak timestamps from active note",
      callback: () => this.stripTimestampsInActiveNote(),
    });

    for (const delta of [-5, -1, 1, 5]) {
      const signLabel = delta > 0 ? `+${delta}` : `${delta}`;
      this.addCommand({
        id: `shift-avak-timestamps-${delta > 0 ? "plus" : "minus"}-${Math.abs(delta)}`,
        name: this.settings.uiLanguage === "fa"
          ? `تنظیم برچسب‌های زمانی آواک (${signLabel} ثانیه)`
          : `Shift Avak timestamps (${signLabel}s)`,
        callback: () => this.shiftTimestampsInActiveNote(delta),
      });
    }

    this.addCommand({
      id: "show-avak-whats-new",
      name: this.settings.uiLanguage === "fa" ? "مشاهده تازه‌ها و آپدیت‌های Avak" : "Show Avak What's New & Updates",
      callback: () => this.openWhatsNewModal({ isAutoPopup: false }),
    });

    // Quick right-click options in editor whenever the note contains Avak timestamps
    this.registerEvent(
      this.app.workspace.on("editor-menu", (menu, editor) => {
        if (!editor) return;
        const selected = editor.getSelection?.() || "";
        const sourceText = selected || editor.getValue?.() || "";
        if (!hasAvakTimestamps(sourceText)) return;
        const fa = this.settings.uiLanguage === "fa";
        for (const delta of [-5, -1, 1, 5]) {
          const sign = delta > 0 ? `+${delta}` : `${delta}`;
          menu.addItem((item) => {
            item
              .setTitle(
                fa
                  ? `Avak: تنظیم زمان‌ها (${sign} ثانیه)`
                  : `Avak: Shift timestamps (${sign}s)`
              )
              .setIcon("clock")
              .onClick(() => this.shiftTimestampsInActiveNote(delta, editor));
          });
        }
        menu.addItem((item) => {
          item
            .setTitle(
              selected
                ? (fa ? "Avak: حذف برچسب‌های زمانی از بخش انتخاب‌شده" : "Avak: Remove timestamps from selection")
                : (fa ? "Avak: حذف همه برچسب‌های زمانی از یادداشت" : "Avak: Remove all timestamps from note")
            )
            .setIcon("eraser")
            .onClick(() => this.stripTimestampsInActiveNote(editor));
        });
      })
    );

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

  isCoreObsidianInput(el) {
    if (!el || el.nodeType !== 1) return false;
    return Boolean(
      el.closest?.(
        ".inline-title, .metadata-container, .search-input-container, .prompt-input-container, .document-search-container"
      )
    );
  }

  markApiContainer(el) {
    if (!el || el.nodeType !== 1) return;
    const container = el.closest?.(".modal, .workspace-leaf-content");
    if (container) this.apiManagedContainers.add(container);
  }

  isElementInApiManagedContext(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.dataset?.avakApiInput === "1") return true;
    if (el.closest?.("[data-avak-no-mic], [data-avak-api-managed]")) return true;
    const container = el.closest?.(".modal, .workspace-leaf-content");
    if (container) {
      if (this.apiManagedContainers.has(container)) return true;
      if (container.querySelector?.(".vt-api-mic-btn")) {
        this.apiManagedContainers.add(container);
        return true;
      }
    }
    return false;
  }

  beginApiSession() {
    this.apiSessionCount++;
    const activeEl = document.activeElement;
    if (activeEl && activeEl.nodeType === 1 && !activeEl.closest?.(".cm-content")) {
      this.markApiContainer(activeEl);
    }
    if (this.inlineRecorder && !this.inlineRecorder.isListening) {
      this.inlineRecorder.setSuppressed(true);
    }
  }

  endApiSession() {
    this.apiSessionCount = Math.max(0, this.apiSessionCount - 1);
    if (this.apiSessionCount === 0 && this.inlineRecorder && this.inlineRecorder.suppressed) {
      const activeEl = document.activeElement;
      if (!this.isElementInApiManagedContext(activeEl)) {
        this.inlineRecorder.setSuppressed(false);
      }
    }
  }

  rememberAudioSession(file, selectedRange = undefined, includeTimestamps = undefined) {
    if (!file) return this.lastAudioSession;
    const sameFile =
      this.lastAudioSession &&
      this.lastAudioSession.file &&
      (this.lastAudioSession.file === file ||
        (this.lastAudioSession.file.name === file.name &&
          this.lastAudioSession.file.size === file.size &&
          this.lastAudioSession.file.lastModified === file.lastModified));

    if (sameFile) {
      if (selectedRange !== undefined) {
        this.lastAudioSession.selectedRange = selectedRange ? { ...selectedRange } : null;
      }
      if (typeof includeTimestamps === "boolean") {
        this.lastAudioSession.includeTimestamps = includeTimestamps;
      }
      return this.lastAudioSession;
    }

    const sessionId = this.registerSessionMedia(file);
    this.lastAudioSession = {
      file,
      sessionId,
      selectedRange: selectedRange ? { ...selectedRange } : null,
      includeTimestamps: typeof includeTimestamps === "boolean"
        ? includeTimestamps
        : (this.settings?.timestampMode || "auto") !== "off",
    };
    return this.lastAudioSession;
  }

  bindAudioToNote(notePath, meta = {}) {
    const cleanPath = normalizePath(notePath || "");
    if (!cleanPath) return;
    const entry = {
      vaultPath: meta.vaultPath || "",
      sessionId: meta.sessionId || "",
      title: meta.title || "",
    };
    if (!entry.vaultPath && !entry.sessionId) return;
    this.noteMediaMap.set(cleanPath, entry);

    if (entry.vaultPath) {
      if (!this.settings.noteAudioBindings || typeof this.settings.noteAudioBindings !== "object") {
        this.settings.noteAudioBindings = {};
      }
      this.settings.noteAudioBindings[cleanPath] = {
        vaultPath: entry.vaultPath,
        title: entry.title || "",
      };
      const keys = Object.keys(this.settings.noteAudioBindings);
      if (keys.length > 80) {
        for (const oldKey of keys.slice(0, keys.length - 80)) {
          delete this.settings.noteAudioBindings[oldKey];
        }
      }
      this.saveData(this.settings).catch(() => {});
    }
  }

  resolveMediaForNote(notePath = "") {
    const cleanPath = normalizePath(notePath || "");
    if (cleanPath && this.noteMediaMap.has(cleanPath)) {
      return this.noteMediaMap.get(cleanPath);
    }
    if (cleanPath && this.settings?.noteAudioBindings?.[cleanPath]) {
      return this.settings.noteAudioBindings[cleanPath];
    }
    if (this.lastAudioSession?.sessionId && this.sessionMediaMap.has(this.lastAudioSession.sessionId)) {
      return {
        sessionId: this.lastAudioSession.sessionId,
        title: this.lastAudioSession.file?.name || "audio",
      };
    }
    if (this.sessionMediaMap.size > 0) {
      let lastKey = "";
      let lastVal = null;
      for (const [k, v] of this.sessionMediaMap.entries()) {
        lastKey = k;
        lastVal = v;
      }
      if (lastKey) return { sessionId: lastKey, title: lastVal?.name || "audio" };
    }
    return null;
  }

  playTimestampFromNote(seconds, notePath = "") {
    const media = this.resolveMediaForNote(notePath);
    this.miniPlayer?.openAndPlay({
      file: media?.vaultPath || "",
      sid: media?.sessionId || "",
      time: Math.max(0, Number(seconds) || 0),
      title: media?.title || "",
    });
  }

  shiftTimestampsInActiveNote(deltaSec, explicitEditor = null) {
    const fa = (this.settings?.uiLanguage || "fa") === "fa";
    const editor = explicitEditor || resolveActiveMarkdownEditor(this.app);
    if (!editor) {
      avakNotice(fa ? "یادداشت فعالی برای ویرایش باز نیست." : "No active note open.", { type: "warning" });
      return 0;
    }

    const signLabel = deltaSec > 0 ? `+${deltaSec}` : `${deltaSec}`;
    const selection = editor.getSelection?.() || "";
    if (selection) {
      const { text, updated } = shiftAvakTimestamps(selection, deltaSec);
      if (!updated) {
        avakNotice(fa ? "برچسب زمانی‌ای در بخش انتخاب‌شده پیدا نشد." : "No Avak timestamps found in selection.");
        return 0;
      }
      editor.replaceSelection(text);
      avakNotice(
        fa
          ? `${updated} زمان در بخش انتخاب‌شده ${signLabel} ثانیه جابجا شد.`
          : `Shifted ${updated} timestamp(s) in selection by ${signLabel}s.`,
        { type: "success", duration: 2500 }
      );
      return updated;
    }

    const fullVal = editor.getValue?.() || "";
    const { text, updated } = shiftAvakTimestamps(fullVal, deltaSec);
    if (!updated) {
      avakNotice(fa ? "برچسب زمانی‌ای در این یادداشت پیدا نشد." : "No Avak timestamps found in this note.");
      return 0;
    }

    const lastLine = Math.max(0, editor.lineCount() - 1);
    const lastCh = (editor.getLine(lastLine) || "").length;
    const savedCursor = clampEditorPos(editor, editor.getCursor());
    editor.replaceRange(text, { line: 0, ch: 0 }, { line: lastLine, ch: lastCh });
    try {
      editor.setCursor(clampEditorPos(editor, savedCursor));
    } catch (_) {}
    avakNotice(
      fa
        ? `${updated} زمان در یادداشت ${signLabel} ثانیه جابجا شد.`
        : `Shifted ${updated} timestamp(s) in note by ${signLabel}s.`,
      { type: "success", duration: 2500 }
    );
    return updated;
  }

  registerSessionMedia(file) {
    if (!file) return "";
    const sid = `m-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    try {
      const url = URL.createObjectURL(file);
      const isVideo = Boolean(file.type?.startsWith("video/") || /\.(mp4|mov|m4v|webm|mkv)$/i.test(file.name || ""));
      this.sessionMediaMap.set(sid, { url, name: file.name || "audio", isVideo });
      if (this.sessionMediaMap.size > 10) {
        const oldestKey = this.sessionMediaMap.keys().next().value;
        const oldest = this.sessionMediaMap.get(oldestKey);
        if (oldest?.url) {
          try { URL.revokeObjectURL(oldest.url); } catch (_) {}
        }
        this.sessionMediaMap.delete(oldestKey);
      }
      return sid;
    } catch (_) {
      return "";
    }
  }

  openAudioPlayerAt(filePath, seconds = 0, title = "") {
    this.miniPlayer?.openAndPlay({ file: filePath, time: seconds, title });
  }

  stripTimestampsInActiveNote(explicitEditor = null) {
    const fa = (this.settings?.uiLanguage || "fa") === "fa";
    const editor = explicitEditor || resolveActiveMarkdownEditor(this.app);
    if (!editor) {
      avakNotice(fa ? "یادداشت فعالی برای ویرایش باز نیست." : "No active note open.", { type: "warning" });
      return 0;
    }

    const selection = editor.getSelection?.() || "";
    if (selection) {
      const { text, removed } = stripAvakTimestamps(selection);
      if (!removed) {
        avakNotice(fa ? "برچسب زمانی‌ای در بخش انتخاب‌شده پیدا نشد." : "No Avak timestamps found in selection.");
        return 0;
      }
      editor.replaceSelection(text);
      avakNotice(
        fa ? `${removed} برچسب زمانی از بخش انتخاب‌شده حذف شد.` : `Removed ${removed} timestamp(s) from selection.`,
        { type: "success" }
      );
      return removed;
    }

    const fullVal = editor.getValue?.() || "";
    const { text, removed } = stripAvakTimestamps(fullVal);
    if (!removed) {
      avakNotice(fa ? "برچسب زمانی‌ای در این یادداشت پیدا نشد." : "No Avak timestamps found in this note.");
      return 0;
    }

    const lastLine = Math.max(0, editor.lineCount() - 1);
    const lastCh = (editor.getLine(lastLine) || "").length;
    const savedCursor = clampEditorPos(editor, editor.getCursor());
    editor.replaceRange(text, { line: 0, ch: 0 }, { line: lastLine, ch: lastCh });
    try {
      editor.setCursor(clampEditorPos(editor, savedCursor));
    } catch (_) {}
    avakNotice(
      fa ? `${removed} برچسب زمانی از یادداشت حذف شد.` : `Removed ${removed} timestamp(s) from note.`,
      { type: "success" }
    );
    return removed;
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
        plugin.beginApiSession();
        let apiEnded = false;
        const finishApiSession = () => {
          if (apiEnded) return;
          apiEnded = true;
          plugin.endApiSession();
        };
        const target = captureEditorTarget(plugin.app, {
          workEverywhere: plugin.settings.workEverywhere !== false,
          fallbackDomEl: plugin.lastFocusedDomEl,
        });
        const lang = options.language || plugin.settings.language;
        const hasTarget = Boolean(target.editor || target.domEl);
        const liveInsert = options.liveInsert !== false && hasTarget;
        try {
          await plugin.recognition.start(
            liveInsert ? target : null,
            lang,
            liveInsert,
            {
              onStatus: (status) => options.onStatus?.(status),
              onDownloadProgress: (p) => options.onDownloadProgress?.(p),
              onStateChange: (isRecording) => {
                if (!isRecording) finishApiSession();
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
        } catch (err) {
          finishApiSession();
          throw err;
        }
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
        plugin.beginApiSession();
        return new Promise((resolve) => {
          const modal = new AvakDictationModal(plugin.app, plugin, options, (val) => {
            plugin.endApiSession();
            resolve(val);
          });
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
          vaultFilePath: options.vaultFilePath || "",
          includeTimestamps: options.includeTimestamps,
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
        return plugin.api.transcribeFile(file, { ...options, vaultFilePath: tfile.path });
      },

      cancelFileTranscription: () => {
        plugin.recognition.cancelFileTranscription();
      },

      on: (eventName, callback) => {
        const fullName = eventName.startsWith("avak:") ? eventName : `avak:${eventName}`;
        const ref = plugin.app.workspace.on(fullName, callback);
        return () => plugin.app.workspace.offref(ref);
      },

      playAudioAt: (filePath, seconds = 0, title = "") => {
        plugin.openAudioPlayerAt(filePath, seconds, title);
      },

      shiftTimestamps: (text, deltaSec) => shiftAvakTimestamps(text, deltaSec).text,

      shiftTimestampsInActiveNote: (deltaSec) => plugin.shiftTimestampsInActiveNote(deltaSec),

      stripTimestamps: (text) => stripAvakTimestamps(text).text,

      stripTimestampsInActiveNote: () => plugin.stripTimestampsInActiveNote(),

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
        isElementApiManaged: (el) => this.isElementInApiManagedContext(el),
        isApiBusy: () => this.apiSessionCount > 0,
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
        isElementApiManaged: (el) => this.isElementInApiManagedContext(el),
        isApiBusy: () => this.apiSessionCount > 0,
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
        plugin: this,
        audioFolder: this.settings.audioSaveFolder,
        autoInsertToNote: this.settings.fileDirectInsertMode !== false,
        onStartBackground: (file, lang, range, capturedTarget, extraOpts) => {
          this.startBackgroundFileTranscription(file, lang, range, capturedTarget, extraOpts);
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

  async startBackgroundFileTranscription(file, language, range, target, extraOpts = {}) {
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
        includeTimestamps: extraOpts?.includeTimestamps,
        targetNotePath: target?.filePath || this.app?.workspace?.getActiveFile?.()?.path || "",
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
    if (!Array.isArray(this.settings.apiProfiles) || !this.settings.apiProfiles.length) {
      this.settings.apiProfiles = DEFAULT_API_PROFILES.map((p) => ({ ...p }));
    }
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
    this.miniPlayer?.close();
    if (this.sessionMediaMap) {
      for (const entry of this.sessionMediaMap.values()) {
        if (entry?.url) {
          try { URL.revokeObjectURL(entry.url); } catch (_) {}
        }
      }
      this.sessionMediaMap.clear();
    }
    this.lastAudioSession = null;
    if (this.noteMediaMap) this.noteMediaMap.clear();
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
