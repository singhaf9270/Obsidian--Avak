export function stripFeedTrailingPeriods(rawText) {
  let s = String(rawText || "").trim();
  if (!s) return "";
  // Remove trailing single/multiple periods or Arabic/Persian full stops at end of live feed chunks
  s = s.replace(/[.]+$/g, "").trim();
  return s;
}

export function normalizePersianMatch(str) {
  return String(str || "")
    .replace(/ي/g, "ی")
    .replace(/ك/g, "ک")
    .replace(/\u200c/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export function removeLastWordFromString(str) {
  const s = String(str || "");
  if (!s.trim()) return "";
  return s.replace(/\s*\S+\s*$/, "").trimEnd();
}

export function applyRevisionWindow(previousText, nextText, maxWords) {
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
