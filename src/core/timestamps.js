import { formatSecondsClock, parseTimeTokenToSeconds } from "../utils/time.js";

export const AVAK_LRI = "\u2066";

export const AVAK_PDI = "\u2069";

export const AVAK_RLM = "\u200F";

/** @param {number} seconds
 * @param {AvakMediaMeta | null} [_sourceMeta]
 * @returns {string} */
export function buildTimestampMarkdown(seconds) {
  const sec = Math.max(0, Math.floor(Number(seconds) || 0));
  return `[${formatSecondsClock(sec)}]`;
}

/** @param {string | null | undefined} text
 * @returns {boolean} */
export function hasAvakTimestamps(text) {
  const s = String(text || "");
  if (!s) return false;
  if (/\u200F?\u2066?\[\u2066?(?:▶\s*)?\d{1,2}:\d{2}(?::\d{2})?\u2069?\]\(obsidian:\/\/avak-play\?[^)]+\)\u2069?/.test(s)) {
    return true;
  }
  return /(?:^|[^[])\u200F?\u2066?\[\u2066?(?:▶\s*)?\d{1,2}:\d{2}(?::\d{2})?\u2069?\]\u2069?(?!\]|\()/.test(s);
}

/** @param {string | null | undefined} text
 * @param {number} deltaSec
 * @returns {{ text: string; updated: number }} */
export function shiftAvakTimestamps(text, deltaSec) {
  const input = String(text || "");
  const delta = Math.round(Number(deltaSec) || 0);
  if (!input || delta === 0) return { text: input, updated: 0 };

  let updated = 0;

  // 1) Legacy clickable link timestamps: [▶ 01:20](obsidian://avak-play?t=80&...)
  const linkRe = /(\u200F?\u2066?\[\u2066?(?:▶\s*)?)(\d{1,2}:\d{2}(?::\d{2})?)(\u2069?\]\(obsidian:\/\/avak-play\?)([^)]+)(\)\u2069?)/g;
  let out = input.replace(linkRe, (/** @type {string} */ full, /** @type {string} */ pre, /** @type {string} */ clockStr, /** @type {string} */ mid, /** @type {string} */ query, /** @type {string} */ post) => {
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
  const plainRe = /(^|[^[])(\u200F?\u2066?\[\u2066?(?:▶\s*)?)(\d{1,2}:\d{2}(?::\d{2})?)(\u2069?\]\u2069?)(?!\]|\()/g;
  out = out.replace(plainRe, (/** @type {string} */ full, /** @type {string} */ lead, /** @type {string} */ _pre, /** @type {string} */ clockStr) => {
    const baseSec = parseTimeTokenToSeconds(clockStr);
    if (!Number.isFinite(baseSec)) return full;
    const nextSec = Math.max(0, baseSec + delta);
    updated++;
    return `${lead}[${formatSecondsClock(nextSec)}]`;
  });

  return { text: out, updated };
}

/** @param {string | null | undefined} text
 * @returns {{ text: string; removed: number }} */
export function stripAvakTimestamps(text) {
  const input = String(text || "");
  if (!input) return { text: "", removed: 0 };
  let removed = 0;
  const linkRe = /\u200F?\u2066?\[\u2066?(?:▶\s*)?\d{1,2}:\d{2}(?::\d{2})?\u2069?\]\(obsidian:\/\/avak-play\?[^)]+\)\u2069?[ \t]*/g;
  const plainRe = /(^|[^[])\u200F?\u2066?\[\u2066?(?:▶\s*)?\d{1,2}:\d{2}(?::\d{2})?\u2069?\]\u2069?(?!\]|\()[ \t]*/g;
  const eol = input.includes("\r\n") ? "\r\n" : "\n";
  const cleanedLines = input.split(/\r?\n/).map((line) => {
    let lineRemoved = 0;
    let next = line.replace(linkRe, () => {
      lineRemoved++;
      return "";
    });
    next = next.replace(plainRe, (/** @type {string} */ _m, /** @type {string} */ lead) => {
      lineRemoved++;
      return lead;
    });
    if (lineRemoved > 0) {
      removed += lineRemoved;
      const indentMatch = next.match(/^[ \t]*/);
      const indent = indentMatch ? indentMatch[0] : "";
      const body = next.slice(indent.length).replace(/[ \t]{2,}/g, " ").replace(/[ \t]+$/g, "");
      next = body ? indent + body : "";
    }
    return next;
  });
  return { text: cleanedLines.join(eol), removed };
}
