import { Platform } from "obsidian";
import { MEDIA_EXTENSIONS_RE, TARGET_SAMPLE_RATE } from "../constants/app.js";
import { ensureFolderExists, safeNormalizePath } from "./folder-filter.js";
import { isMobilePlatform } from "./platform.js";
import { resolveActiveMarkdownView } from "./scroll.js";

/** @type {{ getPathForFile?(file: File): string } | null} */
let _electronWebUtils = null;
if (Platform.isDesktop) {
  import("electron")
    .then((/** @type {unknown} */ rawMod) => {
      const mod = /** @type {ElectronModuleLike} */ (rawMod);
      _electronWebUtils = mod?.webUtils || mod?.default?.webUtils || null;
    })
    .catch(() => {});
}

export function getMediaFileAcceptAttr() {
  // On mobile WebViews (Android/iOS), combining dot extensions with wildcards breaks native MIME pickers
  return isMobilePlatform()
    ? "audio/*,video/*"
    : "audio/*,video/*,.wav,.mp3,.m4a,.aac,.ogg,.oga,.opus,.amr,.3gp,.webm,.flac,.mp4,.mov,.m4v,.mkv";
}

/** @param {HTMLElement | null | undefined} inputEl */
export function makeVisuallyHiddenFileInput(inputEl) {
  if (!inputEl) return;
  inputEl.classList.add("vt-hidden-file-input");
}

/** @param {File} file
 * @returns {Promise<ArrayBuffer>} */
export async function readFileAsArrayBuffer(file) {
  if (!file) throw new Error("No file provided.");
  if (typeof file.arrayBuffer === "function") {
    try {
      const buf = await file.arrayBuffer();
      if (buf && buf.byteLength > 0) return buf;
    } catch { /* ignored */ }
  }
  return await new Promise((resolve, reject) => {
    try {
      const reader = new FileReader();
      reader.onload = () => {
        if (reader.result instanceof ArrayBuffer && reader.result.byteLength > 0) {
          resolve(reader.result);
        } else {
          reject(new Error("Empty or unreadable audio file."));
        }
      };
      reader.onerror = () => reject(reader.error || new Error("Failed to read audio file."));
      reader.readAsArrayBuffer(file);
    } catch (err) {
      reject(err);
    }
  });
}

/** @param {ArrayBuffer} bytes
 * @param {boolean} [mobile]
 * @returns {Promise<{ decoded: AudioBuffer; ctx: AudioContext }>} */
export async function decodeAudioBufferSafe(bytes, mobile = false) {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) {
    throw new Error("Web Audio API (AudioContext) is unavailable.");
  }

  /** @param {AudioContext} ctx
   * @param {ArrayBuffer} arrBuf
   * @returns {Promise<AudioBuffer>} */
  const runDecode = (ctx, arrBuf) =>
    new Promise((resolve, reject) => {
      let settled = false;
      const timer = window.setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error("Audio decode timed out."));
        }
      }, 45000);
      /** @param {boolean} ok
       * @param {AudioBuffer | Error | DOMException | null} val */
      const done = (ok, val) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        if (ok) resolve(/** @type {AudioBuffer} */ (val));
        else reject(val || new Error("decodeAudioData failed"));
      };
      try {
        // Support both Promise and legacy callback-style decodeAudioData (iOS WebKit)
        const p = ctx.decodeAudioData(
          arrBuf,
          (decoded) => done(true, decoded),
          (err) => done(false, err)
        );
        if (p && typeof p.then === "function") {
          p.then((decoded) => done(true, decoded), (/** @type {unknown} */ err) => done(false, err instanceof Error ? err : new Error(String(err))));
        }
      } catch (err) {
        done(false, err);
      }
    });

  // On mobile: ALWAYS decode with native hardware sample rate first (forcing 16kHz fails/corrupts on iOS & Android WebViews)
  if (mobile) {
    const ctx = new AudioCtx();
    try {
      const decoded = await runDecode(ctx, bytes);
      return { decoded, ctx };
    } catch (err) {
      try { await ctx.close(); } catch { /* ignored */ }
      throw err;
    }
  }

  // On desktop: try 16kHz first; fallback to native sample rate if rejected
  let ctx = null;
  try {
    ctx = new AudioCtx({ sampleRate: TARGET_SAMPLE_RATE });
    const copy = bytes.slice(0);
    const decoded = await runDecode(ctx, copy);
    return { decoded, ctx };
  } catch {
    if (ctx) {
      try { await ctx.close(); } catch { /* ignored */ }
    }
    const fallbackCtx = new AudioCtx();
    try {
      const decoded = await runDecode(fallbackCtx, bytes);
      return { decoded, ctx: fallbackCtx };
    } catch (err2) {
      try { await fallbackCtx.close(); } catch { /* ignored */ }
      throw err2;
    }
  }
}

/** @param {string} [name]
 * @returns {string} */
export function guessMediaMimeType(name = "") {
  const lower = String(name || "").toLowerCase();
  if (lower.endsWith(".mp3") || lower.endsWith(".mpga")) return "audio/mpeg";
  if (lower.endsWith(".wav")) return "audio/wav";
  if (lower.endsWith(".m4a") || lower.endsWith(".aac")) return "audio/mp4";
  if (lower.endsWith(".ogg") || lower.endsWith(".oga") || lower.endsWith(".opus")) return "audio/ogg";
  if (lower.endsWith(".amr")) return "audio/amr";
  if (lower.endsWith(".3gp") || lower.endsWith(".3gpp")) return "audio/3gpp";
  if (lower.endsWith(".flac")) return "audio/flac";
  if (lower.endsWith(".webm")) return "audio/webm";
  if (lower.endsWith(".mp4") || lower.endsWith(".m4v")) return "video/mp4";
  if (lower.endsWith(".mov")) return "video/quicktime";
  if (lower.endsWith(".mkv")) return "video/x-matroska";
  return "audio/mpeg";
}

/** @param {unknown} rawVal
 * @returns {string} */
export function parseFrontmatterAudioValue(rawVal) {
  if (!rawVal) return "";
  let s = Array.isArray(rawVal) ? String(rawVal[0] ?? "") : String(rawVal);
  s = s.trim();
  if (!s) return "";
  // Strip outer quotes if any
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  // Obsidian wikilink: [[path/to/file.mp3]] or [[path/to/file.mp3|alias]]
  const wiki = s.match(/^\[\[([^\]|]+)(?:\|[^\]]*)?\]\]$/);
  if (wiki) s = wiki[1].trim();
  // Markdown link: [label](target)
  const md = s.match(/^\[[^\]]*\]\(([^)]+)\)$/);
  if (md) s = md[1].trim();
  // file:// URL
  if (/^file:\/\//i.test(s)) {
    try {
      s = decodeURIComponent(s.replace(/^file:\/\//i, ""));
      if (/^\/[A-Za-z]:\//.test(s)) s = s.slice(1);
    } catch { /* ignored */ }
  }
  return s;
}

/** @param {File | null | undefined} file
 * @returns {string} */
export function getDesktopFilePath(file) {
  if (!file) return "";
  const direct = String(file._avakLocalPath || file.path || "").trim();
  if (direct) return direct;
  if (Platform.isDesktop && _electronWebUtils?.getPathForFile) {
    try {
      const p = _electronWebUtils.getPathForFile(file);
      if (p && String(p).trim()) return String(p).trim();
    } catch { /* ignored */ }
  }
  return "";
}

/** @param {string[]} lines
 * @returns {number} */
export function getLinesFrontmatterEndLine(lines) {
  if (!Array.isArray(lines) || lines.length < 2) return -1;
  if (String(lines[0] || "").trim() !== "---") return -1;
  for (let i = 1; i < lines.length; i++) {
    const t = String(lines[i] || "").trim();
    if (t === "---" || t === "...") return i;
  }
  return -1;
}

/** @param {ObsidianEditor | null | undefined} editor
 * @returns {number} */
export function getEditorFrontmatterEndLine(editor) {
  if (!editor || typeof editor.lineCount !== "function" || typeof editor.getLine !== "function") return -1;
  const count = editor.lineCount();
  if (count < 2) return -1;
  if (String(editor.getLine(0) || "").trim() !== "---") return -1;
  const maxScan = Math.min(count, 250);
  for (let i = 1; i < maxScan; i++) {
    const t = String(editor.getLine(i) || "").trim();
    if (t === "---" || t === "...") return i;
  }
  return -1;
}

/** @param {ObsidianApp | null | undefined} app
 * @param {File | null | undefined} file
 * @param {string} [explicitVaultPath]
 * @returns {{ name: string; vaultPath: string; localPath: string; frontmatterValue: string; displayLabel: string }} */
export function resolveAudioPathInfo(app, file, explicitVaultPath = "") {
  const name = String(file?.name || "").trim();
  let vaultPath = safeNormalizePath(explicitVaultPath || file?._avakVaultPath || "");
  let localPath = getDesktopFilePath(file);

  // If Desktop file path is inside the Vault folder, convert to clean vault-relative path
  if (!vaultPath && localPath && app?.vault?.adapter?.getBasePath) {
    try {
      const base = String(app.vault.adapter.getBasePath() || "").replace(/\\/g, "/").replace(/\/+$/, "");
      const normLocal = localPath.replace(/\\/g, "/");
      if (base && normLocal.toLowerCase().startsWith(base.toLowerCase() + "/")) {
        vaultPath = safeNormalizePath(normLocal.slice(base.length + 1));
      }
    } catch { /* ignored */ }
  }

  // Try matching an existing file in the Vault by filename (and size if available)
  if (!vaultPath && name && app?.vault?.getFiles) {
    try {
      const files = app.vault.getFiles();
      const lowerName = name.toLowerCase();
      const sameName = files.filter((f) => (f.name || "").toLowerCase() === lowerName);
      if (sameName.length === 1) {
        vaultPath = safeNormalizePath(sameName[0].path);
      } else if (sameName.length > 1 && file?.size) {
        const exact = sameName.find((f) => f.stat?.size === file.size);
        if (exact) vaultPath = safeNormalizePath(exact.path);
      }
    } catch { /* ignored */ }
  }

  let localLink = "";
  if (localPath) {
    const norm = localPath.replace(/\\/g, "/");
    const prefixed = norm.startsWith("/") ? norm : `/${norm}`;
    localLink = `file://${encodeURI(prefixed).replace(/#/g, "%23").replace(/\?/g, "%3F")}`;
  }

  const frontmatterValue = vaultPath
    ? `[[${vaultPath}]]`
    : (localLink || name);

  return {
    name,
    vaultPath,
    localPath,
    frontmatterValue,
    displayLabel: vaultPath || localPath || name,
  };
}

/** @param {ObsidianApp | null | undefined} app
 * @param {File | null | undefined} file
 * @param {string} [audioFolder]
 * @param {ArrayBuffer | null} [preloadedBuffer]
 * @returns {Promise<{ vaultPath: string; copied: boolean; alreadyInVault: boolean }>} */
export async function copyMediaFileToVault(app, file, audioFolder = "Avak/Audio", preloadedBuffer = null) {
  if (!app?.vault || !file) return { vaultPath: "", copied: false, alreadyInVault: false };
  const existingInfo = resolveAudioPathInfo(app, file);
  if (existingInfo.vaultPath) {
    const existingTFile = app.vault.getAbstractFileByPath(existingInfo.vaultPath);
    if (existingTFile) {
      file._avakVaultPath = existingInfo.vaultPath;
      return { vaultPath: existingInfo.vaultPath, copied: false, alreadyInVault: true };
    }
  }

  const cleanFolder = safeNormalizePath(audioFolder || "Avak/Audio") || "Avak/Audio";
  const rawName = String(file.name || `avak-media-${Date.now()}.mp3`).trim();
  const safeName = rawName.replace(/[\\/:*?"<>|]+/g, "-").replace(/^\.+/, "") || `avak-media-${Date.now()}.mp3`;
  const dotIdx = safeName.lastIndexOf(".");
  const baseName = dotIdx > 0 ? safeName.slice(0, dotIdx) : safeName;
  const ext = dotIdx > 0 ? safeName.slice(dotIdx) : "";

  try {
    await ensureFolderExists(app.vault, cleanFolder);
    let candidate = safeNormalizePath(`${cleanFolder}/${safeName}`);
    const existing = /** @type {ObsidianTFile | null} */ (app.vault.getAbstractFileByPath(candidate));
    if (existing) {
      if (existing.stat?.size && file.size && existing.stat.size === file.size) {
        file._avakVaultPath = existing.path;
        return { vaultPath: existing.path, copied: false, alreadyInVault: true };
      }
      let idx = 2;
      while (idx < 100) {
        const nextCand = safeNormalizePath(`${cleanFolder}/${baseName}-${idx}${ext}`);
        if (!app.vault.getAbstractFileByPath(nextCand)) {
          candidate = nextCand;
          break;
        }
        idx++;
      }
      if (app.vault.getAbstractFileByPath(candidate)) {
        candidate = safeNormalizePath(`${cleanFolder}/${baseName}-${Date.now()}${ext}`);
      }
    }

    const buf = (preloadedBuffer instanceof ArrayBuffer && preloadedBuffer.byteLength > 0)
      ? preloadedBuffer
      : await readFileAsArrayBuffer(file);
    if (typeof app.vault.createBinary === "function") {
      await app.vault.createBinary(candidate, buf);
    } else if (typeof app.vault.adapter?.writeBinary === "function") {
      await app.vault.adapter.writeBinary(candidate, buf);
    } else {
      return { vaultPath: "", copied: false, alreadyInVault: false };
    }
    file._avakVaultPath = candidate;
    return { vaultPath: candidate, copied: true, alreadyInVault: false };
  } catch {
    return { vaultPath: "", copied: false, alreadyInVault: false };
  }
}

/** @param {ObsidianApp | null | undefined} app
 * @param {string} notePath
 * @param {string} audioValue
 * @param {string} [propKey]
 * @param {AvakEditorTarget | null} [targetToAdjust]
 * @returns {Promise<boolean>} */
export async function writeAudioPathToNoteFrontmatter(app, notePath, audioValue, propKey = "audio", targetToAdjust = null) {
  const cleanNote = safeNormalizePath(notePath || "");
  const cleanVal = String(audioValue || "").trim();
  const key = String(propKey || "audio").trim() || "audio";
  if (!cleanNote || !cleanVal || cleanVal === "/" || cleanVal === "[[/]]" || !app?.vault || !app?.fileManager?.processFrontMatter) {
    return false;
  }
  const tfile = /** @type {ObsidianTFile | null} */ (app.vault.getAbstractFileByPath(cleanNote));
  if (!tfile) return false;

  /** @returns {ObsidianEditor | null} */
  const findOpenEditor = () => {
    const leaves = app.workspace?.getLeavesOfType?.("markdown") || [];
    for (const leaf of leaves) {
      const view = /** @type {ObsidianMarkdownView} */ (leaf.view);
      if (view?.file?.path === cleanNote && view.editor) return view.editor;
    }
    return null;
  };

  let linesBefore = 0;
  try {
    const edBefore = findOpenEditor();
    if (edBefore) {
      linesBefore = edBefore.lineCount();
    } else {
      const rawBefore = await app.vault.read(tfile);
      linesBefore = rawBefore ? rawBefore.split(/\r?\n/).length : 0;
    }
  } catch { /* ignored */ }

  try {
    await app.fileManager.processFrontMatter(tfile, (/** @type {Record<string, unknown>} */ fm) => {
      fm[key] = cleanVal;
    });

    // Wait briefly for an open CodeMirror editor to receive the updated frontmatter lines
    const edAfter = findOpenEditor();
    if (edAfter) {
      for (let i = 0; i < 6; i++) {
        if (getEditorFrontmatterEndLine(edAfter) >= 1) break;
        await new Promise((r) => window.setTimeout(r, 25));
      }
      if (targetToAdjust && targetToAdjust.type === "editor" && !targetToAdjust.appendToEnd) {
        const linesAfter = edAfter.lineCount();
        const delta = Math.max(0, linesAfter - linesBefore);
        const fmEnd = getEditorFrontmatterEndLine(edAfter);
        if (delta > 0 && targetToAdjust.from) {
          targetToAdjust.from = { line: targetToAdjust.from.line + delta, ch: targetToAdjust.from.ch };
          if (targetToAdjust.to) {
            targetToAdjust.to = { line: targetToAdjust.to.line + delta, ch: targetToAdjust.to.ch };
          }
        }
        if (fmEnd >= 0 && (!targetToAdjust.from || targetToAdjust.from.line <= fmEnd)) {
          const afterLine = fmEnd + 1;
          if (afterLine < linesAfter) {
            targetToAdjust.from = { line: afterLine, ch: 0 };
            targetToAdjust.to = { line: afterLine, ch: 0 };
          } else {
            const endCh = (edAfter.getLine(fmEnd) || "").length;
            targetToAdjust.from = { line: fmEnd, ch: endCh };
            targetToAdjust.to = { line: fmEnd, ch: endCh };
          }
        }
      }
    }
    return true;
  } catch {
    return false;
  }
}

/** @param {ObsidianApp | null | undefined} app
 * @param {string} notePath
 * @param {string} [preferredKey]
 * @returns {string} */
export function readAudioPathFromNoteFrontmatter(app, notePath, preferredKey = "audio") {
  const cleanNote = safeNormalizePath(notePath || "");
  if (!cleanNote || !app?.vault) return "";
  const tfile = /** @type {ObsidianTFile | null} */ (app.vault.getAbstractFileByPath(cleanNote));
  const keys = Array.from(new Set([String(preferredKey || "audio").trim() || "audio", "audio", "avak_audio"]));

  if (tfile && app.metadataCache?.getFileCache) {
    const fm = app.metadataCache.getFileCache(tfile)?.frontmatter;
    if (fm && typeof fm === "object") {
      for (const k of keys) {
        if (fm[k]) {
          const parsed = parseFrontmatterAudioValue(fm[k]);
          if (parsed && parsed !== "/") return parsed;
        }
      }
    }
  }

  // Fallback: inspect active editor's top YAML block in case metadataCache hasn't flushed a brand-new write yet
  try {
    const activeView = resolveActiveMarkdownView(app);
    if (activeView?.file?.path === cleanNote && activeView?.editor?.getValue) {
      const text = activeView.editor.getValue();
      const fmMatch = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
      if (fmMatch) {
        const block = fmMatch[1];
        for (const k of keys) {
          const escaped = k.replace(/[.*+?^$()|[\]\\]/g, "\\$&");
          const re = new RegExp(`^${escaped}\\s*:\\s*(.+)$`, "m");
          const m = block.match(re);
          if (m && m[1]) {
            const parsed = parseFrontmatterAudioValue(m[1]);
            if (parsed && parsed !== "/") return parsed;
          }
        }
      }
    }
  } catch { /* ignored */ }

  return "";
}

/** @param {string} [_localPath]
 * @returns {ArrayBuffer | null} */
export function loadDesktopFileBuffer() {
  return null;
}

/** @param {ObsidianTAbstractFile | null | undefined} file
 * @returns {boolean} */
export function isVaultMediaFile(file) {
  if (!file || "children" in file) return false;
  const name = String(file.name || file.path || "");
  return MEDIA_EXTENSIONS_RE.test(name);
}

/** @param {ObsidianApp | null | undefined} app
 * @param {ObsidianTFile | null | undefined} tfile
 * @param {string} [fallbackName]
 * @returns {Promise<File | null>} */
export async function readVaultMediaFile(app, tfile, fallbackName = "audio") {
  if (!tfile || typeof app?.vault?.readBinary !== "function") return null;
  const buf = await app.vault.readBinary(tfile);
  const fileName = tfile.name || fallbackName;
  const file = new File([buf], fileName, {
    type: guessMediaMimeType(fileName),
    lastModified: tfile.stat?.mtime || Date.now(),
  });
  file._avakVaultPath = tfile.path;
  return file;
}
