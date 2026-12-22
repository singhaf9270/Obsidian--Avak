import { MarkdownView } from "obsidian";
import { clampEditorPos, normalizeEditorRange, safeReplaceRange } from "./cursor-utils.js";
import { DOMInputIntegration, isEditableDomElement } from "./dom-input-integration.js";
import { getEditorFrontmatterEndLine, getLinesFrontmatterEndLine } from "../utils/media.js";
import { resolveActiveMarkdownEditor, resolveActiveMarkdownView } from "../utils/scroll.js";
import { stripFeedTrailingPeriods } from "../utils/text.js";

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

export async function insertIntoPinnedTarget(app, target, rawText) {
  const rawStr = String(rawText || "");
  const isHeadingOrBlock = /^\s*(?:\\n)*#{1,6}\s/.test(rawStr);
  const text = isHeadingOrBlock ? rawStr.replace(/\\n/g, "\n") : stripFeedTrailingPeriods(rawStr);
  if (!text || !target) return { inserted: false, targetName: "" };

  // ۱) اگر یادداشت مقصد مشخص است، بدون مزاحمت برای کار فعلی کاربر، دقیقاً در همان یادداشت درج کن
  if (target.filePath && app) {
    const targetName = target.fileName || target.filePath;
    const leaves = app.workspace?.getLeavesOfType?.("markdown") || [];
    const matchingLeaf = leaves.find((leaf) => leaf?.view?.file?.path === target.filePath && leaf?.view?.editor);

    if (matchingLeaf) {
      const editor = matchingLeaf.view.editor;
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

        // فقط اگر کاربر هنوز در همین یادداشت است مکان‌نما را جابجا کن تا مزاحم کارش در تب‌های دیگر نشود
        const activeView = app.workspace?.getActiveViewOfType?.(MarkdownView);
        if (activeView === matchingLeaf.view) {
          try { editor.setCursor(clampedCursor); } catch { /* ignored */ }
        }
        return { inserted: true, targetName };
      }
    }

    // اگر کاربر تب یادداشت را بسته یا به یادداشت دیگری رفته، مستقیم روی فایل در پس‌زمینه درج کن
    const tfile = app.vault?.getAbstractFileByPath?.(target.filePath);
    if (tfile) {
      try {
        if (typeof app.vault.process === "function") {
          await app.vault.process(tfile, (content) => insertTextIntoMarkdownString(content, text, target.from, target.to, target));
        } else {
          const content = await app.vault.read(tfile);
          const updated = insertTextIntoMarkdownString(content, text, target.from, target.to, target);
          await app.vault.modify(tfile, updated);
        }
        return { inserted: true, targetName: target.fileName || tfile.basename || target.filePath };
      } catch { /* ignored */ }
    }
  }

  // ۲) اگر هدف یک فیلد متنی متصل در DOM بود
  if (target.type === "dom" && target.domEl && target.domEl.isConnected) {
    const domInt = new DOMInputIntegration();
    domInt.applySessionText(target.domEl, text);
    domInt.finalizeSession(target.domEl);
    return { inserted: true, targetName: "" };
  }

  return { inserted: false, targetName: "" };
}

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

export function insertAtCapturedTarget(target, rawText, uiLanguage = "fa", app = null) {
  const text = stripFeedTrailingPeriods(rawText);
  if (!text) return false;
  if (app) refreshEditorTarget(target, app);

  if (target?.type === "dom" && target.domEl && target.domEl.isConnected) {
    const domInt = new DOMInputIntegration();
    domInt.applySessionText(target.domEl, text);
    domInt.finalizeSession(target.domEl);
    return true;
  }

  if (!target?.editor) return false;

  const editor = target.editor;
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
