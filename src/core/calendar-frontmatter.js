import { DEFAULT_FRONTMATTER_TEMPLATE } from "../constants/defaults.js";
import { parseFrontmatterAudioValue } from "../utils/media.js";

/** @param {ObsidianApp | null | undefined} app
 * @returns {PersianCalendarApi | null} */
export function getPersianCalendarApi(app) {
  try {
    const plg = /** @type {{ api?: PersianCalendarApi } | null | undefined} */ (app?.plugins?.getPlugin?.("persian-calendar"));
    return plg?.api || null;
  } catch {
    return null;
  }
}

/** @param {ObsidianApp | null | undefined} app
 * @param {Date} [date]
 * @param {{ calendarType?: string; usePersianNumbers?: boolean; hijriBasis?: string }} [options]
 * @returns {AvakDateTokens} */
export function getDateTokens(app, date = new Date(), options = {}) {
  const pcApi = getPersianCalendarApi(app);
  /** @param {number} n */
  const pad = (n) => String(n).padStart(2, "0");
  const gy = date.getFullYear();
  const gm = date.getMonth() + 1;
  const gd = date.getDate();
  const hh = pad(date.getHours());
  const mm = pad(date.getMinutes());
  const ss = pad(date.getSeconds());

  const gregorianDate = `${gy}-${pad(gm)}-${pad(gd)}`;
  const time = `${hh}:${mm}:${ss}`;
  const hijriOpts = options.hijriBasis === "umalqura" ? { base: "umalqura" } : undefined;

  let jy = gy;
  let jm = gm;
  let jd = gd;
  let jalaliMonthFa = "";
  let jalaliMonthEn = "";
  let seasonFa = "";
  let seasonEn = "";
  let hijriDate = "";
  let isHoliday = false;
  /** @type {PersianCalendarEventItem[]} */
  let events = [];

  if (pcApi && typeof pcApi.gregorianToJalali === "function") {
    try {
      const j = pcApi.gregorianToJalali(gy, gm, gd);
      if (j && Number.isFinite(j.jy)) {
        jy = j.jy;
        jm = j.jm;
        jd = j.jd;
      }
    } catch { /* ignored */ }
    if (typeof pcApi.jalaliMonthName === "function") {
      try { jalaliMonthFa = pcApi.jalaliMonthName(jm) || ""; } catch { /* ignored */ }
      try { jalaliMonthEn = pcApi.jalaliMonthName(jm, "en") || ""; } catch { /* ignored */ }
    }
    if (typeof pcApi.seasonName === "function") {
      const seasonIdx = Math.min(4, Math.max(1, Math.floor((jm - 1) / 3) + 1));
      try { seasonFa = pcApi.seasonName(seasonIdx) || ""; } catch { /* ignored */ }
      try { seasonEn = pcApi.seasonName(seasonIdx, "en") || ""; } catch { /* ignored */ }
    }
    if (typeof pcApi.gregorianToHijri === "function") {
      try {
        const h = hijriOpts ? pcApi.gregorianToHijri(gy, gm, gd, hijriOpts) : pcApi.gregorianToHijri(gy, gm, gd);
        if (h && Number.isFinite(h.hy)) {
          hijriDate = `${h.hy}-${pad(h.hm)}-${pad(h.hd)}`;
        }
      } catch { /* ignored */ }
    }
    if (typeof pcApi.checkHoliday === "function") {
      try { isHoliday = Boolean(pcApi.checkHoliday(date)); } catch { /* ignored */ }
    }
    if (typeof pcApi.dateToEvents === "function") {
      try {
        events = (hijriOpts ? pcApi.dateToEvents(date, hijriOpts) : pcApi.dateToEvents(date)) || [];
      } catch { /* ignored */ }
    }
  } else {
    try {
      const parts = new Intl.DateTimeFormat("en-u-ca-persian", {
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).formatToParts(date);
      jy = parseInt(parts.find((p) => p.type === "year")?.value || String(gy), 10);
      jm = parseInt(parts.find((p) => p.type === "month")?.value || String(gm), 10);
      jd = parseInt(parts.find((p) => p.type === "day")?.value || String(gd), 10);
    } catch { /* ignored */ }
  }

  const jalaliDateRaw = `${jy}-${pad(jm)}-${pad(jd)}`;
  const useJalali = options.calendarType !== "gregorian";
  const activeDateRaw = useJalali ? jalaliDateRaw : gregorianDate;

  /** @param {string | number} val
   * @returns {string} */
  const formatNum = (val) => {
    const s = String(val ?? "");
    if (options.usePersianNumbers) {
      if (pcApi && typeof pcApi.toFaNumber === "function") return pcApi.toFaNumber(s);
      return s.replace(/\d/g, (d) => "۰۱۲۳۴۵۶۷۸۹"[Number(d)]);
    }
    if (pcApi && typeof pcApi.toEnNumber === "function") return pcApi.toEnNumber(s);
    return s;
  };

  const eventTitles = events
    .map((e) => {
      if (!e) return "";
      if (typeof e.title === "string") return e.title;
      if (e.title && typeof e.title === "object") return e.title.fa || e.title.en || "";
      return "";
    })
    .filter(Boolean);

  return {
    hasPersianCalendarPlugin: Boolean(pcApi),
    date: formatNum(activeDateRaw),
    jalali_date: formatNum(jalaliDateRaw),
    jalali_year: formatNum(jy),
    jalali_month: formatNum(pad(jm)),
    jalali_month_name: jalaliMonthFa,
    jalali_month_name_en: jalaliMonthEn,
    jalali_day: formatNum(pad(jd)),
    season: seasonFa,
    season_en: seasonEn,
    gregorian_date: formatNum(gregorianDate),
    hijri_date: hijriDate ? formatNum(hijriDate) : "",
    time: formatNum(time),
    datetime: `${formatNum(activeDateRaw)} ${formatNum(time)}`,
    holiday: isHoliday ? "true" : "false",
    events: eventTitles.length
      ? `[${eventTitles.map((t) => `"${String(t).replace(/"/g, '\\"')}"`).join(", ")}]`
      : "[]",
    fileDateStamp: `${activeDateRaw}_${hh}-${mm}-${ss}`,
  };
}

/** @param {ObsidianApp | null | undefined} app
 * @param {AvakSettings | null | undefined} settings
 * @param {{ date?: Date; source?: string; language?: string; audio?: string; audio_name?: string }} [meta]
 * @returns {string} */
export function buildFrontmatterBlock(app, settings, meta = {}) {
  if (settings?.enableFrontmatter === false) return "";
  let template = String(
    settings?.frontmatterTemplate ?? DEFAULT_FRONTMATTER_TEMPLATE
  ).trim();
  if (!template) return "";

  template = template
    .replace(/^---\s*\r?\n/, "")
    .replace(/\r?\n---\s*$/, "")
    .trim();
  if (!template) return "";

  const tokens = getDateTokens(app, meta.date || new Date(), {
    calendarType: settings?.calendarType || "jalali",
    usePersianNumbers: Boolean(settings?.usePersianNumbers),
    hijriBasis: settings?.hijriBasis || "iran",
  });

  const rawAudioLink = String(meta.audio || "").trim();
  const hasAudio = Boolean(rawAudioLink && rawAudioLink !== "/" && rawAudioLink !== "[[/]]");
  const cleanAudioPath = hasAudio ? parseFrontmatterAudioValue(rawAudioLink) : "";
  const cleanAudioName = String(meta.audio_name || (cleanAudioPath ? cleanAudioPath.split(/[\\/]/).pop() : "") || "").trim();

  /** @type {Record<string, unknown>} */
  const vars = {
    ...tokens,
    source: meta.source || "voice",
    language: meta.language || settings?.language || "fa",
    audio: hasAudio ? rawAudioLink : "",
    audio_link: hasAudio ? rawAudioLink : "",
    audio_path: cleanAudioPath,
    audio_name: cleanAudioName,
  };

  const AUDIO_KEYS = new Set(["audio", "audio_link", "audio_path", "audio_name"]);
  /** @type {string[]} */
  const outLines = [];
  for (const line of template.split(/\r?\n/)) {
    // If line references an audio token and no audio link exists for this note, cleanly omit that YAML line
    const audioMatch = line.match(/\{\{\s*(audio|audio_link|audio_path|audio_name)\s*\}\}/);
    if (audioMatch && !hasAudio) {
      continue;
    }

    const renderedLine = line.replace(/(["']?)\{\{\s*([a-zA-Z0-9_]+)\s*\}\}(["']?)/g, (/** @type {string} */ _full, /** @type {string} */ q1, /** @type {string} */ key, /** @type {string} */ q2) => {
      if (!Object.prototype.hasOwnProperty.call(vars, key)) return "";
      const val = String(vars[key] ?? "");
      if (!val) return q1 && q2 ? `${q1}${q2}` : "";
      if (AUDIO_KEYS.has(key)) {
        // Always ensure YAML-safe quoting for [[wikilinks]] and file:/// links without double-quoting
        const escaped = val.replace(/"/g, '\\"');
        return `"${escaped}"`;
      }
      return `${q1}${val}${q2}`;
    });
    outLines.push(renderedLine);
  }

  const finalBody = outLines.join("\n").trim();
  if (!finalBody) return "";
  return `---\n${finalBody}\n---\n\n`;
}
