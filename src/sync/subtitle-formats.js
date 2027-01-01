import { appendDistributedWordTimings, normalizeSyncWordToken } from "./word-timings.js";
import { normalizeDigitsToWestern } from "../utils/time.js";

/** @param {number} sec
 * @returns {string} */
export function formatSrtTimestamp(sec) {
  const totalMs = Math.max(0, Math.round((Number(sec) || 0) * 1000));
  const h = Math.floor(totalMs / 3600000);
  const m = Math.floor((totalMs % 3600000) / 60000);
  const s = Math.floor((totalMs % 60000) / 1000);
  const ms = totalMs % 1000;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")},${String(ms).padStart(3, "0")}`;
}

/** @param {string} raw
 * @returns {number} */
export function parseSubtitleTimestamp(raw) {
  const s = normalizeDigitsToWestern(String(raw || "")).trim().replace(",", ".");
  if (!s) return NaN;
  const parts = s.split(":").map((p) => parseFloat(p.trim()));
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return NaN;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 1) return parts[0];
  return NaN;
}

/** @param {AvakWordTuple[]} tuples
 * @param {number} [maxWordsPerCue]
 * @param {number} [maxCueDurationSec]
 * @returns {AvakSyncCue[]} */
export function groupTuplesIntoSyncCues(tuples, maxWordsPerCue = 14, maxCueDurationSec = 7) {
  if (!Array.isArray(tuples) || !tuples.length) return [];
  /** @type {AvakSyncCue[]} */
  const cues = [];
  /** @type {{ sid: number; startCs: number; endCs: number; words: Array<[string, number, number]> } | null} */
  let cur = null;

  const flush = () => {
    if (!cur || !cur.words.length) return;
    const text = cur.words.map((w) => w[0]).join(" ").replace(/\s+([.,!?;:،؛؟])/g, "$1").trim();
    if (text) {
      cues.push({
        start: Number((cur.startCs / 100).toFixed(2)),
        end: Number((Math.max(cur.startCs + 10, cur.endCs) / 100).toFixed(2)),
        text,
        words: cur.words.map(([w, s, e]) => /** @type {[string, number, number]} */ ([w, s, e])),
      });
    }
    cur = null;
  };

  for (const item of tuples) {
    if (!Array.isArray(item) || !String(item[0] || "").trim()) continue;
    const w = String(item[0]).trim();
    const sCs = Math.max(0, Math.round(Number(item[1]) || 0));
    const eCs = Math.max(sCs + 5, Math.round(Number(item[2]) || sCs + 20));
    const sid = Number.isFinite(Number(item[3])) ? Number(item[3]) : 0;

    if (!cur) {
      cur = { sid, startCs: sCs, endCs: eCs, words: [[w, sCs, eCs]] };
      continue;
    }

    const durExceeded = (eCs - cur.startCs) > maxCueDurationSec * 100;
    const wordsExceeded = cur.words.length >= maxWordsPerCue;
    const gapSplit = (sCs - cur.endCs) > 130;
    const sentChanged = sid !== cur.sid;

    if (sentChanged || gapSplit || (wordsExceeded && durExceeded) || cur.words.length >= maxWordsPerCue + 4) {
      flush();
      cur = { sid, startCs: sCs, endCs: eCs, words: [[w, sCs, eCs]] };
    } else {
      cur.endCs = Math.max(cur.endCs, eCs);
      cur.words.push([w, sCs, eCs]);
    }
  }
  flush();
  return cues;
}

/** @param {AvakWordTuple[]} tuples
 * @returns {string} */
export function tuplesToSrt(tuples) {
  const cues = groupTuplesIntoSyncCues(tuples);
  if (!cues.length) return "";
  return cues
    .map((cue, idx) => `${idx + 1}\n${formatSrtTimestamp(cue.start)} --> ${formatSrtTimestamp(cue.end)}\n${cue.text}`)
    .join("\n\n") + "\n";
}

/** @param {AvakWordTuple[]} tuples
 * @param {{ notePath?: string }} [meta]
 * @returns {string} */
export function tuplesToSyncJson(tuples, meta = {}) {
  const cues = groupTuplesIntoSyncCues(tuples);
  return JSON.stringify(
    {
      format: "avak-sync",
      version: 1,
      note: meta.notePath || "",
      updatedAt: new Date().toISOString(),
      cues,
    },
    null,
    2
  ) + "\n";
}

/** @param {string} rawText
 * @returns {AvakWordTuple[]} */
export function parseSrtOrVttToTuples(rawText) {
  const text = String(rawText || "").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  if (!text.trim()) return [];
  const blocks = text.split(/\n{2,}/);
  /** @type {AvakWordTuple[]} */
  const out = [];
  const sentState = { id: 0 };

  for (const block of blocks) {
    const lines = block
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    if (!lines.length) continue;
    if (/^WEBVTT/i.test(lines[0]) || /^NOTE\b/i.test(lines[0])) continue;

    let tsLineIdx = lines.findIndex((l) => l.includes("-->"));
    if (tsLineIdx < 0) continue;

    const tsLine = lines[tsLineIdx];
    const parts = tsLine.split("-->");
    if (parts.length < 2) continue;
    const startSec = parseSubtitleTimestamp(parts[0]);
    const endRaw = parts[1].trim().split(/\s+/)[0];
    const endSec = parseSubtitleTimestamp(endRaw);
    if (!Number.isFinite(startSec)) continue;

    const bodyLines = lines.slice(tsLineIdx + 1);
    const cueText = bodyLines
      .join(" ")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!cueText) continue;

    const safeEnd = Number.isFinite(endSec) && endSec > startSec + 0.05 ? endSec : startSec + 1.5;
    appendDistributedWordTimings(out, cueText, startSec, safeEnd, sentState);
  }
  return out;
}

/** @param {string} rawText
 * @returns {AvakWordTuple[]} */
export function parseSyncJsonToTuples(rawText) {
  /** @type {AvakSyncJsonFile | unknown[] | null} */
  let parsed = null;
  try {
    const rawParsed = /** @type {unknown} */ (JSON.parse(String(rawText || "").replace(/^\uFEFF/, "")));
    parsed = /** @type {AvakSyncJsonFile | unknown[]} */ (rawParsed);
  } catch {
    return [];
  }
  if (!parsed) return [];

  /** @param {unknown[]} arr
   * @returns {AvakWordTuple[]} */
  const normalizeTupleList = (arr) => {
    /** @type {AvakWordTuple[]} */
    const res = [];
    for (const item of arr) {
      if (!Array.isArray(item)) continue;
      const t = /** @type {unknown[]} */ (item);
      if (t.length < 3 || !String(t[0] || "").trim()) continue;
      res.push([
        String(t[0]).trim(),
        Math.max(0, Math.round(Number(t[1]) || 0)),
        Math.max(0, Math.round(Number(t[2]) || 0)),
        Math.max(0, Math.round(Number(t[3]) || 0)),
      ]);
    }
    return res;
  };

  if (Array.isArray(parsed)) {
    return normalizeTupleList(parsed);
  }

  if (Array.isArray(parsed.cues)) {
    /** @type {AvakWordTuple[]} */
    const out = [];
    const sentState = { id: 0 };
    for (const cue of parsed.cues) {
      if (!cue || typeof cue !== "object") continue;
      const cStart = Number(cue.start);
      const cEnd = Number(cue.end);
      const cueText = String(cue.text || "").trim();
      const cueWords = Array.isArray(cue.words) ? cue.words : null;

      let useExactWords = false;
      if (cueWords && cueWords.length && cueText) {
        const wordsNorm = cueWords
          .map((w) => normalizeSyncWordToken(Array.isArray(w) ? /** @type {unknown[]} */ (w)[0] : ""))
          .filter(Boolean)
          .join(" ");
        const textNorm = cueText.split(/\s+/).map(normalizeSyncWordToken).filter(Boolean).join(" ");
        if (wordsNorm && wordsNorm === textNorm) {
          useExactWords = true;
        }
      } else if (cueWords && cueWords.length && !cueText) {
        useExactWords = true;
      }

      if (useExactWords && cueWords) {
        const sid = sentState.id++;
        for (const rawW of cueWords) {
          if (!Array.isArray(rawW)) continue;
          const w = /** @type {unknown[]} */ (rawW);
          if (!String(w[0] || "").trim()) continue;
          const sCs = Math.max(0, Math.round(Number(w[1]) || 0));
          const eCs = Math.max(sCs + 5, Math.round(Number(w[2]) || sCs + 20));
          out.push([String(w[0]).trim(), sCs, eCs, sid]);
        }
      } else if (cueText && Number.isFinite(cStart)) {
        const safeEnd = Number.isFinite(cEnd) && cEnd > cStart + 0.05 ? cEnd : cStart + 1.5;
        appendDistributedWordTimings(out, cueText, cStart, safeEnd, sentState);
      }
    }
    return out;
  }

  if (Array.isArray(parsed.w)) {
    return normalizeTupleList(parsed.w);
  }
  return [];
}

/** @param {string} rawText
 * @param {string} [fileName]
 * @returns {AvakWordTuple[]} */
export function parseAnySyncFileContent(rawText, fileName = "") {
  const cleanName = String(fileName || "").toLowerCase();
  const trimmed = String(rawText || "").replace(/^\uFEFF/, "").trim();
  if (!trimmed) return [];
  if (cleanName.endsWith(".json") || trimmed.startsWith("{") || trimmed.startsWith("[")) {
    const res = parseSyncJsonToTuples(trimmed);
    if (res.length) return res;
  }
  return parseSrtOrVttToTuples(trimmed);
}

/** @param {string} a
 * @param {string} b
 * @returns {boolean} */
export function fuzzySyncWordMatch(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  // Allow minor typo / spacing / Persian suffix differences on words >= 4 chars
  const minL = Math.min(a.length, b.length);
  const maxL = Math.max(a.length, b.length);
  if (minL < 4 || maxL - minL > 2) return false;
  if (a.startsWith(b) || b.startsWith(a)) return true;
  let diff = 0;
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i++;
      j++;
    } else {
      diff++;
      if (diff > 1) return false;
      if (a.length > b.length) i++;
      else if (b.length > a.length) j++;
      else { i++; j++; }
    }
  }
  diff += (a.length - i) + (b.length - j);
  return diff <= 1;
}
