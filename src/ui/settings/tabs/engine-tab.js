import { Setting } from "obsidian";
import { AvakConfirmModal } from "../../modals/confirm-modal.js";
import { DEFAULT_API_PROFILES } from "../../../constants/defaults.js";
import { TINYASR_ASSETS } from "../../../constants/languages.js";
import { ApiTranscriptionClient, getActiveApiProfile } from "../../../engine/api-client.js";
import { avakNotice } from "../../../utils/notice.js";
import { loadLastBenchmark } from "../../../utils/perf.js";
import { formatSecondsClock } from "../../../utils/time.js";

/** @this {AvakSettingTabLike}
 * @param {HTMLElement} panel
 * @param {AvakUiText} t
 * @param {boolean} fa
 * @param {number} renderSeq */
export async function renderEngineTab(panel, t, fa, renderSeq) {
  new Setting(panel)
    .setName(fa ? "حالت موتور تشخیص" : "Recognition engine mode")
    .setDesc(fa
      ? "آفلاین سبک (TinyASR) برای استفاده سریع بدون اینترنت؛ یا پرووایدر خارجی/سرور محلی برای مدل‌های سنگین ۱ تا ۳ گیگابایتی (مثل Whisper Large v3 روی Groq، OpenAI یا سرور محلی)."
      : "Offline TinyASR for fast local use without internet; or External API / Local Whisper Server for heavy 1–3GB models (Groq, OpenAI, faster-whisper, whisper.cpp).")
    .addDropdown((dropdown) =>
      dropdown
        .addOption("offline", fa ? "آفلاین سبک (TinyASR داخلی)" : "Offline lightweight (Built-in TinyASR)")
        .addOption("api", fa ? "پرووایدر آنلاین / سرور مدل سنگین (API)" : "Online API / Local heavy model server")
        .setValue(this.plugin.settings.engineMode || "offline")
        .onChange(async (value) => {
          this.plugin.settings.engineMode = value;
          await this.plugin.saveSettings();
          this.renderActiveTabPanel();
        })
    );

  if ((this.plugin.settings.engineMode || "offline") === "api") {
    if (!Array.isArray(this.plugin.settings.apiProfiles) || !this.plugin.settings.apiProfiles.length) {
      this.plugin.settings.apiProfiles = DEFAULT_API_PROFILES.map((p) => ({ ...p }));
    }
    const profiles = this.plugin.settings.apiProfiles;
    const activeProfile = getActiveApiProfile(this.plugin.settings);
    this.plugin.settings.activeApiProfileId = activeProfile.id;

    const profileCard = panel.createDiv({ cls: "vt-api-profile-box" });

    new Setting(profileCard)
      .setName(fa ? "پروفایل فعال" : "Active profile")
      .setDesc(fa ? "می‌توانید چند کانفیگ مختلف (مثل Groq، OpenAI، AvalAI یا سرور محلی) ذخیره و سریع جابجا کنید." : "Save multiple provider configs (Groq, OpenAI, custom proxy, or local Whisper) and switch anytime.")
      .addDropdown((dropdown) => {
        profiles.forEach((p) => dropdown.addOption(p.id, p.name || p.id));
        dropdown.setValue(activeProfile.id).onChange(async (val) => {
          this.plugin.settings.activeApiProfileId = val;
          await this.plugin.saveSettings();
          this.renderActiveTabPanel();
        });
      })
      .addButton((btn) =>
        btn.setButtonText(fa ? "+ پروفایل جدید" : "+ New").onClick(async () => {
          const newId = `custom-${Date.now().toString(36)}`;
          profiles.push({
            id: newId,
            name: fa ? `پروفایل سفارشی ${profiles.length + 1}` : `Custom Profile ${profiles.length + 1}`,
            endpoint: "https://api.openai.com/v1/audio/transcriptions",
            apiKey: "",
            model: "whisper-1",
            responseFormat: "verbose_json",
            prompt: "",
            extraHeaders: "",
            liveChunkSeconds: 5,
          });
          this.plugin.settings.activeApiProfileId = newId;
          await this.plugin.saveSettings();
          this.renderActiveTabPanel();
        })
      )
      .addButton((btn) =>
        btn
          .setButtonText(fa ? "تست اتصال" : "Test")
          .setCta()
          .onClick(async () => {
            btn.setDisabled(true);
            try {
              await ApiTranscriptionClient.testProfile(activeProfile, this.plugin.settings.language);
              avakNotice(fa ? `اتصال به «${activeProfile.name}» با موفقیت برقرار شد.` : `Connected to "${activeProfile.name}" successfully.`, { type: "success" });
            } catch (err) {
              avakNotice(err instanceof Error ? err.message : String(err), { type: "error", duration: 7000 });
            } finally {
              btn.setDisabled(false);
            }
          })
      );

    new Setting(profileCard)
      .setName(fa ? "نام پروفایل" : "Profile name")
      .addText((text) =>
        text.setValue(activeProfile.name || "").onChange(async (val) => {
          activeProfile.name = val.trim() || activeProfile.id;
          await this.plugin.saveSettings();
        })
      );

    new Setting(profileCard)
      .setName(fa ? "آدرس Endpoint" : "Endpoint URL")
      .setDesc(fa ? "آدرس کامل سازگار با OpenAI Audio Transcriptions (مثلاً .../v1/audio/transcriptions)." : "Full OpenAI-compatible audio transcriptions endpoint URL.")
      .addText((text) => {
        text.inputEl.setAttribute("dir", "ltr");
        text.setPlaceholder("https://api.groq.com/openai/v1/audio/transcriptions")
          .setValue(activeProfile.endpoint || "")
          .onChange(async (val) => {
            activeProfile.endpoint = val.trim();
            await this.plugin.saveSettings();
          });
      });

    new Setting(profileCard)
      .setName(fa ? "کلید API (برای سرور محلی خالی بگذارید)" : "API Key (leave empty for local server)")
      .addText((text) => {
        text.inputEl.type = "password";
        text.inputEl.setAttribute("dir", "ltr");
        text.setPlaceholder("sk-... / gsk_...")
          .setValue(activeProfile.apiKey || "")
          .onChange(async (val) => {
            activeProfile.apiKey = val.trim();
            await this.plugin.saveSettings();
          });
      });

    new Setting(profileCard)
      .setName(fa ? "نام مدل" : "Model name")
      .setDesc(fa ? "مثلاً whisper-large-v3-turbo، whisper-1، gpt-4o-mini-transcribe یا large-v3." : "e.g., whisper-large-v3-turbo, whisper-1, gpt-4o-mini-transcribe, or large-v3.")
      .addText((text) => {
        text.inputEl.setAttribute("dir", "ltr");
        text.setValue(activeProfile.model || "").onChange(async (val) => {
          activeProfile.model = val.trim();
          await this.plugin.saveSettings();
        });
      });

    new Setting(profileCard)
      .setName(fa ? "فرمت پاسخ API" : "Response format")
      .setDesc(fa ? "verbose_json شامل زمان‌بندی دقیق هر کلمه و جمله برای همگام‌سازی صوت و متن است." : "verbose_json includes word & segment timestamps for accurate audio-text sync.")
      .addDropdown((dropdown) =>
        dropdown
          .addOption("verbose_json", "verbose_json (با زمان‌بندی)")
          .addOption("json", "json")
          .addOption("text", "text")
          .setValue(activeProfile.responseFormat || "verbose_json")
          .onChange(async (val) => {
            activeProfile.responseFormat = val;
            await this.plugin.saveSettings();
          })
      );

    new Setting(profileCard)
      .setName(fa ? "بازه ارسال در ضبط زنده (ثانیه)" : "Live dictation chunk interval (seconds)")
      .setDesc(fa ? "در حالت API، صدا هنگام مکث یا حداکثر پس از این مدت ارسال می‌شود (پیش‌فرض ۵ ثانیه)." : "In API mode, audio is sent on pause or at most every N seconds (default 5s).")
      .addText((text) =>
        text.setValue(String(activeProfile.liveChunkSeconds ?? 5)).onChange(async (val) => {
          activeProfile.liveChunkSeconds = Math.max(3, Math.min(20, parseInt(val || "5", 10) || 5));
          await this.plugin.saveSettings();
        })
      );

    new Setting(profileCard)
      .setName(fa ? "پرامپت کمکی (اختیاری)" : "Vocabulary / style prompt (optional)")
      .setDesc(fa ? "کلمات تخصصی، اسامی خاص یا راهنمای نگارش برای دقت بیشتر مدل." : "Domain terms, proper nouns, or punctuation hints for higher accuracy.")
      .addText((text) =>
        text.setValue(activeProfile.prompt || "").onChange(async (val) => {
          activeProfile.prompt = val;
          await this.plugin.saveSettings();
        })
      );

    new Setting(profileCard)
      .setName(fa ? "هدرهای سفارشی JSON (اختیاری)" : "Custom headers JSON (optional)")
      .addText((text) => {
        text.inputEl.setAttribute("dir", "ltr");
        text.setPlaceholder('{"X-Custom-Header": "value"}')
          .setValue(activeProfile.extraHeaders || "")
          .onChange(async (val) => {
            activeProfile.extraHeaders = val.trim();
            await this.plugin.saveSettings();
          });
      });

    if (profiles.length > 1) {
      new Setting(profileCard)
        .setName(fa ? "حذف این پروفایل" : "Delete this profile")
        .addButton((btn) =>
          btn.setButtonText(fa ? "حذف پروفایل" : "Delete").setWarning().onClick(async () => {
            const idx = profiles.findIndex((p) => p.id === activeProfile.id);
            if (idx >= 0) profiles.splice(idx, 1);
            this.plugin.settings.activeApiProfileId = profiles[0]?.id || "";
            await this.plugin.saveSettings();
            this.renderActiveTabPanel();
          })
        );
    }
  }

  new Setting(panel)
    .setName(fa ? "فعال‌سازی ضبط صدای سیستم و صفحه" : "Enable system and screen audio capture")
    .setDesc(fa
      ? "با خاموش‌کردن این گزینه، فرمان «تبدیل صدای تب، پنجره یا کل سیستم به متن» از فهرست فرمان‌های آواک حذف می‌شود. ضبط معمولی با میکروفون همچنان فعال می‌ماند."
      : "When disabled, the “Transcribe tab, window, or system audio” command is hidden. Normal microphone recording remains available.")
    .addToggle((toggle) => toggle
      .setValue(this.plugin.settings.enableSystemAudioCapture !== false)
      .onChange(async (value) => {
        this.plugin.settings.enableSystemAudioCapture = value;
        await this.plugin.saveSettings();
        this.renderActiveTabPanel();
      })
    );

  panel.createEl("h3", {
    cls: "vt-settings-section-title",
    text: fa ? "پردازش و مدیریت حافظه (RAM)" : "Processing & Memory Management",
  });

  new Setting(panel)
    .setName(fa ? "حالت پردازش فایل صوتی" : "Audio file processing mode")
    .setDesc(fa
      ? "Performance: حداکثر سرعت تبدیل. Balanced: مدیریت تطبیقی سرعت برای کاهش فشار پیوسته CPU و حرارت در فایل‌های طولانی."
      : "Performance: maximum transcription speed. Balanced: adaptive pacing to reduce sustained CPU load and heat on long files.")
    .addDropdown((dropdown) =>
      dropdown
        .addOption("performance", fa ? "سریع (Performance)" : "Performance")
        .addOption("balanced", fa ? "متعادل (Balanced)" : "Balanced")
        .setValue(this.plugin.settings.processingMode || "performance")
        .onChange(async (value) => {
          this.plugin.settings.processingMode = value;
          await this.plugin.saveSettings();
        })
    );

  new Setting(panel).setName(t.idleUnload).setDesc(t.idleUnloadDesc).addText((text) => {
    text.inputEl.setAttribute("dir", "ltr");
    text.setValue(String(this.plugin.settings.idleUnloadMinutes ?? 2)).onChange(async (value) => {
      const parsed = Math.max(0, Math.min(120, parseInt(value || "2", 10) || 0));
      this.plugin.settings.idleUnloadMinutes = parsed;
      this.plugin.recognition.idleDisposeMinutes = parsed;
      await this.plugin.saveSettings();
    });
  });

  new Setting(panel).setName(t.autoUnload).setDesc(t.autoDesc).addToggle((toggle) =>
    toggle.setValue(this.plugin.settings.autoUnloadOnIdleMobile).onChange(async (value) => {
      this.plugin.settings.autoUnloadOnIdleMobile = value;
      this.plugin.recognition.autoUnloadOnIdleMobile = value;
      await this.plugin.saveSettings();
    })
  );

  panel.createEl("h3", { cls: "vt-settings-section-title", text: t.storage });
  const storageWrap = panel.createDiv();
  const assetStatuses = await this.plugin.modelManager.getAssetStatus();
  if (renderSeq !== this._panelRenderSeq) return;

  const cachedAssets = assetStatuses.filter((item) => item.cached);
  const cachedIds = new Set(cachedAssets.map((item) => item.id));
  const coreAssets = [TINYASR_ASSETS.wasm, TINYASR_ASSETS.vad];
  const coreReady = coreAssets.every((asset) => cachedIds.has(asset.id));
  const coreSize = coreAssets.reduce((sum, asset) => sum + (assetStatuses.find((item) => item.id === asset.id)?.sizeBytes || 0), 0);
  /** @param {number} bytes
   * @returns {string} */
  const formatMb = (bytes) => `${(bytes / 1048576).toFixed(1)} MB`;

  new Setting(storageWrap)
    .setName(fa ? "هسته موتور تشخیص" : "Recognition engine core")
    .setDesc(`${coreReady ? (fa ? "آماده و ذخیره‌شده" : "Ready and cached") : (fa ? "هنوز کامل دانلود نشده" : "Not fully downloaded")} · ${formatMb(coreSize)}`);

  const selectedDescriptor = this.plugin.modelManager.getModelDescriptor(this.plugin.settings.language);
  const selectedStatus = assetStatuses.find((item) => item.id === selectedDescriptor.id);
  const selectedTitle = fa ? (selectedDescriptor.labelFa || selectedDescriptor.label) : selectedDescriptor.label;
  const selectedSize = selectedStatus?.sizeBytes || selectedDescriptor.approxBytes;
  new Setting(storageWrap)
    .setName(fa ? "بسته زبان انتخاب‌شده" : "Selected language pack")
    .setDesc(`${selectedTitle} · ${selectedStatus?.cached ? (fa ? "ذخیره‌شده" : "Cached") : (fa ? "در اولین استفاده دانلود می‌شود" : "Downloads on first use")} · ~${formatMb(selectedSize)}`)
    .addButton((btn) => btn
      .setButtonText(fa ? "حذف" : "Delete")
      .setWarning()
      .setDisabled(!selectedStatus?.cached)
      .onClick(async () => {
        if (this.plugin.engine.loadedModelKey === selectedDescriptor.id) await this.plugin.engine.dispose();
        await this.plugin.modelManager.deleteAsset(selectedDescriptor.id);
        avakNotice(fa ? "بسته زبان حذف شد." : "Language pack deleted.");
        this.renderActiveTabPanel();
      }));

  const otherCached = cachedAssets.filter((item) => !coreAssets.some((asset) => asset.id === item.id) && item.id !== selectedDescriptor.id);
  const details = storageWrap.createEl("details", { cls: "vt-offline-details" });
  const summary = details.createEl("summary");
  summary.setText(fa ? `سایر بسته‌های دانلودشده (${otherCached.length})` : `Other downloaded packs (${otherCached.length})`);
  if (otherCached.length) {
    const modelList = details.createDiv({ cls: "vt-model-list" });
    for (const asset of otherCached) {
      const assetKey = Object.keys(TINYASR_ASSETS).find((key) => TINYASR_ASSETS[key]?.id === asset.id);
      const descriptor = assetKey ? TINYASR_ASSETS[assetKey] : null;
      if (!descriptor) continue;
      const title = fa ? (descriptor.labelFa || descriptor.label) : descriptor.label;
      new Setting(modelList).setName(title)
        .setDesc(formatMb(asset.sizeBytes))
        .addButton((btn) => btn.setButtonText(fa ? "حذف" : "Delete")
          .setWarning().onClick(async () => {
            if (this.plugin.engine.loadedModelKey === descriptor.id) await this.plugin.engine.dispose();
            await this.plugin.modelManager.deleteAsset(descriptor.id);
            avakNotice(fa ? `مدل ${title} حذف شد.` : `${title} model deleted.`);
            this.renderActiveTabPanel();
          }));
    }
  } else {
    details.createEl("p", { text: fa ? "بسته زبانی دیگری دانلود نشده است." : "No other language packs downloaded." });
  }

  if (cachedAssets.length) {
    new Setting(storageWrap).setName(t.deleteAll).addButton((btn) =>
      btn.setButtonText(t.deleteAll).setWarning().onClick(async () => {
        await this.plugin.engine.dispose();
        await this.plugin.modelManager.deleteAllAssets();
        avakNotice(fa ? "همه فایل‌های آفلاین حذف شدند." : "All offline assets deleted.");
        this.renderActiveTabPanel();
      })
    );
  }

  new Setting(storageWrap)
    .setName(fa ? "به‌روزرسانی موتور و مدل TinyASR" : "TinyASR engine & model updates")
    .setDesc(fa
      ? "نسخه‌های منتشرشدهٔ موتور WebAssembly، تشخیص فعالیت گفتار و مدل زبان انتخاب‌شده را بررسی و در صورت نیاز جایگزین می‌کند. فایل قبلی تا دانلود موفق نسخه جدید حفظ می‌شود."
      : "Checks the published WebAssembly engine, VAD, and selected language model. Existing cached files are kept until replacement downloads complete.")
    .addButton((btn) => btn
      .setButtonText(fa ? "بررسی نسخه جدید" : "Check for updates")
      .onClick(async () => {
        btn.setDisabled(true);
        try {
          const result = await this.plugin.modelManager.checkForUpdates(this.plugin.settings.language);
          if (result.available) {
            avakNotice(fa
              ? `نسخه جدید برای ${result.updates.length} فایل موتور یا مدل موجود است. برای نصب، دکمه به‌روزرسانی را بزنید.`
              : `Updates are available for ${result.updates.length} engine/model assets. Use Update to install.`, { type: "info", duration: 7000 });
          } else {
            avakNotice(fa ? "موتور و مدل انتخاب‌شده به‌روز هستند." : "The engine and selected model are up to date.", { type: "success" });
          }
        } catch (error) {
          avakNotice(error instanceof Error ? error.message : String(error), { type: "error", duration: 7000 });
        } finally {
          btn.setDisabled(false);
        }
      }))
    .addButton((btn) => btn
      .setButtonText(fa ? "به‌روزرسانی" : "Update")
      .setCta()
      .onClick(async () => {
        btn.setDisabled(true);
        try {
          const status = await this.plugin.modelManager.checkForUpdates(this.plugin.settings.language);
          if (!status.available) {
            avakNotice(fa ? "موتور و مدل انتخاب‌شده به‌روز هستند." : "The engine and selected model are up to date.", { type: "success" });
            return;
          }
          const accepted = await /** @type {Promise<boolean>} */ (new Promise((resolve) => {
            new AvakConfirmModal(
              this.app || this.plugin.app,
              {
                fa,
                icon: "download",
                title: fa ? "به‌روزرسانی موتور و مدل گفتار" : "Update engine & speech model",
                badge: fa ? `${status.updates.length} فایل جدید` : `${status.updates.length} update(s)`,
                message: fa
                  ? "فایل‌های جدید موتور و مدل گفتار دانلود می‌شوند. نسخه قبلی تا پایان دانلود موفق حفظ خواهد شد. ادامه می‌دهید؟"
                  : "New engine and speech-model files will be downloaded. Previous files remain available until the new downloads complete. Continue?",
                confirmText: fa ? "دانلود و نصب" : "Download & install",
                cancelText: fa ? "انصراف" : "Cancel",
              },
              resolve
            ).open();
          }));
          if (!accepted) return;
          await this.plugin.engine.dispose();
          avakNotice(fa ? "در حال دانلود و نصب فایل‌های جدید موتور و مدل گفتار…" : "Downloading and installing updated engine and speech-model files…");
          const result = await this.plugin.modelManager.updateAssetsForLanguage(this.plugin.settings.language);
          this.plugin.settings.tinyAsrLastNotified = "";
          await this.plugin.saveSettings();
          avakNotice(fa
            ? `به‌روزرسانی با موفقیت انجام شد؛ ${result.updated} فایل جایگزین شد. در استفاده بعدی موتور جدید بارگذاری می‌شود.`
            : `Update completed; ${result.updated} assets replaced. The new engine will load on next use.`, { type: "success", duration: 8000 });
          this.renderActiveTabPanel();
        } catch (error) {
          avakNotice(fa
            ? `به‌روزرسانی ناموفق بود؛ فایل‌های قبلی حفظ شده‌اند: ${error instanceof Error ? error.message : String(error)}`
            : `Update failed; previous assets were preserved: ${error instanceof Error ? error.message : String(error)}`, { type: "error", duration: 9000 });
        } finally {
          btn.setDisabled(false);
        }
      }));

  const lastBench = loadLastBenchmark();
  if (lastBench) {
    panel.createEl("h3", {
      cls: "vt-settings-section-title",
      text: fa ? "گزارش عملکرد آخرین تبدیل (Benchmark)" : "Last Transcription Benchmark",
    });
    const benchBox = panel.createDiv({ cls: "vt-bench-box" });
    const rows = [
      [fa ? "فایل" : "File", `${lastBench.fileName} (${formatSecondsClock(lastBench.audioDurationSec)})`],
      [fa ? "حالت / Resampler" : "Mode / Resampler", `${lastBench.processingMode} · ${lastBench.resampler}`],
      [fa ? "زمان کل / نسبت RTF" : "Total time / RTF", `${(lastBench.totalMs / 1000).toFixed(2)}s · RTF ${lastBench.rtf}x`],
      [fa ? "زمان دیکود" : "Decode time", `${lastBench.decodeMs} ms`],
      [fa ? "میانگین / حداکثر هر چانک" : "Avg / Max chunk", `${lastBench.avgChunkMs} ms / ${lastBench.maxChunkMs} ms (${lastBench.chunkCount} chunks)`],
    ];
    if (lastBench.peakHeapMb !== null && lastBench.peakHeapMb !== undefined) {
      rows.push([fa ? "اوج مصرف JS Heap" : "Peak JS Heap", `${lastBench.peakHeapMb} MB`]);
    }
    for (const [k, v] of rows) {
      const row = benchBox.createDiv({ cls: "vt-bench-row" });
      row.createSpan({ text: k, cls: "vt-bench-key" });
      row.createSpan({ text: v, cls: "vt-bench-val", attr: { dir: "ltr" } });
    }
  }
}
