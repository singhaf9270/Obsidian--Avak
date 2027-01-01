import { Modal } from "obsidian";
import { LANGUAGE_LABELS } from "../../constants/languages.js";
import { avakNotice } from "../../utils/notice.js";
import { attachMobileKeyboardWatcher, isMobilePlatform } from "../../utils/platform.js";
import { stripFeedTrailingPeriods } from "../../utils/text.js";

export class AvakDictationModal extends Modal {
  /** @param {ObsidianApp} app
   * @param {AvakPluginLike} plugin
   * @param {AvakDictationOptions} [options]
   * @param {((val: string | null) => void) | null} [resolve] */
  constructor(app, plugin, options = {}, resolve = null) {
    super(app);
    this.plugin = plugin;
    this.options = options;
    this.resolve = resolve;
    this.resolved = false;
    this.language = options.language || plugin.settings.language;
    this.uiLanguage = options.uiLanguage || plugin.settings.uiLanguage || "fa";
    this.fa = this.uiLanguage === "fa";
    this.isListening = false;
    this.isBusy = false;
    this.baseText = String(options.initialText || "").trim();
  }

  /** @param {string | null} value */
  finish(value) {
    if (this.resolved) return;
    this.resolved = true;
    const cb = this.resolve;
    this.resolve = null;
    if (cb) cb(value);
  }

  onOpen() {
    const fa = this.fa;
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("vt-modal", "vt-dictate-modal");
    contentEl.setAttribute("dir", fa ? "rtl" : "ltr");

    const header = contentEl.createDiv({ cls: "vt-header vt-shrink-0" });
    const identity = header.createDiv({ cls: "vt-identity" });
    identity.createEl("div", {
      text: this.options.title || (fa ? "تایپ صوتی Avak" : "Avak Dictation"),
      cls: "vt-title",
    });
    const badges = header.createDiv({ cls: "vt-badges" });
    badges.createSpan({
      text: LANGUAGE_LABELS[this.language]?.[fa ? 0 : 1] || this.language,
      cls: "vt-badge",
    });

    const statusRow = contentEl.createDiv({ cls: "vt-status-row" });
    this.statusEl = statusRow.createDiv({ cls: "vt-status-pill", text: fa ? "آماده" : "Ready" });
    this.timerEl = statusRow.createDiv({ cls: "vt-badge", text: "00:00" });

    const preview = contentEl.createDiv({ cls: "vt-live-preview" });
    this.textarea = preview.createEl("textarea", {
      cls: "vt-single-transcript-box",
      attr: {
        dir: "auto",
        placeholder: this.options.placeholder || (fa ? "صحبت کنید تا متن اینجا نوشته شود…" : "Speak to dictate text…"),
      },
    });
    this.textarea.value = this.baseText;

    const footer = contentEl.createDiv({ cls: "vt-footer-actions vt-shrink-0" });

    this.cancelBtn = footer.createEl("button", {
      type: "button",
      text: fa ? "لغو" : "Cancel",
    });
    this.cancelBtn.addEventListener("click", async () => {
      await this.stopIfNeeded(true);
      this.finish(null);
      this.close();
    });

    this.toggleBtn = footer.createEl("button", {
      type: "button",
      text: fa ? "شروع ضبط" : "Start",
    });
    this.toggleBtn.addEventListener("click", () => {
      if (this.isListening) this.stopIfNeeded(false);
      else this.startDictation();
    });

    this.confirmBtn = footer.createEl("button", {
      type: "button",
      text: this.options.confirmText || (fa ? "تأیید" : "Done"),
      cls: "mod-cta",
    });
    this.confirmBtn.addEventListener("click", async () => {
      await this.stopIfNeeded(false);
      const finalText = this.textarea.value.trim();
      this.finish(finalText);
      this.close();
    });

    if (isMobilePlatform() && this.modalEl) {
      this.mobileKbWatcher = attachMobileKeyboardWatcher(this.app, (bounds) => {
        if (!this.modalEl) return;
        const availH = Math.max(200, bounds.safeBottom - bounds.visTop - 24);
        this.modalEl.setCssStyles({ maxHeight: `${availH}px` });
        const container = /** @type {HTMLElement | null} */ (this.modalEl.closest?.(".modal-container") || null);
        if (container) {
          if (bounds.kbOpen) {
            container.setCssStyles({ alignItems: "flex-start" });
            container.setCssStyles({ paddingTop: `${bounds.visTop + 10}px` });
          } else {
            container.setCssStyles({ alignItems: "" });
            container.setCssStyles({ paddingTop: "" });
          }
        }
      });
    }

    if (this.options.autoStart !== false) {
      this.startDictation();
    }
  }

  async startDictation() {
    if (this.isBusy || this.isListening) return;
    this.isBusy = true;
    const fa = this.fa;
    this.baseText = this.textarea.value.trim();
    this.toggleBtn.disabled = true;
    this.statusEl.setText(fa ? "آماده‌سازی…" : "Preparing…");

    try {
      this.plugin.syncRecognitionConfig();
      await this.plugin.recognition.start(
        null,
        this.language,
        false,
        {
          onStatus: (status) => { if (this.statusEl) this.statusEl.setText(status); },
          onDownloadProgress: (p) => {
            if (!p || !this.statusEl) return;
            this.statusEl.setText(`${fa ? "دریافت مدل" : "Downloading"} ${p.percent}%`);
          },
          onStateChange: (listening) => {
            this.isListening = listening;
            if (this.toggleBtn) {
              this.toggleBtn.setText(listening ? (fa ? "توقف" : "Stop") : (fa ? "ادامه ضبط" : "Resume"));
              this.toggleBtn.classList.toggle("mod-warning", listening);
            }
          },
          onVolume: () => {},
          onDurationTick: (sec) => {
            if (!this.timerEl) return;
            const m = String(Math.floor(sec / 60)).padStart(2, "0");
            const s = String(sec % 60).padStart(2, "0");
            this.timerEl.setText(`${m}:${s}`);
          },
          onTranscriptUpdate: (committed, partial) => {
            const spoken = stripFeedTrailingPeriods([committed, partial].filter(Boolean).join(" ").trim());
            if (!this.textarea) return;
            this.textarea.value = [this.baseText, spoken].filter(Boolean).join(" ").trim();
            this.textarea.scrollTop = this.textarea.scrollHeight;
            this.options.onTranscript?.(this.textarea.value);
          },
          onError: (msg) => avakNotice(msg),
        },
        { recordAudio: false }
      );
    } catch (err) {
      avakNotice(err instanceof Error ? err.message : String(err));
      if (this.statusEl) this.statusEl.setText(fa ? "خطا" : "Error");
    } finally {
      this.isBusy = false;
      if (this.toggleBtn) this.toggleBtn.disabled = false;
    }
  }

  /** @param {boolean} [cancel] */
  async stopIfNeeded(cancel = false) {
    if (!this.isListening && !this.plugin.recognition.isRecording) return;
    try {
      if (cancel) {
        await this.plugin.recognition.cancel();
      } else {
        const skipApiSave = this.options.saveToVault !== undefined
          ? !this.options.saveToVault
          : !this.plugin.settings.autoSaveApiTranscripts;
        const res = await this.plugin.recognition.stop({
          audioFolder: this.plugin.settings.audioSaveFolder,
          skipAutoSave: skipApiSave,
        });
        if (res?.text && this.textarea) {
          this.textarea.value = [this.baseText, res.text].filter(Boolean).join(" ").trim();
        }
      }
    } catch { /* ignored */ }
    this.isListening = false;
  }

  async onClose() {
    if (this.mobileKbWatcher) {
      this.mobileKbWatcher.dispose();
      this.mobileKbWatcher = null;
    }
    const container = /** @type {HTMLElement | null} */ (this.modalEl?.closest?.(".modal-container") || null);
    if (container) {
      container.setCssStyles({ alignItems: "" });
      container.setCssStyles({ paddingTop: "" });
    }
    await this.stopIfNeeded(true);
    this.finish(null);
    this.contentEl.empty();
  }
}
