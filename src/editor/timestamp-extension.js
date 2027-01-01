import { editorLivePreviewField } from "obsidian";
import { Decoration, ViewPlugin, WidgetType } from "@codemirror/view";
import { RangeSetBuilder } from "@codemirror/state";
import { MEDIA_EXTENSIONS_RE } from "../constants/app.js";
import { preserveScrollPositions } from "../utils/scroll.js";
import { parseTimeTokenToSeconds } from "../utils/time.js";

/** @param {AvakPluginLike} plugin */
export function createAvakTimestampEditorExtension(plugin) {
  try {
    if (!ViewPlugin || !Decoration || !WidgetType || !RangeSetBuilder) return null;
    const tsRe = /(^|[^[])(\u200F?\u2066?\[\u2066?(?:▶\s*)?(\d{1,2}:\d{2}(?::\d{2})?)\u2069?\]\u2069?)(?!\]|\()/g;

    /** @param {CmEditorView} cmViewInst
     * @returns {string} */
    const resolveViewFilePath = (cmViewInst) => {
      try {
        const leaves = plugin?.app?.workspace?.getLeavesOfType?.("markdown") || [];
        for (const leaf of leaves) {
          const v = /** @type {ObsidianMarkdownView} */ (leaf?.view);
          if (v?.editor?.cm === cmViewInst) {
            return v.file?.path || "";
          }
        }
      } catch { /* ignored */ }
      return plugin?.app?.workspace?.getActiveFile?.()?.path || "";
    };

    class AvakTimestampWidget extends WidgetType {
      /** @param {string} clock
       * @param {number} sec */
      constructor(clock, sec) {
        super();
        this.clock = clock;
        this.sec = sec;
      }

      /** @param {WidgetType} other */
      eq(other) {
        return other instanceof AvakTimestampWidget && other.clock === this.clock && other.sec === this.sec;
      }

      /** @param {CmEditorView} view */
      toDOM(view) {
        const span = document.createElement("span");
        span.className = "vt-ts-pill vt-ts-widget";
        span.setAttribute("dir", "ltr");
        span.setAttribute("contenteditable", "false");
        span.dataset.avakSec = String(this.sec);
        span.textContent = this.clock;
        span.title = plugin?.settings?.uiLanguage === "fa"
          ? `پخش از ${this.clock} (آواک)`
          : `Play from ${this.clock} (Avak)`;

        /** @type {{ x: number; y: number } | null} */
        let touchStartPos = null;
        let lastTouchTapAt = 0;

        const extractSectionContext = () => {
          try {
            if (!view?.state?.doc) return null;
            const pos = view.posAtDOM(span);
            if (!Number.isFinite(pos)) return null;
            const doc = view.state.doc;
            const curLineNo = doc.lineAt(Math.max(0, Math.min(doc.length, pos))).number;
            let sectionTitle = "";
            let sectionMediaLink = "";
            for (let ln = curLineNo; ln >= 1; ln--) {
              const lineText = doc.line(ln).text || "";
              if (!sectionMediaLink) {
                const embedMatch = lineText.match(/!?\[\[([^\]|#]+?)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/);
                if (embedMatch && MEDIA_EXTENSIONS_RE.test(embedMatch[1].trim())) {
                  sectionMediaLink = embedMatch[1].trim();
                }
              }
              const hMatch = lineText.match(/^\s*#{1,6}\s+(.+?)\s*#*\s*$/);
              if (hMatch) {
                sectionTitle = hMatch[1].trim();
                break;
              }
            }
            if (!sectionTitle && !sectionMediaLink) return null;
            return { sectionTitle, sectionMediaLink };
          } catch {
            return null;
          }
        };

        const activatePill = () => {
          preserveScrollPositions(plugin?.app, span);
          const notePath = resolveViewFilePath(view) || plugin?.app?.workspace?.getActiveFile?.()?.path || "";
          plugin?.playTimestampFromNote?.(this.sec, notePath, extractSectionContext());
        };

        // On mobile WebViews, stopping touchend default prevents .cm-content from taking focus
        // and snapping scrollTop back to line 0, while still allowing vertical scroll swipes!
        span.addEventListener("touchstart", (e) => {
          const t = e.touches?.[0];
          touchStartPos = t ? { x: t.clientX, y: t.clientY } : null;
          e.stopPropagation();
        }, { passive: true });

        span.addEventListener("touchmove", (e) => {
          if (!touchStartPos) return;
          const t = e.touches?.[0];
          if (!t) return;
          const dx = t.clientX - touchStartPos.x;
          const dy = t.clientY - touchStartPos.y;
          if (dx * dx + dy * dy > 144) {
            touchStartPos = null;
          }
        }, { passive: true });

        span.addEventListener("touchend", (e) => {
          if (!touchStartPos) return;
          touchStartPos = null;
          lastTouchTapAt = Date.now();
          e.preventDefault();
          e.stopPropagation();
          activatePill();
        });

        // Prevent editor cursor from jumping into raw [MM:SS] when clicking with mouse
        span.addEventListener("mousedown", (e) => {
          e.preventDefault();
          e.stopPropagation();
        });
        span.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          if (Date.now() - lastTouchTapAt < 450) return;
          activatePill();
        });
        return span;
      }

      /** @param {Event} event */
      ignoreEvent(event) {
        return Boolean(
          event &&
          (event.type === "mousedown" ||
            event.type === "mouseup" ||
            event.type === "click" ||
            event.type === "pointerdown" ||
            event.type === "pointerup" ||
            event.type === "touchstart" ||
            event.type === "touchmove" ||
            event.type === "touchend")
        );
      }
    }

    return ViewPlugin.fromClass(
      class {
        /** @param {CmEditorView} view */
        constructor(view) {
          this.hasAnyPills = false;
          this.lastFilterVer = plugin?._folderFilterVersion || 0;
          this.decorations = this.buildDecorations(view);
        }
        /** @param {import("@codemirror/view").ViewUpdate} update */
        update(update) {
          const curVer = plugin?._folderFilterVersion || 0;
          if (update.docChanged || update.viewportChanged || curVer !== this.lastFilterVer) {
            this.lastFilterVer = curVer;
            this.decorations = this.buildDecorations(update.view);
          } else if (update.selectionSet && this.hasAnyPills) {
            this.decorations = this.buildDecorations(update.view);
          }
        }
        /** @param {CmEditorView} view */
        buildDecorations(view) {
          const builder = new RangeSetBuilder();
          const viewPath = resolveViewFilePath(view);
          if (viewPath && plugin && typeof plugin.isPathAllowed === "function" && !plugin.isPathAllowed(viewPath)) {
            this.hasAnyPills = false;
            return builder.finish();
          }
          // Only render unified widget pills in Live Preview; keep Source Mode raw & clean
          if (editorLivePreviewField) {
            try {
              const isLive = view.state.field(editorLivePreviewField, false);
              if (isLive === false) return builder.finish();
            } catch { /* ignored */ }
          }

          const selRanges = view.state.selection?.ranges || [];
          const doc = view.state.doc;

          for (const { from, to } of view.visibleRanges) {
            const slice = doc.sliceString(from, to);
            if (!slice.includes("[") || !slice.includes(":")) continue;
            tsRe.lastIndex = 0;
            /** @type {RegExpExecArray | null} */
            let m;
            while ((m = tsRe.exec(slice)) !== null) {
              const leadLen = m[1] ? m[1].length : 0;
              const start = from + m.index + leadLen;
              const end = start + m[2].length;
              if (start >= end) continue;
              if (doc.lineAt(start).number !== doc.lineAt(end).number) continue;

              // If the user explicitly placed their cursor inside this timestamp, show raw text for editing
              let touchesSelection = false;
              for (const r of selRanges) {
                if (r.from <= end && r.to >= start) {
                  touchesSelection = true;
                  break;
                }
              }
              if (touchesSelection) continue;

              const sec = parseTimeTokenToSeconds(m[3]);
              if (Number.isFinite(sec)) {
                builder.add(
                  start,
                  end,
                  Decoration.replace({
                    widget: new AvakTimestampWidget(m[3], sec),
                  })
                );
              }
            }
          }
          const res = builder.finish();
          this.hasAnyPills = res.size > 0;
          return res;
        }
      },
      { decorations: (v) => v.decorations }
    );
  } catch {
    return null;
  }
}
