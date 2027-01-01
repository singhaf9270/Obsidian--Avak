import { normalizePath } from "obsidian";
import { attachAvakToInput } from "./attach-input.js";
import { LANGUAGE_LABELS, LANGUAGE_MODEL_MAP, LANGUAGE_OPTIONS } from "../constants/languages.js";
import { buildFrontmatterBlock, getDateTokens, getPersianCalendarApi } from "../core/calendar-frontmatter.js";
import { shiftAvakTimestamps, stripAvakTimestamps } from "../core/timestamps.js";
import { captureEditorTarget, insertAtCapturedTarget } from "../editor/target-manager.js";
import { AvakDictationModal } from "../ui/modals/dictation-modal.js";
import { stripFeedTrailingPeriods } from "../utils/text.js";

/** @param {AvakPluginLike} plugin
 * @returns {AvakPublicApi} */
export function buildAvakApi(plugin) {
  return {
    version: 3,
    isRecording: () => plugin.recognition.isRecording,
    isRecorderOpen: () => Boolean(plugin.inlineRecorder?.micButton || plugin.inlineRecorder?.toolbar),
    getState: () => plugin.engine.state,
    getSettings: () => ({ ...plugin.settings }),
    getLanguages: () =>
      LANGUAGE_OPTIONS.map((code) => ({
        code,
        labelFa: LANGUAGE_LABELS[code]?.[0] || code,
        labelEn: LANGUAGE_LABELS[code]?.[1] || code,
        modelId: LANGUAGE_MODEL_MAP[code],
      })),

    calendar: {
      getApi: () => getPersianCalendarApi(plugin.app),
      getDateTokens: (date = new Date(), opts = {}) =>
        getDateTokens(plugin.app, date, {
          calendarType: opts.calendarType || plugin.settings.calendarType || "jalali",
          usePersianNumbers: opts.usePersianNumbers ?? Boolean(plugin.settings.usePersianNumbers),
          hijriBasis: opts.hijriBasis || plugin.settings.hijriBasis || "iran",
        }),
      buildFrontmatter: (meta = {}) => buildFrontmatterBlock(plugin.app, plugin.settings, meta),
    },

    startRecording: async (options = {}) => {
      plugin.syncRecognitionConfig();
      plugin.beginApiSession();
      let apiEnded = false;
      const finishApiSession = () => {
        if (apiEnded) return;
        apiEnded = true;
        plugin.endApiSession();
      };
      const target = captureEditorTarget(plugin.app, {
        workEverywhere: plugin.settings.workEverywhere !== false,
        fallbackDomEl: plugin.lastFocusedDomEl,
      });
      const lang = options.language || plugin.settings.language;
      const hasTarget = Boolean(target.editor || target.domEl);
      const liveInsert = options.liveInsert !== false && hasTarget;
      try {
        await plugin.recognition.start(
          liveInsert ? target : null,
          lang,
          liveInsert,
          {
            onStatus: (status) => options.onStatus?.(status),
            onDownloadProgress: (p) => options.onDownloadProgress?.(p),
            onStateChange: (isRecording) => {
              if (!isRecording) finishApiSession();
              const payload = {
                state: isRecording ? "recording" : "idle",
                language: lang,
              };
              plugin.app.workspace.trigger("avak:state-change", payload);
              plugin.app.workspace.trigger("voice-type:state-change", payload);
              options.onStateChange?.(payload.state);
            },
          onVolume: (rms) => options.onVolume?.(rms),
          onDurationTick: (sec) => options.onDurationTick?.(sec),
          onTranscriptUpdate: (committed, partial) => {
            const rawText = [committed, partial].filter(Boolean).join(" ").trim();
            const stripPeriods = options.stripFeedPeriods !== false;
            const text = stripPeriods ? stripFeedTrailingPeriods(rawText) : rawText;
            const cleanCommitted = stripPeriods ? stripFeedTrailingPeriods(committed) : committed;
            const cleanPartial = stripPeriods ? stripFeedTrailingPeriods(partial) : partial;
            plugin.app.workspace.trigger("avak:transcript", {
              text,
              committed: cleanCommitted,
              partial: cleanPartial,
              language: lang,
            });
            options.onTranscript?.(text, { committed: cleanCommitted, partial: cleanPartial });
          },
            onError: (msg) => options.onError?.(msg),
          },
          { recordAudio: options.recordAudio ?? plugin.settings.recordMeetingAudio }
        );
      } catch (err) {
        finishApiSession();
        throw err;
      }
    },

    stopRecording: async (options = {}) => {
      const skipApiSave = options.saveToVault !== undefined
        ? !options.saveToVault
        : (options.skipAutoSave !== undefined
            ? Boolean(options.skipAutoSave)
            : !plugin.settings.autoSaveApiTranscripts);
      const result = await plugin.recognition.stop({
        audioFolder: options.audioFolder || plugin.settings.audioSaveFolder,
        skipAutoSave: skipApiSave,
      });
      if (result?.text) {
        plugin.app.workspace.trigger("avak:complete", result);
      }
      return result;
    },

    cancelRecording: async () => {
      await plugin.recognition.cancel();
    },

    toggleRecording: async (options = {}) => {
      if (plugin.recognition.isRecording) {
        return plugin.api.stopRecording(options);
      }
      await plugin.api.startRecording(options);
      return null;
    },

    dictate: (options = {}) => {
      plugin.beginApiSession();
      return new Promise((resolve) => {
        const modal = new AvakDictationModal(plugin.app, plugin, options, (val) => {
          plugin.endApiSession();
          resolve(val);
        });
        modal.open();
      });
    },

    attachToInput: (inputEl, options = {}) => {
      return attachAvakToInput(plugin, inputEl, options);
    },

    openRecorder: (options = {}) => {
      plugin.toggleOrOpenRecorder(options);
    },

    closeRecorder: async () => {
      if (plugin.inlineRecorder) {
        await plugin.inlineRecorder.dismiss();
      }
    },

    openFileTranscriber: () => {
      plugin.openFileTranscriber();
    },

    transcribeFile: async (file, options = {}) => {
      plugin.syncRecognitionConfig();
      const lang = options.language || plugin.settings.language;
      const range = options.range || null;
      const skipApiSave = options.saveToVault !== undefined
        ? !options.saveToVault
        : (options.skipAutoSave !== undefined
            ? Boolean(options.skipAutoSave)
            : !plugin.settings.autoSaveApiTranscripts);
      return plugin.recognition.transcribeFile(file, lang, range, {
        vaultFilePath: options.vaultFilePath || "",
        includeTimestamps: options.includeTimestamps,
        skipAutoSave: skipApiSave,
        onStatus: (s) => options.onStatus?.(s),
        onDownloadProgress: (p) => options.onDownloadProgress?.(p),
        onFileProgress: (p) => options.onProgress?.(p),
        onTranscriptUpdate: (committed, partial) => {
          const text = [committed, partial].filter(Boolean).join(" ").trim();
          options.onTranscript?.(text, { committed, partial });
        },
        onError: (msg) => options.onError?.(msg),
      });
    },

    transcribeVaultFile: async (fileOrPath, options = {}) => {
      const tfile =
        typeof fileOrPath === "string"
          ? plugin.app.vault.getAbstractFileByPath(normalizePath(fileOrPath))
          : fileOrPath;
      if (!tfile || typeof plugin.app.vault.readBinary !== "function") {
        throw new Error("Vault audio file not found.");
      }
      const buffer = await plugin.app.vault.readBinary(tfile);
      const file = new File([buffer], tfile.name || "audio.wav");
      return plugin.api.transcribeFile(file, { ...options, vaultFilePath: tfile.path });
    },

    openBatchTranscriber: (options = {}) => {
      plugin.openFileTranscriber({ ...options, autoOpenPicker: true });
    },

    transcribeFiles: async (files, options = {}) => {
      plugin.syncRecognitionConfig();
      const fileList = Array.from(files || []).filter(Boolean);
      const lang = options.language || plugin.settings.language;
      const skipApiSave = options.saveToVault !== undefined
        ? !options.saveToVault
        : (options.skipAutoSave !== undefined
            ? Boolean(options.skipAutoSave)
            : !plugin.settings.autoSaveApiTranscripts);
      /** @type {Array<{ index: number; name: string; baseName: string; text: string; error: string | null }>} */
      const results = [];
      let succeeded = 0;
      let failed = 0;
      let cancelled = false;

      for (let i = 0; i < fileList.length; i++) {
        if (cancelled) break;
        const file = fileList[i];
        const baseName = String(file.name || `audio-${i + 1}`).replace(/\.[^.]+$/, "");
        options.onFileStart?.({ index: i, total: fileList.length, file, name: file.name });
        try {
          const text = await plugin.recognition.transcribeFile(file, lang, null, {
            vaultFilePath: file._avakVaultPath || "",
            includeTimestamps: options.includeTimestamps,
            skipAutoSave: skipApiSave,
            onStatus: (s) => options.onStatus?.(s, { index: i, total: fileList.length, file }),
            onDownloadProgress: (p) => options.onDownloadProgress?.(p),
            onFileProgress: (p) => options.onFileProgress?.({ ...p, index: i, total: fileList.length, file }),
            onTranscriptUpdate: (committed, partial) => {
              const combined = [committed, partial].filter(Boolean).join(" ").trim();
              options.onTranscript?.(combined, { committed, partial, index: i, total: fileList.length, file });
            },
            onError: (msg, info) => {
              if (info?.isCancelled) cancelled = true;
              options.onFileError?.(msg, { index: i, total: fileList.length, file, info });
            },
          });
          succeeded++;
          const entry = { index: i, name: file.name, baseName, text: String(text || "").trim(), error: null };
          results.push(entry);
          options.onFileComplete?.(entry);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (message === "cancelled") {
            cancelled = true;
            break;
          }
          failed++;
          results.push({ index: i, name: file.name, baseName, text: "", error: message });
          if (options.stopOnError) break;
        }
      }

      const combinedText = results
        .filter((r) => r.text)
        .map((r) => `### ${r.baseName}\n${r.text}`)
        .join("\n\n");
      return { results, combinedText, succeeded, failed, cancelled };
    },

    transcribeVaultFiles: async (filesOrPaths, options = {}) => {
      const items = Array.from(filesOrPaths || []);
      /** @type {File[]} */
      const resolved = [];
      for (const item of items) {
        const tfile =
          typeof item === "string"
            ? plugin.app.vault.getAbstractFileByPath(normalizePath(item))
            : item;
        if (!tfile || typeof plugin.app.vault.readBinary !== "function") continue;
        const buffer = await plugin.app.vault.readBinary(tfile);
        const f = new File([buffer], tfile.name || "audio.wav");
        f._avakVaultPath = tfile.path;
        resolved.push(f);
      }
      return plugin.api.transcribeFiles(resolved, options);
    },

    cancelFileTranscription: () => {
      plugin.recognition.cancelFileTranscription();
    },

    on: (eventName, callback) => {
      const fullName = eventName.startsWith("avak:") ? eventName : `avak:${eventName}`;
      const ref = plugin.app.workspace.on(fullName, callback);
      return () => plugin.app.workspace.offref(ref);
    },

    playAudioAt: (filePath, seconds = 0, title = "") => {
      plugin.openAudioPlayerAt(filePath, seconds, title);
    },

    shiftTimestamps: (text, deltaSec) => shiftAvakTimestamps(text, deltaSec).text,

    shiftTimestampsInActiveNote: (deltaSec) => plugin.shiftTimestampsInActiveNote(deltaSec),

    stripTimestamps: (text) => stripAvakTimestamps(text).text,

    stripTimestampsInActiveNote: () => plugin.stripTimestampsInActiveNote(),

    releaseMemory: async () => {
      await plugin.engine.dispose();
    },

    insertAtCursor: (text) => {
      const target = captureEditorTarget(plugin.app, {
        workEverywhere: plugin.settings.workEverywhere !== false,
        fallbackDomEl: plugin.lastFocusedDomEl,
      });
      return insertAtCapturedTarget(target, text, plugin.settings.uiLanguage, plugin.app);
    },
  };
}
