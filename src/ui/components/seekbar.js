import { formatSecondsClock } from "../../utils/time.js";

/** @param {{ getMedia: () => HTMLMediaElement | null; onSeek?: ((sec: number, dur: number) => void) | null; fa?: boolean; showEdgeTimes?: boolean; centerLabel?: string }} [opts]
 * @returns {AvakSeekbarController} */
export function createAvakInteractiveSeekbar({
  getMedia,
  onSeek = null,
  fa = true,
  showEdgeTimes = true,
  centerLabel = "",
} = {}) {
  const wrap = document.createElement("div");
  wrap.className = "vt-seekbar-block";
  wrap.setAttribute("dir", "ltr");

  const hitArea = document.createElement("div");
  hitArea.className = "vt-seek-hit";
  hitArea.setAttribute("role", "slider");
  hitArea.setAttribute("tabindex", "0");
  hitArea.setAttribute("aria-label", fa ? "نوار زمان پخش" : "Playback timeline");

  const track = document.createElement("div");
  track.className = "vt-seek-track";

  const bufferedEl = document.createElement("div");
  bufferedEl.className = "vt-seek-buffered";

  const fillEl = document.createElement("div");
  fillEl.className = "vt-seek-fill";

  const thumbEl = document.createElement("div");
  thumbEl.className = "vt-seek-thumb";

  const hoverTip = document.createElement("div");
  hoverTip.className = "vt-seek-hover-tip";
  hoverTip.textContent = "00:00";

  track.append(bufferedEl, fillEl, thumbEl);
  hitArea.append(track, hoverTip);
  wrap.appendChild(hitArea);

  /** @type {HTMLSpanElement | null} */
  let curTimeEl = null;
  /** @type {HTMLSpanElement | null} */
  let durTimeEl = null;
  /** @type {HTMLSpanElement | null} */
  let midTitleEl = null;
  if (showEdgeTimes) {
    const timesRow = document.createElement("div");
    timesRow.className = "vt-seek-times";
    curTimeEl = document.createElement("span");
    curTimeEl.className = "vt-seek-time-cur";
    curTimeEl.textContent = "00:00";
    timesRow.appendChild(curTimeEl);

    if (centerLabel) {
      midTitleEl = document.createElement("span");
      midTitleEl.className = "vt-seek-mid-title";
      midTitleEl.setAttribute("dir", "auto");
      midTitleEl.textContent = centerLabel;
      midTitleEl.title = centerLabel;
      timesRow.appendChild(midTitleEl);
    }

    durTimeEl = document.createElement("span");
    durTimeEl.className = "vt-seek-time-dur";
    durTimeEl.textContent = "00:00";
    timesRow.appendChild(durTimeEl);
    wrap.appendChild(timesRow);
  }

  let isDragging = false;
  let lastDuration = 0;

  const getDuration = () => {
    const m = typeof getMedia === "function" ? getMedia() : null;
    if (m && Number.isFinite(m.duration) && m.duration > 0) return m.duration;
    return lastDuration;
  };

  /** @param {number} clientX
   * @returns {number} */
  const clientXToRatio = (clientX) => {
    const rect = track.getBoundingClientRect();
    if (!rect || rect.width <= 0) return 0;
    return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  };

  /** @param {number} cur
   * @param {number} dur */
  const paintVisual = (cur, dur) => {
    const safeDur = Number.isFinite(dur) && dur > 0 ? dur : 0;
    const safeCur = Number.isFinite(cur) && cur > 0 ? cur : 0;
    const pct = safeDur > 0 ? Math.max(0, Math.min(100, (safeCur / safeDur) * 100)) : 0;
    fillEl.setCssStyles({ width: `${pct}%` });
    thumbEl.setCssStyles({ left: `${pct}%` });
    hitArea.setAttribute("aria-valuemin", "0");
    hitArea.setAttribute("aria-valuemax", String(Math.round(safeDur)));
    hitArea.setAttribute("aria-valuenow", String(Math.round(safeCur)));
    if (curTimeEl) curTimeEl.textContent = formatSecondsClock(safeCur);
    if (durTimeEl) durTimeEl.textContent = formatSecondsClock(safeDur);

    const m = typeof getMedia === "function" ? getMedia() : null;
    if (m && safeDur > 0 && m.buffered && m.buffered.length > 0) {
      try {
        const endBuf = m.buffered.end(m.buffered.length - 1);
        const bufPct = Math.max(0, Math.min(100, (endBuf / safeDur) * 100));
        bufferedEl.setCssStyles({ width: `${bufPct}%` });
      } catch { /* ignored */ }
    } else {
      bufferedEl.setCssStyles({ width: "0%" });
    }
  };

  /** @param {number} clientX */
  const updateHover = (clientX) => {
    const dur = getDuration();
    if (dur <= 0) {
      hoverTip.classList.remove("is-visible");
      return;
    }
    const ratio = clientXToRatio(clientX);
    const sec = ratio * dur;
    hoverTip.textContent = formatSecondsClock(sec);
    hoverTip.setCssStyles({ left: `${Math.max(4, Math.min(96, ratio * 100))}%` });
    hoverTip.classList.add("is-visible");
  };

  /** @param {number} clientX */
  const seekToClientX = (clientX) => {
    const dur = getDuration();
    if (dur <= 0) return;
    const ratio = clientXToRatio(clientX);
    const sec = ratio * dur;
    paintVisual(sec, dur);
    const m = typeof getMedia === "function" ? getMedia() : null;
    if (m) {
      try { m.currentTime = sec; } catch { /* ignored */ }
    }
    onSeek?.(sec, dur);
  };

  hitArea.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    e.preventDefault();
    e.stopPropagation();
    isDragging = true;
    hitArea.classList.add("is-dragging");
    try { hitArea.setPointerCapture(e.pointerId); } catch { /* ignored */ }
    seekToClientX(e.clientX);
    updateHover(e.clientX);
  });

  hitArea.addEventListener("pointermove", (e) => {
    if (isDragging) {
      e.preventDefault();
      e.stopPropagation();
      seekToClientX(e.clientX);
      updateHover(e.clientX);
    } else if (e.pointerType === "mouse") {
      updateHover(e.clientX);
    }
  });

  /** @param {PointerEvent} e */
  const endDrag = (e) => {
    if (!isDragging) return;
    isDragging = false;
    hitArea.classList.remove("is-dragging");
    try { hitArea.releasePointerCapture(e.pointerId); } catch { /* ignored */ }
    if (e.pointerType !== "mouse") {
      hoverTip.classList.remove("is-visible");
    }
  };
  hitArea.addEventListener("pointerup", endDrag);
  hitArea.addEventListener("pointercancel", endDrag);
  hitArea.addEventListener("pointerleave", () => {
    if (!isDragging) hoverTip.classList.remove("is-visible");
  });

  hitArea.addEventListener("keydown", (e) => {
    const m = typeof getMedia === "function" ? getMedia() : null;
    const dur = getDuration();
    if (!m || dur <= 0) return;
    let delta = 0;
    if (e.key === "ArrowLeft") delta = -5;
    else if (e.key === "ArrowRight") delta = 5;
    else if (e.key === "Home") delta = -(m.currentTime || 0);
    else if (e.key === "End") delta = dur - (m.currentTime || 0);
    if (delta !== 0) {
      e.preventDefault();
      e.stopPropagation();
      const next = Math.max(0, Math.min(dur, (m.currentTime || 0) + delta));
      try { m.currentTime = next; } catch { /* ignored */ }
      paintVisual(next, dur);
      onSeek?.(next, dur);
    }
  });

  return {
    el: wrap,
    updateProgress(cur, dur) {
      if (Number.isFinite(dur) && dur > 0) lastDuration = dur;
      if (!isDragging) {
        paintVisual(cur, lastDuration);
      }
    },
    reset() {
      lastDuration = 0;
      paintVisual(0, 0);
    },
  };
}
