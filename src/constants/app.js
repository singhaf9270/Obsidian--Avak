export const AVAK_GITHUB_REPO = "singhaf9270/Obsidian--Avak";

export const AVAK_RAW_BASE = `https://raw.githubusercontent.com/${AVAK_GITHUB_REPO}/main`;

export const AVAK_CHANGELOG_RAW_FA = `${AVAK_RAW_BASE}/CHANGELOG-FA.md`;

export const AVAK_CHANGELOG_RAW_EN = `${AVAK_RAW_BASE}/CHANGELOG.md`;

export const AVAK_RELEASES_PAGE_URL = `https://github.com/${AVAK_GITHUB_REPO}/releases`;

export const AVAK_GUIDE_URL_EN = `https://github.com/${AVAK_GITHUB_REPO}/blob/main/README.md`;

export const AVAK_GUIDE_URL_FA = `https://github.com/${AVAK_GITHUB_REPO}/blob/main/README-FA.md`;

export const TARGET_SAMPLE_RATE = 16000;

export const AVAK_HIGHLIGHT_COLORS = [
  { id: "accent", labelFa: "رنگ تم", labelEn: "Theme accent", swatch: "var(--interactive-accent)" },
  { id: "yellow", labelFa: "زرد", labelEn: "Yellow", swatch: "var(--color-yellow, #eab308)" },
  { id: "green", labelFa: "سبز", labelEn: "Green", swatch: "var(--color-green, #22c55e)" },
  { id: "blue", labelFa: "آبی", labelEn: "Blue", swatch: "var(--color-blue, #3b82f6)" },
  { id: "purple", labelFa: "بنفش", labelEn: "Purple", swatch: "var(--color-purple, #a855f7)" },
  { id: "pink", labelFa: "صورتی", labelEn: "Pink", swatch: "var(--color-pink, #ec4899)" },
  { id: "orange", labelFa: "نارنجی", labelEn: "Orange", swatch: "var(--color-orange, #f97316)" },
];

export const MEDIA_EXTENSIONS_RE = /\.(wav|mp3|mpga|mpeg|m4a|aac|ogg|oga|opus|amr|3gp|3gpp|webm|flac|mp4|mov|m4v|mkv)$/i;

export const AVAK_EMBED_MEDIA_EXT_RE = /\.(mp3|wav|m4a|aac|ogg|oga|opus|flac|webm|3gp|3gpp|amr|mp4|mov|m4v|mkv|ogv)$/i;
