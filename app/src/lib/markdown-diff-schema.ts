import type { MilkdownPlugin } from "@milkdown/kit/ctx";
import { linkSchema } from "@milkdown/kit/preset/commonmark";
import type { DOMOutputSpec, Node as PMNode } from "@milkdown/kit/prose/model";
import type { MarkSchema, NodeSchema } from "@milkdown/kit/transformer";
import { $markSchema, $nodeSchema } from "@milkdown/kit/utils";
import { DIFF_BLOCK_NOTE_NAME, DIFF_GAP_NAME, DIFF_MARK_NAME } from "@/lib/milkdown-diff";
import { softBreakSchema } from "@/lib/milkdown-hardbreak-schema";
import { untitledImageSchema } from "@/lib/milkdown-image-schema";
import { customProtocolLinkSchema } from "@/lib/milkdown-link-schema";
import { refPillPlugins, refPillSchema } from "@/lib/milkdown-ref-pill";

/**
 * `app`: links keep the app's hrefs for the host's click interceptor.
 * `embed`: the Slack iframe, with no app to open anything in. The DOM itself
 * is safe: only http(s) links keep an href (new tab), ref pills have none, and
 * images render as their alt text, so the framed page loads nothing.
 */
export type MarkdownDiffPolicy = "app" | "embed";

// A ProseMirror mark applied (by the diff) to changed inline text so the
// read-only render can colour insertions/deletions. It is never serialized
// back to markdown (the diff doc is display-only), so the markdown parse/
// serialize runners are inert no-ops.
const diffMark = $markSchema(DIFF_MARK_NAME, () => ({
  attrs: { kind: { default: "inserted" } },
  parseDOM: [
    {
      tag: "span[data-diff]",
      getAttrs: (dom) => ({ kind: dom.getAttribute("data-diff") ?? "inserted" }),
    },
  ],
  toDOM: (mark) => {
    const kind = mark.attrs.kind === "deleted" ? "deleted" : "inserted";
    return ["span", { "data-diff": kind, class: `plan-diff-${kind}` }, 0];
  },
  parseMarkdown: { match: () => false, runner: () => undefined },
  toMarkdown: { match: (mark) => mark.type.name === DIFF_MARK_NAME, runner: () => undefined },
}));

const displayOnly = {
  group: "block",
  atom: true,
  selectable: false,
  parseMarkdown: { match: () => false, runner: () => undefined },
  toMarkdown: { match: () => false, runner: () => undefined },
} satisfies Partial<NodeSchema>;

const diffGap = $nodeSchema(DIFF_GAP_NAME, () => ({
  ...displayOnly,
  toDOM: () => ["div", { class: "md-diff-gap", "data-testid": "markdown-diff-gap" }, "⋯"],
}));

const diffBlockNote = $nodeSchema(DIFF_BLOCK_NOTE_NAME, () => ({
  ...displayOnly,
  attrs: { kind: { default: "inserted" }, label: { default: "" } },
  toDOM: (node: PMNode): DOMOutputSpec => {
    const kind = node.attrs.kind === "deleted" ? "deleted" : "inserted";
    const label = typeof node.attrs.label === "string" ? node.attrs.label : "Block";
    return [
      "div",
      { class: "md-diff-block-note", "data-kind": kind, "data-testid": "markdown-diff-block-note" },
      `${label} ${kind === "deleted" ? "removed" : "added"}`,
    ];
  },
}));

const WEB_HREF = /^https?:\/\//i;

const embedLinkSchema = linkSchema.extendSchema((prev) => (ctx): MarkSchema => ({
  ...prev(ctx),
  inclusive: false,
  toDOM: (mark): DOMOutputSpec => {
    const href = typeof mark.attrs.href === "string" ? mark.attrs.href : "";
    return WEB_HREF.test(href)
      ? ["a", { href, target: "_blank", rel: "noopener noreferrer" }, 0]
      : ["a", {}, 0];
  },
}));

const embedImageSchema = untitledImageSchema.extendSchema((prev) => (ctx): NodeSchema => ({
  ...prev(ctx),
  toDOM: (node): DOMOutputSpec => [
    "span",
    { class: "md-image-alt" },
    typeof node.attrs.alt === "string" ? node.attrs.alt : "",
  ],
}));

const embedRefPillSchema = refPillSchema.extendSchema((prev) => (ctx): NodeSchema => {
  const base = prev(ctx);
  const baseToDOM = base.toDOM;
  return {
    ...base,
    toDOM: (node): DOMOutputSpec => {
      if (!baseToDOM) return ["span", 0];
      const spec = baseToDOM(node);
      if (
        Array.isArray(spec) &&
        typeof spec[1] === "object" &&
        spec[1] !== null &&
        !Array.isArray(spec[1])
      ) {
        const attrs = { ...(spec[1] as Record<string, string | null>) };
        delete attrs.href;
        const rest = spec.slice(2) as (DOMOutputSpec | 0)[];
        return [String(spec[0]), attrs, ...rest];
      }
      return spec;
    },
  };
});

/**
 * The schema of a markdown diff, registered after `commonmark` (the later
 * registration of a schema wins) and before `gfm`.
 */
export function markdownDiffPlugins(
  policy: MarkdownDiffPolicy,
  changedOnly: boolean,
): MilkdownPlugin[] {
  const embed = policy === "embed";
  return [
    embed ? embedLinkSchema : customProtocolLinkSchema,
    embed ? embedImageSchema : untitledImageSchema,
    softBreakSchema,
    // Refs render as pills, the same as in the editor and in `MarkdownView`.
    refPillPlugins,
    embed ? embedRefPillSchema : [],
    diffMark,
    changedOnly ? [diffGap, diffBlockNote] : [],
  ].flat(2);
}
