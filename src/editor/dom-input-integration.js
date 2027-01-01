import { stripFeedTrailingPeriods } from "../utils/text.js";

/** @param {Element | EventTarget | null | undefined} el
 * @returns {el is HTMLElement} */
export function isEditableDomElement(el) {
  if (!el || !(el instanceof HTMLElement)) return false;
  if (el.closest(".vt-modal, .vt-quickbar, .vt-quickbar-preview-panel, .vt-inline-mic, .vt-api-mic-btn")) {
    return false;
  }
  if (el.closest(".cm-content")) return false;
  const tag = (el.tagName || "").toUpperCase();
  if (tag === "TEXTAREA") {
    const ta = /** @type {HTMLTextAreaElement} */ (el);
    return !ta.disabled && !ta.readOnly;
  }
  if (tag === "INPUT") {
    const inp = /** @type {HTMLInputElement} */ (el);
    if (inp.disabled || inp.readOnly) return false;
    const type = (inp.type || "text").toLowerCase();
    return ["text", "search", "url", "email", "tel", "number", ""].includes(type);
  }
  if (el.isContentEditable) return true;
  return false;
}

/** @param {HTMLElement} el
 * @returns {{ start: number; end: number }} */
export function getContentEditableCaretOffsets(el) {
  const fullText = el.textContent || "";
  const sel = window.getSelection?.();
  if (!sel || sel.rangeCount === 0) {
    return { start: fullText.length, end: fullText.length };
  }
  const range = sel.getRangeAt(0);
  if (!el.contains(range.startContainer) || !el.contains(range.endContainer)) {
    return { start: fullText.length, end: fullText.length };
  }
  try {
    const preStart = range.cloneRange();
    preStart.selectNodeContents(el);
    preStart.setEnd(range.startContainer, range.startOffset);
    const start = preStart.toString().length;

    const preEnd = range.cloneRange();
    preEnd.selectNodeContents(el);
    preEnd.setEnd(range.endContainer, range.endOffset);
    const end = preEnd.toString().length;

    return { start: Math.min(start, end), end: Math.max(start, end) };
  } catch {
    return { start: fullText.length, end: fullText.length };
  }
}

/** @param {HTMLElement} el
 * @param {number} targetOffset */
export function setContentEditableCaretOffset(el, targetOffset) {
  try {
    const sel = window.getSelection?.();
    if (!sel) return;
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let remaining = Math.max(0, targetOffset);
    let node = walker.nextNode();
    let lastTextNode = null;
    while (node) {
      lastTextNode = node;
      const len = node.nodeValue ? node.nodeValue.length : 0;
      if (remaining <= len) {
        const range = document.createRange();
        range.setStart(node, remaining);
        range.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range);
        return;
      }
      remaining -= len;
      node = walker.nextNode();
    }
    const range = document.createRange();
    if (lastTextNode) {
      range.setStart(lastTextNode, lastTextNode.nodeValue ? lastTextNode.nodeValue.length : 0);
    } else {
      range.selectNodeContents(el);
    }
    range.collapse(false);
    sel.removeAllRanges();
    sel.addRange(range);
  } catch { /* ignored */ }
}

export class DOMInputIntegration {
  constructor() {
    this.resetSession();
  }

  resetSession() {
    this.active = false;
    /** @type {HTMLElement | null} */
    this.el = null;
    this.prefix = "";
    this.suffix = "";
    this.originalValue = "";
    /** @type {string | null} */
    this.lastAppliedValue = null;
    /** @type {number | null} */
    this.lastCaretPos = null;
  }

  /** @param {HTMLElement | null | undefined} el
   * @returns {el is HTMLInputElement | HTMLTextAreaElement} */
  isInputLike(el) {
    const tag = (el?.tagName || "").toUpperCase();
    return tag === "INPUT" || tag === "TEXTAREA";
  }

  /** @param {HTMLElement | null | undefined} el
   * @returns {string} */
  getValue(el) {
    if (!el) return "";
    return this.isInputLike(el) ? (el.value || "") : (el.textContent || "");
  }

  /** @param {string} text
   * @returns {string} */
  normalizeSpacing(text) {
    return String(text || "")
      .replace(/\s+/g, " ")
      .replace(/\s+([.,!?;:،؛؟])/g, "$1")
      .trim();
  }

  /** @param {HTMLElement | null | undefined} el
   * @returns {boolean} */
  ensureStart(el) {
    if (!el || !el.isConnected) return false;
    if (this.active && this.el === el) {
      // Detect if user manually moved caret or edited the input while dictating
      const curVal = this.getValue(el);
      let curCaret = null;
      if (this.isInputLike(el) && typeof el.selectionStart === "number") {
        curCaret = el.selectionStart;
      } else if (!this.isInputLike(el)) {
        curCaret = getContentEditableCaretOffsets(el).start;
      }
      const valueChanged = this.lastAppliedValue !== null && curVal !== this.lastAppliedValue;
      const caretMoved = this.lastCaretPos !== null && curCaret !== null && curCaret !== this.lastCaretPos;
      if (!valueChanged && !caretMoved) return true;
    }
    this.el = el;
    this.originalValue = this.getValue(el);
    if (this.isInputLike(el)) {
      const start = typeof el.selectionStart === "number" ? el.selectionStart : this.originalValue.length;
      const end = typeof el.selectionEnd === "number" ? el.selectionEnd : start;
      this.prefix = this.originalValue.slice(0, start);
      this.suffix = this.originalValue.slice(end);
    } else {
      const { start, end } = getContentEditableCaretOffsets(el);
      this.prefix = this.originalValue.slice(0, start);
      this.suffix = this.originalValue.slice(end);
    }
    this.lastAppliedValue = this.originalValue;
    this.lastCaretPos = this.prefix.length;
    this.active = true;
    return true;
  }

  /** @param {string} str
   * @returns {string} */
  toWesternDigits(str) {
    return String(str || "")
      .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
      .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660));
  }

  /** @param {HTMLElement | null | undefined} el
   * @param {string} rawText */
  applySessionText(el, rawText) {
    if (!this.ensureStart(el)) return;
    let text = stripFeedTrailingPeriods(this.normalizeSpacing(rawText));
    const isNumberInput =
      this.isInputLike(el) && (el.type || "").toLowerCase() === "number";

    if (isNumberInput) {
      text = this.toWesternDigits(text).replace(/[^0-9.-]/g, "");
      if (!text) return;
    }

    const prevChar = this.prefix ? this.prefix.charAt(this.prefix.length - 1) : "";
    const nextChar = this.suffix ? this.suffix.charAt(0) : "";
    const leadSpace = !isNumberInput && text && prevChar && !/\s/.test(prevChar) && !/[([{«“‘]/.test(prevChar) ? " " : "";
    const trailSpace = !isNumberInput && text && nextChar && !/\s/.test(nextChar) && !/[.,!?;:،؛؟)}\]»”’]/.test(nextChar) ? " " : "";
    const nextValue = `${this.prefix}${leadSpace}${text}${trailSpace}${this.suffix}`;
    const caretPos = (this.prefix + leadSpace + text).length;

    if (this.lastAppliedValue === nextValue && this.lastCaretPos === caretPos) {
      return;
    }

    try {
      if (document.activeElement !== el) {
        try { el.focus({ preventScroll: true }); } catch { /* ignored */ }
      }
      if (this.isInputLike(el)) {
        el.value = nextValue;
        if (!isNumberInput) {
          try { el.setSelectionRange(caretPos, caretPos); } catch { /* ignored */ }
        }
      } else {
        el.textContent = nextValue;
        setContentEditableCaretOffset(el, caretPos);
      }
      this.lastAppliedValue = nextValue;
      this.lastCaretPos = caretPos;
      el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
    } catch {
      try { el.dispatchEvent(new Event("input", { bubbles: true })); } catch { /* ignored */ }
    }
  }

  /** @param {HTMLElement | null | undefined} [el] */
  finalizeSession(el) {
    const target = el || this.el;
    if (target && target.isConnected) {
      try { target.dispatchEvent(new Event("change", { bubbles: true })); } catch { /* ignored */ }
    }
    this.resetSession();
  }

  /** @param {HTMLElement | null | undefined} [el] */
  cancelSession(el) {
    const target = el || this.el;
    if (this.active && target && target.isConnected) {
      try {
        if (this.isInputLike(target)) {
          target.value = this.originalValue;
        } else {
          target.textContent = this.originalValue;
        }
        target.dispatchEvent(new Event("input", { bubbles: true }));
      } catch { /* ignored */ }
    }
    this.resetSession();
  }
}
