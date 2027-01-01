import { Setting } from "obsidian";
import { DEFAULT_VOICE_COMMANDS_TEXT } from "../../../constants/defaults.js";
import { LANGUAGE_LABELS, LANGUAGE_OPTIONS } from "../../../constants/languages.js";
import { avakNotice } from "../../../utils/notice.js";

export function renderGeneralTab(panel, t, fa) {
  const updateSetting = new Setting(panel)
    .setName(fa ? "به‌روزرسانی آواک" : "Avak updates")
    .setDesc(fa
      ? "در صورت انتشار نسخه جدید، اعلان دریافت می‌کنید. بررسی دستی و دسترسی به صفحه نصب نسخه جدید نیز از همین‌جا انجام می‌شود."
      : "Get notified when a new version is released. Check manually and open the release installer from here.");
  updateSetting.addToggle((toggle) =>
    toggle.setValue(this.plugin.settings.enablePluginUpdateNotifications !== false).onChange(async (value) => {
      this.plugin.settings.enablePluginUpdateNotifications = value;
      await this.plugin.saveSettings();
    })
  );
  let installUpdateButton = null;
  updateSetting.addButton((button) => button
    .setButtonText(fa ? "بررسی آپدیت" : "Check updates")
    .setTooltip(fa ? "بررسی آخرین نسخه منتشرشده" : "Check the latest release")
    .onClick(async () => {
      button.setDisabled(true);
      button.setButtonText(fa ? "در حال بررسی..." : "Checking...");
      const result = await this.plugin.checkAvakPluginUpdates(false);
      button.setDisabled(false);
      button.setButtonText(fa ? "بررسی آپدیت" : "Check updates");
      if (installUpdateButton) installUpdateButton.setDisabled(!result?.available);
      if (result?.available) {
        avakNotice(fa
          ? `نسخه ${result.latestVersion} آماده است. برای نصب، دکمه «نصب آپدیت» را بزنید.`
          : `Version ${result.latestVersion} is available. Select Install update to continue.`,
          { type: "success", duration: 6500 });
      } else if (result && !result.error) {
        avakNotice(fa ? "آواک به‌روز است؛ نسخه جدیدی پیدا نشد." : "Avak is up to date.", { type: "success" });
      }
    })
  );
  updateSetting.addButton((button) => {
    installUpdateButton = button;
    return button
      .setButtonText(fa ? "نصب آپدیت" : "Install update")
      .setTooltip(fa ? "باز کردن صفحه نصب نسخه جدید در گیت‌هاب" : "Open the latest release page")
      .setDisabled(!this.plugin._avakLatestRelease?.available)
      .onClick(() => {
        const release = this.plugin._avakLatestRelease;
        if (release?.available) {
          this.plugin.app.openExternal(release.html_url || "https://github.com/singhaf9270/Obsidian--Avak/releases/latest");
        }
      });
  });

  new Setting(panel).setName(t.uiLanguage).addDropdown((dropdown) =>
    dropdown.addOption("fa", "فارسی").addOption("en", "English")
      .setValue(this.plugin.settings.uiLanguage)
      .onChange(async (value) => {
        this.plugin.settings.uiLanguage = value;
        this.plugin.recognition.uiLanguage = value;
        await this.plugin.saveSettings();
        this.display();
      })
  );

  new Setting(panel).setName(t.recognitionLanguage).setDesc(t.recognitionDesc).addDropdown((dropdown) => {
    LANGUAGE_OPTIONS.forEach((code) => {
      const labels = LANGUAGE_LABELS[code] || [code, code];
      dropdown.addOption(code, labels[fa ? 0 : 1]);
    });
    dropdown.setValue(this.plugin.settings.language).onChange(async (value) => {
      this.plugin.settings.language = value;
      await this.plugin.saveSettings();
    });
  });

  new Setting(panel).setName(t.directInsert).setDesc(t.directInsertDesc).addToggle((toggle) =>
    toggle.setValue(this.plugin.settings.directInsertMode !== false).onChange(async (value) => {
      this.plugin.settings.directInsertMode = value;
      if (this.plugin.inlineRecorder) {
        this.plugin.inlineRecorder.directMode = value;
      }
      await this.plugin.saveSettings();
    })
  );

  new Setting(panel).setName(t.fileDirectInsert).setDesc(t.fileDirectInsertDesc).addToggle((toggle) =>
    toggle.setValue(this.plugin.settings.fileDirectInsertMode !== false).onChange(async (value) => {
      this.plugin.settings.fileDirectInsertMode = value;
      await this.plugin.saveSettings();
    })
  );

  new Setting(panel)
    .setName(t.showTranscribeInContextMenu)
    .setDesc(t.showTranscribeInContextMenuDesc)
    .addToggle((toggle) =>
      toggle.setValue(this.plugin.settings.showTranscribeInContextMenu !== false).onChange(async (value) => {
        this.plugin.settings.showTranscribeInContextMenu = value;
        await this.plugin.saveSettings();
      })
    );

  new Setting(panel)
    .setName(fa ? "نمایش آیکون آواک در نوار ابزار بالای کیبورد موبایل (Mobile Toolbar)" : "Show Avak icon in Mobile Toolbar")
    .setDesc(fa
      ? "آیکون میکروفن آواک را به‌صورت بومی به نوار ابزار بالای کیبورد موبایل اضافه می‌کند (از بخش Mobile ← Manage toolbar options ابسیدین نیز قابل جابه‌جایی است)."
      : "Natively adds Avak's mic icon to Obsidian's Mobile Toolbar above the keyboard (can also be reordered in Settings → Mobile → Manage toolbar options).")
    .addToggle((toggle) =>
      toggle.setValue(this.plugin.settings.showInMobileToolbar !== false).onChange(async (value) => {
        this.plugin.settings.showInMobileToolbar = value;
        await this.plugin.saveSettings();
        this.plugin.syncMobileToolbarButton(true);
      })
    );

  new Setting(panel).setName(t.micPosition).setDesc(t.micPositionDesc).addDropdown((dropdown) =>
    dropdown
      .addOption("cursor", t.micPosCursor)
      .addOption("bottom-right", t.micPosBottomRight)
      .addOption("bottom-left", t.micPosBottomLeft)
      .setValue(this.plugin.settings.micButtonPosition || "cursor")
      .onChange(async (value) => {
        this.plugin.settings.micButtonPosition = value;
        if (this.plugin.inlineRecorder) {
          this.plugin.inlineRecorder.micPosition = value;
          this.plugin.inlineRecorder.positionMicButton();
        }
        await this.plugin.saveSettings();
      })
  );

  new Setting(panel)
    .setName(fa ? "فعال بودن در همه بخش‌های ابسیدین (فرانت‌متر، عنوان، جستجو و...)" : "Work everywhere in Obsidian (Properties, Title, Search, etc.)")
    .setDesc(fa
      ? "امکان تایپ صوتی در فیلدهای فرانت‌متر (Properties)، عنوان یادداشت، کادر جستجو، مودال‌ها و سایر ورودی‌های متنی ابسیدین."
      : "Allow voice dictation inside Frontmatter Properties, note title, search bars, modals, and other text inputs across Obsidian.")
    .addToggle((toggle) =>
      toggle.setValue(this.plugin.settings.workEverywhere !== false).onChange(async (value) => {
        this.plugin.settings.workEverywhere = value;
        await this.plugin.saveSettings();
      })
    );

  new Setting(panel)
    .setName(fa ? "نمایش خودکار دکمه میکروفون روی فیلدهای اصلی ابسیدین" : "Auto-show mic button on core Obsidian fields")
    .setDesc(fa
      ? "فقط روی عنوان یادداشت، فرانت‌متر و جستجوی ابسیدین ظاهر می‌شود و در سایر پلاگین‌های متصل به API آواک مزاحمت ایجاد نمی‌کند."
      : "Only appears on Obsidian's title, Properties, and search inputs — stays hidden in other plugins using Avak API.")
    .addToggle((toggle) =>
      toggle.setValue(this.plugin.settings.autoShowMicOnFocus !== false).onChange(async (value) => {
        this.plugin.settings.autoShowMicOnFocus = value;
        await this.plugin.saveSettings();
      })
    );

  panel.createEl("h3", {
    cls: "vt-settings-section-title",
    text: fa ? "دستورات صوتی و کنترل ویرایش زنده" : "Voice Commands & Live Revision Control",
  });

  new Setting(panel)
    .setName(fa ? "محدودیت برگشت و اصلاح کلمات قبلی" : "Retroactive word-revision limit")
    .setDesc(fa
      ? "تعیین کنید موتور تشخیص حین تایپ زنده تا چند کلمه قبل اجازه تغییر و اصلاح داشته باشد. در حالت «فقط متن قطعی»، کلمات نوشته‌شده هرگز تغییر نمی‌کنند."
      : "Control how many previous words the engine may revise during live dictation. 'Commit-only' prevents any retroactive edits.")
    .addDropdown((dropdown) =>
      dropdown
        .addOption("0", fa ? "نامحدود (رفتار پیش‌فرض مدل — بیشترین دقت)" : "Unlimited (default model behavior)")
        .addOption("2", fa ? "حداکثر ۲ کلمه قبل" : "At most 2 previous words")
        .addOption("4", fa ? "حداکثر ۴ کلمه قبل" : "At most 4 previous words")
        .addOption("6", fa ? "حداکثر ۶ کلمه قبل" : "At most 6 previous words")
        .addOption("10", fa ? "حداکثر ۱۰ کلمه قبل" : "At most 10 previous words")
        .addOption("-1", fa ? "فقط متن قطعی (بدون تغییر کلمات قبلی)" : "Commit-only (never rewrite earlier words)")
        .setValue(String(this.plugin.settings.maxRevisionWords ?? 0))
        .onChange(async (val) => {
          this.plugin.settings.maxRevisionWords = parseInt(val || "0", 10) || 0;
          await this.plugin.saveSettings();
        })
    );

  new Setting(panel)
    .setName(fa ? "فعال‌سازی دستورات صوتی (نگارش و ویرایش)" : "Enable voice commands (punctuation & editing)")
    .setDesc(fa
      ? "تبدیل دستورات گفتاری مثل «نقطه»، «ویرگول»، «علامت سوال»، «خط جدید»، «پاراگراف جدید»، «تورفتگی» و «حذف کلمه قبلی» حین تایپ زنده."
      : "Convert spoken commands like period, comma, question mark, new line, new paragraph, indent, and delete last word during live dictation.")
    .addToggle((toggle) =>
      toggle.setValue(this.plugin.settings.enableVoiceCommands !== false).onChange(async (val) => {
        this.plugin.settings.enableVoiceCommands = val;
        await this.plugin.saveSettings();
       this.renderActiveTabPanel(false);
      })
    );

  if (this.plugin.settings.enableVoiceCommands !== false) {
    new Setting(panel)
      .setName(fa ? "حالت تشخیص دستورات صوتی" : "Voice command matching mode")
      .setDesc(fa
        ? "هوشمند: دستورات تک‌کلمه‌ای (مثل «نقطه») فقط در انتهای عبارت یا به‌صورت مستقل اعمال می‌شوند تا وسط جمله عادی خراب نشود."
        : "Smart: single-word commands (like 'period') only trigger standalone or at the end of a phrase to avoid false matches.")
      .addDropdown((dropdown) =>
        dropdown
          .addOption("smart", fa ? "هوشمند (پیشنهادی)" : "Smart (recommended)")
          .addOption("always", fa ? "همیشه (در هر جای جمله)" : "Always (anywhere in phrase)")
          .setValue(this.plugin.settings.voiceCommandMode || "smart")
          .onChange(async (val) => {
            this.plugin.settings.voiceCommandMode = val;
            await this.plugin.saveSettings();
          })
      );

    const vcSetting = new Setting(panel)
      .setName(fa ? "لیست دستورات صوتی (قابل ویرایش)" : "Voice commands list (customizable)")
      .setDesc(fa
        ? "هر خط به شکل «عبارت گفتاری => خروجی». مقادیر ویژه: {{NEWLINE}}، {{PARAGRAPH}}، {{TAB}}، {{DELETE_WORD}}."
        : "One rule per line: phrase => output. Special tokens: {{NEWLINE}}, {{PARAGRAPH}}, {{TAB}}, {{DELETE_WORD}}.");
    vcSetting.settingEl.addClass("vt-fm-setting");

    let vcTextarea = null;
    vcSetting.addTextArea((ta) => {
      vcTextarea = ta.inputEl;
      ta.inputEl.addClass("vt-fm-textarea");
      ta.inputEl.rows = 7;
      ta.setValue(this.plugin.settings.voiceCommandsCustom ?? DEFAULT_VOICE_COMMANDS_TEXT).onChange(async (val) => {
        this.plugin.settings.voiceCommandsCustom = val;
        await this.plugin.saveSettings();
      });
    });

    const vcActions = panel.createDiv({ cls: "vt-vc-actions" });
    const resetVcBtn = vcActions.createEl("button", {
      type: "button",
      text: fa ? "بازنشانی دستورات پیش‌فرض" : "Reset default commands",
      cls: "vt-flat-btn",
    });
    resetVcBtn.addEventListener("click", async () => {
      this.plugin.settings.voiceCommandsCustom = DEFAULT_VOICE_COMMANDS_TEXT;
      if (vcTextarea) vcTextarea.value = DEFAULT_VOICE_COMMANDS_TEXT;
      await this.plugin.saveSettings();
      avakNotice(fa ? "دستورات صوتی به حالت پیش‌فرض برگشت." : "Default voice commands restored.");
    });
  }
}
