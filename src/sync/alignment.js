import { fuzzySyncWordMatch } from "./subtitle-formats.js";
import { normalizeSyncWordToken } from "./word-timings.js";
import { parseTimeTokenToSeconds } from "../utils/time.js";

/** @param {string} docText
 * @returns {AvakSyncToken[]} */
export function tokenizeMarkdownForSync(docText) {
  const text = String(docText || "");
  if (!text) return [];

  let scanStart = 0;
  const fmMatch = text.match(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/);
  if (fmMatch) scanStart = fmMatch[0].length;

  /** @type {Array<[number, number]>} */
  const skipSpans = [];
  const linkRe = /\u200F?\u2066?\[\u2066?(?:▶\s*)?\d{1,2}:\d{2}(?::\d{2})?\u2069?\]\(obsidian:\/\/avak-play\?[^)]+\)\u2069?/g;
  const plainRe = /(^|[^[])(\u200F?\u2066?\[\u2066?(?:▶\s*)?\d{1,2}:\d{2}(?::\d{2})?\u2069?\]\u2069?)(?!\]|\()/g;
  let m;
  while ((m = linkRe.exec(text)) !== null) {
    if (m.index >= scanStart) skipSpans.push([m.index, m.index + m[0].length]);
  }
  while ((m = plainRe.exec(text)) !== null) {
    const start = m.index + (m[1] ? m[1].length : 0);
    if (start >= scanStart) skipSpans.push([start, start + m[2].length]);
  }
  skipSpans.sort((a, b) => a[0] - b[0]);

  /** @type {AvakSyncToken[]} */
  const tokens = [];
  const wordRe = /[\p{L}\p{N}\p{M}]+(?:['’\u200C][\p{L}\p{N}\p{M}]+)*/gu;
  wordRe.lastIndex = scanStart;
  let skipIdx = 0;
  while ((m = wordRe.exec(text)) !== null) {
    const from = m.index;
    const to = from + m[0].length;
    while (skipIdx < skipSpans.length && skipSpans[skipIdx][1] <= from) skipIdx++;
    if (skipIdx < skipSpans.length && from < skipSpans[skipIdx][1] && to > skipSpans[skipIdx][0]) {
      continue;
    }
    const norm = normalizeSyncWordToken(m[0]);
    if (norm) {
      tokens.push({ norm, from, to });
    }
  }
  return tokens;
}

/** @param {AvakAlignedWord[]} aligned
 * @returns {AvakAlignedWord[]} */
export function finalizeAlignedSpans(aligned) {
  if (!Array.isArray(aligned) || !aligned.length) return [];
  aligned.sort((a, b) => a.s - b.s || a.tokIdx - b.tokIdx);

  // Ensure smooth monotonic end times so binary search & transitions never flicker
  for (let i = 0; i < aligned.length; i++) {
    const cur = aligned[i];
    if (i + 1 < aligned.length) {
      const next = aligned[i + 1];
      if (next.s > cur.e && next.s - cur.e <= 1.8) {
        cur.e = next.s;
      }
    }
    if (cur.e <= cur.s) cur.e = cur.s + 0.2;
  }

  /** @type {Map<number, { from: number; to: number; firstTok: number; lastTok: number }>} */
  const sentBounds = new Map();
  for (const item of aligned) {
    const prev = sentBounds.get(item.sid);
    if (!prev) {
      sentBounds.set(item.sid, {
        from: item.from,
        to: item.to,
        firstTok: item.tokIdx,
        lastTok: item.tokIdx,
      });
    } else if (item.from >= prev.from && item.to - prev.from < 900) {
      prev.to = Math.max(prev.to, item.to);
      prev.lastTok = Math.max(prev.lastTok, item.tokIdx);
    }
  }

  for (const item of aligned) {
    const b = sentBounds.get(item.sid);
    item.sf = b ? b.from : item.from;
    item.st = b ? b.to : item.to;
    item.sFirstTok = b ? b.firstTok : item.tokIdx;
    item.sLastTok = b ? b.lastTok : item.tokIdx;
  }
  return aligned;
}

/** @param {string} docText
 * @param {AvakSyncToken[]} docTokens
 * @param {number} [mediaDurationSec]
 * @returns {AvakAlignedWord[]} */
export function buildAlignedFromMarkdownTimestamps(docText, docTokens, mediaDurationSec = 0) {
  const text = String(docText || "");
  if (!text || !Array.isArray(docTokens) || !docTokens.length) return [];

  let scanStart = 0;
  const fmMatch = text.match(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/);
  if (fmMatch) scanStart = fmMatch[0].length;

  /** @type {Array<{ pos: number; sec: number }>} */
  const markers = [];
  const linkRe = /\u200F?\u2066?\[\u2066?(?:▶\s*)?(\d{1,2}:\d{2}(?::\d{2})?)\u2069?\]\(obsidian:\/\/avak-play\?([^)]+)\)\u2069?/g;
  const plainRe = /(^|[^[])(\u200F?\u2066?\[\u2066?(?:▶\s*)?(\d{1,2}:\d{2}(?::\d{2})?)\u2069?\]\u2069?)(?!\]|\()/g;
  let m;
  while ((m = linkRe.exec(text)) !== null) {
    if (m.index < scanStart) continue;
    const tMatch = m[2].match(/(?:^|&)t=(\d+(?:\.\d+)?)/);
    const sec = tMatch ? parseFloat(tMatch[1]) : parseTimeTokenToSeconds(m[1]);
    if (Number.isFinite(sec)) markers.push({ pos: m.index + m[0].length, sec: Math.max(0, sec) });
  }
  while ((m = plainRe.exec(text)) !== null) {
    const start = m.index + (m[1] ? m[1].length : 0);
    if (start < scanStart) continue;
    const sec = parseTimeTokenToSeconds(m[3]);
    if (Number.isFinite(sec)) markers.push({ pos: start + m[2].length, sec: Math.max(0, sec) });
  }
  if (!markers.length) return [];
  markers.sort((a, b) => a.pos - b.pos);

  /** @type {AvakAlignedWord[]} */
  const aligned = [];
  let sentId = 0;
  for (let i = 0; i < markers.length; i++) {
    const mStart = markers[i].pos;
    const mEnd = i + 1 < markers.length ? markers[i + 1].pos : text.length;
    /** @type {Array<{ tok: AvakSyncToken; idx: number }>} */
    const segTokens = [];
    for (let t = 0; t < docTokens.length; t++) {
      const tok = docTokens[t];
      if (tok.from >= mStart && tok.to <= mEnd) {
        segTokens.push({ tok, idx: t });
      }
    }
    if (!segTokens.length) continue;

    const s0 = markers[i].sec;
    const nextSec = i + 1 < markers.length ? markers[i + 1].sec : (mediaDurationSec > s0 + 0.5 ? mediaDurationSec : s0 + Math.max(2, segTokens.length * 0.36));
    const span = Math.max(0.4, nextSec > s0 ? (nextSec - s0) : Math.max(2, segTokens.length * 0.36));

    const weights = segTokens.map((x) => Math.max(2, x.tok.norm.length));
    const wSum = weights.reduce((a, b) => a + b, 0) || 1;
    let acc = 0;
    for (let k = 0; k < segTokens.length; k++) {
      const { tok, idx } = segTokens[k];
      const f0 = acc / wSum;
      acc += weights[k];
      const f1 = acc / wSum;
      const ws = s0 + span * f0;
      const we = Math.max(ws + 0.08, s0 + span * f1);
      aligned.push({ s: ws, e: we, sid: sentId, from: tok.from, to: tok.to, tokIdx: idx });

      // Split sentence on sentence punctuation or line break right after this token
      const afterSlice = text.slice(tok.to, Math.min(text.length, tok.to + 4));
      if (/^[.?!؟!]|\n/.test(afterSlice) && k < segTokens.length - 1) {
        sentId++;
      }
    }
    sentId++;
  }
  return finalizeAlignedSpans(aligned);
}

/** @param {HTMLElement} previewEl
 * @param {number} [mediaDurationSec]
 * @returns {{ tokens: AvakSyncToken[]; aligned: AvakAlignedWord[] }} */
export function buildReadingViewAlignedFromPills(previewEl, mediaDurationSec = 0) {
  if (!previewEl) return { tokens: [], aligned: [] };
  /** @type {AvakSyncToken[]} */
  const tokens = [];
  /** @type {Array<{ tokStart: number; sec: number }>} */
  const markers = [];
  try {
    const walker = document.createTreeWalker(previewEl, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    const wordRe = /[\p{L}\p{N}\p{M}]+(?:['’\u200C][\p{L}\p{N}\p{M}]+)*/gu;
    let node;
    while ((node = walker.nextNode())) {
      if (node.nodeType === 1) {
        const elNode = /** @type {HTMLElement} */ (node);
        if (elNode.classList?.contains("vt-ts-pill") || elNode.classList?.contains("vt-ts-link")) {
          const secAttr = elNode.dataset?.avakSec;
          let sec = secAttr !== undefined ? parseFloat(secAttr) : NaN;
          if (!Number.isFinite(sec)) sec = parseTimeTokenToSeconds(elNode.textContent || "");
          if (Number.isFinite(sec)) {
            markers.push({ tokStart: tokens.length, sec: Math.max(0, sec) });
          }
        }
        continue;
      }
      const val = node.nodeValue;
      if (!val || !val.trim()) continue;
      const p = node.parentElement;
      if (!p || p.closest(".frontmatter-container, .metadata-container, .vt-ts-pill, .vt-ts-link, code, pre, script, style")) {
        continue;
      }
      wordRe.lastIndex = 0;
      let m;
      while ((m = wordRe.exec(val)) !== null) {
        const norm = normalizeSyncWordToken(m[0]);
        if (norm) {
          tokens.push({ norm, from: m.index, to: m.index + m[0].length, node, rawAfter: val.slice(m.index + m[0].length, m.index + m[0].length + 2) });
        }
      }
    }
  } catch { /* ignored */ }

  if (!markers.length || !tokens.length) return { tokens, aligned: [] };

  const aligned = [];
  let sentId = 0;
  for (let i = 0; i < markers.length; i++) {
    const startIdx = markers[i].tokStart;
    const endIdx = i + 1 < markers.length ? markers[i + 1].tokStart : tokens.length;
    if (endIdx <= startIdx) continue;
    const count = endIdx - startIdx;
    const s0 = markers[i].sec;
    const nextSec = i + 1 < markers.length ? markers[i + 1].sec : (mediaDurationSec > s0 + 0.5 ? mediaDurationSec : s0 + Math.max(2, count * 0.36));
    const span = Math.max(0.4, nextSec > s0 ? (nextSec - s0) : Math.max(2, count * 0.36));

    let wSum = 0;
    for (let k = startIdx; k < endIdx; k++) wSum += Math.max(2, tokens[k].norm.length);
    wSum = wSum || 1;

    let acc = 0;
    for (let k = startIdx; k < endIdx; k++) {
      const tok = tokens[k];
      const f0 = acc / wSum;
      acc += Math.max(2, tok.norm.length);
      const f1 = acc / wSum;
      const ws = s0 + span * f0;
      const we = Math.max(ws + 0.08, s0 + span * f1);
      aligned.push({ s: ws, e: we, sid: sentId, from: tok.from, to: tok.to, tokIdx: k });
      if (/^[.?!؟!]/.test(tok.rawAfter || "") && k < endIdx - 1) sentId++;
    }
    sentId++;
  }
  return { tokens, aligned: finalizeAlignedSpans(aligned) };
}

/** @param {AvakWordTuple[]} tuples
 * @param {AvakSyncToken[]} docTokens
 * @returns {AvakAlignedWord[]} */
export function alignTimedWordsToTokens(tuples, docTokens) {
  if (!Array.isArray(tuples) || !tuples.length || !Array.isArray(docTokens) || !docTokens.length) {
    return [];
  }

  const timedNorms = tuples.map((t) => normalizeSyncWordToken(t[0]));
  const totalDoc = docTokens.length;
  const totalTimed = tuples.length;

  // 1) Find starting anchor in document (handles added headings/intro paragraphs)
  let docIdx = 0;
  let foundStart = false;
  const probeLimit = Math.min(totalTimed, 20);
  for (let p = 0; p < probeLimit && !foundStart; p++) {
    const w0 = timedNorms[p];
    if (!w0) continue;
    const w1 = p + 1 < totalTimed ? timedNorms[p + 1] : "";
    for (let j = 0; j < totalDoc; j++) {
      if (!fuzzySyncWordMatch(docTokens[j].norm, w0)) continue;
      if (!w1 || (j + 1 < totalDoc && fuzzySyncWordMatch(docTokens[j + 1].norm, w1))) {
        docIdx = Math.max(0, j - p);
        foundStart = true;
        break;
      }
    }
  }

  // 2) Collect reliable matched anchors across the document (supports edits, deletions, rewrites)
  /** @type {Array<{ s: number; e: number; sid: number; from: number; to: number; tokIdx: number }>} */
  const anchors = [];
  const LOOKAHEAD_DOC = 32;
  const LOOKAHEAD_TIMED = 20;

  let tIdx = 0;
  while (tIdx < totalTimed && docIdx < totalDoc) {
    const targetNorm = timedNorms[tIdx];
    if (!targetNorm) {
      tIdx++;
      continue;
    }
    const nextTargetNorm = tIdx + 1 < totalTimed ? timedNorms[tIdx + 1] : "";

    let matchedDoc = -1;
    let fuzzyFallback = -1;
    const maxDoc = Math.min(totalDoc, docIdx + LOOKAHEAD_DOC);

    // Prefer exact match with bigram confirmation to avoid false matches on short Persian stop words
    for (let j = docIdx; j < maxDoc; j++) {
      const dNorm = docTokens[j].norm;
      if (dNorm === targetNorm) {
        const isShort = targetNorm.length <= 2;
        const bigramOk = !nextTargetNorm || (j + 1 < totalDoc && fuzzySyncWordMatch(docTokens[j + 1].norm, nextTargetNorm));
        if (!isShort || j - docIdx <= 3 || bigramOk) {
          matchedDoc = j;
          break;
        }
        if (fuzzyFallback === -1) fuzzyFallback = j;
      } else if (fuzzyFallback === -1 && fuzzySyncWordMatch(dNorm, targetNorm)) {
        fuzzyFallback = j;
      }
    }
    if (matchedDoc === -1 && fuzzyFallback !== -1 && (fuzzyFallback - docIdx <= 10 || targetNorm.length >= 4)) {
      matchedDoc = fuzzyFallback;
    }

    if (matchedDoc !== -1) {
      const tuple = tuples[tIdx];
      const tok = docTokens[matchedDoc];
      anchors.push({
        s: tuple[1] / 100,
        e: Math.max(tuple[1] / 100 + 0.08, tuple[2] / 100),
        sid: tuple[3] || 0,
        from: tok.from,
        to: tok.to,
        tokIdx: matchedDoc,
        tIdx,
      });
      docIdx = matchedDoc + 1;
      tIdx++;
      continue;
    }

    // Try advancing timed stream to resync with current document word
    let resynced = false;
    const maxT = Math.min(totalTimed, tIdx + LOOKAHEAD_TIMED);
    for (let k = tIdx + 1; k < maxT; k++) {
      if (timedNorms[k] && fuzzySyncWordMatch(timedNorms[k], docTokens[docIdx].norm)) {
        tIdx = k;
        resynced = true;
        break;
      }
    }
    if (!resynced) {
      // If user rewrote a whole sentence, advance both pointers gently so we find the next common sentence
      if (tIdx + 1 < totalTimed && docIdx + 1 < totalDoc) {
        let bestPair = null;
        const scanT = Math.min(totalTimed, tIdx + 24);
        const scanD = Math.min(totalDoc, docIdx + 24);
        for (let k = tIdx + 1; k < scanT && !bestPair; k++) {
          const wk = timedNorms[k];
          if (!wk || wk.length < 3) continue;
          const wk1 = k + 1 < totalTimed ? timedNorms[k + 1] : "";
          for (let j = docIdx + 1; j < scanD; j++) {
            if (fuzzySyncWordMatch(docTokens[j].norm, wk) && (!wk1 || (j + 1 < totalDoc && fuzzySyncWordMatch(docTokens[j + 1].norm, wk1)))) {
              bestPair = { k, j };
              break;
            }
          }
        }
        if (bestPair) {
          tIdx = bestPair.k;
          docIdx = bestPair.j;
          continue;
        }
      }
      tIdx++;
    }
  }

  if (!anchors.length) return [];

  // 3) Smart Anchor Interpolation: distribute time smoothly across any edited/rewritten words between anchors!
  /** @type {AvakAlignedWord[]} */
  const aligned = [];
  /** @param {number} startTok
   * @param {number} endTok
   * @param {number} startSec
   * @param {number} endSec
   * @param {number} baseSid */
  const pushInterpolatedRange = (startTok, endTok, startSec, endSec, baseSid) => {
    if (endTok < startTok) return;
    const count = endTok - startTok + 1;
    const s0 = Math.max(0, startSec);
    const span = Math.max(0.12 * count, endSec - s0);
    let wSum = 0;
    for (let idx = startTok; idx <= endTok; idx++) {
      wSum += Math.max(2, docTokens[idx].norm.length);
    }
    wSum = wSum || 1;
    let acc = 0;
    for (let idx = startTok; idx <= endTok; idx++) {
      const tok = docTokens[idx];
      const f0 = acc / wSum;
      acc += Math.max(2, tok.norm.length);
      const f1 = acc / wSum;
      const ws = s0 + span * f0;
      const we = Math.max(ws + 0.06, s0 + span * f1);
      aligned.push({
        s: ws,
        e: we,
        sid: baseSid,
        from: tok.from,
        to: tok.to,
        tokIdx: idx,
      });
    }
  };

  // Leading edited words right before first anchor (if within reasonable gap)
  const firstA = anchors[0];
  if (firstA.tokIdx > 0 && firstA.tokIdx <= 12 && firstA.s > 0.15) {
    const leadSpan = Math.min(firstA.s, firstA.tokIdx * 0.36);
    pushInterpolatedRange(0, firstA.tokIdx - 1, Math.max(0, firstA.s - leadSpan), firstA.s, firstA.sid);
  }

  for (let i = 0; i < anchors.length; i++) {
    const cur = anchors[i];
    aligned.push({
      s: cur.s,
      e: cur.e,
      sid: cur.sid,
      from: cur.from,
      to: cur.to,
      tokIdx: cur.tokIdx,
    });

    if (i + 1 < anchors.length) {
      const next = anchors[i + 1];
      const gapStart = cur.tokIdx + 1;
      const gapEnd = next.tokIdx - 1;
      if (gapEnd >= gapStart && (gapEnd - gapStart + 1) <= 80 && next.s > cur.s) {
        const tStart = Math.min(cur.e, next.s - 0.05);
        pushInterpolatedRange(gapStart, gapEnd, Math.max(cur.s, tStart), next.s, cur.sid);
      }
    }
  }

  // Trailing edited words right after last anchor
  const lastA = anchors[anchors.length - 1];
  const lastTupleEnd = tuples[totalTimed - 1][2] / 100;
  const tailCount = totalDoc - 1 - lastA.tokIdx;
  if (tailCount > 0 && tailCount <= 25) {
    const estEnd = Math.max(lastTupleEnd, lastA.e + tailCount * 0.34);
    pushInterpolatedRange(lastA.tokIdx + 1, totalDoc - 1, lastA.e, estEnd, lastA.sid);
  }

  return finalizeAlignedSpans(aligned);
}

/** @param {AvakAlignedWord[]} aligned
 * @param {number} sec
 * @returns {AvakAlignedWord | null} */
export function findActiveAlignedWord(aligned, sec) {
  if (!aligned || !aligned.length) return null;
  let lo = 0;
  let hi = aligned.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (aligned[mid].s <= sec + 0.06) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (best < 0) return null;
  const item = aligned[best];
  if (sec > item.e + 2.5) return null;
  return item;
}
