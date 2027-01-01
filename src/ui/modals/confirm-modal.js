import { Modal, setIcon } from "obsidian";

export class AvakConfirmModal extends Modal {
  /** @param {ObsidianApp} app
   * @param {AvakConfirmOptions} [options]
   * @param {((answer: boolean) => void) | null} [resolve] */
  constructor(app, options = {}, resolve = null) {
    super(app);
    this.options = options;
    this.resolve = resolve;
    this.resolved = false;
  }

  /** @param {boolean} answer */
  finish(answer) {
    if (this.resolved) return;
    this.resolved = true;
    const cb = this.resolve;
    this.resolve = null;
    if (cb) cb(Boolean(answer));
  }

  onOpen() {
    const fa = this.options.fa !== false;
    const { contentEl, modalEl } = this;
    modalEl.addClass("vt-confirm-shell");
    modalEl.setAttribute("dir", fa ? "rtl" : "ltr");

    contentEl.empty();
    contentEl.addClass("vt-confirm-container");
    contentEl.setAttribute("dir", fa ? "rtl" : "ltr");

    const top = contentEl.createDiv({ cls: "vt-confirm-top" });
    const iconBadge = top.createDiv({ cls: "vt-confirm-icon" });
    setIcon(iconBadge, this.options.icon || "alert-triangle");

    const headText = top.createDiv({ cls: "vt-confirm-head-text" });
    const title = this.options.title || (fa ? "ضبط در حال اجراست" : "Recording in progress");
    headText.createEl("div", { text: title, cls: "vt-confirm-title" });

    if (this.options.badge) {
      headText.createSpan({ text: this.options.badge, cls: "vt-confirm-badge" });
    }

    contentEl.createEl("p", {
      text: this.options.message || "",
      cls: "vt-confirm-desc",
    });

    const footer = contentEl.createDiv({ cls: "vt-confirm-footer" });
    const cancelBtn = footer.createEl("button", {
      type: "button",
      text: this.options.cancelText || (fa ? "ادامه قبلی" : "Keep current"),
      cls: "vt-confirm-btn-cancel",
    });
    cancelBtn.addEventListener("click", () => {
      this.finish(false);
      this.close();
    });

    const confirmBtn = footer.createEl("button", {
      type: "button",
      text: this.options.confirmText || (fa ? "توقف قبلی و شروع جدید" : "Stop current & start new"),
      cls: "mod-cta vt-confirm-btn-ok",
    });
    confirmBtn.addEventListener("click", () => {
      this.finish(true);
      this.close();
    });
  }

  onClose() {
    this.modalEl.removeClass("vt-confirm-shell");
    this.finish(false);
    this.contentEl.empty();
  }
}
