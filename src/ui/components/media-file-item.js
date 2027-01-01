import { setIcon } from "obsidian";
import { formatSecondsClock } from "../../utils/time.js";

/** @param {{ name?: string; path?: string; sizeBytes?: number; durationSec?: number; sourceLabel?: string; sourceTone?: string; compact?: boolean; selected?: boolean; partial?: boolean; iconName?: string; customBadge?: string; fa?: boolean; onSelect?: (() => void) | null; onDelete?: (() => void) | null }} [opts]
 * @returns {HTMLDivElement} */
export function createMediaFileItem({
  name = "audio",
  path = "",
  sizeBytes = 0,
  durationSec = 0,
  sourceLabel = "",
  sourceTone = "",
  compact = false,
  selected = false,
  partial = false,
  iconName = "",
  customBadge = "",
  fa = true,
  onSelect = null,
  onDelete = null,
} = {}) {
  const cleanName = String(name || path || "audio").trim();
  const isFolder = iconName === "folder" || iconName === "folder-check" || iconName === "folder-open";
  const dotIdx = !isFolder ? cleanName.lastIndexOf(".") : -1;
  const ext = dotIdx > 0 && dotIdx < cleanName.length - 1
    ? cleanName.slice(dotIdx + 1).toUpperCase().slice(0, 5)
    : "";
  const isVideo = !isFolder && /\.(mp4|mov|m4v|webm|mkv|3gp|3gpp)$/i.test(cleanName);

  const folderOnly = (() => {
    if (!path || !path.includes("/")) return "";
    const parts = path.split("/");
    parts.pop();
    return parts.join("/");
  })();

  const item = document.createElement("div");
  item.className =
    "vt-media-item" +
    (compact ? " is-compact" : "") +
    (selected ? " is-selected" : "") +
    (!selected && partial ? " is-partial" : "");
  item.setAttribute("role", "button");
  item.setAttribute("tabindex", "0");
  item.setAttribute("aria-pressed", selected ? "true" : (partial ? "mixed" : "false"));
  item.title = path || cleanName;

  const iconBox = document.createElement("span");
  iconBox.className = "vt-media-item-icon" + (isVideo ? " is-video" : "") + (isFolder ? " is-folder" : "");
  setIcon(iconBox, iconName || (isVideo ? "file-video" : "file-audio"));

  const body = document.createElement("div");
  body.className = "vt-media-item-body";

  const titleRow = document.createElement("div");
  titleRow.className = "vt-media-item-title-row";

  const nameEl = document.createElement("span");
  nameEl.className = "vt-media-item-name";
  nameEl.setAttribute("dir", "auto");
  nameEl.textContent = cleanName;
  titleRow.appendChild(nameEl);

  if (customBadge) {
    const cBadge = document.createElement("span");
    cBadge.className = "vt-media-custom-badge";
    cBadge.setAttribute("dir", "auto");
    cBadge.textContent = customBadge;
    titleRow.appendChild(cBadge);
  } else if (ext) {
    const extEl = document.createElement("span");
    extEl.className = "vt-media-ext-pill" + (isVideo ? " is-video" : "");
    extEl.setAttribute("dir", "ltr");
    extEl.textContent = ext;
    titleRow.appendChild(extEl);
  }

  body.appendChild(titleRow);

  /** @type {Array<{ text: string; ltr?: boolean; badge?: boolean; tone?: string; path?: boolean }>} */
  const metaParts = [];
  if (durationSec > 0) metaParts.push({ text: formatSecondsClock(durationSec), ltr: true });
  if (sizeBytes > 0) metaParts.push({ text: `${(sizeBytes / 1048576).toFixed(1)} MB`, ltr: true });
  if (sourceLabel) metaParts.push({ text: sourceLabel, badge: true, tone: sourceTone });
  if (folderOnly) metaParts.push({ text: folderOnly, path: true, ltr: true });

  if (metaParts.length) {
    const metaRow = document.createElement("div");
    metaRow.className = "vt-media-item-meta";
    for (const part of metaParts) {
      const span = document.createElement("span");
      if (part.badge) {
        span.className = "vt-media-source-badge" + (part.tone ? ` is-${part.tone}` : "");
      } else if (part.path) {
        span.className = "vt-media-meta-path";
      } else {
        span.className = "vt-media-meta-chip";
      }
      if (part.ltr) span.setAttribute("dir", "ltr");
      span.textContent = part.text;
      metaRow.appendChild(span);
    }
    body.appendChild(metaRow);
  }

  item.append(iconBox, body);

  if (selected) {
    const checkBadge = document.createElement("span");
    checkBadge.className = "vt-media-item-check";
    checkBadge.setAttribute("aria-hidden", "true");
    setIcon(checkBadge, "check");
    item.appendChild(checkBadge);
  } else if (partial) {
    const partBadge = document.createElement("span");
    partBadge.className = "vt-media-item-check is-partial";
    partBadge.setAttribute("aria-hidden", "true");
    setIcon(partBadge, "minus");
    item.appendChild(partBadge);
  }

  if (typeof onDelete === "function") {
    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "vt-media-item-del";
    delBtn.title = fa ? "حذف از تاریخچه" : "Remove from history";
    delBtn.setAttribute("aria-label", delBtn.title);
    setIcon(delBtn, "x");
    delBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      onDelete(e);
    });
    item.appendChild(delBtn);
  }

  /** @param {Event} e */
  const triggerSelect = (e) => {
    const tEl = e.target instanceof Element ? e.target : null;
    if (tEl?.closest?.(".vt-media-item-del")) return;
    onSelect?.(e);
  };
  item.addEventListener("click", triggerSelect);
  item.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      triggerSelect(e);
    }
  });

  return item;
}
