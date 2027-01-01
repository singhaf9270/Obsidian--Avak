import { Setting, setIcon } from "obsidian";
import { renderCreatorSupport } from "../../components/creator-support.js";
import { getAllVaultFolderPaths, normalizeFolderRule, parseFolderFilterList } from "../../../utils/folder-filter.js";

/** @this {AvakSettingTabLike}
 * @param {HTMLElement} panel
 * @param {AvakUiText} t
 * @param {boolean} fa */
export function renderFoldersAboutTab(panel, t, fa) {
  new Setting(panel)
    .setName(fa ? "فیلتر پوشه‌ها برای پخش صدا و زمان‌بندی" : "Folder filter for audio playback & timestamps")
    .setDesc(fa
      ? "این فیلتر فقط روی پخش صدا، نمایش دکمه‌های زمانی [01:20] و هایلایت پخش اعمال می‌شود و محدودیتی برای ضبط صدا ایجاد نمی‌کند."
      : "Applies only to audio playback, clickable [01:20] timestamps, and playback highlights — voice recording remains active in all folders.")
    .addDropdown((dropdown) =>
      dropdown
        .addOption("all", fa ? "پخش صدا فعال در همه پوشه‌ها (پیش‌فرض)" : "Playback active in all folders (default)")
        .addOption("exclude", fa ? "غیرفعال کردن پخش صدا در پوشه‌های استثناشده (Exclude)" : "Disable playback in excluded folders (Exclude)")
        .addOption("include", fa ? "پخش صدا فقط در پوشه‌های انتخابی (Include)" : "Allow playback only in selected folders (Include)")
        .setValue(this.plugin.settings.folderFilterMode || "all")
        .onChange(async (val) => {
          this.plugin.settings.folderFilterMode = val;
          await this.plugin.saveSettings();
          this.plugin.refreshFolderFilterState(true);
          this.renderActiveTabPanel();
        })
    );

  const ffMode = this.plugin.settings.folderFilterMode || "all";
  if (ffMode !== "all") {
    const vaultFolders = getAllVaultFolderPaths(this.app);
    let selectedToAdd = vaultFolders[0] || "/";

    const addFolderSetting = new Setting(panel)
      .setName(
        ffMode === "exclude"
          ? (fa ? "افزودن پوشه به لیست استثنا" : "Add folder to exclude")
          : (fa ? "افزودن پوشه مجاز" : "Add allowed folder")
      )
      .setDesc(fa
        ? "یک پوشه از والت انتخاب کنید و «+ افزودن» را بزنید (شامل زیرپوشه‌ها هم می‌شود؛ «/» یعنی ریشه والت)."
        : "Pick a folder from your Vault and click '+ Add' (subfolders are included; '/' matches root notes).");

    addFolderSetting.addDropdown((dropdown) => {
      if (!vaultFolders.length) {
        dropdown.addOption("/", fa ? "/ (ریشه والت)" : "/ (Vault root)");
      } else {
        for (const fPath of vaultFolders) {
          const label = fPath === "/" ? (fa ? "/ (ریشه والت)" : "/ (Vault root)") : fPath;
          dropdown.addOption(fPath, label);
        }
      }
      dropdown.setValue(selectedToAdd).onChange((val) => {
        selectedToAdd = val;
      });
    });

    addFolderSetting.addButton((btn) =>
      btn
        .setButtonText(fa ? "+ افزودن" : "+ Add")
        .setCta()
        .onClick(async () => {
          const existing = parseFolderFilterList(this.plugin.settings.folderFilterList || "");
          const norm = normalizeFolderRule(selectedToAdd);
          if (norm && !existing.some((x) => x.toLowerCase() === norm.toLowerCase())) {
            existing.push(norm);
            this.plugin.settings.folderFilterList = existing.join("\n");
            await this.plugin.saveSettings();
            this.plugin.refreshFolderFilterState(true);
            this.renderActiveTabPanel();
          }
        })
    );

    const currentFolders = parseFolderFilterList(this.plugin.settings.folderFilterList || "");
    if (currentFolders.length) {
      const chipsBox = panel.createDiv({ cls: "vt-folder-chips", attr: { dir: "ltr" } });
      for (const folder of currentFolders) {
        const chip = chipsBox.createDiv({ cls: "vt-folder-chip" });
        chip.createSpan({
          text: folder === "/" ? (fa ? "/ (ریشه)" : "/ (root)") : folder,
          cls: "vt-folder-chip-text",
        });
        const rmBtn = chip.createEl("button", {
          type: "button",
          cls: "vt-folder-chip-rm",
          attr: { title: fa ? "حذف" : "Remove", "aria-label": fa ? "حذف" : "Remove" },
        });
        setIcon(rmBtn, "x");
        rmBtn.addEventListener("click", async () => {
          const next = parseFolderFilterList(this.plugin.settings.folderFilterList || "")
            .filter((x) => x.toLowerCase() !== folder.toLowerCase());
          this.plugin.settings.folderFilterList = next.join("\n");
          await this.plugin.saveSettings();
          this.plugin.refreshFolderFilterState(true);
          this.renderActiveTabPanel();
        });
      }
    } else if (ffMode === "include") {
      panel.createDiv({
        cls: "vt-calendar-status is-fallback",
        text: fa
          ? "لیست پوشه‌ها خالی است؛ تا زمانی که حداقل یک پوشه اضافه نکنید، پخش صدا در همه پوشه‌ها فعال می‌ماند."
          : "Folder list is empty; audio playback remains active everywhere until you add at least one folder.",
      });
    }

    const listSetting = new Setting(panel)
      .setName(
        ffMode === "exclude"
          ? (fa ? "لیست پوشه‌های استثناشده (هر خط یک مسیر)" : "Excluded folders (one path per line)")
          : (fa ? "لیست پوشه‌های مجاز (هر خط یک مسیر)" : "Allowed folders (one path per line)")
      )
      .setDesc(fa
        ? "می‌توانید مسیرها را مستقیم اینجا هم ویرایش کنید (مثلاً Templates یا Archive/Old یا / برای فایل‌های ریشه)."
        : "You can also edit paths directly here (e.g., Templates, Archive/Old, or / for root files).");
    listSetting.settingEl.addClass("vt-fm-setting");
    listSetting.addTextArea((ta) => {
      ta.inputEl.addClass("vt-fm-textarea");
      ta.inputEl.setAttribute("dir", "ltr");
      ta.inputEl.rows = 4;
      ta.setPlaceholder("Templates\nArchive/Old")
        .setValue(this.plugin.settings.folderFilterList || "")
        .onChange(async (val) => {
          this.plugin.settings.folderFilterList = val;
          await this.plugin.saveSettings();
          this.plugin.refreshFolderFilterState(true);
        });
    });
  }

  renderCreatorSupport(panel, this.plugin.settings.uiLanguage || "fa");
}
