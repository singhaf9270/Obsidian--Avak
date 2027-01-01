import { MarkdownView } from "obsidian";
import { clampEditorPos, normalizeEditorRange, safeReplaceRange } from "./cursor-utils.js";
import { DOMInputIntegration, isEditableDomElement } from "./dom-input-integration.js";
import { getEditorFrontmatterEndLine, getLinesFrontmatterEndLine } from "../utils/media.js";
import { resolveActiveMarkdownEditor, resolveActiveMarkdownView } from "../utils/scroll.js";
import { stripFeedTrailingPeriods } from "../utils/text.js";

/** @param {ObsidianApp | null | undefined} app
 * @param {{ workEverywhere?: boolean; fallbackDomEl?: HTMLElement | null }} [options]
 * @returns {AvakEditorTarget} */
export function captureEditorTarget(app, options = {}) {
  const workEverywhere = options.workEverywhere !== false;
  const activeEl = document.activeElement;
  if (workEverywhere && isEditableDomElement(activeEl)) {
    return { type: "dom", domEl: activeEl, editor: null, from: null, to: null, filePath: null, fileName: null };
  }
  const view = resolveActiveMarkdownView(app);
  const editor = view?.editor || null;
  const filePath = view?.file?.path || null;
  const fileName = view?.file?.basename || null;
  if (activeEl && activeEl.closest?.(".cm-content") && editor) {
    const from = clampEditorPos(editor, editor.getCursor("from"));
    const to = clampEditorPos(editor, editor.getCursor("to"));
    return { type: "editor", domEl: null, editor, from, to, filePath, fileName };
  }
  if (workEverywhere && options.fallbackDomEl && options.fallbackDomEl.isConnected && isEditableDomElement(options.fallbackDomEl)) {
    return { type: "dom", domEl: options.fallbackDomEl, editor: null, from: null, to: null, filePath: null, fileName: null };
  }
  if (!editor) {
    const activeFile = app?.workspace?.getActiveFile?.();
    if (activeFile && activeFile.extension === "md") {
      return { type: "file", domEl: null, editor: null, from: null, to: null, filePath: activeFile.path, fileName: activeFile.basename };
    }
    return { type: "none", domEl: null, editor: null, from: null, to: null, filePath: null, fileName: null };
  }
  const from = clampEditorPos(editor, editor.getCursor("from"));
  const to = clampEditorPos(editor, editor.getCursor("to"));
  return { type: "editor", domEl: null, editor, from, to, filePath, fileName };
}

/** @param {ObsidianEditor} editor
 * @param {ObsidianEditorPos | null | undefined} fromPos
 * @param {ObsidianEditorPos | null | undefined} [toPos]
 * @returns {{ from: ObsidianEditorPos; to: ObsidianEditorPos; forceLeadingNewline: boolean }} */
export function clampRangeAfterEditorFrontmatter(editor, fromPos, toPos) {
  let { from, to } = normalizeEditorRange(editor, fromPos, toPos || fromPos);
  let forceLeadingNewline = false;
  const fmEnd = getEditorFrontmatterEndLine(editor);
  if (fmEnd >= 0 && from.line <= fmEnd) {
    const lineCount = typeof editor.lineCount === "function" ? editor.lineCount() : 1;
    if (fmEnd + 1 < lineCount) {
      from = { line: fmEnd + 1, ch: 0 };
      to = { line: fmEnd + 1, ch: 0 };
    } else {
      const endCh = (editor.getLine(fmEnd) || "").length;
      from = { line: fmEnd, ch: endCh };
      to = { line: fmEnd, ch: endCh };
      forceLeadingNewline = true;
    }
  }
  return { from, to, forceLeadingNewline };
}

/** @param {string} content
 * @param {string} rawText
 * @param {string} [eol]
 * @param {{ newBlock?: boolean }} [options]
 * @returns {string} */
function computeAppendInsertion(content, rawText, eol = "\n", options = {}) {
  const newBlock = Boolean(options?.newBlock);
  let text = String(rawText ?? "").replace(/\\n/g, "\n");
  if (eol === "\r\n") {
    text = text.replace(/\r?\n/g, "\r\n");
  }
  if (!text) return "";

  const lines = content ? content.split(/\r?\n/) : [""];
  const fmEnd = getLinesFrontmatterEndLine(lines);
  const bodyAfterFm = fmEnd >= 0 ? lines.slice(fmEnd + 1).join(eol) : content;
  const hasBody = bodyAfterFm.trim().length > 0;

  if (!hasBody) {
    const cleanText = text.replace(/^(?:\r?\n)+/, "");
    if (fmEnd >= 0) {
      if (/\r?\n[ \t]*$/.test(content)) return cleanText;
      return `${eol}${cleanText}`;
    }
    return cleanText;
  }

  if (newBlock) {
    const cleanText = text.replace(/^(?:\r?\n)+/, "");
    if (/\r?\n[ \t]*\r?\n[ \t]*$/.test(content)) return cleanText;
    if (/\r?\n[ \t]*$/.test(content)) return `${eol}${cleanText}`;
    return `${eol}${eol}${cleanText}`;
  }

  if (/^\r?\n/.test(text)) {
    return /\r?\n[ \t]*$/.test(content) ? text.replace(/^\r?\n/, "") : text;
  }
  if (/\s$/.test(content)) return text;
  const lastChar = content.charAt(content.length - 1);
  if (/[([{«“‘]/.test(lastChar)) return text;
  return ` ${text}`;
}

/** @param {string} content
 * @param {string} rawText
 * @param {{ newBlock?: boolean }} [options]
 * @returns {string} */
export function appendTextToMarkdownString(content, rawText, options = {}) {
  const src = String(content ?? "");
  const eol = src.includes("\r\n") ? "\r\n" : "\n";
  const insertion = computeAppendInsertion(src, rawText, eol, options);
  return src + insertion;
}

/** @param {ObsidianEditor | null | undefined} editor
 * @param {string} rawText
 * @param {{ newBlock?: boolean }} [options]
 * @returns {ObsidianEditorPos | null} */
export function appendToEditorEnd(editor, rawText, options = {}) {
  if (!editor || typeof editor.lineCount !== "function" || typeof editor.getLine !== "function") {
    return null;
  }
  const fullContent = typeof editor.getValue === "function" ? (editor.getValue() || "") : "";
  const insertion = computeAppendInsertion(fullContent, rawText, "\n", options);
  if (!insertion) return null;

  const lastLine = Math.max(0, editor.lineCount() - 1);
  const lastCh = (editor.getLine(lastLine) || "").length;
  const endPos = { line: lastLine, ch: lastCh };

  if (!safeReplaceRange(editor, insertion, endPos, endPos)) return null;
  const insLines = insertion.split("\n");
  const nextCursor = insLines.length === 1
    ? { line: endPos.line, ch: endPos.ch + insLines[0].length }
    : { line: endPos.line + insLines.length - 1, ch: insLines[insLines.length - 1].length };
  return clampEditorPos(editor, nextCursor);
}

/** @param {string} content
 * @param {string} text
 * @param {ObsidianEditorPos | null | undefined} from
 * @param {ObsidianEditorPos | null | undefined} to
 * @param {AvakEditorTarget | null} [targetToUpdate]
 * @returns {string} */
export function insertTextIntoMarkdownString(content, text, from, to, targetToUpdate = null) {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.split(/\r?\n/);
  const fmEnd = getLinesFrontmatterEndLine(lines);

  let effFrom = from ? { line: Math.floor(from.line || 0), ch: Math.floor(from.ch || 0) } : null;
  let effTo = to ? { line: Math.floor(to.line || 0), ch: Math.floor(to.ch || 0) } : effFrom;

  if (fmEnd >= 0 && (!effFrom || effFrom.line <= fmEnd)) {
    if (fmEnd + 1 < lines.length) {
      effFrom = { line: fmEnd + 1, ch: 0 };
      effTo = { line: fmEnd + 1, ch: 0 };
    } else {
      lines.push("");
      effFrom = { line: fmEnd + 1, ch: 0 };
      effTo = { line: fmEnd + 1, ch: 0 };
    }
  }

  if (effFrom && Number.isFinite(effFrom.line) && effFrom.line >= 0 && effFrom.line < lines.length) {
    const lineIdx = Math.floor(effFrom.line);
    const lineStr = lines[lineIdx];
    const ch = Math.max(0, Math.min(lineStr.length, Math.floor(effFrom.ch || 0)));
    const toLine = (effTo && Number.isFinite(effTo.line))
      ? Math.max(lineIdx, Math.min(lines.length - 1, Math.floor(effTo.line)))
      : lineIdx;
    const toCh = (effTo && Number.isFinite(effTo.ch))
      ? Math.max(0, Math.min(lines[toLine].length, Math.floor(effTo.ch)))
      : ch;
    const samePos = lineIdx === toLine && ch === toCh;
    const before = lineStr.slice(0, ch);
    const after = lines[toLine].slice(toCh);
    let prefix = "";
    let suffix = "";
    if (samePos) {
      const prev = before.length > 0 ? before.charAt(before.length - 1) : "";
      const next = after.length > 0 ? after.charAt(0) : "";
      if (prev && !/\s/.test(prev) && !/[([{«“‘]/.test(prev)) prefix = " ";
      if (next && !/\s/.test(next) && !/[.,!?;:،؛؟)}\]»”’]/.test(next)) suffix = " ";
    }
    const normalizedText = String(text).replace(/\\n/g, "\n");
    const startsWithNewline = /^\r?\n/.test(normalizedText);
    const effPrefix = startsWithNewline ? "" : prefix;
    const insertion = `${effPrefix}${normalizedText}${suffix}`;
    const insertedLines = `${before}${insertion}${after}`.split(/\r?\n/);
    lines.splice(lineIdx, toLine - lineIdx + 1, ...insertedLines);
    if (targetToUpdate) {
      const insParts = insertion.split(/\r?\n/);
      const nextCur = insParts.length === 1
        ? { line: lineIdx, ch: ch + insParts[0].length }
        : { line: lineIdx + insParts.length - 1, ch: insParts[insParts.length - 1].length };
      targetToUpdate.from = nextCur;
      targetToUpdate.to = nextCur;
    }
    return lines.join(eol);
  }
  const trimmed = content.trimEnd();
  return trimmed ? `${trimmed}${eol}${eol}${text}${eol}` : `${text}${eol}`;
}

/** @param {ObsidianApp | null | undefined} app
 * @param {AvakEditorTarget | null | undefined} target
 * @param {string} rawText
 * @param {{ appendToEnd?: boolean; newBlock?: boolean }} [options]
 * @returns {Promise<{ inserted: boolean; targetName: string }>} */
export async function insertIntoPinnedTarget(app, target, rawText, options = {}) {
  const rawStr = String(rawText || "");
  const isHeadingOrBlock = /^\s*(?:\\n)*#{1,6}\s/.test(rawStr);
  const text = isHeadingOrBlock ? rawStr.replace(/\\n/g, "\n") : stripFeedTrailingPeriods(rawStr);
  if (!text || !target) return { inserted: false, targetName: "" };

  const appendToEnd = Boolean(options?.appendToEnd || target?.appendToEnd);

  if (target.filePath && app) {
    const targetName = target.fileName || target.filePath;
    const leaves = app.workspace?.getLeavesOfType?.("markdown") || [];
    const matchingLeaf = leaves.find((leaf) => {
      const v = /** @type {ObsidianMarkdownView} */ (leaf?.view);
      return v?.file?.path === target.filePath && Boolean(v?.editor);
    });

    if (matchingLeaf) {
      const matchingView = /** @type {ObsidianMarkdownView} */ (matchingLeaf.view);
      const editor = matchingView.editor;

      if (appendToEnd) {
        const clampedCursor = appendToEditorEnd(editor, text, { newBlock: Boolean(options?.newBlock) });
        if (clampedCursor) {
          target.from = clampedCursor;
          target.to = clampedCursor;
          const activeView = app.workspace?.getActiveViewOfType?.(MarkdownView);
          if (activeView === matchingLeaf.view) {
            try { editor.setCursor(clampedCursor); } catch { /* ignored */ }
          }
          return { inserted: true, targetName };
        }
      } else {
        const { from, to, forceLeadingNewline } = clampRangeAfterEditorFrontmatter(editor, target.from, target.to || target.from);
        const samePosition = from.line === to.line && from.ch === to.ch;

        let prefix = forceLeadingNewline ? "\n" : "";
        let suffix = "";
        if (samePosition && !forceLeadingNewline) {
          const line = editor.getLine(from.line) || "";
          const previous = from.ch > 0 ? line.charAt(from.ch - 1) : "";
          const next = line.charAt(from.ch) || "";
          if (previous && !/\s/.test(previous) && !/[([{«“‘]/.test(previous)) prefix = " ";
          if (next && !/\s/.test(next) && !/[.,!?;:،؛؟)}\]»”’]/.test(next)) suffix = " ";
        }

        const normalizedText = String(text).replace(/\\n/g, "\n");
        const startsWithNewline = /^\r?\n/.test(normalizedText);
        const effPrefix = startsWithNewline ? "" : prefix;
        const insertion = `${effPrefix}${normalizedText}${suffix}`;
        if (safeReplaceRange(editor, insertion, from, to)) {
          const lines = insertion.split("\n");
          const nextCursor = lines.length === 1
            ? { line: from.line, ch: from.ch + insertion.length }
            : { line: from.line + lines.length - 1, ch: lines[lines.length - 1].length };
          const clampedCursor = clampEditorPos(editor, nextCursor);
          target.from = clampedCursor;
          target.to = clampedCursor;

          const activeView = app.workspace?.getActiveViewOfType?.(MarkdownView);
          if (activeView === matchingLeaf.view) {
            try { editor.setCursor(clampedCursor); } catch { /* ignored */ }
          }
          return { inserted: true, targetName };
        }
      }
    }

    const tfile = /** @type {ObsidianTFile | null} */ (app.vault?.getAbstractFileByPath?.(target.filePath) || null);
    if (tfile) {
      try {
        /** @param {string} content */
        const updater = (content) =>
          appendToEnd
            ? appendTextToMarkdownString(content, text, { newBlock: Boolean(options?.newBlock) })
            : insertTextIntoMarkdownString(content, text, target.from, target.to, target);
        if (typeof app.vault.process === "function") {
          await app.vault.process(tfile, updater);
        } else {
          const content = await app.vault.read(tfile);
          await app.vault.modify(tfile, updater(content));
        }
        return { inserted: true, targetName: target.fileName || tfile.basename || target.filePath };
      } catch { /* ignored */ }
    }
  }

  if (target.type === "dom" && target.domEl && target.domEl.isConnected) {
    const domInt = new DOMInputIntegration();
    domInt.applySessionText(target.domEl, text);
    domInt.finalizeSession(target.domEl);
    return { inserted: true, targetName: "" };
  }

  return { inserted: false, targetName: "" };
}

/** @param {AvakEditorTarget | null | undefined} target
 * @param {ObsidianApp | null | undefined} app
 * @param {{ workEverywhere?: boolean }} [options]
 * @returns {AvakEditorTarget} */
export function refreshEditorTarget(target, app, options = {}) {
  if (!target) return { type: "none", domEl: null, editor: null, from: null, to: null };
  const workEverywhere = options.workEverywhere !== false;
  const activeEl = document.activeElement;

  if (workEverywhere && isEditableDomElement(activeEl)) {
    target.type = "dom";
    target.domEl = activeEl;
    target.editor = null;
    target.from = null;
    target.to = null;
    return target;
  }

  if (activeEl && activeEl.closest?.(".cm-content")) {
    const activeEditor = resolveActiveMarkdownEditor(app);
    if (activeEditor) {
      target.type = "editor";
      target.domEl = null;
      target.editor = activeEditor;
      const cursor = clampEditorPos(activeEditor, activeEditor.getCursor());
      target.from = cursor;
      target.to = cursor;
      return target;
    }
  }

  if (target.type === "dom" && target.domEl && target.domEl.isConnected) {
    return target;
  }

  const activeEditor = resolveActiveMarkdownEditor(app);
  if (activeEditor) {
    target.type = "editor";
    target.domEl = null;
    if (target.editor !== activeEditor) {
      target.editor = activeEditor;
      const cursor = clampEditorPos(activeEditor, activeEditor.getCursor());
      target.from = cursor;
      target.to = cursor;
    } else {
      const fromCur = clampEditorPos(target.editor, target.editor.getCursor("from"));
      const toCur = clampEditorPos(target.editor, target.editor.getCursor("to"));
      target.from = fromCur;
      target.to = toCur;
    }
  }
  return target;
}

/** @param {AvakEditorTarget | null | undefined} target
 * @param {string} rawText
 * @param {string} [uiLanguage]
 * @param {ObsidianApp | null} [app]
 * @param {{ appendToEnd?: boolean; newBlock?: boolean }} [options]
 * @returns {boolean} */
export function insertAtCapturedTarget(target, rawText, uiLanguage = "fa", app = null, options = {}) {
  const rawStr = String(rawText || "");
  const isHeadingOrBlock = /^\s*(?:\\n)*#{1,6}\s/.test(rawStr);
  const text = isHeadingOrBlock ? rawStr.replace(/\\n/g, "\n") : stripFeedTrailingPeriods(rawStr);
  if (!text) return false;
  if (app && !target?.appendToEnd && !options?.appendToEnd) refreshEditorTarget(target, app);

  if (target?.type === "dom" && target.domEl && target.domEl.isConnected) {
    const domInt = new DOMInputIntegration();
    domInt.applySessionText(target.domEl, text);
    domInt.finalizeSession(target.domEl);
    return true;
  }

  if (!target?.editor) return false;
  const editor = target.editor;

  if (options?.appendToEnd || target?.appendToEnd) {
    const clampedCursor = appendToEditorEnd(editor, text, { newBlock: Boolean(options?.newBlock) });
    if (!clampedCursor) return false;
    try { editor.setCursor(clampedCursor); } catch { /* ignored */ }
    target.from = clampedCursor;
    target.to = clampedCursor;
    return true;
  }

  const { from, to, forceLeadingNewline } = clampRangeAfterEditorFrontmatter(editor, target.from, target.to || target.from);
  const samePosition = from.line === to.line && from.ch === to.ch;

  let prefix = forceLeadingNewline ? "\n" : "";
  let suffix = "";
  if (samePosition && !forceLeadingNewline) {
    const line = editor.getLine(from.line) || "";
    const previous = from.ch > 0 ? line.charAt(from.ch - 1) : "";
    const next = line.charAt(from.ch) || "";
    if (previous && !/\s/.test(previous) && !/[([{«“‘]/.test(previous)) prefix = " ";
    if (next && !/\s/.test(next) && !/[.,!?;:،؛؟)}\]»”’]/.test(next)) suffix = " ";
  }

  const insertion = `${prefix}${text}${suffix}`;
  if (!safeReplaceRange(editor, insertion, from, to)) return false;

  const lines = insertion.split("\n");
  const nextCursor = lines.length === 1
    ? { line: from.line, ch: from.ch + insertion.length }
    : { line: from.line + lines.length - 1, ch: lines[lines.length - 1].length };
  const clampedCursor = clampEditorPos(editor, nextCursor);
  try { editor.setCursor(clampedCursor); } catch { /* ignored */ }
  target.from = clampedCursor;
  target.to = clampedCursor;
  return true;
}

/** @param {ObsidianApp | null | undefined} app
 * @param {ObsidianTFile | null | undefined} tfile
 * @returns {AvakEditorTarget} */
export function createTargetFromNoteFile(app, tfile) {
  if (!tfile) {
    return {
      type: "none",
      domEl: null,
      editor: null,
      from: null,
      to: null,
      filePath: null,
      fileName: null,
      appendToEnd: true,
    };
  }

  const leaves = app?.workspace?.getLeavesOfType?.("markdown") || [];
  const matchingLeaf = leaves.find((leaf) => {
    const v = /** @type {ObsidianMarkdownView} */ (leaf?.view);
    return v?.file?.path === tfile.path && Boolean(v?.editor);
  });

  if (matchingLeaf) {
    const editor = /** @type {ObsidianMarkdownView} */ (matchingLeaf.view).editor;
    const from = clampEditorPos(editor, editor.getCursor("from"));
    const to = clampEditorPos(editor, editor.getCursor("to"));
    return {
      type: "editor",
      domEl: null,
      editor,
      from,
      to,
      filePath: tfile.path,
      fileName: tfile.basename,
      appendToEnd: true,
    };
  }

  return {
    type: "file",
    domEl: null,
    editor: null,
    from: null,
    to: null,
    filePath: tfile.path,
    fileName: tfile.basename,
    appendToEnd: true,
  };
}
