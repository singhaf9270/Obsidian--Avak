import {
  Component,
  MarkdownRenderer,
  Modal,
  requestUrl,
  setIcon,
} from "obsidian";
import {
  AVAK_CHANGELOG_RAW_EN,
  AVAK_CHANGELOG_RAW_FA,
  AVAK_GUIDE_URL_EN,
  AVAK_GUIDE_URL_FA,
  AVAK_RELEASES_PAGE_URL,
} from "../../constants/app.js";
import { compareSemver } from "../../utils/time.js";

/** @param {string} rawMd
 * @returns {AvakChangelogEntry[]} */
export function parseChangelogMarkdown(rawMd) {
  const cleaned = String(rawMd || "")
    .replace(/^---[\s\S]*?---\s*/, "")
    .trim();
  if (!cleaned) return [];

  const lines = cleaned.split(/\r?\n/);
  /** @type {AvakChangelogEntry[]} */
  const entries = [];
  let current = null;

  for (const line of lines) {
    // Match headings like: ## [1.0.8] - 1405/09/16  OR  ## v1.0.8 — 2026-12-07  OR  ## 1.0.8
    const h2Match = line.match(/^##\s+\[?v?([0-9]+(?:\.[0-9]+)+)\]?(?:\s*[-—–|·]\s*(.+))?$/i);
    if (h2Match) {
      if (current) {
        current.body = current.lines.join("\n").trim();
        entries.push(current);
      }
      current = {
        version: h2Match[1].trim(),
        date: (h2Match[2] || "").trim(),
        lines: [],
      };
    } else if (current) {
      current.lines.push(line);
    }
  }

  if (current) {
    current.body = current.lines.join("\n").trim();
    entries.push(current);
  }

  if (!entries.length && cleaned) {
    entries.push({ version: "", date: "", body: cleaned });
  }
  return entries;
}

/** @param {string} bodyMd
 * @returns {AvakChangelogSection[] | null} */
export function parseChangelogSections(bodyMd) {
  const lines = String(bodyMd || "").split(/\r?\n/);
  /** @type {AvakChangelogSection[]} */
  const sections = [];
  /** @type {AvakChangelogSection | null} */
  let current = null;
  let hasStructured = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || /^---+$/.test(line)) continue;

    const h3 = line.match(/^###\s+(.+)$/);
    if (h3) {
      hasStructured = true;
      current = { title: h3[1].trim(), items: [] };
      sections.push(current);
      continue;
    }

    const bullet = line.match(/^[-*+]\s+(.+)$/);
    if (bullet) {
      hasStructured = true;
      if (!current) {
        current = { title: "", items: [] };
        sections.push(current);
      }
      const content = bullet[1].trim();
      const boldSplit = content.match(/^\*\*(.+?)\*\*\s*[:：]?\s*(.*)$/);
      if (boldSplit) {
        current.items.push({
          title: boldSplit[1].replace(/[:：]+$/, "").trim(),
          desc: boldSplit[2].trim(),
        });
      } else {
        current.items.push({ title: "", desc: content });
      }
    } else if (current && current.items.length > 0) {
      const last = current.items[current.items.length - 1];
      last.desc = last.desc ? `${last.desc} ${line}` : line;
    }
  }

  return hasStructured && sections.some((s) => s.items.length > 0) ? sections : null;
}

/** @param {string} title
 * @returns {{ type: string; icon: string }} */
export function classifyChangelogSection(title) {
  const t = String(title || "").toLowerCase();
  if (/جدید|امکانات|new|feature|✨/.test(t)) return { type: "feature", icon: "sparkles" };
  if (/سرعت|بهینه|عملکرد|perf|speed|optim|⚡/.test(t)) return { type: "perf", icon: "zap" };
  if (/اصلاح|باگ|رفع|fix|bug|🛠/.test(t)) return { type: "fix", icon: "wrench" };
  return { type: "general", icon: "check-circle" };
}

/** @param {HTMLElement} el
 * @param {string} text */
export function appendFormattedInlineText(el, text) {
  const str = String(text || "");
  const parts = str.split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
  for (const part of parts) {
    if (!part) continue;
    if (part.startsWith("`") && part.endsWith("`") && part.length > 2) {
      el.createEl("code", { text: part.slice(1, -1), cls: "vt-wn-inline-code", attr: { dir: "ltr" } });
    } else if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
      el.createEl("strong", { text: part.slice(2, -2) });
    } else {
      el.appendText(part);
    }
  }
}

/** @param {string} [uiLanguage]
 * @param {boolean} [forceRefresh]
 * @returns {Promise<AvakChangelogEntry[]>} */
export async function fetchAvakChangelog(uiLanguage = "fa", forceRefresh = false) {
  const isFa = uiLanguage === "fa";
  const primaryUrl = isFa ? AVAK_CHANGELOG_RAW_FA : AVAK_CHANGELOG_RAW_EN;
  const fallbackUrl = isFa ? AVAK_CHANGELOG_RAW_EN : AVAK_CHANGELOG_RAW_FA;
  const cacheBust = forceRefresh ? `?t=${Date.now()}` : "";

  /** @param {string} url
   * @returns {Promise<string>} */
  const fetchText = async (url) => {
    const res = await requestUrl({ url: url + cacheBust, method: "GET", throw: false });
    if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status}`);
    return res.text;
  };

  let markdown = "";
  try {
    markdown = await fetchText(primaryUrl);
  } catch {
    markdown = await fetchText(fallbackUrl);
  }
  return parseChangelogMarkdown(markdown);
}

export class AvakWhatsNewModal extends Modal {
  /** @param {ObsidianApp} app
   * @param {AvakPluginLike} plugin
   * @param {AvakWhatsNewOptions} [options] */
  constructor(app, plugin, options = {}) {
    super(app);
    this.plugin = plugin;
    this.options = options;
    this.uiLanguage = plugin.settings?.uiLanguage || "fa";
    this.fa = this.uiLanguage === "fa";
    /** @type {Component | null} */
    this.renderComponent = null;
    /** @type {AvakChangelogEntry[]} */
    this.entries = [];
    this.selectedIndex = 0;
  }

  onOpen() {
    const fa = this.fa;
    const { contentEl, modalEl } = this;

    // تنظیم مستقیم پوسته اصلی مودال ابسیدین برای حذف اسکرول دوتایی و نمایش عریض و حرفه‌ای
    modalEl.addClass("vt-wn-shell");
    modalEl.setAttribute("dir", fa ? "rtl" : "ltr");

    contentEl.empty();
    contentEl.addClass("vt-wn-container");
    contentEl.setAttribute("dir", fa ? "rtl" : "ltr");

    this.renderComponent = new Component();
    this.renderComponent.load();

    const currentVer = this.plugin.manifest?.version || "";
    const isFreshInstall = Boolean(this.options.isFreshInstall);
    const isAutoPopup = Boolean(this.options.isAutoPopup);

    // هدر مدرن و مینیمال
    const header = contentEl.createDiv({ cls: "vt-wn-header" });
    const headerLeft = header.createDiv({ cls: "vt-wn-header-left" });
    const logoBadge = headerLeft.createDiv({ cls: "vt-wn-logo-badge" });
    setIcon(logoBadge, "sparkles");

    const titleWrap = headerLeft.createDiv({ cls: "vt-wn-title-wrap" });
    const heading = isAutoPopup
      ? (isFreshInstall
          ? (fa ? "به افزونه آواک خوش آمدید" : "Welcome to Avak")
          : (fa ? `آواک به نسخه ${currentVer} به‌روزرسانی شد` : `Avak updated to v${currentVer}`))
      : (fa ? "تازه‌ها و تاریخچه تغییرات آواک" : "What's New in Avak");
    titleWrap.createEl("div", { text: heading, cls: "vt-wn-title" });
    titleWrap.createEl("div", {
      text: fa
        ? "تایپ صوتی و تبدیل فایل‌های صوتی به متن ۱۰۰٪ آفلاین"
        : "100% offline live dictation & audio transcription",
      cls: "vt-wn-subtitle",
    });

    const headerRight = header.createDiv({ cls: "vt-wn-header-right" });
    const refreshBtn = headerRight.createEl("button", {
      type: "button",
      cls: "vt-wn-icon-btn",
      attr: { title: fa ? "بروزرسانی از گیت‌هاب" : "Refresh from GitHub", "aria-label": fa ? "بروزرسانی" : "Refresh" },
    });
    setIcon(refreshBtn, "refresh-cw");
    refreshBtn.addEventListener("click", () => this.loadChangelog(true));

    // بنر اطلاع‌رسانی در صورت وجود نسخه جدیدتر
    this.updateNoticeEl = contentEl.createDiv({ cls: "vt-wn-update-banner" });
    this.updateNoticeEl.hide();

    // نوار انتخاب نسخه (تب‌های مینیمال)
    this.tabsEl = contentEl.createDiv({ cls: "vt-wn-tabs" });
    this.tabsEl.hide();

    // بدنه اصلی محتوا (تنها ناحیه اسکرول‌پذیر در صورت طولانی بودن متن)
    this.bodyEl = contentEl.createDiv({ cls: "vt-wn-body" });

    // فوتر تمیز
    const footer = contentEl.createDiv({ cls: "vt-wn-footer" });
    const linksGroup = footer.createDiv({ cls: "vt-wn-links" });

    const guideLink = linksGroup.createEl("a", {
      cls: "vt-wn-footer-link",
      attr: {
        href: fa ? AVAK_GUIDE_URL_FA : AVAK_GUIDE_URL_EN,
        target: "_blank",
        rel: "noopener noreferrer",
      },
    });
    const guideIcon = guideLink.createSpan({ cls: "vt-wn-link-icon" });
    setIcon(guideIcon, "book-open");
    guideLink.createSpan({ text: fa ? "آموزش کامل" : "User Guide" });

    const relLink = linksGroup.createEl("a", {
      cls: "vt-wn-footer-link",
      attr: {
        href: AVAK_RELEASES_PAGE_URL,
        target: "_blank",
        rel: "noopener noreferrer",
      },
    });
    const relIcon = relLink.createSpan({ cls: "vt-wn-link-icon" });
    setIcon(relIcon, "external-link");
    relLink.createSpan({ text: fa ? "صفحه ریلیزها" : "Releases" });

    const closeBtn = footer.createEl("button", {
      type: "button",
      text: fa ? "متوجه شدم" : "Got it",
      cls: "mod-cta vt-wn-close-btn",
    });
    closeBtn.addEventListener("click", () => this.close());

    this.loadChangelog(false);
  }

  /** @param {boolean} [forceRefresh] */
  async loadChangelog(forceRefresh = false) {
    const fa = this.fa;
    const currentVer = this.plugin.manifest?.version || "";
    const cacheKey = `changelog:${this.uiLanguage}`;
    this.bodyEl.empty();
    this.tabsEl.empty();
    this.tabsEl.hide();
    this.updateNoticeEl.hide();

    const loadingEl = this.bodyEl.createDiv({ cls: "vt-wn-state" });
    const spinner = loadingEl.createSpan({ cls: "vt-whatsnew-spinner" });
    setIcon(spinner, "loader");
    loadingEl.createSpan({ text: fa ? "در حال دریافت لیست تغییرات…" : "Loading changelog…" });

    try {
      let entries = !forceRefresh && this.plugin._changelogCache?.[cacheKey]
        ? this.plugin._changelogCache[cacheKey]
        : null;
      if (!entries) {
        entries = await fetchAvakChangelog(this.uiLanguage, forceRefresh);
        if (!this.plugin._changelogCache) this.plugin._changelogCache = {};
        this.plugin._changelogCache[cacheKey] = entries;
      }

      this.entries = entries;
      this.selectedIndex = 0;

      if (!entries.length) {
        this.bodyEl.empty();
        this.bodyEl.createDiv({
          cls: "vt-wn-state",
          text: fa ? "اطلاعاتی در فایل تغییرات یافت نشد." : "No changelog entries found.",
        });
        return;
      }

      const latestVer = entries[0]?.version || "";
      if (currentVer && latestVer && compareSemver(latestVer, currentVer) > 0) {
        this.updateNoticeEl.empty();
        this.updateNoticeEl.createSpan({
          text: fa
            ? `نسخه جدیدتر (v${latestVer}) در گیت‌هاب منتشر شده است.`
            : `A newer version (v${latestVer}) is available on GitHub.`,
        });
        this.updateNoticeEl.createEl("a", {
          text: fa ? "دریافت آپدیت ↗" : "Download ↗",
          cls: "vt-wn-update-link",
          attr: {
            href: AVAK_RELEASES_PAGE_URL,
            target: "_blank",
            rel: "noopener noreferrer",
          },
        });
        this.updateNoticeEl.show();
      }

      this.renderVersionTabs();
      await this.renderSelectedEntry();
    } catch {
      this.bodyEl.empty();
      const errWrap = this.bodyEl.createDiv({ cls: "vt-wn-state is-error" });
      errWrap.createDiv({
        text: fa
          ? "فایل تغییرات از گیت‌هاب بارگذاری نشد. اتصال اینترنت را بررسی کنید."
          : "Could not load changelog from GitHub. Please check your internet connection.",
      });
      const retryBtn = errWrap.createEl("button", {
        type: "button",
        text: fa ? "تلاش مجدد" : "Retry",
        cls: "vt-mini-btn",
      });
      retryBtn.addEventListener("click", () => this.loadChangelog(true));
    }
  }

  renderVersionTabs() {
    const fa = this.fa;
    const currentVer = this.plugin.manifest?.version || "";
    this.tabsEl.empty();

    if (this.entries.length <= 1) {
      this.tabsEl.hide();
      return;
    }

    this.entries.forEach((item, idx) => {
      const btn = this.tabsEl.createEl("button", {
        type: "button",
        cls: "vt-wn-tab" + (idx === this.selectedIndex ? " is-active" : ""),
      });
      btn.createSpan({
        text: item.version ? `v${item.version}` : (fa ? "تغییرات" : "Changelog"),
        cls: "vt-wn-tab-ver",
        attr: { dir: "ltr" },
      });
      if (idx === 0) {
        btn.createSpan({ text: fa ? "جدید" : "New", cls: "vt-wn-tab-dot" });
      } else if (currentVer && item.version && compareSemver(item.version, currentVer) === 0) {
        btn.createSpan({ text: fa ? "فعلی" : "Current", cls: "vt-wn-tab-dot is-current" });
      }
      btn.addEventListener("click", () => {
        if (this.selectedIndex === idx) return;
        this.selectedIndex = idx;
        this.renderVersionTabs();
        this.renderSelectedEntry();
      });
    });

    this.tabsEl.show();
  }

  async renderSelectedEntry() {
    const fa = this.fa;
    const currentVer = this.plugin.manifest?.version || "";
    const item = this.entries[this.selectedIndex];
    this.bodyEl.empty();
    if (!item) return;

    const isLatest = this.selectedIndex === 0;
    const isInstalled = Boolean(currentVer && item.version && compareSemver(item.version, currentVer) === 0);

    // نوار متادیتای نسخه انتخاب‌شده
    const metaBar = this.bodyEl.createDiv({ cls: "vt-wn-meta-bar" });
    const metaLeft = metaBar.createDiv({ cls: "vt-wn-meta-left" });
    if (item.version) {
      metaLeft.createSpan({ text: `v${item.version}`, cls: "vt-wn-meta-ver", attr: { dir: "ltr" } });
    }
    if (isLatest) {
      metaLeft.createSpan({ text: fa ? "جدیدترین نسخه" : "Latest Release", cls: "vt-release-pill is-latest" });
    }
    if (isInstalled) {
      metaLeft.createSpan({ text: fa ? "نصب‌شده" : "Installed", cls: "vt-release-pill is-installed" });
    }
    if (item.date) {
      metaBar.createSpan({ text: item.date, cls: "vt-wn-meta-date" });
    }

    // رندر ساختاریافته و شکیل بخش‌ها
    const sections = parseChangelogSections(item.body);
    if (sections) {
      const grid = this.bodyEl.createDiv({ cls: "vt-wn-sections" });
      for (const sec of sections) {
        const { type, icon } = classifyChangelogSection(sec.title);
        const card = grid.createDiv({ cls: `vt-wn-sec-card is-${type}` });

        if (sec.title) {
          const cleanTitle = sec.title.replace(/^[✨⚡🛠🚀🐛🔧]+\s*/u, "").trim();
          const secHead = card.createDiv({ cls: "vt-wn-sec-head" });
          const iconEl = secHead.createSpan({ cls: "vt-wn-sec-icon" });
          setIcon(iconEl, icon);
          secHead.createSpan({ text: cleanTitle, cls: "vt-wn-sec-title" });
        }

        const list = card.createDiv({ cls: "vt-wn-sec-list" });
        for (const row of sec.items) {
          const itemEl = list.createDiv({ cls: "vt-wn-item" });
          itemEl.createSpan({ cls: "vt-wn-item-bullet" });
          const textWrap = itemEl.createDiv({ cls: "vt-wn-item-text" });
          if (row.title) {
            textWrap.createSpan({ text: row.title, cls: "vt-wn-item-title" });
            if (row.desc) {
              const descEl = textWrap.createDiv({ cls: "vt-wn-item-desc" });
              appendFormattedInlineText(descEl, row.desc);
            }
          } else {
            const descEl = textWrap.createDiv({ cls: "vt-wn-item-desc" });
            appendFormattedInlineText(descEl, row.desc);
          }
        }
      }
    } else if (item.body) {
      const fallbackWrap = this.bodyEl.createDiv({ cls: "vt-wn-markdown-fallback markdown-rendered" });
      if (MarkdownRenderer && typeof MarkdownRenderer.render === "function") {
        await MarkdownRenderer.render(this.app, item.body, fallbackWrap, "", this.renderComponent);
      } else {
        fallbackWrap.createEl("pre", { text: item.body });
      }
    }
  }

  onClose() {
    this.modalEl.removeClass("vt-wn-shell");
    if (this.renderComponent) {
      this.renderComponent.unload();
      this.renderComponent = null;
    }
    this.contentEl.empty();
  }
}
