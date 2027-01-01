import { normalizePath } from "obsidian";
import { parseAnySyncFileContent, tuplesToSrt, tuplesToSyncJson } from "./subtitle-formats.js";
import { AVAK_SYNC_TIMINGS_LS_KEY } from "./word-timings.js";
import { ensureFolderExists, safeNormalizePath } from "../utils/folder-filter.js";
import { MEDIA_EXTENSIONS_RE } from "../constants/app.js";
import { parseFrontmatterAudioValue } from "../utils/media.js";

/** @param {string} [title]
 * @returns {string} */
function normalizeSyncSectionKey(title = "") {
  let s = String(title || "").trim();
  if (!s) return "";
  const wiki = s.match(/^\[\[([^\]|]+)(?:\|[^\]]*)?\]\]$/);
  if (wiki) s = wiki[1].trim();
  return s.replace(/[*_`~]/g, "").trim().toLowerCase();
}

/** @param {string} [key]
 * @returns {string} */
function stripMediaExtKey(key = "") {
  return String(key || "").replace(MEDIA_EXTENSIONS_RE, "").trim();
}

export class AvakWordTimingStore {
  /** @param {ObsidianApp} app
   * @param {AvakPluginLike} plugin */
  constructor(app, plugin) {
    this.app = app;
    this.plugin = plugin;
    this.loaded = false;
    /** @type {Promise<void> | null} */
    this.loadingPromise = null;
    /** @type {Record<string, { t: number; w: AvakWordTuple[]; sections?: Record<string, { t: number; w: AvakWordTuple[] }> }>} */
    this.data = {};
    /** @type {number | null} */
    this.saveTimer = null;
  }

  getLegacyStorageFilePath() {
    const dir = this.plugin?.manifest?.dir;
    return dir ? normalizePath(`${dir}/avak-sync-timings.json`) : "";
  }

  getDataFolderPath() {
    return safeNormalizePath(this.plugin?.settings?.syncDataFolder || "Avak/Sync Data") || "Avak/Sync Data";
  }

  /** @param {string} notePath
   * @returns {string} */
  getNoteDataFilePath(notePath) {
    const clean = safeNormalizePath(notePath || "");
    if (!clean) return "";
    return normalizePath(`${this.getDataFolderPath()}/${encodeURIComponent(clean)}.json`);
  }

  /** @returns {Promise<Record<string, AvakTimingNoteEntry>>} */
  async readLegacyData() {
    /** @type {Record<string, AvakTimingNoteEntry>} */
    let legacy = {};
    const legacyPath = this.getLegacyStorageFilePath();
    try {
      if (legacyPath && await this.app.vault.adapter.exists(legacyPath)) {
        const parsed = /** @type {unknown} */ (JSON.parse(await this.app.vault.adapter.read(legacyPath) || "{}"));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) legacy = /** @type {Record<string, AvakTimingNoteEntry>} */ (parsed);
      }
    } catch { /* Keep the original file if it cannot be read safely. */ }
    try {
      if (this.app && typeof this.app.loadLocalStorage === "function") {
        const raw = this.app.loadLocalStorage(AVAK_SYNC_TIMINGS_LS_KEY);
        const parsed = typeof raw === "string" ? /** @type {unknown} */ (JSON.parse(raw)) : raw;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          legacy = { .../** @type {Record<string, AvakTimingNoteEntry>} */ (parsed), ...legacy };
        }
      }
    } catch { /* ignored */ }
    return legacy;
  }

  async ensureLoaded() {
    if (this.loaded) return;
    if (this.loadingPromise) return this.loadingPromise;
    this.loadingPromise = (async () => {
      const adapter = this.app?.vault?.adapter;
      if (!adapter) { this.loaded = true; return; }
      const folder = this.getDataFolderPath();
      try {
        if (await adapter.exists(folder)) {
          const listing = await adapter.list(folder);
          for (const filePath of listing?.files || []) {
            if (!filePath.toLowerCase().endsWith(".json")) continue;
            try {
              const rawParsed = /** @type {unknown} */ (JSON.parse(await adapter.read(filePath)));
              const parsed = /** @type {Partial<AvakTimingNoteEntry> & { notePath?: string }} */ (rawParsed);
              const notePath = safeNormalizePath(parsed?.notePath || decodeURIComponent(filePath.slice(folder.length + 1, -5)));
              if (notePath && parsed && typeof parsed === "object") {
                const { notePath: _ignored, ...entry } = parsed;
                this.data[notePath] = /** @type {AvakTimingNoteEntry} */ (entry);
              }
            } catch { /* Ignore one damaged file without blocking other notes. */ }
          }
        }
      } catch { /* Folder may not exist yet. */ }

      const legacy = await this.readLegacyData();
      let migrated = false;
      for (const [notePath, entry] of Object.entries(legacy)) {
        const clean = safeNormalizePath(notePath);
        if (!clean || !entry || typeof entry !== "object") continue;
        if (!this.data[clean]) this.data[clean] = entry;
        migrated = true;
      }

      if (migrated) {
        try {
          await ensureFolderExists(this.app.vault, folder);
          for (const [notePath, entry] of Object.entries(this.data)) {
            const target = this.getNoteDataFilePath(notePath);
            await adapter.write(target, JSON.stringify({ notePath, ...entry }));
            const rawCheck = /** @type {unknown} */ (JSON.parse(await adapter.read(target)));
            const check = /** @type {{ notePath?: string }} */ (rawCheck);
            if (check?.notePath !== notePath || JSON.stringify(check) !== JSON.stringify({ notePath, ...entry })) {
              throw new Error("Sync data migration verification failed");
            }
          }
          const legacyPath = this.getLegacyStorageFilePath();
          if (legacyPath && await adapter.exists(legacyPath)) await adapter.remove(legacyPath);
          try { this.app?.saveLocalStorage?.(AVAK_SYNC_TIMINGS_LS_KEY, null); } catch { /* ignored */ }
        } catch {
          // Keep legacy sources intact whenever migration cannot be verified.
        }
      }
      this.loaded = true;
    })().finally(() => { this.loadingPromise = null; });
    return this.loadingPromise;
  }

  schedulePersist() {
    if (this.saveTimer !== null) window.clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => {
      this.saveTimer = null;
      this.persistNow().catch(() => {});
    }, 350);
  }

  async persistNow() {
    const adapter = this.app?.vault?.adapter;
    if (!adapter) return;
    const folder = this.getDataFolderPath();
    await ensureFolderExists(this.app.vault, folder);
    for (const [notePath, entry] of Object.entries(this.data)) {
      const target = this.getNoteDataFilePath(notePath);
      if (!target) continue;
      await adapter.write(target, JSON.stringify({ notePath, ...entry }));
    }
  }

  async openDataFolder() {
    const folderPath = this.getDataFolderPath();
    await ensureFolderExists(this.app.vault, folderPath);
    const folder = this.app.vault.getAbstractFileByPath(folderPath);
    const leaves = this.app.workspace?.getLeavesOfType?.("file-explorer") || [];
    const leaf = leaves[0];
    if (leaf && folder) {
      /** @type {{ revealInFolder?(f: ObsidianTAbstractFile): void }} */ (leaf.view)?.revealInFolder?.(folder);
      this.app.workspace.revealLeaf(leaf);
      return true;
    }
    return false;
  }

  /** @param {string} nextPath
   * @returns {Promise<boolean>} */
  async changeDataFolder(nextPath) {
    await this.ensureLoaded();
    const next = safeNormalizePath(nextPath || "") || "Avak/Sync Data";
    const previous = this.getDataFolderPath();
    if (next === previous) return true;
    await ensureFolderExists(this.app.vault, next);
    const adapter = this.app.vault.adapter;
    /** @type {string[]} */
    const written = [];
    for (const [notePath, entry] of Object.entries(this.data)) {
      const target = normalizePath(`${next}/${encodeURIComponent(notePath)}.json`);
      const payload = JSON.stringify({ notePath, ...entry });
      await adapter.write(target, payload);
      const rawVerified = /** @type {unknown} */ (JSON.parse(await adapter.read(target)));
      const verified = /** @type {{ notePath?: string }} */ (rawVerified);
      if (verified?.notePath !== notePath || JSON.stringify(verified) !== payload) {
        throw new Error(`Could not verify sync data file: ${target}`);
      }
      written.push(target);
    }
    this.plugin.settings.syncDataFolder = next;
    await this.plugin.saveSettings();
    // Remove old per-note files only after every new file has been verified.
    try {
      if (await adapter.exists(previous)) {
        const listing = await adapter.list(previous);
        for (const file of listing?.files || []) {
          if (file.toLowerCase().endsWith(".json")) await adapter.remove(file);
        }
      }
    } catch { /* The new folder is authoritative; old files are harmless backup copies. */ }
    return true;
  }

  /** @param {string} notePath
   * @param {string} [format]
   * @returns {string} */
  getExternalSyncPath(notePath, format = "") {
    const cleanNote = safeNormalizePath(notePath || "");
    if (!cleanNote) return "";
    const parts = cleanNote.split("/");
    const fileName = parts.pop() || "note.md";
    const baseName = fileName.replace(/\.md$/i, "") || "note";
    const noteDir = parts.join("/");
    const fmt = (format || this.plugin?.settings?.syncFileFormat || "srt").toLowerCase() === "json" ? "json" : "srt";
    const ext = fmt === "json" ? ".avak-sync.json" : ".srt";
    const customFolder = safeNormalizePath(this.plugin?.settings?.syncSaveFolder ?? "Avak/Sync");
    const targetFolder = customFolder || noteDir;
    return targetFolder ? normalizePath(`${targetFolder}/${baseName}${ext}`) : normalizePath(`${baseName}${ext}`);
  }

  /** @param {string} notePath
   * @returns {ObsidianTFile | null} */
  findExistingExternalSyncFile(notePath) {
    const cleanNote = safeNormalizePath(notePath || "");
    if (!cleanNote || !this.app?.vault) return null;

    // 1) Explicit frontmatter `sync` property if user linked one
    try {
      const tfile = /** @type {ObsidianTFile | null} */ (this.app.vault.getAbstractFileByPath(cleanNote));
      const fm = tfile ? this.app.metadataCache?.getFileCache?.(tfile)?.frontmatter : null;
      if (fm && fm.sync) {
        const rawSync = parseFrontmatterAudioValue(fm.sync);
        if (rawSync) {
          const linked = this.app.metadataCache?.getFirstLinkpathDest?.(rawSync, cleanNote);
          if (linked) return linked;
          const direct = this.app.vault.getAbstractFileByPath(safeNormalizePath(rawSync));
          if (direct && !("children" in direct)) return /** @type {ObsidianTFile} */ (direct);
        }
      }
    } catch { /* ignored */ }

    // 2) Check configured sync folder & beside the note (.srt, .vtt, .avak-sync.json)
    const parts = cleanNote.split("/");
    const fileName = parts.pop() || "note.md";
    const baseName = fileName.replace(/\.md$/i, "");
    const noteDir = parts.join("/");
    const customFolder = safeNormalizePath(this.plugin?.settings?.syncSaveFolder ?? "Avak/Sync");
    const folders = Array.from(new Set([customFolder, noteDir].filter((x) => x !== undefined)));
    const exts = [".srt", ".vtt", ".avak-sync.json"];

    for (const folder of folders) {
      for (const ext of exts) {
        const candidate = folder ? normalizePath(`${folder}/${baseName}${ext}`) : normalizePath(`${baseName}${ext}`);
        const f = this.app.vault.getAbstractFileByPath(candidate);
        if (f && !("children" in f)) return /** @type {ObsidianTFile} */ (f);
      }
    }
    return null;
  }

  /** @param {string} notePath
   * @param {AvakWordTuple[]} tuples
   * @param {string} [format]
   * @returns {Promise<string>} */
  async writeExternalSyncFile(notePath, tuples, format = "") {
    if (!notePath || !Array.isArray(tuples) || !tuples.length || !this.app?.vault) return "";
    const fmt = (format || this.plugin?.settings?.syncFileFormat || "srt").toLowerCase() === "json" ? "json" : "srt";
    const targetPath = this.getExternalSyncPath(notePath, fmt);
    if (!targetPath) return "";
    const content = fmt === "json" ? tuplesToSyncJson(tuples, { notePath }) : tuplesToSrt(tuples);
    if (!content) return "";

    const folderParts = targetPath.split("/");
    folderParts.pop();
    const folder = folderParts.join("/");
    if (folder) {
      await ensureFolderExists(this.app.vault, folder);
    }

    const existing = /** @type {ObsidianTFile | null} */ (this.app.vault.getAbstractFileByPath(targetPath));
    if (existing && typeof this.app.vault.modify === "function") {
      await this.app.vault.modify(existing, content);
    } else if (typeof this.app.vault.create === "function") {
      try {
        await this.app.vault.create(targetPath, content);
      } catch {
        await this.app.vault.adapter.write(targetPath, content);
      }
    } else {
      await this.app.vault.adapter.write(targetPath, content);
    }
    return targetPath;
  }

  /** @param {string} notePath
   * @param {AvakWordTuple[]} tuples
   * @param {{ merge?: boolean; sectionKey?: string; writeExternal?: boolean; updateExistingExternal?: boolean }} [options] */
  async saveForNote(notePath, tuples, options = {}) {
    const cleanPath = safeNormalizePath(notePath || "");
    if (!cleanPath || !Array.isArray(tuples) || !tuples.length) return;
    await this.ensureLoaded();

    /** @type {AvakWordTuple[]} */
    const sanitized = tuples
      .filter((t) => Array.isArray(t) && t.length >= 3 && String(t[0] || "").trim())
      .map((t) => /** @type {AvakWordTuple} */ ([
        String(t[0]).trim(),
        Math.max(0, Math.round(Number(t[1]) || 0)),
        Math.max(0, Math.round(Number(t[2]) || 0)),
        Math.max(0, Math.round(Number(t[3]) || 0)),
      ]));
    if (!sanitized.length) return;

    const rawSecKey = normalizeSyncSectionKey(options.sectionKey || "");
    if (rawSecKey) {
      const targetSecKey = stripMediaExtKey(rawSecKey) || rawSecKey;
      if (!this.data[cleanPath] || typeof this.data[cleanPath] !== "object") {
        this.data[cleanPath] = { t: Date.now(), w: [], sections: {} };
      }
      if (!this.data[cleanPath].sections || typeof this.data[cleanPath].sections !== "object") {
        this.data[cleanPath].sections = {};
      }
      const prevSec = this.data[cleanPath].sections[targetSecKey]?.w;
      let mergedSec = sanitized;
      if (options.merge && Array.isArray(prevSec) && prevSec.length) {
        const newMin = sanitized[0][1];
        const newMax = sanitized[sanitized.length - 1][2];
        const kept = prevSec.filter((item) => item[2] <= newMin - 20 || item[1] >= newMax + 20);
        if (kept.length) {
          const maxOldSent = /** @type {number} */ (kept.reduce((m, item) => Math.max(m, item[3] || 0), 0)) + 1;
          const shiftedNew = sanitized.map(([w, s, e, sid]) => /** @type {AvakWordTuple} */ ([w, s, e, sid + maxOldSent]));
          mergedSec = [...kept, ...shiftedNew].sort((a, b) => a[1] - b[1]);
        }
      }
      this.data[cleanPath].sections[targetSecKey] = {
        t: Date.now(),
        w: mergedSec,
      };
      this.data[cleanPath].t = Date.now();
      this.schedulePersist();
      return;
    }

    const existing = this.data[cleanPath]?.w;
    let merged = sanitized;

    if (options.merge && Array.isArray(existing) && existing.length) {
      const newMin = sanitized[0][1];
      const newMax = sanitized[sanitized.length - 1][2];
      const kept = existing.filter((item) => item[2] <= newMin - 20 || item[1] >= newMax + 20);
      if (kept.length) {
        const maxOldSent = /** @type {number} */ (kept.reduce((m, item) => Math.max(m, item[3] || 0), 0)) + 1;
        const shiftedNew = sanitized.map(([w, s, e, sid]) => /** @type {AvakWordTuple} */ ([w, s, e, sid + maxOldSent]));
        merged = [...kept, ...shiftedNew].sort((a, b) => a[1] - b[1]);
      }
    }

    const prevSections = this.data[cleanPath]?.sections;
    this.data[cleanPath] = {
      t: Date.now(),
      w: merged,
      ...(prevSections && typeof prevSections === "object" ? { sections: prevSections } : {}),
    };
    this.schedulePersist();

    // Auto-write separate external sync file if enabled in settings, or update existing one on resync
    try {
      const existingExt = this.findExistingExternalSyncFile(cleanPath);
      if (options.writeExternal || this.plugin?.settings?.autoSaveSeparateSyncFile || (existingExt && options.updateExistingExternal !== false)) {
        const extFmt = existingExt
          ? (existingExt.name.toLowerCase().endsWith(".json") ? "json" : "srt")
          : (this.plugin?.settings?.syncFileFormat || "srt");
        await this.writeExternalSyncFile(cleanPath, merged, extFmt);
      }
    } catch { /* ignored */ }
  }

  /** @param {string} notePath
   * @returns {Promise<AvakWordTuple[] | null>} */
  async getForNote(notePath) {
    const cleanPath = safeNormalizePath(notePath || "");
    if (!cleanPath) return null;
    await this.ensureLoaded();
    const entry = this.data[cleanPath];

    // If a separate external sync file exists (.srt / .vtt / .avak-sync.json) and is newer or internal cache is missing, load it!
    try {
      const extFile = this.findExistingExternalSyncFile(cleanPath);
      if (extFile && typeof this.app?.vault?.read === "function") {
        const extMtime = extFile.stat?.mtime || 0;
        const cachedAt = entry?.t || 0;
        if (!entry?.w?.length || extMtime > cachedAt + 1200) {
          const raw = await this.app.vault.read(extFile);
          const parsed = parseAnySyncFileContent(raw, extFile.name);
          if (parsed.length) {
            this.data[cleanPath] = { t: Math.max(Date.now(), extMtime), w: parsed, ...(entry?.sections && typeof entry.sections === "object" ? { sections: entry.sections } : {}) };
            this.schedulePersist();
            return parsed;
          }
        }
      }
    } catch { /* ignored */ }

    return Array.isArray(entry?.w) && entry.w.length ? entry.w : null;
  }

  /** @param {string} notePath
   * @param {string} [sectionKey]
   * @returns {Promise<AvakWordTuple[] | null>} */
  async getForNoteSection(notePath, sectionKey = "") {
    const cleanPath = safeNormalizePath(notePath || "");
    const key = normalizeSyncSectionKey(sectionKey);
    if (!cleanPath || !key) return null;
    await this.ensureLoaded();
    const sections = this.data[cleanPath]?.sections;
    if (!sections || typeof sections !== "object") return null;
    const baseKey = stripMediaExtKey(key);
    const hit = sections[key] || (baseKey ? sections[baseKey] : null);
    return Array.isArray(hit?.w) && hit.w.length ? hit.w : null;
  }

  /** @param {string} notePath
   * @param {number} deltaSec */
  async shiftForNote(notePath, deltaSec) {
    const cleanPath = safeNormalizePath(notePath || "");
    const deltaCs = Math.round((Number(deltaSec) || 0) * 100);
    if (!cleanPath || !deltaCs) return;
    await this.ensureLoaded();
    const entry = this.data[cleanPath];
    if (!entry || !Array.isArray(entry.w) || !entry.w.length) return;
    entry.w = entry.w.map(([w, s, e, sid]) => {
      const ns = Math.max(0, s + deltaCs);
      const ne = Math.max(ns + 5, e + deltaCs);
      return [w, ns, ne, sid];
    });
    entry.t = Date.now();
    this.schedulePersist();
  }

  /** @param {string} oldPath
   * @param {string} newPath */
  async renameNote(oldPath, newPath) {
    const oldClean = safeNormalizePath(oldPath || "");
    const newClean = safeNormalizePath(newPath || "");
    if (!oldClean || !newClean || oldClean === newClean) return;
    await this.ensureLoaded();
    if (this.data[oldClean]) {
      this.data[newClean] = this.data[oldClean];
      delete this.data[oldClean];
      try {
        const oldFile = this.getNoteDataFilePath(oldClean);
        if (oldFile && await this.app.vault.adapter.exists(oldFile)) await this.app.vault.adapter.remove(oldFile);
      } catch { /* The new record is still persisted below. */ }
      this.schedulePersist();
    }
  }

  /** @param {string} notePath */
  async deleteNote(notePath) {
    const clean = safeNormalizePath(notePath || "");
    if (!clean) return;
    await this.ensureLoaded();
    if (this.data[clean]) {
      delete this.data[clean];
      try {
        const file = this.getNoteDataFilePath(clean);
        if (file && await this.app.vault.adapter.exists(file)) await this.app.vault.adapter.remove(file);
      } catch { /* Keep deletion in memory; next save can reconcile. */ }
      this.schedulePersist();
    }
  }
}
