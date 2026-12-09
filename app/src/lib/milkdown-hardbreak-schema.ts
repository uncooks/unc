import { hardbreakSchema } from "@milkdown/kit/preset/commonmark";
import type { NodeSchema } from "@milkdown/kit/transformer";

/**
 * Draws a soft break as a real `<br>`.
 *
 * `@milkdown/preset-commonmark` 7.22.2's `remarkLineBreak` parses a single
 * newline inside a paragraph into a hardbreak with `isInline: true`, which
 * upstream draws as a span holding one space, so the two lines run together.
 * `MarkdownView` shows the same newline as `<br>`. Drawing it as `<br>` too
 * makes them match and gives the caret a line end to stop at (a newline drawn
 * by CSS alone sends End to the next line). `isInline` survives a DOM
 * round trip through the attribute, and Markdown still writes the newline.
 *
 * Register after `commonmark`: `$node` upserts by id, so the later
 * registration wins.
 */
export const softBreakSchema = hardbreakSchema.extendSchema((prev) => (ctx): NodeSchema => {
  const base = prev(ctx);
  return {
    ...base,
    parseDOM: [
      { tag: 'br[data-is-inline="true"]', getAttrs: () => ({ isInline: true }) },
      ...(base.parseDOM ?? []),
    ],
    toDOM: (node) => [
      "br",
      { "data-type": "hardbreak", "data-is-inline": String(Boolean(node.attrs.isInline)) },
    ],
  };
});
