import { imageSchema } from "@milkdown/kit/preset/commonmark";
import type { NodeSchema } from "@milkdown/kit/transformer";

/**
 * Keeps an untitled Markdown image in the document.
 *
 * `@milkdown/preset-commonmark` 7.22.2 passes the mdast image's `title` (and
 * `alt`) to the node as is, but mdast uses `null` for a missing one, while the
 * node's attrs are validated as strings. Upstream alone, ProseMirror throws,
 * the parser logs the error and drops the image, so `![alt](x.png)` is gone
 * from the editor and from the Markdown it hands back. Here a missing value
 * becomes "", the node's default, which the serializer omits again.
 *
 * Register after `commonmark`: `$node` upserts by id, so the later
 * registration wins.
 */
export const untitledImageSchema = imageSchema.extendSchema((prev) => (ctx): NodeSchema => {
  const base = prev(ctx);
  return {
    ...base,
    parseMarkdown: {
      match: base.parseMarkdown.match,
      runner: (state, node, type) => {
        base.parseMarkdown.runner(
          state,
          { ...node, title: node.title ?? "", alt: node.alt ?? "" },
          type,
        );
      },
    },
  };
});
