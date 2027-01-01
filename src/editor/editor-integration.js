import {
  clampEditorPos,
  editorPosToOffset,
  safeAtomicReplaceAndCursor,
  safeReplaceRange,
} from "./cursor-utils.js";
import { getAvakLivePartialExtension } from "./live-partial-extension.js";
import { normalizePersianMatch, stripFeedTrailingPeriods } from "../utils/text.js";

export class EditorIntegration {
  constructor() {
    /** @type {AvakLiveWidgetController | null} */
    this.liveWidgetCtrl = null;
    /** @type {ObsidianEditorPos | null} */
    this.sessionStart = null;
    /** @type {ObsidianEditorPos | null} */
    this.committedEnd = null;
    /** @type {ObsidianEditorPos | null} */
    this.interimEnd = null;
    /** @type {ObsidianEditorPos | null} */
    this.lastCursorPos = null;
    this.lastPartialRaw = "";
    this.lastInsertedInterimText = "";
    this.frozenUtteranceText = "";
    this.resetSession();
  }

  /** @param {ObsidianEditor | null} [editor] */
  resetSession(editor = null) {
    this.clearLiveWidget(editor || this.liveWidgetCtrl?.editor || null);
    /** @type {ObsidianEditorPos | null} */
    this.sessionStart = null;
    /** @type {ObsidianEditorPos | null} */
    this.committedEnd = null;
    /** @type {ObsidianEditorPos | null} */
    this.interimEnd = null;
    /** @type {ObsidianEditorPos | null} */
    this.lastCursorPos = null;
    this.lastPartialRaw = "";
    this.lastInsertedInterimText = "";
    this.frozenUtteranceText = "";
  }

  /** @param {ObsidianEditor | null | undefined} editor
   * @returns {boolean} */
  canUseLiveWidget(editor) {
    const ext = getAvakLivePartialExtension();
    const cm = editor?.cm;
    return Boolean(ext && cm && cm.state && typeof cm.dispatch === "function" && cm.state.field(ext.field, false) !== undefined);
  }

  /** @param {ObsidianEditor | null} [editor] */
  clearLiveWidget(editor = null) {
    const targetEd = editor || this.liveWidgetCtrl?.editor;
    if (this.liveWidgetCtrl) {
      if (this.liveWidgetCtrl.domEl) {
        try { this.liveWidgetCtrl.domEl.textContent = ""; } catch { /* ignored */ }
      }
      this.liveWidgetCtrl = null;
    }
    const ext = getAvakLivePartialExtension();
    const cm = targetEd?.cm;
    if (ext && cm && cm.state && typeof cm.dispatch === "function" && cm.state.field(ext.field, false) !== undefined) {
      try {
        cm.dispatch({ effects: [ext.setEffect.of(null)] });
      } catch { /* ignored */ }
    }
  }

  /** @param {ObsidianEditor | null | undefined} editor */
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

  /** @param {ObsidianEditorPos | null} a
   * @param {ObsidianEditorPos | null} b
   * @returns {boolean} */
  isSamePos(a, b) {
    return Boolean(a && b && a.line === b.line && a.ch === b.ch);
  }

  /** @param {ObsidianEditor | null | undefined} editor
   * @returns {boolean} */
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
        try { editor.setCursor(clampEditorPos(editor, editor.getCursor())); } catch { /* ignored */ }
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

  /** @param {string} rawText
   * @returns {string} */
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

  /** @param {ObsidianEditor | null | undefined} editor
   * @param {string} rawText */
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
      if (!cm) return;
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
      if (!ext || !cm) return;
      /** @type {AvakLiveWidgetController} */
      const ctrl = { editor, pos: offset, text: insertText, domEl: null };
      this.liveWidgetCtrl = ctrl;
      this.lastInsertedInterimText = insertText;
      this.committedEnd = start;
      this.interimEnd = null;
      this.lastCursorPos = { line: start.line, ch: start.ch };
      try {
        cm.dispatch({ effects: [ext.setEffect.of({ pos: offset, text: insertText, controller: ctrl })] });
      } catch { /* ignored */ }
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

  /** @param {ObsidianEditor | null | undefined} editor
   * @param {string} rawText
   * @param {{ preserveRaw?: boolean; keepPunctuation?: boolean; keepFreeze?: boolean }} [options] */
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

  /** @param {ObsidianEditor | null | undefined} editor */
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
        try { editor.setCursor(this.committedEnd); } catch { /* ignored */ }
      }
    } else if (pos.line > 0 && pos.ch === 0) {
      const prevLineLen = (editor.getLine(pos.line - 1) || "").length;
      const from = { line: pos.line - 1, ch: prevLineLen };
      if (safeReplaceRange(editor, "", from, pos)) {
        this.committedEnd = clampEditorPos(editor, from);
        this.lastCursorPos = { line: this.committedEnd.line, ch: this.committedEnd.ch };
        try { editor.setCursor(this.committedEnd); } catch { /* ignored */ }
      }
    }
    this.clearUtteranceFreeze();
  }

  /** @param {ObsidianEditor | null | undefined} editor
   * @param {string} rawText */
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
      try { editor.setCursor(this.committedEnd); } catch { /* ignored */ }
    }
  }

  /** @param {ObsidianEditor | null | undefined} editor */
  cancelSession(editor) {
    this.clearLiveWidget(editor);
    if (editor && this.sessionStart) {
      const start = clampEditorPos(editor, this.sessionStart);
      const end = clampEditorPos(editor, this.interimEnd || this.committedEnd || start);
      safeReplaceRange(editor, "", start, end);
      try { editor.setCursor(start); } catch { /* ignored */ }
    }
    this.resetSession(editor);
  }

  /** @param {ObsidianEditor | null | undefined} editor */
  anchorToCurrentCursor(editor) {
    this.resetSession();
    if (!editor) return;
    const cursor = clampEditorPos(editor, editor.getCursor());
    this.sessionStart = { line: cursor.line, ch: cursor.ch };
    this.committedEnd = { line: cursor.line, ch: cursor.ch };
    this.interimEnd = null;
    this.lastCursorPos = { line: cursor.line, ch: cursor.ch };
  }

  /** @param {ObsidianEditor | null | undefined} editor */
  ensureStart(editor) {
    if (!this.sessionStart && editor) {
      const cursor = clampEditorPos(editor, editor.getCursor());
      this.sessionStart = { line: cursor.line, ch: cursor.ch };
      this.committedEnd = { line: cursor.line, ch: cursor.ch };
      this.interimEnd = null;
      this.lastCursorPos = { line: cursor.line, ch: cursor.ch };
    }
  }

  /** @param {ObsidianEditor} editor
   * @param {ObsidianEditorPos} pos
   * @param {string} [nextText]
   * @returns {boolean} */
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

  /** @param {string} text
   * @returns {string} */
  normalizeSpacing(text) {
    return String(text || "")
      .replace(/\s+/g, " ")
      .replace(/\s+([.,!?;:،؛؟])/g, "$1")
      .trim();
  }

  /** @param {ObsidianEditorPos} start
   * @param {string} inserted
   * @returns {ObsidianEditorPos} */
  advancePosition(start, inserted) {
    const lines = String(inserted || "").split("\n");
    if (lines.length === 1) return { line: start.line, ch: start.ch + lines[0].length };
    return { line: start.line + lines.length - 1, ch: lines[lines.length - 1].length };
  }
}
