import { linkSchema } from "@milkdown/kit/preset/commonmark";
import type { Ctx } from "@milkdown/kit/ctx";
import type { MarkSchema } from "@milkdown/kit/transformer";
import { $view, type GetMarkSchema } from "@milkdown/kit/utils";
import { type DOMOutputSpec, DOMSerializer, type Mark } from "@milkdown/kit/prose/model";
import type { MarkViewConstructor } from "@milkdown/kit/prose/view";
import { CUSTOM_LINK_PROTOCOL_RE } from "@/lib/custom-link";
import { fileLinksInert } from "@/lib/milkdown-ref-pill";
import { refKindOf } from "@/lib/ref-kind";

/**
 * Re-admits the app's own link protocols past Milkdown's href sanitizer.
 *
 * `@milkdown/preset-commonmark` 7.22.0 sanitizes any href whose scheme is not
 * http/https/mailto/tel/ftp to `href=""`. The app also renders links for
 * agent, upload, memory, repository-file and canonical entity refs. Their hrefs must stay
 * in the DOM for pill styling, click interception, and editor copy/paste.
 *
 * So: delegate to upstream's `toDOM` and put the href back only for the
 * protocols in `CUSTOM_LINK_PROTOCOL_RE`. Everything else keeps upstream's
 * sanitization verbatim — `javascript:`, `data:` and friends must stay blank,
 * which is the whole point of the upstream change. Adding a protocol to
 * `CUSTOM_LINK_PROTOCOL_RE` is what re-admits it here; nothing else does.
 *
 * Why this shape: `$mark`'s registration reads the schema factory eagerly and
 * does not wait on `ConfigReady`, so a `.config()` override of the factory
 * slice races it and silently no-ops. `linkAttr` cannot work either — upstream
 * spreads it *before* its own `href:` override. If `extendSchema` ever stops
 * taking effect, the order-independent fallback is a `$view(linkSchema.mark,
 * ...)` mark view, which waits on `SchemaReady` and bypasses `toDOM` entirely.
 */
export function withCustomProtocolHrefs(prev: GetMarkSchema): GetMarkSchema {
  return (ctx: Ctx): MarkSchema => {
    // A link ends where its text ends. ProseMirror marks are inclusive by
    // default and upstream leaves the link mark that way, so a caret parked at
    // the end of a link — by typing, arrow keys, a click, or a programmatic
    // insert — still carries the mark and the next keystroke grows the link.
    // A non-inclusive mark keeps agent, upload and repository-file pills and
    // ordinary links within their original text. Insertions at the edge do not
    // need to clear stored marks.
    const base: MarkSchema = { ...prev(ctx), inclusive: false };
    const baseToDOM = base.toDOM;
    // Upstream has always defined `toDOM`; if it ever stops, there is nothing to
    // wrap and custom links degrade to whatever the default renderer does.
    if (!baseToDOM) return base;
    return {
      ...base,
      toDOM: (mark: Mark, inline: boolean): DOMOutputSpec => {
        const spec = baseToDOM(mark, inline);
        const href = typeof mark.attrs.href === "string" ? mark.attrs.href : "";
        if (!CUSTOM_LINK_PROTOCOL_RE.test(href)) return spec;
        // Upstream returns `["a", attrs]`; restore the href it blanked, and
        // carry through any trailing spec entries (content holes / children) in
        // case a future version renders more than the bare tag. If the shape is
        // no longer one we recognize, fall through untouched — the links go back
        // to being href-less, which is what the e2e specs and the sibling unit
        // test exist to catch.
        if (
          Array.isArray(spec) &&
          spec[0] === "a" &&
          typeof spec[1] === "object" &&
          spec[1] !== null &&
          !Array.isArray(spec[1])
        ) {
          const attrs = spec[1] as Record<string, string | null>;
          const rest = spec.slice(2) as (DOMOutputSpec | 0)[];
          return ["a", { ...attrs, href }, ...rest];
        }
        return spec;
      },
    };
  };
}

/**
 * Drop-in replacement for the commonmark preset's link mark: custom protocol
 * hrefs survive the sanitizer, and the mark is non-inclusive. Must be registered
 * *after* `commonmark` — `$mark` upserts by id, so the later registration wins.
 *
 * `extendSchema` is pure (it just builds a fresh `$markSchema`), so a test can
 * compose `withCustomProtocolHrefs` against upstream a second time to drive the
 * real `toDOM` — see `tests/lib/milkdown-link-schema.test.ts`.
 */
export const customProtocolLinkSchema = linkSchema.extendSchema(withCustomProtocolHrefs);

/**
 * A link renders as its schema says, except a file link while the editor's
 * file references have nowhere to open (`setFileLinksInert`): then it is a
 * span around its formatted content, with no `href`, so no link role, tab stop
 * or link menu. The mark and its Markdown keep the `href`.
 */
export const linkView: MarkViewConstructor = (mark, view, inline) => {
  const doc = view.dom.ownerDocument;
  const href = typeof mark.attrs.href === "string" ? mark.attrs.href : "";
  if (fileLinksInert(view) && refKindOf(href) === "file") {
    const dom = doc.createElement("span");
    dom.setAttribute("data-ref-inert", "");
    return { dom, contentDOM: dom };
  }
  const toDOM = mark.type.spec.toDOM;
  const { dom, contentDOM } = DOMSerializer.renderSpec(doc, toDOM ? toDOM(mark, inline) : ["a", 0]);
  return { dom, contentDOM: contentDOM ?? dom };
};

/** Register after `customProtocolLinkSchema` and the ref pill plugins. */
export const linkMarkView = $view(customProtocolLinkSchema.mark, () => linkView);
