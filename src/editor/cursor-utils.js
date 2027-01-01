import { getAvakLivePartialExtension } from "./live-partial-extension.js";

/** @param {ObsidianEditor | null | undefined} editor
 * @param {ObsidianEditorPos | null | undefined} pos
 * @returns {ObsidianEditorPos} */
export function clampEditorPos(editor, pos) {
  if (!editor || !pos) return { line: 0, ch: 0 };
  const lineCount = typeof editor.lineCount === "function" ? editor.lineCount() : 1;
  const maxLine = Math.max(0, lineCount - 1);
  const line = Math.max(0, Math.min(maxLine, Number.isFinite(pos.line) ? Math.floor(pos.line) : 0));
  const lineText = typeof editor.getLine === "function" ? (editor.getLine(line) ?? "") : "";
  const maxCh = lineText.length;
  const ch = Math.max(0, Math.min(maxCh, Number.isFinite(pos.ch) ? Math.floor(pos.ch) : 0));
  return { line, ch };
}

/** @param {ObsidianEditor | null | undefined} editor
 * @param {ObsidianEditorPos | null | undefined} fromPos
 * @param {ObsidianEditorPos | null | undefined} [toPos]
 * @returns {{ from: ObsidianEditorPos; to: ObsidianEditorPos }} */
export function normalizeEditorRange(editor, fromPos, toPos) {
  let a = clampEditorPos(editor, fromPos);
  let b = clampEditorPos(editor, toPos || fromPos);
  if (a.line > b.line || (a.line === b.line && a.ch > b.ch)) {
    const tmp = a;
    a = b;
    b = tmp;
  }
  return { from: a, to: b };
}

/** @param {ObsidianEditor | null | undefined} editor
 * @param {string} text
 * @param {ObsidianEditorPos | null | undefined} fromPos
 * @param {ObsidianEditorPos | null | undefined} toPos
 * @returns {boolean} */
export function safeReplaceRange(editor, text, fromPos, toPos) {
  if (!editor || typeof editor.replaceRange !== "function") return false;
  const { from, to } = normalizeEditorRange(editor, fromPos, toPos);
  try {
    editor.replaceRange(text, from, to);
    return true;
  } catch {
    try {
      const safeEnd = clampEditorPos(editor, { line: from.line, ch: Number.MAX_SAFE_INTEGER });
      editor.replaceRange(text, from, safeEnd);
      return true;
    } catch {
      return false;
    }
  }
}

/** @param {CmEditorView} cm
 * @param {ObsidianEditorPos | null | undefined} pos
 * @returns {number} */
export function editorPosToOffset(cm, pos) {
  const doc = cm.state.doc;
  const line = doc.line(Math.min(Math.max(1, (pos?.line || 0) + 1), doc.lines));
  return Math.min(line.from + Math.max(0, pos?.ch || 0), line.to);
}

/** @param {ObsidianEditor | null | undefined} editor
 * @param {string} text
 * @param {ObsidianEditorPos | null | undefined} fromPos
 * @param {ObsidianEditorPos | null | undefined} toPos
 * @param {boolean} [scrollIntoView]
 * @param {boolean} [clearLiveWidget]
 * @returns {ObsidianEditorPos | null} */
export function safeAtomicReplaceAndCursor(editor, text, fromPos, toPos, scrollIntoView = false, clearLiveWidget = false) {
  if (!editor) return null;
  const { from, to } = normalizeEditorRange(editor, fromPos, toPos);
  const cm = editor.cm;
  if (cm && cm.state && cm.state.doc && typeof cm.dispatch === "function") {
    try {
      const doc = cm.state.doc;
      const fromLine = doc.line(Math.min(from.line + 1, doc.lines));
      const toLine = doc.line(Math.min(to.line + 1, doc.lines));
      const fromOff = Math.min(fromLine.from + from.ch, fromLine.to);
      const toOff = Math.min(toLine.from + to.ch, toLine.to);
      const insertStr = String(text ?? "");
      const anchor = fromOff + insertStr.length;
      const spec = {
        changes: { from: fromOff, to: toOff, insert: insertStr },
        selection: { anchor },
        scrollIntoView: Boolean(scrollIntoView),
      };
      if (clearLiveWidget) {
        const ext = getAvakLivePartialExtension();
        if (ext && cm.state.field(ext.field, false) !== undefined) {
          spec.effects = [ext.setEffect.of(null)];
        }
      }
      cm.dispatch(spec);
      const newDoc = cm.state.doc;
      const clampedAnchor = Math.max(0, Math.min(newDoc.length, anchor));
      const newLine = newDoc.lineAt(clampedAnchor);
      return { line: newLine.number - 1, ch: clampedAnchor - newLine.from };
    } catch { /* ignored */ }
  }
  if (!safeReplaceRange(editor, text, from, to)) return null;
  const lines = String(text || "").split("\n");
  const nextPos = lines.length === 1
    ? { line: from.line, ch: from.ch + lines[0].length }
    : { line: from.line + lines.length - 1, ch: lines[lines.length - 1].length };
  const clamped = clampEditorPos(editor, nextPos);
  try { editor.setCursor(clamped); } catch { /* ignored */ }
  return clamped;
}
