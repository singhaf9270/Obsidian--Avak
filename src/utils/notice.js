import { Notice, setIcon } from "obsidian";
import { isRtlText } from "./time.js";

/** @param {string} message
 * @param {number | { duration?: number; type?: "success" | "error" | "warning" | "info" | null }} [options]
 * @returns {ObsidianNotice | null} */
export function avakNotice(message, options = {}) {
  const text = String(message || "").trim();
  if (!text) return null;
  const duration = typeof options === "number" ? options : (options.duration ?? 4500);
  const explicitType = typeof options === "object" ? options.type : null;

  let type = explicitType;
  if (!type) {
    if (/خطا|کرش|نشد|نبود|معتبر نیست|پشتیبانی نمی‌شود|error|fail|crash|invalid|not found|unsupported/i.test(text)) {
      type = "error";
    } else if (/متوقف|لغو|حذف|هشدار|stop|cancel|delete|pause/i.test(text)) {
      type = "warning";
    } else if (/موفقیت|تکمیل|منتقل شد|درج شد|ذخیره|کپی شد|نصب شدند|complete|saved|copied|inserted|installed|transferred/i.test(text)) {
      type = "success";
    } else {
      type = "info";
    }
  }

  /** @type {Record<string, string>} */
  const iconMap = {
    success: "check-circle-2",
    error: "alert-circle",
    warning: "alert-triangle",
    info: "sparkles",
  };

  const frag = document.createDocumentFragment();
  const wrap = document.createElement("div");
  wrap.className = `vt-notice is-${type}`;
  wrap.setAttribute("dir", isRtlText(text, true) ? "rtl" : "ltr");

  const iconEl = document.createElement("span");
  iconEl.className = "vt-notice-icon";
  setIcon(iconEl, iconMap[type] || "sparkles");

  const textEl = document.createElement("span");
  textEl.className = "vt-notice-text";
  textEl.textContent = text;

  wrap.append(iconEl, textEl);
  frag.appendChild(wrap);
  const notice = new Notice(frag, duration);
  const hostEl = notice?.noticeEl || notice?.containerEl || wrap.closest?.(".notice");
  if (hostEl) hostEl.classList.add("vt-notice-host");
  return notice;
}
