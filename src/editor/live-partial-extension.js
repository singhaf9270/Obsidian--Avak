import { Decoration, EditorView, WidgetType } from "@codemirror/view";
import { StateEffect, StateField } from "@codemirror/state";

/** @type {AvakLivePartialExtension | false | null} */
let _avakLivePartialExt = null;

/** @returns {AvakLivePartialExtension | false} */
export function getAvakLivePartialExtension() {
  if (_avakLivePartialExt !== null) return _avakLivePartialExt;
  try {
    if (!EditorView || !Decoration || !WidgetType || !StateEffect || !StateField) {
      _avakLivePartialExt = false;
      return false;
    }

    const setEffect = /** @type {import("@codemirror/state").StateEffectType<AvakLivePartialPayload | null>} */ (StateEffect.define());

    class LiveInterimWidget extends WidgetType {
      /** @param {AvakLiveWidgetController} controller */
      constructor(controller) {
        super();
        this.controller = controller;
      }
      /** @param {WidgetType} other */
      eq(other) {
        return other instanceof LiveInterimWidget && other.controller === this.controller;
      }
      toDOM() {
        const span = document.createElement("span");
        span.className = "vt-live-interim";
        span.setAttribute("dir", "auto");
        span.textContent = this.controller.text || "";
        this.controller.domEl = span;
        return span;
      }
      destroy() {
        if (this.controller) this.controller.domEl = null;
      }
      ignoreEvent() {
        return false;
      }
    }

    const field = StateField.define({
      create() {
        return Decoration.none;
      },
      update(decos, tr) {
        let sawEffect = false;
        for (const e of tr.effects) {
          if (e.is(setEffect)) {
            sawEffect = true;
            const payload = e.value;
            if (!payload || !payload.controller) {
              decos = Decoration.none;
            } else {
              const safePos = Math.max(0, Math.min(tr.state.doc.length, payload.pos));
              decos = Decoration.set([
                Decoration.widget({
                  widget: new LiveInterimWidget(payload.controller),
                  side: 1,
                }).range(safePos),
              ]);
            }
          }
        }
        if (!sawEffect) {
          if (tr.docChanged) {
            decos = Decoration.none;
          } else {
            decos = decos.map(tr.changes);
          }
        }
        return decos;
      },
      provide: (f) => EditorView.decorations.from(f),
    });

    _avakLivePartialExt = { setEffect, field };
    return _avakLivePartialExt;
  } catch {
    _avakLivePartialExt = false;
    return false;
  }
}
