import { MarkdownView } from "obsidian";
import { Decoration, EditorView } from "@codemirror/view";
import { StateEffect, StateField } from "@codemirror/state";
import { AVAK_HIGHLIGHT_COLORS, MEDIA_EXTENSIONS_RE } from "../constants/app.js";
import {
  alignTimedWordsToTokens,
  buildAlignedFromMarkdownTimestamps,
  buildReadingViewAlignedFromPills,
  finalizeAlignedSpans,
  findActiveAlignedWord,
  tokenizeMarkdownForSync,
} from "./alignment.js";
import { normalizeSyncWordToken } from "./word-timings.js";
import { safeNormalizePath } from "../utils/folder-filter.js";
import { parseTimeTokenToSeconds } from "../utils/time.js";

/** @param {string} [title]
 * @returns {string} */
function normalizeHighlightSectionKey(title = "") {
  let s = String(title || "").trim();
  if (!s) return "";
  const wiki = s.match(/^\[\[([^\]|]+)(?:\|[^\]]*)?\]\]$/);
  if (wiki) s = wiki[1].trim();
  return s.replace(/[*_`~]/g, "").trim().toLowerCase();
}

/** @param {string} [key]
 * @returns {string} */
function stripMediaExtKey(key = "") {
  return String(key || "").replace(MEDIA_EXTENSIONS_RE, "").trim();
}

/** @param {string} fullText
 * @param {string} sectionKey
 * @returns {{ start: number; end: number } | null} */
function findSectionRangeInMarkdown(fullText, sectionKey) {
  const text = String(fullText || "");
  const key = normalizeHighlightSectionKey(sectionKey);
  if (!text || !key) return null;
  const baseKey = stripMediaExtKey(key);

  let offset = 0;
  const fmMatch = text.match(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/);
  if (fmMatch) offset = fmMatch[0].length;

  const rest = text.slice(offset);
  const lineRe = /[^\r\n]*(?:\r?\n|$)/g;
  let m;
  let matchedLevel = 0;
  let secStart = -1;
  let secEnd = text.length;

  while ((m = lineRe.exec(rest)) !== null) {
    if (m[0].length === 0) break;
    const absStart = offset + m.index;
    const absEnd = absStart + m[0].length;
    const rawLine = m[0].replace(/\r?\n$/, "");
    const hMatch = rawLine.match(/^\s*(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (hMatch) {
      const level = hMatch[1].length;
      const hKey = normalizeHighlightSectionKey(hMatch[2]);
      const hBase = stripMediaExtKey(hKey);
      if (secStart < 0) {
        if (hKey === key || (baseKey && hBase === baseKey) || (baseKey && hKey === baseKey)) {
          matchedLevel = level;
          secStart = absEnd;
        }
      } else if (level <= matchedLevel) {
        secEnd = absStart;
        break;
      }
    }
  }

  if (secStart < 0 || secEnd <= secStart) return null;
  return { start: secStart, end: secEnd };
}

/** @param {HTMLElement} previewEl
 * @param {string} sectionKey
 * @returns {Element[] | null} */
function collectReadingViewSectionBlocks(previewEl, sectionKey) {
  const key = normalizeHighlightSectionKey(sectionKey);
  if (!previewEl || !key) return null;
  const baseKey = stripMediaExtKey(key);
  const sizer = previewEl.querySelector?.(".markdown-preview-sizer") || previewEl;
  const headings = Array.from(sizer.querySelectorAll("h1, h2, h3, h4, h5, h6"));
  let targetHeading = null;
  let targetLevel = 0;

  for (const h of headings) {
    const hKey = normalizeHighlightSectionKey(h.textContent || "");
    const hBase = stripMediaExtKey(hKey);
    if (hKey === key || (baseKey && hBase === baseKey) || (baseKey && hKey === baseKey)) {
      targetHeading = h;
      targetLevel = parseInt(h.tagName.slice(1), 10) || 6;
      break;
    }
  }
  if (!targetHeading) return null;

  let block = targetHeading;
  while (block && block.parentElement && block.parentElement !== sizer) {
    block = block.parentElement;
  }
  if (!block || block.parentElement !== sizer) return null;

  /** @type {Element[]} */
  const blocks = [];
  let cur = block.nextElementSibling;
  while (cur) {
    const hInside = cur.matches?.("h1, h2, h3, h4, h5, h6")
      ? cur
      : cur.querySelector?.("h1, h2, h3, h4, h5, h6");
    if (hInside) {
      const lv = parseInt(hInside.tagName.slice(1), 10) || 6;
      if (lv <= targetLevel) break;
    }
    blocks.push(cur);
    cur = cur.nextElementSibling;
  }
  return blocks.length ? blocks : null;
}

/** @param {Element[]} rootEls
 * @param {boolean} [includeMarkers]
 * @returns {{ tokens: AvakSyncToken[]; markers: Array<{ tokStart: number; sec: number }> }} */
function buildReadingViewTokensAndMarkers(rootEls, includeMarkers = false) {
  /** @type {AvakSyncToken[]} */
  const tokens = [];
  /** @type {Array<{ tokStart: number; sec: number }>} */
  const markers = [];
  const wordRe = /[\p{L}\p{N}\p{M}]+(?:['’\u200C][\p{L}\p{N}\p{M}]+)*/gu;
  const filter = includeMarkers
    ? (NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT)
    : NodeFilter.SHOW_TEXT;

  for (const root of rootEls) {
    try {
      const walker = document.createTreeWalker(root, filter);
      let node;
      while ((node = walker.nextNode())) {
        if (includeMarkers && node.nodeType === 1) {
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
            tokens.push({
              norm,
              from: m.index,
              to: m.index + m[0].length,
              node,
              rawAfter: val.slice(m.index + m[0].length, m.index + m[0].length + 2),
            });
          }
        }
      }
    } catch { /* ignored */ }
  }
  return { tokens, markers };
}

/** @param {Element[]} rootEls
 * @param {number} [mediaDurationSec]
 * @returns {{ tokens: AvakSyncToken[]; aligned: AvakAlignedWord[] }} */
function buildSectionReadingViewAlignedFromPills(rootEls, mediaDurationSec = 0) {
  const { tokens, markers } = buildReadingViewTokensAndMarkers(rootEls, true);
  if (!markers.length || !tokens.length) return { tokens, aligned: [] };

  /** @type {AvakAlignedWord[]} */
  const aligned = [];
  let sentId = 0;
  for (let i = 0; i < markers.length; i++) {
    const startIdx = markers[i].tokStart;
    const endIdx = i + 1 < markers.length ? markers[i + 1].tokStart : tokens.length;
    if (endIdx <= startIdx) continue;
    const count = endIdx - startIdx;
    const s0 = markers[i].sec;
    const nextSec = i + 1 < markers.length
      ? markers[i + 1].sec
      : (mediaDurationSec > s0 + 0.5 ? mediaDurationSec : s0 + Math.max(2, count * 0.36));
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

/** @param {string} [colorId] */
export function applyAvakHighlightColorToDom(colorId = "accent") {
  try {
    if (!document?.body) return;
    const valid = AVAK_HIGHLIGHT_COLORS.some((c) => c.id === colorId) ? colorId : "accent";
    if (valid === "accent") {
      delete document.body.dataset.avakHlColor;
    } else {
      document.body.dataset.avakHlColor = valid;
    }
  } catch { /* ignored */ }
}

/** @type {AvakSyncHighlightExtension | false | null} */
let _avakSyncHighlightExt = null;

/** @returns {AvakSyncHighlightExtension | false} */
export function getAvakSyncHighlightExtension() {
  if (_avakSyncHighlightExt !== null) return _avakSyncHighlightExt;
  try {
    if (!EditorView || !Decoration || !StateEffect || !StateField) {
      _avakSyncHighlightExt = false;
      return false;
    }

    const setHighlight = /** @type {import("@codemirror/state").StateEffectType<AvakSyncHighlightPayload | null>} */ (StateEffect.define());

    const field = StateField.define({
      create() {
        return Decoration.none;
      },
      update(decos, tr) {
        for (const e of tr.effects) {
          if (e.is(setHighlight)) {
            const payload = e.value;
            if (!payload || !Number.isFinite(payload.from) || !Number.isFinite(payload.to) || payload.to <= payload.from) {
              return Decoration.none;
            }
            const docLen = tr.state.doc.length;
            const from = Math.max(0, Math.min(docLen, payload.from));
            const to = Math.max(from, Math.min(docLen, payload.to));
            if (to <= from) return Decoration.none;
            const cls = payload.mode === "sentence"
              ? "vt-sync-hl vt-sync-hl-sentence"
              : "vt-sync-hl vt-sync-hl-word";
            return Decoration.set([Decoration.mark({ class: cls }).range(from, to)]);
          }
        }
        return decos.map(tr.changes);
      },
      provide: (f) => EditorView.decorations.from(f),
    });

    _avakSyncHighlightExt = { setHighlight, field };
    return _avakSyncHighlightExt;
  } catch {
    _avakSyncHighlightExt = false;
    return false;
  }
}

export class AvakPlaybackHighlighter {
  /** @param {ObsidianApp} app
   * @param {AvakPluginLike} plugin */
  constructor(app, plugin) {
    this.app = app;
    this.plugin = plugin;
    this.cacheNotePath = "";
    this.cacheSectionKey = "";
    this.cacheDocLen = -1;
    this.cacheDocSample = "";
    this.cacheTimingsRef = undefined;
    this.cacheMediaDur = 0;
    /** @type {AvakAlignedWord[]} */
    this.cacheAligned = [];
    /** @type {HTMLElement | null} */
    this.cacheRvEl = null;
    this.cacheRvSectionKey = "";
    this.cacheRvTimingsRef = undefined;
    this.cacheRvDur = 0;
    /** @type {AvakSyncToken[]} */
    this.cacheRvTokens = [];
    /** @type {AvakAlignedWord[]} */
    this.cacheRvAligned = [];
    /** @type {CmEditorView | null} */
    this.activeCmView = null;
    /** @type {HTMLElement[]} */
    this.activeRvMarks = [];
    this.lastAppliedKey = "";
    this.pendingFetchKey = "";
    this.lastReqNote = "";
    this.lastReqSection = "";
    this.lastReqSec = 0;
    this.lastReqDur = 0;
    /** @type {Map<string, AvakWordTuple[] | null>} */
    this.cachedTimingsByNote = new Map();
  }

  /** @param {string} [notePath] */
  invalidateNote(notePath = "") {
    const clean = safeNormalizePath(notePath || "");
    if (clean) {
      const prefix = `${clean}::`;
      for (const k of Array.from(this.cachedTimingsByNote.keys())) {
        if (k === clean || k.startsWith(prefix)) {
          this.cachedTimingsByNote.delete(k);
        }
      }
      if (this.cacheNotePath === clean) {
        this.cacheNotePath = "";
        this.cacheSectionKey = "";
        this.cacheAligned = [];
        this.cacheRvEl = null;
        this.cacheRvSectionKey = "";
        this.cacheRvAligned = [];
      }
    } else {
      this.cachedTimingsByNote.clear();
      this.cacheNotePath = "";
      this.cacheSectionKey = "";
      this.cacheAligned = [];
      this.cacheRvEl = null;
      this.cacheRvSectionKey = "";
      this.cacheRvAligned = [];
    }
  }

  clearReadingViewMarks() {
    if (!this.activeRvMarks.length) return;
    /** @type {Set<Node>} */
    const parentsToNormalize = new Set();
    for (const mark of this.activeRvMarks) {
      try {
        const parent = mark.parentNode;
        if (!parent) continue;
        while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
        mark.remove();
        parentsToNormalize.add(parent);
      } catch { /* ignored */ }
    }
    this.activeRvMarks = [];
    for (const p of parentsToNormalize) {
      try { p.normalize(); } catch { /* ignored */ }
    }
    this.cacheRvEl = null;
  }

  clear() {
    this.lastAppliedKey = "";
    const ext = getAvakSyncHighlightExtension();
    if (ext && this.activeCmView?.state && typeof this.activeCmView.dispatch === "function") {
      try {
        if (this.activeCmView.state.field(ext.field, false) !== undefined) {
          this.activeCmView.dispatch({ effects: [ext.setHighlight.of(null)] });
        }
      } catch { /* ignored */ }
    }
    this.activeCmView = null;
    this.clearReadingViewMarks();
  }

  /** @param {string} notePath
   * @returns {ObsidianMarkdownView | null} */
  findMarkdownViewForNote(notePath) {
    const clean = safeNormalizePath(notePath || "");
    const active = this.app?.workspace?.getActiveViewOfType?.(MarkdownView);
    if (active?.file?.path && (!clean || safeNormalizePath(active.file.path) === clean)) {
      return active;
    }
    if (!clean) return null;
    const leaves = this.app?.workspace?.getLeavesOfType?.("markdown") || [];
    for (const leaf of leaves) {
      if (leaf?.view instanceof MarkdownView && safeNormalizePath(leaf.view.file?.path || "") === clean) {
        return leaf.view;
      }
    }
    return null;
  }

  /** @param {HTMLElement} previewEl
   * @param {AvakWordTuple[] | null} tuples
   * @param {number} mediaDurationSec
   * @param {string} [sectionKey]
   * @returns {{ tokens: AvakSyncToken[]; aligned: AvakAlignedWord[] }} */
  ensureReadingViewAlignment(previewEl, tuples, mediaDurationSec, sectionKey = "") {
    const cleanSec = normalizeHighlightSectionKey(sectionKey);
    const roundedDur = Math.round(Number(mediaDurationSec) || 0);
    if (
      this.cacheRvEl === previewEl &&
      this.cacheRvSectionKey === cleanSec &&
      this.cacheRvTimingsRef === tuples &&
      (tuples || this.cacheRvDur === roundedDur) &&
      this.cacheRvAligned.length
    ) {
      return { tokens: this.cacheRvTokens, aligned: this.cacheRvAligned };
    }

    const sectionBlocks = cleanSec ? collectReadingViewSectionBlocks(previewEl, cleanSec) : null;
    const roots = sectionBlocks || [previewEl];

    /** @type {AvakSyncToken[]} */
    let tokens = [];
    /** @type {AvakAlignedWord[]} */
    let aligned = [];

    if (Array.isArray(tuples) && tuples.length) {
      const collected = buildReadingViewTokensAndMarkers(roots, false);
      tokens = collected.tokens;
      aligned = alignTimedWordsToTokens(tuples, tokens);
    }

    if (!aligned.length) {
      if (sectionBlocks) {
        const fb = buildSectionReadingViewAlignedFromPills(sectionBlocks, mediaDurationSec);
        tokens = fb.tokens;
        aligned = fb.aligned;
      } else {
        const fb = buildReadingViewAlignedFromPills(previewEl, mediaDurationSec);
        tokens = fb.tokens;
        aligned = fb.aligned;
      }
    }

    this.cacheRvEl = previewEl;
    this.cacheRvSectionKey = cleanSec;
    this.cacheRvTimingsRef = tuples;
    this.cacheRvDur = roundedDur;
    this.cacheRvTokens = tokens;
    this.cacheRvAligned = aligned;
    return { tokens, aligned };
  }

  /** @param {AvakSyncToken[]} tokens
   * @param {number} startTokIdx
   * @param {number} endTokIdx
   * @param {string} mode */
  applyReadingViewMark(tokens, startTokIdx, endTokIdx, mode) {
    this.clearReadingViewMarks();
    const cls = mode === "sentence"
      ? "vt-sync-hl vt-sync-hl-sentence vt-sync-hl-rv"
      : "vt-sync-hl vt-sync-hl-word vt-sync-hl-rv";

    /** @type {Map<Text, { from: number; to: number }>} */
    const perNode = new Map();
    for (let i = startTokIdx; i <= endTokIdx; i++) {
      const tok = tokens[i];
      if (!tok?.node?.isConnected) continue;
      const existing = perNode.get(tok.node);
      if (!existing) {
        perNode.set(tok.node, { from: tok.from, to: tok.to });
      } else {
        existing.from = Math.min(existing.from, tok.from);
        existing.to = Math.max(existing.to, tok.to);
      }
    }

    for (const [textNode, span] of perNode.entries()) {
      try {
        const val = textNode.nodeValue || "";
        const from = Math.max(0, Math.min(val.length, span.from));
        const to = Math.max(from, Math.min(val.length, span.to));
        if (to <= from) continue;
        const range = document.createRange();
        range.setStart(textNode, from);
        range.setEnd(textNode, to);
        const mark = document.createElement("mark");
        mark.className = cls;
        range.surroundContents(mark);
        this.activeRvMarks.push(mark);
      } catch { /* ignored */ }
    }
  }

  /** @param {string} notePath
   * @param {number} currentSec
   * @param {number} [mediaDurationSec]
   * @param {string} [sectionKey] */
  update(notePath, currentSec, mediaDurationSec = 0, sectionKey = "") {
    const mode = this.plugin?.settings?.playbackHighlightMode || "word";
    if (mode === "off") {
      if (this.lastAppliedKey) this.clear();
      return;
    }

    const cleanPath = safeNormalizePath(notePath || this.app?.workspace?.getActiveFile?.()?.path || "");
    if (!cleanPath) {
      if (this.lastAppliedKey) this.clear();
      return;
    }
    if (typeof this.plugin?.isPathAllowed === "function" && !this.plugin.isPathAllowed(cleanPath)) {
      if (this.lastAppliedKey) this.clear();
      return;
    }

    const cleanSec = normalizeHighlightSectionKey(sectionKey);
    const cacheKey = cleanSec ? `${cleanPath}::${cleanSec}` : cleanPath;

    this.lastReqNote = cleanPath;
    this.lastReqSection = cleanSec;
    this.lastReqSec = Number(currentSec) || 0;
    this.lastReqDur = Number(mediaDurationSec) || 0;

    if (!this.cachedTimingsByNote.has(cacheKey)) {
      if (this.pendingFetchKey !== cacheKey && this.plugin?.timingStore) {
        this.pendingFetchKey = cacheKey;
        const loader = cleanSec && typeof this.plugin.timingStore.getForNoteSection === "function"
          ? this.plugin.timingStore.getForNoteSection(cleanPath, cleanSec)
          : this.plugin.timingStore.getForNote(cleanPath);
        loader.then((tuples) => {
          this.pendingFetchKey = "";
          this.cachedTimingsByNote.set(cacheKey, tuples || null);
          if (this.lastReqNote === cleanPath && this.lastReqSection === cleanSec) {
            this.update(cleanPath, this.lastReqSec, this.lastReqDur, cleanSec);
          }
        }).catch(() => {
          this.pendingFetchKey = "";
          this.cachedTimingsByNote.set(cacheKey, null);
          if (this.lastReqNote === cleanPath && this.lastReqSection === cleanSec) {
            this.update(cleanPath, this.lastReqSec, this.lastReqDur, cleanSec);
          }
        });
      }
      return;
    }

    const tuples = this.cachedTimingsByNote.get(cacheKey) || null;
    const view = this.findMarkdownViewForNote(cleanPath);
    if (!view) {
      if (this.lastAppliedKey) this.clear();
      return;
    }

    const isPreview = typeof view.getMode === "function" && view.getMode() === "preview";

    if (isPreview) {
      if (this.activeCmView) {
        const ext = getAvakSyncHighlightExtension();
        if (ext && this.activeCmView.state?.field?.(ext.field, false) !== undefined) {
          try { this.activeCmView.dispatch({ effects: [ext.setHighlight.of(null)] }); } catch { /* ignored */ }
        }
        this.activeCmView = null;
      }
      const previewEl = /** @type {HTMLElement | null} */ (view.previewMode?.containerEl?.querySelector?.(".markdown-preview-view")
        || view.containerEl?.querySelector?.(".markdown-preview-view") || null);
      if (!previewEl) return;

      if ((this.cacheRvEl !== previewEl || this.cacheRvSectionKey !== cleanSec) && this.activeRvMarks.length) {
        this.clearReadingViewMarks();
      }
      const { aligned } = this.ensureReadingViewAlignment(previewEl, tuples, mediaDurationSec, cleanSec);
      const hit = findActiveAlignedWord(aligned, currentSec);
      if (!hit) {
        if (this.lastAppliedKey) {
          this.lastAppliedKey = "";
          this.clearReadingViewMarks();
        }
        return;
      }
      const startIdx = mode === "sentence" ? hit.sFirstTok : hit.tokIdx;
      const endIdx = mode === "sentence" ? hit.sLastTok : hit.tokIdx;
      const key = `rv:${cacheKey}:${mode}:${startIdx}-${endIdx}`;
      if (key === this.lastAppliedKey) return;

      if (this.activeRvMarks.length) {
        this.clearReadingViewMarks();
      }
      const fresh = this.ensureReadingViewAlignment(previewEl, tuples, mediaDurationSec, cleanSec);
      const freshHit = findActiveAlignedWord(fresh.aligned, currentSec);
      if (!freshHit) {
        this.lastAppliedKey = "";
        return;
      }
      const sIdx = mode === "sentence" ? freshHit.sFirstTok : freshHit.tokIdx;
      const eIdx = mode === "sentence" ? freshHit.sLastTok : freshHit.tokIdx;
      this.lastAppliedKey = `rv:${cacheKey}:${mode}:${sIdx}-${eIdx}`;
      this.applyReadingViewMark(fresh.tokens, sIdx, eIdx, mode);
      return;
    }

    if (this.activeRvMarks.length) {
      this.clearReadingViewMarks();
    }

    const ext = getAvakSyncHighlightExtension();
    const cm = view.editor?.cm;
    if (!ext || !cm || !cm.state?.doc || cm.state.field(ext.field, false) === undefined) {
      return;
    }

    const docLen = cm.state.doc.length;
    const roundedDur = Math.round(Number(mediaDurationSec) || 0);
    const docSample = docLen > 0
      ? cm.state.doc.sliceString(0, Math.min(80, docLen)) + "|" + cm.state.doc.sliceString(Math.max(0, docLen - 80), docLen)
      : "";

    if (
      this.cacheNotePath !== cleanPath ||
      this.cacheSectionKey !== cleanSec ||
      this.cacheDocLen !== docLen ||
      this.cacheDocSample !== docSample ||
      this.cacheTimingsRef !== tuples ||
      (!tuples && this.cacheMediaDur !== roundedDur)
    ) {
      const fullText = cm.state.doc.toString();
      const secRange = cleanSec ? findSectionRangeInMarkdown(fullText, cleanSec) : null;
      /** @type {AvakAlignedWord[]} */
      let aligned = [];

      if (secRange) {
        const secText = fullText.slice(secRange.start, secRange.end);
        const rawTokens = tokenizeMarkdownForSync(secText);
        const shiftedTokens = rawTokens.map((t) => ({
          norm: t.norm,
          from: t.from + secRange.start,
          to: t.to + secRange.start,
        }));
        aligned = tuples && tuples.length ? alignTimedWordsToTokens(tuples, shiftedTokens) : [];
        if (!aligned.length) {
          aligned = buildAlignedFromMarkdownTimestamps(secText, rawTokens, mediaDurationSec).map((it) => ({
            ...it,
            from: it.from + secRange.start,
            to: it.to + secRange.start,
            sf: it.sf + secRange.start,
            st: it.st + secRange.start,
          }));
        }
      } else {
        const docTokens = tokenizeMarkdownForSync(fullText);
        aligned = tuples && tuples.length ? alignTimedWordsToTokens(tuples, docTokens) : [];
        if (!aligned.length) {
          aligned = buildAlignedFromMarkdownTimestamps(fullText, docTokens, mediaDurationSec);
        }
      }

      this.cacheAligned = aligned;
      this.cacheNotePath = cleanPath;
      this.cacheSectionKey = cleanSec;
      this.cacheDocLen = docLen;
      this.cacheDocSample = docSample;
      this.cacheTimingsRef = tuples;
      this.cacheMediaDur = roundedDur;
    }

    const hit = findActiveAlignedWord(this.cacheAligned, currentSec);
    if (!hit) {
      if (this.lastAppliedKey) {
        this.lastAppliedKey = "";
        try { cm.dispatch({ effects: [ext.setHighlight.of(null)] }); } catch { /* ignored */ }
      }
      return;
    }

    const from = mode === "sentence" ? hit.sf : hit.from;
    const to = mode === "sentence" ? hit.st : hit.to;
    const key = `cm:${cacheKey}:${mode}:${from}:${to}`;
    if (key === this.lastAppliedKey && this.activeCmView === cm) return;

    if (this.activeCmView && this.activeCmView !== cm) {
      try { this.activeCmView.dispatch({ effects: [ext.setHighlight.of(null)] }); } catch { /* ignored */ }
    }
    this.activeCmView = cm;
    this.lastAppliedKey = key;

    try {
      cm.dispatch({ effects: [ext.setHighlight.of({ from, to, mode })] });
    } catch { /* ignored */ }
  }
}
