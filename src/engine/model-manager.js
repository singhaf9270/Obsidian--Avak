import {
  DB_NAME,
  DB_VERSION,
  LANGUAGE_MODEL_MAP,
  STORE_NAME,
  TINYASR_ASSETS,
} from "../constants/languages.js";

export class ModelManager {
  constructor() {
    this.activeDownloads = new Map();
  }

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

  async ensureCoreAssets(onProgress) {
    const [wasm, vad] = await Promise.all([
      this.ensureAsset(TINYASR_ASSETS.wasm, onProgress),
      this.ensureAsset(TINYASR_ASSETS.vad, onProgress),
    ]);
    return { wasm, vad };
  }

  getModelDescriptor(language) {
    const pack = LANGUAGE_MODEL_MAP[language];
    if (!pack || !TINYASR_ASSETS[pack]) {
      throw new Error(`No offline speech model is configured for: ${language}`);
    }
    return TINYASR_ASSETS[pack];
  }

  async ensureLanguageModel(language, onProgress) {
    return this.ensureAsset(this.getModelDescriptor(language), onProgress);
  }

  async getAssetStatus() {
    const assets = Object.values(TINYASR_ASSETS);
    const records = await Promise.all(assets.map((asset) => this.getRecord(asset.id)));
    return assets.map((asset, index) => ({
      ...asset,
      cached: Boolean(records[index]),
      sizeBytes: records[index]?.sizeBytes || 0,
    }));
  }

  async deleteAsset(id) {
    const db = await this.openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).delete(id);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); reject(tx.error || new Error("Failed to delete cached asset")); };
    });
  }

  async deleteAllAssets() {
    const db = await this.openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).clear();
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); reject(tx.error || new Error("Failed to clear IndexedDB")); };
    });
  }

  async ensureAsset(descriptor, onProgress) {
    const existing = await this.getRecord(descriptor.id);
    if (existing) return existing.data;

    const inflight = this.activeDownloads.get(descriptor.id);
    if (inflight) return inflight;

    const promise = this.downloadAndStore(descriptor, onProgress).finally(() => {
      this.activeDownloads.delete(descriptor.id);
    });

    this.activeDownloads.set(descriptor.id, promise);
    return promise;
  }

  async downloadAndStore(descriptor, onProgress) {
    const response = await fetch(descriptor.url);
    if (!response.ok) {
      throw new Error(`Failed to download ${descriptor.label} (HTTP ${response.status}).`);
    }

    const totalHeader = response.headers.get("content-length");
    const totalBytes = totalHeader ? parseInt(totalHeader, 10) : descriptor.approxBytes;

    let rawBytes;
    if (response.body) {
      const reader = response.body.getReader();
      const chunks = [];
      let loadedBytes = 0;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(value);
          loadedBytes += value.byteLength;
          if (onProgress) {
            const percent =
              totalBytes > 0 ? Math.min(100, Math.round((loadedBytes / totalBytes) * 100)) : 0;
            onProgress({ assetLabel: descriptor.label, loadedBytes, totalBytes, percent });
          }
        }
      }

      rawBytes = new Uint8Array(loadedBytes);
      let offset = 0;
      for (const c of chunks) {
        rawBytes.set(c, offset);
        offset += c.byteLength;
      }
    } else {
      rawBytes = new Uint8Array(await response.arrayBuffer());
      if (onProgress) {
        onProgress({
          assetLabel: descriptor.label,
          loadedBytes: rawBytes.byteLength,
          totalBytes: rawBytes.byteLength,
          percent: 100,
        });
      }
    }

    const finalBuffer = descriptor.gzipped ? await this.gunzip(rawBytes) : rawBytes.buffer;

    await this.saveRecord({
      id: descriptor.id,
      sizeBytes: finalBuffer.byteLength,
      savedAt: Date.now(),
      data: finalBuffer,
    });

    return finalBuffer;
  }

  async gunzip(compressed) {
    if (typeof DecompressionStream === "undefined") {
      throw new Error("DecompressionStream('gzip') is not supported in this WebView.");
    }
    const copy = new Uint8Array(compressed);
    const stream = new Blob([copy.buffer]).stream().pipeThrough(new DecompressionStream("gzip"));
    return await new Response(stream).arrayBuffer();
  }

  async getRecord(id) {
    const db = await this.openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).get(id);
      req.onsuccess = () => { db.close(); resolve(req.result || null); };
      req.onerror = () => { db.close(); reject(req.error || new Error("Failed to read asset from IndexedDB")); };
    });
  }

  async saveRecord(record) {
    const db = await this.openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).put(record);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); reject(tx.error || new Error("Failed to save asset to IndexedDB")); };
    });
  }
}
