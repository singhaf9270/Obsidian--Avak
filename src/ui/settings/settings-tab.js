import { PluginSettingTab, Setting, setIcon } from "obsidian";
import { AVAK_GUIDE_URL_EN, AVAK_GUIDE_URL_FA } from "../../constants/app.js";
import { getUiText } from "../../constants/i18n.js";
import { renderAudioReviewTab } from "./tabs/audio-review-tab.js";
import { renderEngineTab } from "./tabs/engine-tab.js";
import { renderFoldersAboutTab } from "./tabs/folders-about-tab.js";
import { renderFrontmatterTab } from "./tabs/frontmatter-tab.js";
import { renderGeneralTab } from "./tabs/general-tab.js";

/**
 * Base tab that keeps Avak's custom tabbed settings UI rendering on Obsidian 1.13+:
 * an empty definition list tells Obsidian to fall back to the custom display() UI.
 */
class AvakCustomSettingsTab extends PluginSettingTab {
  /** @returns {import("obsidian").SettingDefinitionItem[]} */
  getSettingDefinitions() {
    return [];
  }
}

export class AvakSettingTab extends AvakCustomSettingsTab {
  /** @param {ObsidianApp} app
   * @param {AvakPluginLike} plugin */
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
    this.activeTab = "general";
    this.fmMoreVarsOpen = false;
    this._panelRenderSeq = 0;
  }

  async display() {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.addClass("vt-settings-root");

    const t = getUiText(this.plugin.settings.uiLanguage);
    const fa = this.plugin.settings.uiLanguage === "fa";
    containerEl.setAttribute("dir", fa ? "rtl" : "ltr");

    // --- Header ---
    const settingsHeader = containerEl.createDiv({ cls: "vt-settings-header" });
    const titleGroup = settingsHeader.createDiv({ cls: "vt-settings-title-group" });
    new Setting(titleGroup).setName(t.settings).setHeading().settingEl.addClass("vt-settings-title-setting");
    if (this.plugin.manifest?.version) {
      titleGroup.createSpan({
        text: `v${this.plugin.manifest.version}`,
        cls: "vt-settings-version",
        attr: { dir: "ltr" },
      });
    }

    const headerActions = settingsHeader.createDiv({ cls: "vt-settings-header-actions" });

    const updatesBtn = headerActions.createEl("button", {
      type: "button",
      cls: "vt-header-pill-btn",
      attr: {
        title: fa ? "مشاهده تغییرات و آپدیت‌های جدید" : "View What's New & Releases",
        "aria-label": fa ? "آپدیت‌ها" : "Updates",
      },
    });
    const updatesIcon = updatesBtn.createSpan({ cls: "vt-header-pill-icon" });
    setIcon(updatesIcon, "sparkles");
    updatesBtn.createSpan({ text: fa ? "آپدیت‌ها" : "Updates" });
    updatesBtn.addEventListener("click", () => {
      this.plugin.openWhatsNewModal({ isAutoPopup: false });
    });

    const guideUrl = fa ? AVAK_GUIDE_URL_FA : AVAK_GUIDE_URL_EN;
    const guideBtn = headerActions.createEl("a", {
      cls: "vt-header-pill-btn",
      attr: {
        href: guideUrl,
        target: "_blank",
        rel: "noopener noreferrer",
        title: fa ? "آموزش کامل استفاده از Avak" : "Full Avak User Guide",
        "aria-label": fa ? "آموزش" : "Guide",
      },
    });
    const guideIcon = guideBtn.createSpan({ cls: "vt-header-pill-icon" });
    setIcon(guideIcon, "book-open");
    guideBtn.createSpan({ text: fa ? "آموزش" : "Guide" });

    // --- Responsive Tab Bar (Desktop segmented / Mobile scrollable) ---
    const tabsMeta = [
      { id: "general", icon: "mic", labelFa: "عمومی", labelEn: "General" },
      { id: "audio", icon: "headphones", labelFa: "صوت و مرور", labelEn: "Audio & Review" },
      { id: "frontmatter", icon: "file-code-2", labelFa: "فرانت‌متر", labelEn: "Frontmatter" },
      { id: "engine", icon: "cpu", labelFa: "موتور و مدل‌ها", labelEn: "Engine & Models" },
      { id: "folders", icon: "folder-cog", labelFa: "پوشه‌ها و درباره", labelEn: "Folders & About" },
    ];
    if (!tabsMeta.some((item) => item.id === this.activeTab)) {
      this.activeTab = "general";
    }

    const tabsNav = containerEl.createDiv({ cls: "vt-settings-tabs", attr: { role: "tablist" } });
    /** @type {Map<string, HTMLButtonElement>} */
    this.tabButtons = new Map();

    for (const tab of tabsMeta) {
      const btn = tabsNav.createEl("button", {
        type: "button",
        cls: "vt-settings-tab" + (this.activeTab === tab.id ? " is-active" : ""),
        attr: {
          role: "tab",
          "aria-selected": this.activeTab === tab.id ? "true" : "false",
          "data-tab": tab.id,
        },
      });
      const iconEl = btn.createSpan({ cls: "vt-settings-tab-icon" });
      setIcon(iconEl, tab.icon);
      btn.createSpan({ text: fa ? tab.labelFa : tab.labelEn, cls: "vt-settings-tab-label" });

      btn.addEventListener("click", () => {
        if (this.activeTab === tab.id) return;
        this.activeTab = tab.id;
        this.syncTabButtonsVisual();
        try {
          btn.scrollIntoView({ behavior: "smooth", inline: "center", block: "nearest" });
        } catch { /* ignored */ }
        this.renderActiveTabPanel();
      });
      this.tabButtons.set(tab.id, btn);
    }

    this.panelEl = containerEl.createDiv({ cls: "vt-settings-panel" });
    await this.renderActiveTabPanel();
  }

  syncTabButtonsVisual() {
    if (!this.tabButtons) return;
    for (const [id, btn] of this.tabButtons.entries()) {
      const active = id === this.activeTab;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
    }
  }

  /** @param {boolean} [preserveScroll] */
  async renderActiveTabPanel(preserveScroll = true) {
    if (!this.panelEl) return;
    const renderSeq = ++this._panelRenderSeq;
    const panel = this.panelEl;

    // پیدا کردن کانتینر اسکرول‌دار واقعی (در دسکتاپ معمولاً containerEl و در موبایل والد آن)
    /** @type {Array<{ el: HTMLElement; top: number }>} */
    const scrollTargets = [];
    if (preserveScroll) {
      let cur = this.containerEl;
      while (cur && cur !== document.body) {
        if (cur.scrollTop > 0) {
          scrollTargets.push({ el: cur, top: cur.scrollTop });
        }
        cur = cur.parentElement;
      }
      // قفل موقت ارتفاع برای جلوگیری از پرش صفحه هنگام خالی شدن پنل
      if (panel.offsetHeight > 0) {
        panel.setCssStyles({ minHeight: `${panel.offsetHeight}px` });
      }
    }

    panel.empty();

    const t = getUiText(this.plugin.settings.uiLanguage);
    const fa = this.plugin.settings.uiLanguage === "fa";

    if (this.activeTab === "general") {
      renderGeneralTab.call(this, panel, t, fa);
    } else if (this.activeTab === "audio") {
      renderAudioReviewTab.call(this, panel, t, fa);
    } else if (this.activeTab === "frontmatter") {
      renderFrontmatterTab.call(this, panel, t, fa);
    } else if (this.activeTab === "engine") {
      await renderEngineTab.call(this, panel, t, fa, renderSeq);
    } else if (this.activeTab === "folders") {
      renderFoldersAboutTab.call(this, panel, t, fa);
    }

    if (renderSeq !== this._panelRenderSeq) return;

    panel.setCssStyles({ minHeight: "" });
    if (preserveScroll && scrollTargets.length) {
      const restore = () => {
        for (const s of scrollTargets) {
          if (s.el && s.el.isConnected) s.el.scrollTop = s.top;
        }
      };
      restore();
      window.requestAnimationFrame(restore);
    }
  }
// --------------------------------------------------------------------------
  // Tab 2: Audio Sync, Review Player & Saving Paths
  // --------------------------------------------------------------------------
// --------------------------------------------------------------------------
  // Tab 4: Speech Engine, API Profiles, Performance & Offline Storage
  // --------------------------------------------------------------------------
}
