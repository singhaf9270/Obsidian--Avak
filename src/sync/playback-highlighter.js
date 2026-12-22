import { MarkdownView } from "obsidian";
import { AVAK_HIGHLIGHT_COLORS } from "../constants/app.js";
import {
  alignTimedWordsToTokens,
  buildAlignedFromMarkdownTimestamps,
  buildReadingViewAlignedFromPills,
  findActiveAlignedWord,
  tokenizeMarkdownForSync,
} from "./alignment.js";
import { normalizeSyncWordToken } from "./word-timings.js";
import { safeNormalizePath } from "../utils/folder-filter.js";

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

let _avakSyncHighlightExt = null;

export function getAvakSyncHighlightExtension() {
  if (_avakSyncHighlightExt !== null) return _avakSyncHighlightExt;
  try {
    const cmView = require("@codemirror/view");
    const cmState = require("@codemirror/state");
    if (!cmView?.EditorView || !cmView?.Decoration || !cmState?.StateEffect || !cmState?.StateField) {
      _avakSyncHighlightExt = false;
      return false;
    }
    const { EditorView, Decoration } = cmView;
    const { StateEffect, StateField } = cmState;

    const setHighlight = StateEffect.define();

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
  } catch (_) {
    _avakSyncHighlightExt = false;
    return false;
  }
}

export class AvakPlaybackHighlighter {
  constructor(app, plugin) {
    this.app = app;
    this.plugin = plugin;
    this.cacheNotePath = "";
    this.cacheDocLen = -1;
    this.cacheDocSample = "";
    this.cacheTimingsRef = undefined;
    this.cacheMediaDur = 0;
    this.cacheAligned = [];
    this.cacheRvEl = null;
    this.cacheRvTimingsRef = undefined;
    this.cacheRvDur = 0;
    this.cacheRvTokens = [];
    this.cacheRvAligned = [];
    this.activeCmView = null;
    this.activeRvMarks = [];
    this.lastAppliedKey = "";
    this.pendingFetchNote = "";
    this.lastReqNote = "";
    this.lastReqSec = 0;
    this.lastReqDur = 0;
    this.cachedTimingsByNote = new Map();
  }

  invalidateNote(notePath = "") {
    const clean = safeNormalizePath(notePath || "");
    if (clean) {
      this.cachedTimingsByNote.delete(clean);
      if (this.cacheNotePath === clean) {
        this.cacheNotePath = "";
        this.cacheAligned = [];
        this.cacheRvEl = null;
        this.cacheRvAligned = [];
      }
    } else {
      this.cachedTimingsByNote.clear();
      this.cacheNotePath = "";
      this.cacheAligned = [];
      this.cacheRvEl = null;
      this.cacheRvAligned = [];
    }
  }

  clearReadingViewMarks() {
    if (!this.activeRvMarks.length) return;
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
    // Text nodes were merged back — force re-scan next time Reading View updates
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

  ensureReadingViewAlignment(previewEl, tuples, mediaDurationSec) {
    const roundedDur = Math.round(Number(mediaDurationSec) || 0);
    if (
      this.cacheRvEl === previewEl &&
      this.cacheRvTimingsRef === tuples &&
      (tuples || this.cacheRvDur === roundedDur) &&
      this.cacheRvAligned.length
    ) {
      return { tokens: this.cacheRvTokens, aligned: this.cacheRvAligned };
    }

    let tokens = [];
    let aligned = [];

    if (Array.isArray(tuples) && tuples.length) {
      try {
        const walker = document.createTreeWalker(previewEl, NodeFilter.SHOW_TEXT);
        const wordRe = /[\p{L}\p{N}\p{M}]+(?:['’\u200C][\p{L}\p{N}\p{M}]+)*/gu;
        let node;
        while ((node = walker.nextNode())) {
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
              tokens.push({ norm, from: m.index, to: m.index + m[0].length, node });
            }
          }
        }
      } catch { /* ignored */ }
      aligned = alignTimedWordsToTokens(tuples, tokens);
    }

    if (!aligned.length) {
      const fb = buildReadingViewAlignedFromPills(previewEl, mediaDurationSec);
      tokens = fb.tokens;
      aligned = fb.aligned;
    }

    this.cacheRvEl = previewEl;
    this.cacheRvTimingsRef = tuples;
    this.cacheRvDur = roundedDur;
    this.cacheRvTokens = tokens;
    this.cacheRvAligned = aligned;
    return { tokens, aligned };
  }

  applyReadingViewMark(tokens, startTokIdx, endTokIdx, mode) {
    this.clearReadingViewMarks();
    const cls = mode === "sentence"
      ? "vt-sync-hl vt-sync-hl-sentence vt-sync-hl-rv"
      : "vt-sync-hl vt-sync-hl-word vt-sync-hl-rv";

    // Group contiguous spans per text node (reverse offset order so offsets stay valid during splitText)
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

  update(notePath, currentSec, mediaDurationSec = 0) {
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

    this.lastReqNote = cleanPath;
    this.lastReqSec = Number(currentSec) || 0;
    this.lastReqDur = Number(mediaDurationSec) || 0;

    if (!this.cachedTimingsByNote.has(cleanPath)) {
      if (this.pendingFetchNote !== cleanPath && this.plugin?.timingStore) {
        this.pendingFetchNote = cleanPath;
        this.plugin.timingStore.getForNote(cleanPath).then((tuples) => {
          this.pendingFetchNote = "";
          this.cachedTimingsByNote.set(cleanPath, tuples || null);
          if (this.lastReqNote === cleanPath) {
            this.update(cleanPath, this.lastReqSec, this.lastReqDur);
          }
        }).catch(() => {
          this.pendingFetchNote = "";
          this.cachedTimingsByNote.set(cleanPath, null);
          if (this.lastReqNote === cleanPath) {
            this.update(cleanPath, this.lastReqSec, this.lastReqDur);
          }
        });
      }
      return;
    }

    const tuples = this.cachedTimingsByNote.get(cleanPath) || null;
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
      const previewEl = view.previewMode?.containerEl?.querySelector?.(".markdown-preview-view")
        || view.containerEl?.querySelector?.(".markdown-preview-view");
      if (!previewEl) return;

      // Clear active marks before checking alignment if cache was invalidated
      if (this.cacheRvEl !== previewEl && this.activeRvMarks.length) {
        this.clearReadingViewMarks();
      }
      const { tokens, aligned } = this.ensureReadingViewAlignment(previewEl, tuples, mediaDurationSec);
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
      const key = `rv:${cleanPath}:${mode}:${startIdx}-${endIdx}`;
      if (key === this.lastAppliedKey) return;

      // Unwrap previous marks, re-acquire clean text nodes, then wrap new span
      if (this.activeRvMarks.length) {
        this.clearReadingViewMarks();
      }
      const fresh = this.ensureReadingViewAlignment(previewEl, tuples, mediaDurationSec);
      const freshHit = findActiveAlignedWord(fresh.aligned, currentSec);
      if (!freshHit) {
        this.lastAppliedKey = "";
        return;
      }
      const sIdx = mode === "sentence" ? freshHit.sFirstTok : freshHit.tokIdx;
      const eIdx = mode === "sentence" ? freshHit.sLastTok : freshHit.tokIdx;
      this.lastAppliedKey = `rv:${cleanPath}:${mode}:${sIdx}-${eIdx}`;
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
      this.cacheDocLen !== docLen ||
      this.cacheDocSample !== docSample ||
      this.cacheTimingsRef !== tuples ||
      (!tuples && this.cacheMediaDur !== roundedDur)
    ) {
      const fullText = cm.state.doc.toString();
      const docTokens = tokenizeMarkdownForSync(fullText);
      let aligned = tuples && tuples.length ? alignTimedWordsToTokens(tuples, docTokens) : [];
      if (!aligned.length) {
        aligned = buildAlignedFromMarkdownTimestamps(fullText, docTokens, mediaDurationSec);
      }
      this.cacheAligned = aligned;
      this.cacheNotePath = cleanPath;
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
    const key = `cm:${cleanPath}:${mode}:${from}:${to}`;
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
