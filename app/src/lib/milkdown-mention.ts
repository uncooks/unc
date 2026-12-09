import { slashFactory } from "@milkdown/kit/plugin/slash";
import { Plugin, PluginKey, type EditorState } from "@milkdown/kit/prose/state";
import { $prose } from "@milkdown/kit/utils";

export const mentionFactory = slashFactory("mention");

const mentionArmedKey = new PluginKey<boolean>("UNC_MENTION_ARMED");

/**
 * Arms the `@` popover on the first user edit. A document mounted or restored
 * with an `@query` at the caret (a reopened dialog's draft) opens no popover
 * until the user types. Programmatic writes (value sync, clear) carry
 * `addToHistory: false` and leave it unarmed.
 */
export const mentionArmedPlugin = $prose(
  () =>
    new Plugin<boolean>({
      key: mentionArmedKey,
      state: {
        init: () => false,
        apply: (tr, armed) => armed || (tr.docChanged && tr.getMeta("addToHistory") !== false),
      },
    }),
);

/** Whether a user edit has happened since the editor mounted. */
export function mentionArmed(state: EditorState): boolean {
  return mentionArmedKey.getState(state) === true;
}

/** Stands in for an inline leaf (a pill, an image, a hard break) in `textBetween`. */
const LEAF_CHAR = "￼";

export interface MentionQueryRange {
  /** Position of the `@`. */
  trigger: MentionTrigger;
  from: number;
  /** The caret. */
  to: number;
  /** What the user typed after the `@`. */
  query: string;
}

/**
 * The `@query` that ends at the caret, as document positions.
 *
 * Every inline leaf reads as one character, so an offset into the text is an
 * offset in positions too: an earlier pill in the paragraph cannot shift the
 * range. A query never spans whitespace or a leaf.
 */
export type MentionTrigger = "@" | "#";

/** Shared text matcher for the editor and controller tests. */
export function mentionTextRange(text: string, triggers: readonly MentionTrigger[] = ["@", "#"]) {
  let index = -1;
  let trigger: MentionTrigger = "@";
  for (const candidate of triggers) {
    const at = text.lastIndexOf(candidate);
    if (at > index) {
      index = at;
      trigger = candidate;
    }
  }
  if (index < 0 || (trigger === "#" && index > 0 && !/\s/.test(text[index - 1] ?? ""))) return null;
  const query = text.slice(index + 1);
  if (/\s/.test(query) || query.includes(LEAF_CHAR)) return null;
  return { index, trigger, query };
}

export function mentionQueryRange(
  state: EditorState,
  triggers: readonly MentionTrigger[] = ["@", "#"],
): MentionQueryRange | null {
  const { $from, empty } = state.selection;
  if (
    !empty ||
    !$from.parent.isTextblock ||
    $from.parent.type.spec.code ||
    $from.marks().some((mark) => mark.type.spec.code)
  )
    return null;
  const textBefore = $from.parent.textBetween(0, $from.parentOffset, undefined, LEAF_CHAR);
  const match = mentionTextRange(textBefore, triggers);
  if (!match) return null;
  return {
    from: $from.start() + match.index,
    to: $from.pos,
    query: match.query,
    trigger: match.trigger,
  };
}
