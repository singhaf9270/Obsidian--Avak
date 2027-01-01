import { setIcon } from "obsidian";
import { avakNotice } from "../utils/notice.js";
import { stripFeedTrailingPeriods } from "../utils/text.js";

/** @param {AvakPluginLike} plugin
 * @param {HTMLInputElement | HTMLTextAreaElement | HTMLElement} inputEl
 * @param {AvakAttachInputOptions} [options]
 * @returns {AvakAttachInputController} */
export function attachAvakToInput(plugin, inputEl, options = {}) {
  if (!inputEl) throw new Error("attachToInput requires a valid input, textarea, or contenteditable element.");

  const fa = (options.uiLanguage || plugin.settings.uiLanguage) === "fa";
  const mode = options.mode || "append"; // "append" | "replace" | "cursor"
  const isContentEditable = Boolean(inputEl.isContentEditable) && !("value" in inputEl);
  const fieldEl = /** @type {HTMLInputElement | HTMLTextAreaElement} */ (inputEl);

  inputEl.dataset.avakApiInput = "1";
  plugin.markApiContainer?.(inputEl);

  const button = document.createElement("button");
  button.type = "button";
  button.className = "vt-api-mic-btn" + (options.buttonClass ? ` ${options.buttonClass}` : "");
  setIcon(button, "mic");
  button.title = fa ? "تایپ صوتی با Avak" : "Voice input with Avak";
  button.setAttribute("aria-label", button.title);
  button.addEventListener("mousedown", (e) => e.preventDefault());

  if (options.buttonContainer) {
    options.buttonContainer.appendChild(button);
  } else if (inputEl.parentElement) {
    inputEl.insertAdjacentElement("afterend", button);
  }

  let active = false;
  let busy = false;
  let prefixText = "";
  let suffixText = "";
  /** @type {string | null} */
  let lastWrittenVal = null;

  /** @returns {string} */
  const getValue = () => (isContentEditable ? (inputEl.textContent || "") : (fieldEl.value || ""));
  /** @param {string} val */
  const setValue = (val) => {
    if (val === lastWrittenVal && getValue() === val) return;
    lastWrittenVal = val;
    if (isContentEditable) {
      inputEl.textContent = val;
    } else {
      fieldEl.value = val;
    }
    inputEl.dispatchEvent(new Event("input", { bubbles: true }));
  };

  /** @param {string} state */
  const setBtnState = (state) => {
    button.classList.toggle("is-recording", state === "recording");
    button.classList.toggle("is-preparing", state === "preparing");
    button.empty();
    if (state === "recording") {
      setIcon(button, "square");
      button.title = fa ? "توقف ضبط" : "Stop recording";
    } else if (state === "preparing") {
      setIcon(button, "loader");
      button.title = fa ? "آماده‌سازی…" : "Preparing…";
    } else {
      setIcon(button, "mic");
      button.title = fa ? "تایپ صوتی با Avak" : "Voice input with Avak";
    }
    button.setAttribute("aria-label", button.title);
  };

  const stripPeriodsInFeed = options.stripFeedPeriods !== false;
  /** @param {string} spoken */
  const applySpokenText = (spoken) => {
    const rawTrimmed = String(spoken || "").trim();
    const clean = stripPeriodsInFeed ? stripFeedTrailingPeriods(rawTrimmed) : rawTrimmed;
    if (mode === "replace") {
      setValue(clean);
    } else if (mode === "cursor" && !isContentEditable) {
      const sepBefore = prefixText && !/\s$/.test(prefixText) && clean ? " " : "";
      const sepAfter = suffixText && !/^\s/.test(suffixText) && clean ? " " : "";
      const next = `${prefixText}${sepBefore}${clean}${sepAfter}${suffixText}`;
      setValue(next);
      const caret = (prefixText + sepBefore + clean).length;
      try { fieldEl.setSelectionRange(caret, caret); } catch { /* ignored */ }
    } else {
      const sep = prefixText && !/\s$/.test(prefixText) && clean ? " " : "";
      setValue(`${prefixText}${sep}${clean}`);
    }
  };

  const start = async () => {
    if (busy || active) return;
    busy = true;
    lastWrittenVal = null;
    plugin.markApiContainer?.(inputEl);
    setBtnState("preparing");

    const current = getValue();
    if (mode === "cursor" && !isContentEditable && typeof fieldEl.selectionStart === "number") {
      prefixText = current.slice(0, fieldEl.selectionStart);
      suffixText = current.slice(fieldEl.selectionEnd ?? fieldEl.selectionStart);
    } else if (mode === "append") {
      prefixText = current;
      suffixText = "";
    } else {
      prefixText = "";
      suffixText = "";
    }

    try {
      await plugin.api.startRecording({
        language: options.language || plugin.settings.language,
        liveInsert: false,
        recordAudio: false,
        onStateChange: (state) => {
          active = state === "recording";
          setBtnState(active ? "recording" : "idle");
          if (active) options.onStart?.();
        },
        onTranscript: (text) => {
          applySpokenText(text);
          options.onTranscript?.(text, getValue());
        },
        onError: (err) => {
          avakNotice(err);
          options.onError?.(err);
        },
      });
    } catch (err) {
      active = false;
      setBtnState("idle");
      const msg = err instanceof Error ? err.message : String(err);
      avakNotice(msg);
      options.onError?.(msg);
    } finally {
      busy = false;
    }
  };

  const stop = async () => {
    if (!active && !plugin.recognition.isRecording) return null;
    busy = true;
    setBtnState("preparing");
    try {
      const res = await plugin.api.stopRecording();
      if (res?.text) applySpokenText(res.text);
      active = false;
      setBtnState("idle");
      inputEl.dispatchEvent(new Event("change", { bubbles: true }));
      options.onStop?.(res?.text || "", getValue());
      return res;
    } finally {
      busy = false;
    }
  };

  const toggle = () => (active ? stop() : start());
  button.addEventListener("click", toggle);

  const destroy = () => {
    if (active) plugin.api.cancelRecording().catch(() => {});
    try { delete inputEl.dataset.avakApiInput; } catch { /* ignored */ }
    button.removeEventListener("click", toggle);
    button.remove();
  };

  return {
    button,
    start,
    stop,
    toggle,
    isRecording: () => active,
    destroy,
  };
}
