import { keymap } from "@milkdown/kit/prose/keymap";
import type { DOMOutputSpec, Node as PMNode } from "@milkdown/kit/prose/model";
import { TextSelection, type Command } from "@milkdown/kit/prose/state";
import type { EditorView } from "@milkdown/kit/prose/view";
import type { NodeSchema } from "@milkdown/kit/transformer";
import { $nodeSchema, $prose } from "@milkdown/kit/utils";
import {
  forgeChannelRefKey,
  forgeChannelWebUrl,
  type ForgeChannelRef,
} from "@/lib/forge-channel-ref";

const FORGE_ITEM_PILL = "forgeItemPill";

interface ForgeItemPillAttrs extends ForgeChannelRef {
  url: string;
  label: string;
}

function attrsOf(node: PMNode): ForgeItemPillAttrs {
  return node.attrs as ForgeItemPillAttrs;
}

/**
 * The DOM round-trips within one mounted composer (e.g. an internal move).
 * Markdown has no attachment representation: pasted URLs and saved drafts
 * parse as ordinary links, never as attachment intent.
 */
export function forgeItemPillSchema() {
  let scope: string | undefined;
  const getScope = () => (scope ??= globalThis.crypto.randomUUID());
  return $nodeSchema(FORGE_ITEM_PILL, (): NodeSchema => ({
    group: "inline",
    inline: true,
    atom: true,
    selectable: true,
    attrs: {
      host: { validate: "string" },
      repoId: { validate: "string" },
      targetKind: { validate: "string" },
      number: { validate: "number" },
      url: { validate: "string" },
      label: { validate: "string" },
    },
    parseDOM: [
      {
        tag: "a[data-forge-item-pill]",
        priority: 60,
        getAttrs: (dom) => {
          if (!scope || dom.getAttribute("data-forge-item-pill") !== scope) return false;
          const host = dom.getAttribute("data-forge-host");
          const repoId = dom.getAttribute("data-forge-repo");
          const targetKind = dom.getAttribute("data-forge-kind");
          const number = Number(dom.getAttribute("data-forge-number"));
          const url = forgeChannelWebUrl(dom.getAttribute("href"));
          if (
            !host ||
            !repoId ||
            (targetKind !== "issue" && targetKind !== "pr") ||
            !Number.isSafeInteger(number) ||
            number <= 0 ||
            !url
          )
            return false;
          return { host, repoId, targetKind, number, url, label: dom.textContent };
        },
      },
    ],
    toDOM: (node): DOMOutputSpec => {
      const { host, repoId, targetKind, number, url, label } = attrsOf(node);
      return [
        "a",
        {
          class: "md-ref",
          "data-ref-kind": "link",
          "data-forge-item-pill": getScope(),
          "data-forge-host": host,
          "data-forge-repo": repoId,
          "data-forge-kind": targetKind,
          "data-forge-number": String(number),
          contenteditable: "false",
          href: forgeChannelWebUrl(url),
          title: label,
        },
        [
          "http://www.w3.org/2000/svg svg",
          { class: "md-ref-icon", "aria-hidden": "true", focusable: "false" },
          ["http://www.w3.org/2000/svg use", { href: "#ref-icon-link" }],
        ],
        ["span", { class: "md-ref-label" }, label],
      ];
    },
    leafText: (node) => attrsOf(node).label,
    parseMarkdown: {
      match: () => false,
      runner: () => {
        throw new Error("Forge item pills do not parse from Markdown");
      },
    },
    toMarkdown: {
      match: (node) => node.type.name === FORGE_ITEM_PILL,
      runner: (state, node) => {
        const { url, label } = attrsOf(node);
        state.openNode("link", undefined, { url });
        state.addNode("text", undefined, label);
        state.closeNode();
      },
    },
  }));
}

function deleteAdjacentForgeItemPill(backward: boolean): Command {
  return (state, dispatch) => {
    const { selection } = state;
    if (!selection.empty) return false;
    const { $from } = selection;
    const node = backward ? $from.nodeBefore : $from.nodeAfter;
    if (node?.type.name !== FORGE_ITEM_PILL) return false;
    const from = backward ? $from.pos - node.nodeSize : $from.pos;
    dispatch?.(state.tr.delete(from, from + node.nodeSize).scrollIntoView());
    return true;
  };
}

export const forgeItemPillKeymap = $prose(() =>
  keymap({
    Backspace: deleteAdjacentForgeItemPill(true),
    Delete: deleteAdjacentForgeItemPill(false),
  }),
);

export function insertForgeItemPill(
  view: EditorView,
  { from, to }: { from: number; to: number },
  item: ForgeItemPillAttrs,
): boolean {
  const { state } = view;
  const type = state.schema.nodes[FORGE_ITEM_PILL];
  const url = forgeChannelWebUrl(item.url);
  if (!type || !url) return false;
  const pill = type.create({ ...item, url });
  const tr = state.tr.replaceWith(from, to, [pill, state.schema.text(" ")]);
  tr.setSelection(TextSelection.create(tr.doc, from + pill.nodeSize + 1));
  view.dispatch(tr.scrollIntoView());
  return true;
}

export function forgeChannelRefsIn(doc: PMNode): ForgeChannelRef[] {
  const refs = new Map<string, ForgeChannelRef>();
  doc.descendants((node) => {
    if (node.type.name !== FORGE_ITEM_PILL) return;
    const { host, repoId, targetKind, number } = attrsOf(node);
    const ref = { host, repoId, targetKind, number };
    refs.set(forgeChannelRefKey(ref), ref);
    return false;
  });
  return [...refs.values()];
}
