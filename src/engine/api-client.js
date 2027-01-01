import { requestUrl } from "obsidian";
import { encodeWavFromChunks } from "../audio/wav-encoder.js";
import { TARGET_SAMPLE_RATE } from "../constants/app.js";
import { DEFAULT_API_PROFILES } from "../constants/defaults.js";

/** @param {AvakSettings | null | undefined} settings
 * @returns {ApiProfile} */
export function getActiveApiProfile(settings) {
  const profiles = Array.isArray(settings?.apiProfiles) && settings.apiProfiles.length
    ? settings.apiProfiles
    : DEFAULT_API_PROFILES;
  const activeId = settings?.activeApiProfileId || profiles[0]?.id;
  return profiles.find((p) => p.id === activeId) || profiles[0];
}

/** @param {string | null | undefined} langCode
 * @returns {string} */
export function mapLanguageForWhisperApi(langCode) {
  if (!langCode || langCode === "en-fa") return "";
  return String(langCode).split("-")[0].trim();
}

/** @param {Record<string, string | string[] | undefined | null>} fields
 * @param {{ name?: string; fileName?: string; mimeType?: string; data: ArrayBuffer }} [filePart]
 * @returns {{ boundary: string; contentType: string; body: ArrayBuffer }} */
export function buildMultipartFormData(fields, filePart) {
  const boundary = `----AvakBoundary${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const enc = new TextEncoder();
  /** @type {Uint8Array[]} */
  const chunks = [];

  for (const [name, value] of Object.entries(fields || {})) {
    if (value === undefined || value === null || value === "") continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item === undefined || item === null || item === "") continue;
        chunks.push(
          enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${String(item)}\r\n`)
        );
      }
      continue;
    }
    chunks.push(
      enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${String(value)}\r\n`)
    );
  }

  if (filePart && filePart.data) {
    const fileName = String(filePart.fileName || "audio.wav").replace(/"/g, "");
    const mime = filePart.mimeType || "audio/wav";
    chunks.push(
      enc.encode(
        `--${boundary}\r\nContent-Disposition: form-data; name="${filePart.name || "file"}"; filename="${fileName}"\r\nContent-Type: ${mime}\r\n\r\n`
      )
    );
    chunks.push(new Uint8Array(filePart.data));
    chunks.push(enc.encode("\r\n"));
  }

  chunks.push(enc.encode(`--${boundary}--\r\n`));

  let totalLen = 0;
  for (const c of chunks) totalLen += c.byteLength;
  const out = new Uint8Array(totalLen);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return {
    boundary,
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: out.buffer,
  };
}

export class ApiTranscriptionClient {
  /** @param {string | null | undefined} raw
   * @returns {Record<string, string>} */
  static parseExtraHeaders(raw) {
    const text = String(raw || "").trim();
    if (!text) return {};
    try {
      const parsed = /** @type {unknown} */ (JSON.parse(text));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const clean = {};
        for (const [k, v] of Object.entries(parsed)) {
          if (k && v !== undefined && v !== null) clean[String(k)] = String(v);
        }
        return clean;
      }
    } catch { /* ignored */ }
    return {};
  }

  /** @param {ArrayBuffer} wavBuffer
   * @param {ApiProfile} profile
   * @param {AvakApiTranscribeOptions} [options]
   * @returns {Promise<AvakApiTranscribeResult>} */
  static async transcribeWav(wavBuffer, profile, options = {}) {
    if (!profile || !profile.endpoint) {
      throw new Error("API endpoint URL is not configured.");
    }

    /** @param {string} respFormat
     * @param {boolean} [withWordGranularity]
     * @returns {Promise<{ status: number; text: string; json: Record<string, unknown> | null }>} */
    const doRequest = async (respFormat, withWordGranularity = false) => {
      const fields = {
        model: profile.model || "whisper-1",
        response_format: respFormat || "json",
      };
      if (respFormat === "verbose_json" && withWordGranularity) {
        fields["timestamp_granularities[]"] = ["word", "segment"];
      }
      const apiLang = mapLanguageForWhisperApi(options.language);
      if (apiLang) fields.language = apiLang;
      if (profile.prompt && profile.prompt.trim()) {
        fields.prompt = profile.prompt.trim();
      }

      const form = buildMultipartFormData(fields, {
        name: "file",
        fileName: options.fileName || "audio.wav",
        mimeType: "audio/wav",
        data: wavBuffer,
      });

      const headers = {
        ...ApiTranscriptionClient.parseExtraHeaders(profile.extraHeaders),
      };
      if (profile.apiKey && profile.apiKey.trim()) {
        headers["Authorization"] = `Bearer ${profile.apiKey.trim()}`;
      }

      const res = await requestUrl({
        url: profile.endpoint.trim(),
        method: "POST",
        contentType: form.contentType,
        headers,
        body: form.body,
        throw: false,
      });
      /** @type {Record<string, unknown> | null} */
      let json = null;
      try {
        const rawJson = /** @type {unknown} */ (res.json);
        json = /** @type {Record<string, unknown>} */ (rawJson);
      } catch { /* ignored */ }
      return { status: res.status, text: res.text || "", json };
    };

    let fmt = profile.responseFormat || "verbose_json";
    const wantsWords = options.requestWords !== false && fmt === "verbose_json";
    let res = await doRequest(fmt, wantsWords);

    // Fallback 1: if endpoint rejects timestamp_granularities[] with 400, retry plain verbose_json
    if (res.status === 400 && fmt === "verbose_json" && wantsWords) {
      res = await doRequest("verbose_json", false);
    }
    // Fallback 2: some endpoints (e.g., gpt-4o-mini-transcribe) reject verbose_json with 400
    if (res.status === 400 && fmt === "verbose_json") {
      fmt = "json";
      res = await doRequest(fmt, false);
    }

    if (res.status < 200 || res.status >= 300) {
      let errDetail = res.text || `HTTP ${res.status}`;
      const errObj = /** @type {{ error?: { message?: string } } | null} */ (res.json);
      if (errObj?.error?.message) errDetail = errObj.error.message;
      throw new Error(`API Error (${res.status}): ${String(errDetail).slice(0, 240)}`);
    }

    if (fmt === "text") {
      return { text: String(res.text || "").trim(), segments: [], words: [] };
    }

    /** @typedef {{ word?: string; text?: string; start?: number; end?: number }} RawApiWord */
    /** @typedef {{ start?: number; end?: number; text?: string; words?: RawApiWord[] }} RawApiSegment */
    /** @typedef {{ text?: string; segments?: RawApiSegment[]; words?: RawApiWord[] }} RawApiResp */
    let data = /** @type {RawApiResp | null} */ (res.json);
    if (!data && res.text) {
      try {
        const rawParsed = /** @type {unknown} */ (JSON.parse(res.text));
        data = /** @type {RawApiResp} */ (rawParsed);
      } catch {
        return { text: String(res.text).trim(), segments: [], words: [] };
      }
    }

    const segments = Array.isArray(data?.segments)
      ? data.segments
          .map((s) => ({
            start: Number(s.start) || 0,
            end: Number(s.end) || 0,
            text: String(s.text || "").trim(),
            words: Array.isArray(s.words)
              ? s.words
                  .map((w) => ({
                    word: String(w.word ?? w.text ?? "").trim(),
                    start: Number(w.start),
                    end: Number(w.end),
                  }))
                  .filter((w) => w.word && Number.isFinite(w.start))
              : [],
          }))
          .filter((s) => s.text)
      : [];

    /** @type {AvakApiWord[]} */
    let words = [];
    if (Array.isArray(data?.words) && data.words.length) {
      words = data.words
        .map((w) => ({
          word: String(w.word ?? w.text ?? "").trim(),
          start: Number(w.start),
          end: Number(w.end),
        }))
        .filter((w) => w.word && Number.isFinite(w.start));
    } else if (segments.some((s) => s.words.length > 0)) {
      for (const s of segments) {
        for (const w of s.words) words.push(w);
      }
    }

    const text = String(data?.text || segments.map((s) => s.text).join(" ") || "").trim();
    return { text, segments, words };
  }

  /** @param {ApiProfile} profile
   * @param {string} [language]
   * @returns {Promise<AvakApiTranscribeResult>} */
  static async testProfile(profile, language = "fa") {
    // Generate 0.6s of low-level silent WAV to test endpoint connectivity & authentication
    const silence = new Float32Array(Math.floor(TARGET_SAMPLE_RATE * 0.6));
    const wav = encodeWavFromChunks([silence], TARGET_SAMPLE_RATE);
    return await ApiTranscriptionClient.transcribeWav(wav, profile, {
      language,
      fileName: "avak-test.wav",
      requestWords: false,
    });
  }
}
