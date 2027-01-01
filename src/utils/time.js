/** @param {unknown} str
 * @returns {string} */
export function normalizeDigitsToWestern(str) {
  return String(str || "")
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660));
}

/** @param {unknown} raw
 * @returns {number} */
export function parseTimeTokenToSeconds(raw) {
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

/** @param {number} sec
 * @returns {string} */
export function formatSecondsClock(sec) {
  const total = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

/** @param {number} sec
 * @param {boolean} [fa]
 * @returns {string} */
export function formatSecondsReadable(sec, fa = true) {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  if (m === 0) return fa ? `${s} ثانیه` : `${s}s`;
  return formatSecondsClock(s);
}

/** @param {string} text
 * @param {boolean} [fallbackFa]
 * @returns {boolean} */
export function isRtlText(text, fallbackFa = true) {
  const t = String(text || "").trim();
  if (!t) return fallbackFa;
  const firstAlpha = t.match(/[\p{L}\p{N}]/u);
  if (!firstAlpha) return fallbackFa;
  return /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/.test(firstAlpha[0]);
}

/** @param {string} a
 * @param {string} b
 * @returns {number} */
export function compareSemver(a, b) {
  const pa = String(a || "").replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
  const pb = String(b || "").replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

/** @param {number} sec
 * @param {boolean} [fa]
 * @returns {string} */
export function formatEstimateDuration(sec, fa = true) {
  const s = Math.max(1, Math.round(Number(sec) || 0));
  if (s < 60) return fa ? `~${s} ثانیه` : `~${s}s`;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const remS = s % 60;
  if (h > 0) {
    if (m === 0) return fa ? `~${h} ساعت` : `~${h}h`;
    return fa ? `~${h} ساعت و ${m} دقیقه` : `~${h}h ${m}m`;
  }
  if (m < 10 && remS >= 10) {
    return fa ? `~${m} دقیقه و ${remS} ثانیه` : `~${m}m ${remS}s`;
  }
  return fa ? `~${m} دقیقه` : `~${m}m`;
}
