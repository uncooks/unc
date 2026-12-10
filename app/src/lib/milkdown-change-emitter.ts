import { Plugin, PluginKey } from "@milkdown/kit/prose/state";
import type { Node as ProseNode } from "@milkdown/kit/prose/model";
import type { EditorState } from "@milkdown/kit/prose/state";
import type { EditorView } from "@milkdown/kit/prose/view";

/**
 * The editor's route from document to `onChange`: a trailing debounce over
 * every document change.
 *
 * Each window ends in one `onFlush(view)` that reads the document as it is
 * then. Deciding whether that document is news belongs to the caller, which
 * compares it with the value its consumer holds. Milkdown's own listener
 * compares with the document it last flushed instead, and skips
 * `addToHistory: false` writes, so a consumer whose value came from elsewhere
 * (a submit capturing the live text, a value-sync write) never hears a
 * type-then-clear that ends on the document the listener saw last.
 */
export function markdownChangeEmitter({
  delay,
  onDocChange,
  onFlush,
}: {
  delay: number;
  /** Runs inside the dispatch for every changed document. Keep it to bookkeeping. */
  onDocChange?: (doc: ProseNode) => void;
  onFlush: (view: EditorView) => void;
}): Plugin {
  return new Plugin({
    key: new PluginKey("UNC_MARKDOWN_CHANGE"),
    view: () => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      let latest: EditorView | null = null;
      return {
        update: (view: EditorView, prevState: EditorState) => {
          if (prevState.doc.eq(view.state.doc)) return;
          onDocChange?.(view.state.doc);
          latest = view;
          if (timer !== null) clearTimeout(timer);
          timer = setTimeout(() => {
            timer = null;
            if (latest) onFlush(latest);
          }, delay);
        },
        destroy: () => {
          if (timer !== null) clearTimeout(timer);
          timer = null;
          latest = null;
        },
      };
    },
  });
}

/**
 * Emptiness, live: the editor's `data-empty` attribute (the placeholder's CSS
 * hook) and `onEmptyChange` follow every document change, not the debounced
 * flush above. Emptiness flips at most twice per message, so a consumer can
 * gate a send button on it without paying per keystroke.
 *
 * The answer agrees with a send path that sends when the SERIALISED text is
 * non-blank — otherwise a document of nothing but spaces offers an enabled
 * Send that does nothing. Any text settles it without serialising; only a
 * document with no text (empty, or only an image or pill) is serialised, and
 * such a document is small by definition.
 *
 * The attribute is written after the dispatch, never inside it: the editor's
 * DOMObserver watches attributes on its root, and a write landing mid-update
 * makes it re-read a DOM that does not match the state yet. Writing it later
 * also keeps the prompt from covering a freshly inserted pill.
 */
export function liveEmptiness({
  serialize,
  onEmptyChange,
}: {
  serialize: (doc: ProseNode) => string;
  onEmptyChange?: (isEmpty: boolean) => void;
}): Plugin {
  return new Plugin({
    key: new PluginKey("UNC_EMPTINESS"),
    view: () => ({
      update: (view: EditorView, prevState: EditorState) => {
        if (prevState.doc.eq(view.state.doc)) return;
        const { doc } = view.state;
        const isEmpty = doc.textContent.trim() ? false : !serialize(doc).trim();
        if (view.dom.hasAttribute("data-empty") !== isEmpty) {
          queueMicrotask(() => {
            if (!view.isDestroyed && view.state.doc === doc)
              view.dom.toggleAttribute("data-empty", isEmpty);
          });
        }
        onEmptyChange?.(isEmpty);
      },
    }),
  });
}

/**
 * Echo suppression for the editor's own writes, by document identity.
 *
 * A value-sync write records the document it produced. A flush carrying
 * exactly that document is the write echoing back. The record holds only while
 * the document stays equal to it: any change to a different document disarms
 * it, so a user edit that later returns to the recorded document is news.
 */
export class EchoGate {
  private recorded: ProseNode | null = null;

  record(doc: ProseNode): void {
    this.recorded = doc;
  }

  docChanged(doc: ProseNode): void {
    if (this.recorded && !this.recorded.eq(doc)) this.recorded = null;
  }

  /** True once for the recorded document, which it then forgets. */
  isEcho(doc: ProseNode): boolean {
    const recorded = this.recorded;
    this.recorded = null;
    return recorded?.eq(doc) === true;
  }
}
