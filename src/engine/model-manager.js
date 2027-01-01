import { requestUrl } from "obsidian";
import {
  DB_NAME,
  DB_VERSION,
  LANGUAGE_MODEL_MAP,
  STORE_NAME,
  TINYASR_ASSETS,
} from "../constants/languages.js";

/** @param {AvakAssetDescriptor} descriptor
 * @param {unknown} data
 * @returns {boolean} */
function isValidAssetBytes(descriptor, data) {
  if (!(data instanceof ArrayBuffer) || data.byteLength === 0) return false;
  const head = new Uint8Array(data, 0, Math.min(4, data.byteLength));
  if (descriptor.id.endsWith(".tzf")) {
    return head.length >= 3 && head[0] === 0x54 && head[1] === 0x5a && head[2] === 0x46; // "TZF"
  }
  if (descriptor.id === "tinyasr.wasm") {
    return head.length >= 4 && head[0] === 0x00 && head[1] === 0x61 && head[2] === 0x73 && head[3] === 0x6d; // "\\0asm"
  }
  return true;
}

export class ModelManager {
  constructor() {
    /** @type {Map<string, Promise<ArrayBuffer>>} */
    this.activeDownloads = new Map();
    /** @type {Map<string, string> | null} */
    this.remoteTreeCache = null;
    this.remoteTreeCachedAt = 0;
    /** @type {Promise<Map<string, string>> | null} */
    this.remoteTreePromise = null;
  }

  /** @returns {Promise<IDBDatabase>} */
  openDb() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: "id" });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error("Failed to open IndexedDB"));
    });
  }

  /** @param {(p: AvakDownloadProgress) => void} [onProgress]
   * @returns {Promise<{ wasm: ArrayBuffer; vad: ArrayBuffer }>} */
  async ensureCoreAssets(onProgress) {
    const [wasm, vad] = await Promise.all([
      this.ensureAsset(TINYASR_ASSETS.wasm, onProgress),
      this.ensureAsset(TINYASR_ASSETS.vad, onProgress),
    ]);
    return { wasm, vad };
  }

  /** @param {string} language
   * @returns {AvakAssetDescriptor} */
  getModelDescriptor(language) {
    const pack = LANGUAGE_MODEL_MAP[language];
    if (!pack || !TINYASR_ASSETS[pack]) {
      throw new Error(`No offline speech model is configured for: ${language}`);
    }
    return TINYASR_ASSETS[pack];
  }

  /** @param {string} language
   * @param {(p: AvakDownloadProgress) => void} [onProgress]
   * @returns {Promise<ArrayBuffer>} */
  async ensureLanguageModel(language, onProgress) {
    return this.ensureAsset(this.getModelDescriptor(language), onProgress);
  }

  /** @returns {Promise<AvakAssetStatus[]>} */
  async getAssetStatus() {
    const assets = Object.values(TINYASR_ASSETS);
    const records = await Promise.all(assets.map((asset) => this.getRecord(asset.id)));
    return assets.map((asset, index) => ({
      ...asset,
      cached: Boolean(records[index]),
      sizeBytes: records[index]?.sizeBytes || 0,
    }));
  }

  /** @param {string} id
   * @returns {Promise<void>} */
  async deleteAsset(id) {
    const db = await this.openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).delete(id);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); reject(tx.error || new Error("Failed to delete cached asset")); };
    });
  }

  /** @returns {Promise<void>} */
  async deleteAllAssets() {
    const db = await this.openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).clear();
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); reject(tx.error || new Error("Failed to clear IndexedDB")); };
    });
  }

  /** @param {AvakAssetDescriptor} descriptor
   * @param {(p: AvakDownloadProgress) => void} [onProgress]
   * @param {boolean} [force]
   * @param {string | null} [sourceSha]
   * @returns {Promise<ArrayBuffer>} */
  async ensureAsset(descriptor, onProgress, force = false, sourceSha = null) {
    const existing = await this.getRecord(descriptor.id);
    if (!force && existing && isValidAssetBytes(descriptor, existing.data)) return existing.data;
    if (!force && existing) {
      // Cached file is empty/corrupted/wrong format: drop it and download a fresh copy.
      try { await this.deleteAsset(descriptor.id); } catch { /* ignored */ }
    }

    const inflight = this.activeDownloads.get(descriptor.id);
    if (inflight) return inflight;

    if (!sourceSha) {
      try {
        const tree = await this.getRemoteTree();
        sourceSha = tree.get(this.getAssetRepoPath(descriptor)) || null;
      } catch { /* Continue downloading even when GitHub's API is unavailable. */ }
    }

    const promise = this.downloadAndStore(descriptor, onProgress, sourceSha).finally(() => {
      this.activeDownloads.delete(descriptor.id);
    });

    this.activeDownloads.set(descriptor.id, promise);
    return promise;
  }

  /** @param {AvakAssetDescriptor} descriptor
   * @returns {string} */
  getAssetRepoPath(descriptor) {
    const url = new URL(descriptor.url);
    if (url.hostname !== "raw.githubusercontent.com") return "";
    const parts = url.pathname.split("/").filter(Boolean);
    return parts.slice(3).join("/");
  }

  /** @returns {Promise<Map<string, string>>} */
  async getRemoteTree() {
    if (this.remoteTreeCache && Date.now() - this.remoteTreeCachedAt < 600000) return this.remoteTreeCache;
    if (this.remoteTreePromise) return this.remoteTreePromise;
    this.remoteTreePromise = (async () => {
      const response = await requestUrl({
        url: "https://api.github.com/repos/dkaraush/tinyasr/git/trees/main?recursive=1",
        method: "GET",
        headers: { "Cache-Control": "no-cache" },
        throw: false,
      });
      if (response.status < 200 || response.status >= 300) {
        throw new Error(`TinyASR update check failed (HTTP ${response.status}).`);
      }
      const rawPayload = /** @type {unknown} */ (response.json);
      const payload = /** @type {{ tree?: Array<{ type: string; path: string; sha: string }> }} */ (rawPayload);
      const tree = new Map((payload.tree || []).filter((item) => item.type === "blob").map((item) => [item.path, item.sha]));
      this.remoteTreeCache = tree;
      this.remoteTreeCachedAt = Date.now();
      return tree;
    })().finally(() => { this.remoteTreePromise = null; });
    return this.remoteTreePromise;
  }

  /** @param {string} language
   * @returns {Promise<AvakUpdateCheckResult>} */
  async checkForUpdates(language) {
    const tree = await this.getRemoteTree();
    const descriptors = [TINYASR_ASSETS.wasm, TINYASR_ASSETS.vad, this.getModelDescriptor(language)];
    /** @type {AvakUpdateInfo[]} */
    const updates = [];
    for (const descriptor of descriptors) {
      const assetPath = this.getAssetRepoPath(descriptor);
      if (!assetPath) continue;
      const remoteSha = tree.get(assetPath);
      if (!remoteSha) continue;
      const cached = await this.getRecord(descriptor.id);
      if (cached && cached.sourceSha !== remoteSha) {
        updates.push({ id: descriptor.id, label: descriptor.label, remoteSha });
      }
    }
    return { available: updates.length > 0, updates };
  }

  /** @param {string} language
   * @param {(p: AvakDownloadProgress) => void} [onProgress]
   * @returns {Promise<{ updated: number }>} */
  async updateAssetsForLanguage(language, onProgress) {
    const tree = await this.getRemoteTree();
    const descriptors = [TINYASR_ASSETS.wasm, TINYASR_ASSETS.vad, this.getModelDescriptor(language)];
    let updated = 0;
    for (const descriptor of descriptors) {
      const assetPath = this.getAssetRepoPath(descriptor);
      if (!assetPath) continue;
      const remoteSha = tree.get(assetPath);
      if (!remoteSha) continue;
      const cached = await this.getRecord(descriptor.id);
      if (!cached || cached.sourceSha !== remoteSha) {
        await this.ensureAsset(descriptor, onProgress, true, remoteSha);
        updated++;
      }
    }
    return { updated };
  }

  /** @param {AvakAssetDescriptor} descriptor
   * @param {(p: AvakDownloadProgress) => void} [onProgress]
   * @param {string | null} [sourceSha]
   * @returns {Promise<ArrayBuffer>} */
  async downloadAndStore(descriptor, onProgress, sourceSha = null) {
    const approxTotal = Number(descriptor.approxBytes) || 0;
    if (onProgress) {
      onProgress({
        assetLabel: descriptor.label,
        loadedBytes: 0,
        totalBytes: approxTotal,
        percent: 0,
      });
    }

    /** @type {Uint8Array} */
    let rawBytes;
    try {
      // Streaming fetch keeps native progress updates and avoids buffering
      // large binary models through the Capacitor/WebView IPC on mobile.
      rawBytes = await this.downloadWithFetch(descriptor, onProgress);
    } catch {
      // Some mobile WebViews/network configurations refuse direct fetch;
      // fall back to Obsidian's requestUrl so the download still succeeds.
      rawBytes = await this.downloadWithRequestUrl(descriptor, onProgress);
    }

    /** @type {ArrayBuffer} */
    let finalBuffer;
    if (descriptor.gzipped) {
      try {
        finalBuffer = await this.gunzip(rawBytes);
      } catch (err) {
        throw new Error(`Failed to unpack ${descriptor.label}: ${err instanceof Error ? err.message : String(err)}`);
      }
    } else {
      finalBuffer = rawBytes.buffer;
    }
    if (!isValidAssetBytes(descriptor, finalBuffer)) {
      throw new Error(`Downloaded ${descriptor.label} is not a valid TinyASR file.`);
    }

    await this.saveRecord({
      id: descriptor.id,
      sizeBytes: finalBuffer.byteLength,
      savedAt: Date.now(),
      sourceSha,
      data: finalBuffer,
    });

    return finalBuffer;
  }

  /** @param {AvakAssetDescriptor} descriptor
   * @param {(p: AvakDownloadProgress) => void} [onProgress]
   * @returns {Promise<Uint8Array>} */
  async downloadWithFetch(descriptor, onProgress) {
    const response = await fetch(descriptor.url);
    if (!response.ok) {
      throw new Error(`Failed to download ${descriptor.label} (HTTP ${response.status}).`);
    }

    if (!response.body) {
      const buffer = await response.arrayBuffer();
      const fallbackBytes = new Uint8Array(buffer);
      if (onProgress) {
        onProgress({
          assetLabel: descriptor.label,
          loadedBytes: fallbackBytes.byteLength,
          totalBytes: fallbackBytes.byteLength,
          percent: 100,
        });
      }
      return fallbackBytes;
    }

    const totalHeader = response.headers.get("content-length");
    const totalBytes = totalHeader ? parseInt(totalHeader, 10) : Number(descriptor.approxBytes) || 0;
    const reader = response.body.getReader();
    /** @type {Uint8Array[]} */
    const chunks = [];
    let loadedBytes = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      chunks.push(value);
      loadedBytes += value.byteLength;
      if (onProgress) {
        const percent = totalBytes > 0 ? Math.min(100, Math.round((loadedBytes / totalBytes) * 100)) : 0;
        onProgress({ assetLabel: descriptor.label, loadedBytes, totalBytes, percent });
      }
    }

    const rawBytes = new Uint8Array(loadedBytes);
    let offset = 0;
    for (const chunk of chunks) {
      rawBytes.set(chunk, offset);
      offset += chunk.byteLength;
    }

    if (onProgress) {
      onProgress({
        assetLabel: descriptor.label,
        loadedBytes,
        totalBytes: loadedBytes,
        percent: 100,
      });
    }
    return rawBytes;
  }

  /** @param {AvakAssetDescriptor} descriptor
   * @param {(p: AvakDownloadProgress) => void} [onProgress]
   * @returns {Promise<Uint8Array>} */
  async downloadWithRequestUrl(descriptor, onProgress) {
    const response = await requestUrl({
      url: descriptor.url,
      method: "GET",
      throw: false,
    });
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`Failed to download ${descriptor.label} (HTTP ${response.status}).`);
    }

    const rawBytes = new Uint8Array(response.arrayBuffer);
    if (onProgress) {
      onProgress({
        assetLabel: descriptor.label,
        loadedBytes: rawBytes.byteLength,
        totalBytes: rawBytes.byteLength,
        percent: 100,
      });
    }
    return rawBytes;
  }

  /** @param {Uint8Array} compressed
   * @returns {Promise<ArrayBuffer>} */
  async gunzip(compressed) {
    if (typeof DecompressionStream === "undefined") {
      throw new Error("DecompressionStream('gzip') is not supported in this WebView.");
    }
    if (!compressed || compressed.byteLength === 0) {
      throw new Error("Downloaded model file is empty.");
    }
    const copy = new Uint8Array(compressed);
    const stream = new Blob([copy.buffer]).stream().pipeThrough(new DecompressionStream("gzip"));
    const decompressed = await new Response(stream).arrayBuffer();
    if (decompressed.byteLength === 0) {
      throw new Error("Downloaded model file decompressed to an empty buffer.");
    }
    return decompressed;
  }

  /** @param {string} id
   * @returns {Promise<AvakAssetRecord | null>} */
  async getRecord(id) {
    const db = await this.openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).get(id);
      req.onsuccess = () => {
        db.close();
        const rawRes = /** @type {unknown} */ (req.result || null);
        resolve(/** @type {AvakAssetRecord | null} */ (rawRes));
      };
      req.onerror = () => { db.close(); reject(req.error || new Error("Failed to read asset from IndexedDB")); };
    });
  }

  /** @param {AvakAssetRecord} record
   * @returns {Promise<void>} */
  async saveRecord(record) {
    if (!record || !record.data || record.data.byteLength === 0) {
      throw new Error(`Refusing to save an empty cached asset (${record?.id || "unknown"}).`);
    }
    const db = await this.openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).put(record);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); reject(tx.error || new Error("Failed to save asset to IndexedDB")); };
    });
  }
}
