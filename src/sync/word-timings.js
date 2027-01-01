export const AVAK_SYNC_TIMINGS_LS_KEY = "avak:sync-timings-v1";

export const AVAK_SYNC_SENTENCE_END_RE = /[.?!؟!]+$|\n$/;

/** @param {unknown} raw
 * @returns {string} */
export function normalizeSyncWordToken(raw) {
  return String(raw || "")
    .replace(/[\u064B-\u065F\u0670\u200C\u200E\u200F\u2066-\u2069]|\u200D/g, "")
    .replace(/ي/g, "ی")
    .replace(/ك/g, "ک")
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "")
    .toLowerCase();
}

/** @param {AvakWordTuple[]} targetArr
 * @param {string} text
 * @param {number} startSec
 * @param {number} endSec
 * @param {{ id: number }} sentState */
export function appendDistributedWordTimings(targetArr, text, startSec, endSec, sentState) {
  const clean = String(text || "").trim();
  if (!clean) return;
  const words = clean.split(/\s+/).filter(Boolean);
  if (!words.length) return;

  const s0 = Math.max(0, Number(startSec) || 0);
  const minDur = Math.max(0.2, words.length * 0.14);
  const s1 = Number.isFinite(endSec) && endSec > s0 + 0.08 ? endSec : (s0 + Math.max(minDur, words.length * 0.34));
  const totalSpan = Math.max(0.15, s1 - s0);

  const weights = words.map((w) => Math.max(2, normalizeSyncWordToken(w).length || w.length));
  const weightSum = weights.reduce((a, b) => a + b, 0) || 1;

  let acc = 0;
  for (let i = 0; i < words.length; i++) {
    const rawW = words[i];
    const frac0 = acc / weightSum;
    acc += weights[i];
    const frac1 = acc / weightSum;
    const wStart = s0 + totalSpan * frac0;
    const wEnd = Math.max(wStart + 0.05, s0 + totalSpan * frac1);
    const norm = normalizeSyncWordToken(rawW);
    if (norm) {
      targetArr.push([
        rawW.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "") || rawW,
        Math.round(wStart * 100),
        Math.round(wEnd * 100),
        sentState.id,
      ]);
    }
    if (AVAK_SYNC_SENTENCE_END_RE.test(rawW) && i < words.length - 1) {
      sentState.id++;
    }
  }
  sentState.id++;
}

/** @param {AvakWordTuple[]} targetArr
 * @param {AvakTimedWord[]} timedWords
 * @param {number} baseOffsetSec
 * @param {number} fallbackStartSec
 * @param {number} fallbackEndSec
 * @param {{ id: number }} sentState
 * @returns {boolean} */
export function appendExactWordTimings(targetArr, timedWords, baseOffsetSec, fallbackStartSec, fallbackEndSec, sentState) {
  if (!Array.isArray(timedWords) || !timedWords.length) return false;
  let added = 0;
  let prevEnd = Math.max(0, Number(fallbackStartSec) || 0);

  for (let i = 0; i < timedWords.length; i++) {
    const item = timedWords[i];
    const rawText = String(item?.word ?? item?.text ?? "").trim();
    if (!rawText) continue;

    const subWords = rawText.split(/\s+/).filter(Boolean);
    const rawStartVal = (item.start !== undefined && item.start !== null) ? item.start : item.startSec;
    const rawEndVal = (item.end !== undefined && item.end !== null) ? item.end : item.endSec;
    const rawStart = (rawStartVal !== undefined && rawStartVal !== null && rawStartVal !== "") ? Number(rawStartVal) : NaN;
    const rawEnd = (rawEndVal !== undefined && rawEndVal !== null && rawEndVal !== "") ? Number(rawEndVal) : NaN;

    let wStart = Number.isFinite(rawStart) ? Math.max(0, baseOffsetSec + rawStart) : prevEnd;
    if (wStart < prevEnd - 0.15 && prevEnd > 0) wStart = prevEnd;

    let wEnd;
    if (Number.isFinite(rawEnd) && rawEnd > (Number.isFinite(rawStart) ? rawStart : 0)) {
      wEnd = Math.max(wStart + 0.06, baseOffsetSec + rawEnd);
    } else {
      const nextItem = timedWords[i + 1];
      const nextVal = nextItem ? ((nextItem.start !== undefined && nextItem.start !== null) ? nextItem.start : nextItem.startSec) : null;
      const nextRawStart = (nextVal !== undefined && nextVal !== null && nextVal !== "") ? Number(nextVal) : NaN;
      if (Number.isFinite(nextRawStart) && (baseOffsetSec + nextRawStart) > wStart + 0.04) {
        wEnd = Math.min(wStart + 1.4, baseOffsetSec + nextRawStart);
      } else {
        wEnd = Math.max(wStart + 0.18, Math.min(wStart + 0.65, Number.isFinite(fallbackEndSec) && fallbackEndSec > wStart ? fallbackEndSec : wStart + 0.34));
      }
    }

    if (added > 0 && wStart - prevEnd > 1.15) {
      sentState.id++;
    }

    if (subWords.length === 1) {
      const norm = normalizeSyncWordToken(subWords[0]);
      if (norm) {
        targetArr.push([
          subWords[0].replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "") || subWords[0],
          Math.round(wStart * 100),
          Math.round(wEnd * 100),
          sentState.id,
        ]);
        added++;
      }
      if (AVAK_SYNC_SENTENCE_END_RE.test(subWords[0]) && i < timedWords.length - 1) {
        sentState.id++;
      }
    } else {
      appendDistributedWordTimings(targetArr, rawText, wStart, wEnd, sentState);
      added += subWords.length;
    }
    prevEnd = Math.max(prevEnd, wEnd);
  }

  if (added > 0) sentState.id++;
  return added > 0;
}
