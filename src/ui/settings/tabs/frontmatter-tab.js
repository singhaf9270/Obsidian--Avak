import { Setting } from "obsidian";
import { DEFAULT_FRONTMATTER_TEMPLATE, FRONTMATTER_PRESETS, FRONTMATTER_VARIABLE_GROUPS } from "../../../constants/defaults.js";
import { buildFrontmatterBlock, getPersianCalendarApi } from "../../../core/calendar-frontmatter.js";
import { safeNormalizePath } from "../../../utils/folder-filter.js";

/** @this {AvakSettingTabLike}
 * @param {HTMLElement} panel
 * @param {AvakUiText} t
 * @param {boolean} fa */
export function renderFrontmatterTab(panel, t, fa) {
  const pcApi = getPersianCalendarApi(this.app);
  const statusRow = panel.createDiv({ cls: "vt-cal-pill-row" });
  const statusPill = statusRow.createDiv({
    cls: "vt-cal-pill " + (pcApi ? "is-connected" : "is-fallback"),
  });
  statusPill.createSpan({ cls: "vt-cal-pill-dot" });
  statusPill.createSpan({
    text: pcApi
      ? (fa ? "متصل به API تقویم فارسی (Persian Calendar)" : "Connected to Persian Calendar API")
      : (fa ? "استفاده از تقویم شمسی داخلی مرورگر" : "Using built-in Jalali calendar"),
  });

  /** @type {HTMLPreElement | null} */
  let fmPreviewEl = null;
  const refreshFrontmatterPreview = () => {
    if (!fmPreviewEl) return;
    const sampleFolder = safeNormalizePath(this.plugin.settings.audioSaveFolder || "Avak/Audio") || "Avak/Audio";
    const preview = buildFrontmatterBlock(this.app, this.plugin.settings, {
      source: "meeting-01",
      language: this.plugin.settings.language,
      audio: `[[${sampleFolder}/meeting-01.mp3]]`,
      audio_name: "meeting-01.mp3",
    });
    // Strip outer --- fences since the preview frame renders subtle YAML delimiters visually
    const stripped = preview
      ? preview.trim().replace(/^---\r?\n/, "").replace(/\r?\n---$/, "")
      : (fa ? "(فرانت‌متر غیرفعال است)" : "(Frontmatter disabled)");
    fmPreviewEl.setText(stripped);
  };

  new Setting(panel)
    .setName(fa ? "افزودن فرانت‌متر به یادداشت‌های ذخیره‌شده" : "Add frontmatter to saved transcripts")
    .setDesc(fa
      ? "درج خودکار پراپرتی‌های YAML (شامل تاریخ و لینک فایل صوتی) در ابتدای یادداشت‌های ذخیره‌شده."
      : "Automatically prepend YAML properties (including date and audio link) to saved transcripts.")
    .addToggle((toggle) =>
      toggle.setValue(this.plugin.settings.enableFrontmatter !== false).onChange(async (value) => {
        this.plugin.settings.enableFrontmatter = value;
        await this.plugin.saveSettings();
        this.renderActiveTabPanel();
      })
    );

  if (this.plugin.settings.enableFrontmatter !== false) {
    const studio = panel.createDiv({ cls: "vt-fm-studio" });

    // Studio Top Bar: Title + Segmented Presets
    const topBar = studio.createDiv({ cls: "vt-fm-studio-top" });
    const titleBox = topBar.createDiv({ cls: "vt-fm-studio-title-box" });
    titleBox.createSpan({
      text: fa ? "قالب فرانت‌متر" : "Frontmatter template",
      cls: "vt-fm-studio-title",
    });
    titleBox.createSpan({
      text: "YAML",
      cls: "vt-fm-yaml-tag",
      attr: { dir: "ltr" },
    });

    const presetSeg = topBar.createDiv({ cls: "vt-fm-seg" });
    /** @type {Array<{ preset: { id: string; template: string }; btn: HTMLButtonElement }>} */
    const presetBtns = [];
    /** @type {HTMLTextAreaElement | null} */
  let fmTextarea = null;

    const syncActivePreset = () => {
      const curVal = String(this.plugin.settings.frontmatterTemplate ?? DEFAULT_FRONTMATTER_TEMPLATE).trim();
      for (const { preset, btn } of presetBtns) {
        btn.classList.toggle("is-active", curVal === preset.template.trim());
      }
    };

    for (const preset of FRONTMATTER_PRESETS) {
      const pBtn = presetSeg.createEl("button", {
        type: "button",
        text: fa ? preset.labelFa : preset.labelEn,
        cls: "vt-fm-seg-btn",
      });
      pBtn.addEventListener("click", async () => {
        this.plugin.settings.frontmatterTemplate = preset.template;
        if (fmTextarea) fmTextarea.value = preset.template;
        await this.plugin.saveSettings();
        syncActivePreset();
        refreshFrontmatterPreview();
      });
      presetBtns.push({ preset, btn: pBtn });
    }

    // Responsive 2-column Editor + Live Preview Grid (stacks cleanly on mobile)
    const splitGrid = studio.createDiv({ cls: "vt-fm-split" });

    // Pane 1: YAML Editor
    const editorPane = splitGrid.createDiv({ cls: "vt-fm-pane vt-fm-pane-editor" });
    const editorHead = editorPane.createDiv({ cls: "vt-fm-pane-head" });
    editorHead.createSpan({ text: fa ? "ویرایشگر قالب" : "Template", cls: "vt-fm-pane-label" });
    editorHead.createSpan({ text: "---", cls: "vt-fm-fence", attr: { dir: "ltr" } });

    fmTextarea = editorPane.createEl("textarea", {
      cls: "vt-fm-code-input",
      attr: { dir: "ltr", rows: "8", spellcheck: "false" },
    });
    fmTextarea.value = this.plugin.settings.frontmatterTemplate ?? DEFAULT_FRONTMATTER_TEMPLATE;
    fmTextarea.addEventListener("input", async () => {
      this.plugin.settings.frontmatterTemplate = fmTextarea.value;
      await this.plugin.saveSettings();
      syncActivePreset();
      refreshFrontmatterPreview();
    });

    editorPane.createDiv({ cls: "vt-fm-pane-foot", text: "---", attr: { dir: "ltr" } });

    // Pane 2: Live Preview
    const previewPane = splitGrid.createDiv({ cls: "vt-fm-pane vt-fm-pane-preview" });
    const previewHead = previewPane.createDiv({ cls: "vt-fm-pane-head" });
    previewHead.createSpan({ text: fa ? "پیش‌نمایش زنده" : "Live preview", cls: "vt-fm-pane-label" });
    previewHead.createSpan({ text: "---", cls: "vt-fm-fence", attr: { dir: "ltr" } });

    fmPreviewEl = previewPane.createEl("pre", {
      cls: "vt-fm-code-preview",
      attr: { dir: "ltr" },
    });

    previewPane.createDiv({ cls: "vt-fm-pane-foot", text: "---", attr: { dir: "ltr" } });

    // Clean Flat Variable Strip (Quick Essential Tokens + Expandable More Drawer)
    const varsBar = studio.createDiv({ cls: "vt-fm-vars-bar" });
    /** @param {string} token */
    const insertToken = async (token) => {
      if (!fmTextarea) return;
      const start = fmTextarea.selectionStart ?? fmTextarea.value.length;
      const end = fmTextarea.selectionEnd ?? start;
      const val = fmTextarea.value;
      fmTextarea.value = val.slice(0, start) + token + val.slice(end);
      const pos = start + token.length;
      fmTextarea.setSelectionRange(pos, pos);
      fmTextarea.focus();
      this.plugin.settings.frontmatterTemplate = fmTextarea.value;
      await this.plugin.saveSettings();
      syncActivePreset();
      refreshFrontmatterPreview();
    };

    const quickTokens = [
      { token: "{{audio}}", descFa: "لینک فایل صوتی (در نبود صدا خودکار حذف می‌شود)", descEn: "Audio link (auto-omitted if none)", accent: true },
      { token: "{{date}}", descFa: "تاریخ فعال (شمسی یا میلادی)", descEn: "Active date" },
      { token: "{{datetime}}", descFa: "تاریخ و ساعت", descEn: "Date & time" },
      { token: "{{source}}", descFa: "منبع (نام فایل یا live)", descEn: "Source name" },
      { token: "{{language}}", descFa: "زبان تشخیص", descEn: "Language" },
      { token: "{{jalali_month_name}}", descFa: "نام ماه شمسی", descEn: "Persian month name" },
    ];
    const quickSet = new Set(quickTokens.map((q) => q.token));

    const quickRow = varsBar.createDiv({ cls: "vt-fm-quick-row" });
    quickRow.createSpan({
      text: fa ? "درج متغیر:" : "Insert:",
      cls: "vt-fm-vars-caption",
    });

    const quickList = quickRow.createDiv({ cls: "vt-fm-token-list", attr: { dir: "ltr" } });
    for (const item of quickTokens) {
      const tokBtn = quickList.createEl("button", {
        type: "button",
        text: item.token,
        cls: "vt-fm-token" + (item.accent ? " is-accent" : ""),
        attr: { title: fa ? item.descFa : item.descEn },
      });
      tokBtn.addEventListener("click", () => insertToken(item.token));
    }

    const moreToggle = quickRow.createEl("button", {
      type: "button",
      cls: "vt-fm-more-btn" + (this.fmMoreVarsOpen ? " is-open" : ""),
    });
    const syncMoreBtn = () => {
      moreToggle.setText(
        this.fmMoreVarsOpen
          ? (fa ? "بستن متغیرها" : "Hide")
          : (fa ? "سایر متغیرها ▾" : "More ▾")
      );
      moreToggle.classList.toggle("is-open", this.fmMoreVarsOpen);
    };
    syncMoreBtn();

    const moreDrawer = varsBar.createDiv({ cls: "vt-fm-more-drawer" });
    moreDrawer.style.display = this.fmMoreVarsOpen ? "flex" : "none";

    for (const grp of FRONTMATTER_VARIABLE_GROUPS) {
      const extraItems = grp.items.filter((it) => !quickSet.has(it.token));
      if (!extraItems.length) continue;
      const grpRow = moreDrawer.createDiv({ cls: "vt-fm-more-group" });
      grpRow.createSpan({ text: fa ? grp.titleFa : grp.titleEn, cls: "vt-fm-more-label" });
      const tokWrap = grpRow.createDiv({ cls: "vt-fm-token-list", attr: { dir: "ltr" } });
      for (const item of extraItems) {
        const tokBtn = tokWrap.createEl("button", {
          type: "button",
          text: item.token,
          cls: "vt-fm-token",
          attr: { title: fa ? item.descFa : item.descEn },
        });
        tokBtn.addEventListener("click", () => insertToken(item.token));
      }
    }

    moreToggle.addEventListener("click", () => {
      this.fmMoreVarsOpen = !this.fmMoreVarsOpen;
      moreDrawer.style.display = this.fmMoreVarsOpen ? "flex" : "none";
      syncMoreBtn();
    });

    const hintNote = studio.createDiv({
      cls: "vt-fm-studio-hint",
      text: fa
        ? "نکته: اگر یادداشتی بدون فایل صوتی ذخیره شود، خط {{audio}} به‌صورت خودکار از خروجی حذف می‌گردد."
        : "Note: The {{audio}} line is automatically omitted when saving notes without an attached audio file.",
    });
    void hintNote;

    syncActivePreset();
    refreshFrontmatterPreview();
  }

  panel.createEl("h3", {
    cls: "vt-settings-section-title",
    text: fa ? "تنظیمات تقویم و تاریخ" : "Calendar & Date Settings",
  });

  new Setting(panel)
    .setName(fa ? "نوع تقویم پیش‌فرض" : "Default calendar")
    .setDesc(fa ? "تاریخ استفاده‌شده در نام فایل و متغیر {{date}}." : "Calendar used for file names and the {{date}} variable.")
    .addDropdown((dropdown) =>
      dropdown
        .addOption("jalali", fa ? "شمسی (تقویم فارسی)" : "Jalali (Persian)")
        .addOption("gregorian", fa ? "میلادی" : "Gregorian")
        .setValue(this.plugin.settings.calendarType || "jalali")
        .onChange(async (value) => {
          this.plugin.settings.calendarType = value;
          await this.plugin.saveSettings();
          refreshFrontmatterPreview();
        })
    );

  new Setting(panel)
    .setName(fa ? "استفاده از اعداد فارسی در فرانت‌متر" : "Use Persian digits in frontmatter")
    .setDesc(fa ? "تبدیل اعداد تاریخ و ساعت به ارقام فارسی (۱۲۳) از طریق API تقویم فارسی." : "Convert date/time digits to Persian numerals using the Persian Calendar API.")
    .addToggle((toggle) =>
      toggle.setValue(Boolean(this.plugin.settings.usePersianNumbers)).onChange(async (value) => {
        this.plugin.settings.usePersianNumbers = value;
        await this.plugin.saveSettings();
        refreshFrontmatterPreview();
      })
    );

  new Setting(panel)
    .setName(fa ? "مبنای تقویم هجری قمری و مناسبت‌ها" : "Hijri calendar & events basis")
    .setDesc(fa ? "برای متغیرهای {{hijri_date}} و {{events}}." : "Used for {{hijri_date}} and {{events}}.")
    .addDropdown((dropdown) =>
      dropdown
        .addOption("iran", fa ? "مبنای ایران" : "Iran basis")
        .addOption("umalqura", fa ? "مبنای ام‌القری" : "Umm al-Qura basis")
        .setValue(this.plugin.settings.hijriBasis || "iran")
        .onChange(async (value) => {
          this.plugin.settings.hijriBasis = value;
          await this.plugin.saveSettings();
          refreshFrontmatterPreview();
        })
    );
}
