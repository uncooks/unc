import { codeBlockSchema, paragraphSchema } from "@milkdown/kit/preset/commonmark";
import { keymap } from "@milkdown/kit/prose/keymap";
import type { NodeType } from "@milkdown/kit/prose/model";
import { TextSelection, type Command } from "@milkdown/kit/prose/state";
import { $prose } from "@milkdown/kit/utils";

/**
 * Enter on an empty last line of a code block, when the line above it is also
 * empty, leaves the block: the two blank lines go, and the caret lands in the
 * paragraph right after it — the empty one already there when the block ends
 * the document (the trailing plugin keeps one), a new one otherwise. Anywhere
 * else in the block Enter stays a newline.
 *
 * ProseMirror's only built-in exit is Mod-Enter, which nobody discovers and
 * which the composers already spend on Send. Pressing Enter until something
 * happens is what people do, so that is the gesture. Under the "Enter sends"
 * preference Enter submits instead and Alt+Enter reaches this rule
 * (`milkdown-submit-keymap.ts`).
 */
export function exitCodeBlockOnBlankLines(types: {
  codeBlock: NodeType;
  paragraph: NodeType;
}): Command {
  return (state, dispatch) => {
    const { $from, empty } = state.selection;
    if (!empty || $from.parent.type !== types.codeBlock) return false;
    const atEnd = $from.parentOffset === $from.parent.content.size;
    if (!atEnd || !$from.parent.textContent.endsWith("\n\n")) return false;
    if (dispatch) {
      const tr = state.tr.delete($from.pos - 2, $from.pos);
      const after = tr.mapping.map($from.after());
      const next = tr.doc.resolve(after).nodeAfter;
      const emptyParagraphFollows = next?.type === types.paragraph && next.content.size === 0;
      if (!emptyParagraphFollows) tr.insert(after, types.paragraph.create());
      tr.setSelection(TextSelection.create(tr.doc, after + 1));
      dispatch(tr.scrollIntoView());
    }
    return true;
  };
}

/**
 * Keymap for code blocks, registered as a prose plugin so it runs ahead of
 * Milkdown's base keymap.
 *
 * `submits` says whether the surface treats Mod-Enter as Submit right now (the
 * wrapper's `onMetaEnter`, asked at keystroke time since props change). When
 * it does, Mod-Enter inside a code block is consumed here so the base keymap's
 * `exitCode` does not also rewrite the document on the keystroke that sends
 * it; the wrapper still sees the event and submits.
 */
export function codeBlockKeymapPlugin(options: { submits: () => boolean }) {
  return $prose((ctx) => {
    const types = {
      codeBlock: codeBlockSchema.type(ctx),
      paragraph: paragraphSchema.type(ctx),
    };
    const exit = exitCodeBlockOnBlankLines(types);
    return keymap({
      Enter: exit,
      "Mod-Enter": (state) =>
        options.submits() && state.selection.$from.parent.type === types.codeBlock,
    });
  });
}
