import { setIcon } from "obsidian";

/** @param {{ getMedia: () => HTMLMediaElement | null; plugin?: AvakPluginLike | null; fa?: boolean; keepFocus?: ((el: HTMLElement) => void) | null }} [opts]
 * @returns {AvakVolumeControl} */
export function createAvakVolumeControl({
  getMedia,
  plugin = null,
  fa = true,
  keepFocus = null,
} = {}) {
  const wrap = document.createElement("div");
  wrap.className = "vt-vol-control";
  wrap.setAttribute("dir", "ltr");

  const getSavedVolume = () => {
    const v = Number(plugin?.settings?.playerVolume);
    return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 1;
  };
  let lastNonZero = Math.max(0.15, getSavedVolume() || 0.8);
  /** @type {number | null} */
  let saveTimer = null;
  /** @param {number} vol */
  const persistVolume = (vol) => {
    if (!plugin?.settings) return;
    plugin.settings.playerVolume = Number(Math.max(0, Math.min(1, vol)).toFixed(2));
    if (saveTimer !== null) window.clearTimeout(saveTimer);
    saveTimer = window.setTimeout(() => {
      saveTimer = null;
      plugin.saveData?.(plugin.settings)?.catch?.(() => {});
    }, 350);
  };

  const muteBtn = document.createElement("button");
  muteBtn.type = "button";
  muteBtn.className = "vt-ghost-icon-btn vt-vol-btn";
  muteBtn.title = fa ? "قطع / وصل صدا" : "Mute / Unmute";
  setIcon(muteBtn, "volume-2");
  if (typeof keepFocus === "function") keepFocus(muteBtn);

  const slider = document.createElement("input");
  slider.type = "range";
  slider.className = "vt-vol-range";
  slider.min = "0";
  slider.max = "1";
  slider.step = "0.02";
  slider.value = String(getSavedVolume());
  slider.title = fa ? "تنظیم بلندی صدا" : "Volume";
  slider.setAttribute("aria-label", slider.title);

  /** @param {Event} e */
  const stopBubble = (e) => e.stopPropagation();
  wrap.addEventListener("click", stopBubble);
  wrap.addEventListener("dblclick", stopBubble);
  slider.addEventListener("mousedown", stopBubble);
  slider.addEventListener("pointerdown", stopBubble);

  const syncVisual = () => {
    const m = typeof getMedia === "function" ? getMedia() : null;
    const isMuted = m ? Boolean(m.muted) : false;
    const rawVol = m && Number.isFinite(m.volume) ? m.volume : getSavedVolume();
    const effVol = isMuted ? 0 : Math.max(0, Math.min(1, rawVol));
    if (effVol > 0.02) lastNonZero = effVol;

    slider.value = String(effVol);
    slider.style.setProperty("--vt-vol-pct", `${Math.round(effVol * 100)}%`);

    const iconName = effVol <= 0.001 ? "volume-x" : (effVol < 0.5 ? "volume-1" : "volume-2");
    if (muteBtn.dataset.volIcon !== iconName) {
      muteBtn.dataset.volIcon = iconName;
      muteBtn.empty();
      setIcon(muteBtn, iconName);
    }
    const pctText = `${Math.round(effVol * 100)}%`;
    slider.title = fa ? `بلندی صدا: ${pctText}` : `Volume: ${pctText}`;
  };

  muteBtn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    const m = typeof getMedia === "function" ? getMedia() : null;
    if (!m) return;
    if (m.muted || m.volume <= 0.001) {
      m.muted = false;
      m.volume = Math.max(0.15, Math.min(1, lastNonZero || 0.8));
      persistVolume(m.volume);
    } else {
      lastNonZero = Math.max(0.15, m.volume);
      m.muted = true;
    }
    syncVisual();
  });

  slider.addEventListener("input", (e) => {
    e.stopPropagation();
    const val = Math.max(0, Math.min(1, parseFloat(slider.value) || 0));
    const m = typeof getMedia === "function" ? getMedia() : null;
    if (m) {
      m.volume = val;
      m.muted = val <= 0.001;
    }
    if (val > 0.02) lastNonZero = val;
    persistVolume(val);
    syncVisual();
  });

  wrap.append(muteBtn, slider);
  syncVisual();

  return {
    el: wrap,
    sync: syncVisual,
    applySavedToMedia(media) {
      if (!media) return;
      const saved = getSavedVolume();
      try {
        media.volume = saved;
        media.muted = saved <= 0.001;
      } catch { /* ignored */ }
      syncVisual();
    },
    dispose() {
      if (saveTimer !== null) {
        window.clearTimeout(saveTimer);
        saveTimer = null;
      }
    },
  };
}
