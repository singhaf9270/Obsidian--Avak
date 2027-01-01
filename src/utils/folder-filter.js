import { normalizePath } from "obsidian";

/** @param {string | null | undefined} raw
 * @returns {string} */
export function normalizeFolderRule(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return "";
  if (trimmed === "/" || trimmed === ".") return "/";
  const cleaned = trimmed.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!cleaned) return "/";
  return safeNormalizePath(cleaned);
}

/** @param {string | null | undefined} rawText
 * @returns {string[]} */
export function parseFolderFilterList(rawText) {
  const lines = String(rawText || "").split(/\r?\n/);
  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {string[]} */
  const out = [];
  for (const line of lines) {
    const rule = normalizeFolderRule(line);
    if (!rule) continue;
    const key = rule.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(rule);
  }
  return out;
}

/** @param {string | null | undefined} notePath
 * @param {AvakSettings | null | undefined} settings
 * @returns {boolean} */
export function isNotePathAllowedByFolderFilter(notePath, settings) {
  const mode = settings?.folderFilterMode || "all";
  if (mode === "all") return true;
  const rules = parseFolderFilterList(settings?.folderFilterList || "");
  if (!rules.length) return true;

  const cleanNote = safeNormalizePath(notePath || "");
  if (!cleanNote) return true;
  const noteLower = cleanNote.toLowerCase();
  const isRootFile = !cleanNote.includes("/");

  let matched = false;
  for (const rule of rules) {
    if (rule === "/") {
      if (isRootFile) {
        matched = true;
        break;
      }
      continue;
    }
    const ruleLower = rule.toLowerCase();
    if (noteLower === ruleLower || noteLower.startsWith(ruleLower + "/")) {
      matched = true;
      break;
    }
  }

  return mode === "exclude" ? !matched : matched;
}

/** @param {ObsidianApp | null | undefined} app
 * @returns {string[]} */
export function getAllVaultFolderPaths(app) {
  /** @type {string[]} */
  const folders = [];
  try {
    const all = app?.vault?.getAllLoadedFiles?.() || [];
    for (const item of all) {
      if (item && "children" in item && Array.isArray(/** @type {ObsidianTFolder} */ (item).children)) {
        const p = normalizeFolderRule(item.path || "/");
        if (p) folders.push(p);
      }
    }
  } catch { /* ignored */ }
  const unique = Array.from(new Set(folders));
  unique.sort((a, b) => {
    if (a === "/") return -1;
    if (b === "/") return 1;
    return a.localeCompare(b);
  });
  return unique;
}

/** @param {ObsidianVault | null | undefined} vault
 * @param {string | null | undefined} folderPath
 * @returns {Promise<void>} */
export async function ensureFolderExists(vault, folderPath) {
  const clean = normalizePath(folderPath || "");
  if (!clean || !vault?.adapter) return;
  const parts = clean.split("/").filter(Boolean);
  let current = "";
  for (const part of parts) {
    current = current ? `${current}/${part}` : part;
    if (!(await vault.adapter.exists(current))) {
      await vault.adapter.mkdir(current);
    }
  }
}

/** @param {string | null | undefined} p
 * @returns {string} */
export function safeNormalizePath(p) {
  const raw = String(p || "").trim();
  if (!raw || raw === "/") return "";
  const norm = normalizePath(raw);
  return norm === "/" ? "" : norm;
}
