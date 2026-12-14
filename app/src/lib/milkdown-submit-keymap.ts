import { Plugin, PluginKey } from "@milkdown/kit/prose/state";
import type { EditorView } from "@milkdown/kit/prose/view";
import { $prose } from "@milkdown/kit/utils";

/**
 * The "Enter sends" preference (`submitShortcut: "enter"`). While `active()`:
 *
 * - Enter submits, once per press: an auto-repeat is swallowed, so Enter held
 *   to pick from a mention or slash menu never goes on to send.
 * - Alt+Enter does what Enter does otherwise. It re-runs the editor's own Enter
 *   chain with a plain synthetic Enter, so it splits a paragraph or list item,
 *   adds a code line, or leaves a code block on two blank lines.
 * - Shift+Enter (soft break) and Cmd/Ctrl+Enter (the wrapper's submit) are left alone.
 *
 * Only trusted key events submit. ProseMirror also calls `handleKeyDown`
 * directly with an untrusted `keyEvent(13, "Enter")` when a soft keyboard
 * reports Enter as a DOM change (Android, iOS). That call never passes the
 * mention/slash menus' window-capture listeners, which own Enter while a menu
 * is open, so it keeps the newline it would get anyway rather than submitting
 * past a menu. A menu's own Enter is `preventDefault`ed before ProseMirror
 * dispatches it, so it never reaches this handler.
 */
export interface EnterSubmitOptions {
  /** Asked at keystroke time: the pref is on and the surface submits. */
  active: () => boolean;
  submit: () => void;
}

/** Enter events this module dispatched itself; they pass straight through. */
const replayed = new WeakSet<Event>();

function plainEnter(): KeyboardEvent {
  const event = new KeyboardEvent("keydown", {
    key: "Enter",
    code: "Enter",
    bubbles: true,
    cancelable: true,
  });
  // prosemirror-keymap's fallback paths and older handlers read `keyCode`,
  // which `KeyboardEventInit` cannot set.
  Object.defineProperty(event, "keyCode", { value: 13 });
  return event;
}

export function enterSubmitKeyDown(options: EnterSubmitOptions) {
  return (view: EditorView, event: KeyboardEvent): boolean => {
    if (event.key !== "Enter" || event.isComposing || replayed.has(event)) return false;
    if (!event.isTrusted || !options.active()) return false;
    if (event.metaKey || event.ctrlKey || event.shiftKey) return false;
    if (event.altKey) {
      const enter = plainEnter();
      replayed.add(enter);
      view.someProp("handleKeyDown", (handle) => handle(view, enter));
      return true;
    }
    if (event.repeat) return true;
    options.submit();
    return true;
  };
}

/** Registered ahead of the code-block keymap and Milkdown's keymaps, so it sees Enter first. */
export function submitKeymapPlugin(options: EnterSubmitOptions) {
  return $prose(
    () =>
      new Plugin({
        key: new PluginKey("enter-submit"),
        props: { handleKeyDown: enterSubmitKeyDown(options) },
      }),
  );
}
