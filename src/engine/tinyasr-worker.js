export const WORKER_SCRIPT = `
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
const MAX_DIRECT_QUEUE_SAMPLES = 24000; // 1.5s latency ceiling — preserves short Persian syllables under CPU spikes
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

function modelLangs() {
  const out = [];
  try {
    if (typeof x.tinyasr_lang_count === "function" && typeof x.tinyasr_lang === "function") {
      const n = x.tinyasr_lang_count(M);
      for (let i = 0; i < n; i++) {
        const c = str(x.tinyasr_lang(M, i));
        if (c) out.push(c);
      }
    }
  } catch { /* ignored */ }
  return out;
}

function sameLang(a, b) {
  const norm = (s) => String(s || "").trim().replace(/_/g, "-").toLowerCase();
  return norm(a) === norm(b);
}

function resolveSessionLang(requested, langs) {
  let want = String(requested || "").trim();
  const parts = want.split(/[\\s,;|+]+/).filter(Boolean);
  if (parts.length > 1) want = parts[0];
  if (!want) return { lang: langs[0] || "", requested: String(requested || "") };
  if (!langs.length) return { lang: want, requested: String(requested || "") };
  const exact = langs.find((c) => sameLang(c, want));
  if (exact) return { lang: exact, requested: String(requested || "") };
  const base = want.split(/[-_]/)[0].toLowerCase();
  const byBase = langs.find((c) => String(c).split(/[-_]/)[0].toLowerCase() === base);
  if (byBase) return { lang: byBase, requested: String(requested || "") };
  return { lang: langs[0], requested: String(requested || "") };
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
  try { ev = JSON.parse(rawJson); } catch { return []; }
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
    } catch { /* ignored */ }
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

      postMessage({ type: "loaded", langs: modelLangs() });
    } else if (m.type === "start") {
      if (!M) throw new Error("TinyASR model is not loaded.");
      clearDirectQueue();
      if (S) { x.tinyasr_session_free(S); S = 0; }
      const langs = modelLangs();
      const resolved = resolveSessionLang(m.lang, langs);
      const wasmVersion = typeof x.tinyasr_version === "function" ? x.tinyasr_version() : 0;
      const err = x.tinyasr_alloc(256);
      sessionPushedSamples = 0;
      sessionClock0 = x.tinyasr_clock();
      const openSession = (code) => {
        const l = putStr(code);
        try {
          // TinyASR v10+: tinyasr_session_new(m, lang, clock, beam, low_cpu, err, err_len)
          // Older builds: tinyasr_session_new(m, langs, start_lang, clock, beam, low_cpu)
          if (wasmVersion >= 10) return x.tinyasr_session_new(M, l[0], sessionClock0, BEAM, 0, err, 256);
          return x.tinyasr_session_new(M, l[0], 0, sessionClock0, BEAM, 0);
        } finally {
          free(l);
        }
      };
      let usedLang = resolved.lang;
      S = openSession(usedLang);
      if (!S && langs.length && usedLang !== langs[0]) {
        usedLang = langs[0];
        S = openSession(usedLang);
      }
      const errMsg = S ? "" : str(err);
      if (err) x.tinyasr_dealloc(err, 256);
      if (!S) {
        throw new Error("tinyasr_session_new failed (lang=" + resolved.lang
          + (resolved.requested !== resolved.lang ? ", requested=" + resolved.requested : "")
          + ", model=[" + langs.join(",") + "], wasm=" + wasmVersion
          + (errMsg ? ": " + errMsg : "") + ")");
      }
      postMessage({ type: "started", lang: usedLang });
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
