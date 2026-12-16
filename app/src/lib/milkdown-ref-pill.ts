import type { MilkdownPlugin } from "@milkdown/kit/ctx";
import { keymap } from "@milkdown/kit/prose/keymap";
import {
  type DOMOutputSpec,
  DOMSerializer,
  type Node as PMNode,
  type NodeType,
  type Schema,
} from "@milkdown/kit/prose/model";
import {
  type Command,
  type EditorState,
  Plugin,
  PluginKey,
  TextSelection,
  type Transaction,
} from "@milkdown/kit/prose/state";
import {
  Decoration,
  DecorationSet,
  type EditorView,
  type MarkViewConstructor,
  type NodeView,
  type NodeViewConstructor,
} from "@milkdown/kit/prose/view";
import type { NodeSchema } from "@milkdown/kit/transformer";
import { $ctx, $nodeSchema, $prose, $remark, $view } from "@milkdown/kit/utils";
import { CUSTOM_LINK_PROTOCOL_RE, findCustomLinks } from "@/lib/custom-link";
import { appUrlRefCtx, refInputPlugin, refInputRule } from "@/lib/milkdown-ref-input";
import { REF_PILL } from "@/lib/ref-pill-node";
import { refKindOf } from "@/lib/ref-kind";
import {
  foreignRefPillTitle,
  isForeignTaskRefProject,
  labeledTaskRefProjectSlug,
} from "@/lib/unc-ref";

/**
 * A ref pill is an inline atom for one custom-protocol link (memory, agent,
 * upload, repository-file or canonical entity). The caret steps over it,
 * Backspace and Delete remove it whole, and it renders as an icon plus a label.
 *
 * Markdown is the storage format, so the pill maps onto it both ways:
 * - `[label](href)` and `<href>` parse to a pill when the label is plain text.
 *   A formatted label (for example, with italic text) has no plain-text form, so
 *   that link falls through to the link mark.
 * - A bare ref in prose parses to a pill with `bare: true`
 *   and serializes back to the same bare text.
 */
export { REF_PILL };

const SVG_NS = "http://www.w3.org/2000/svg";

/** The parts of an mdast node this module reads or writes. */
interface MdNode {
  type: string;
  value?: string;
  url?: string;
  title?: string | null;
  children?: MdNode[];
  data?: { uncBare?: boolean };
}

export interface RefPillAttrs {
  href: string;
  label: string;
  title: string | null;
  bare: boolean;
}

function attrsOf(node: PMNode): RefPillAttrs {
  const { href, label, title, bare } = node.attrs as Partial<RefPillAttrs>;
  return {
    href: typeof href === "string" ? href : "",
    label: typeof label === "string" ? label : "",
    title: typeof title === "string" ? title : null,
    bare: bare === true,
  };
}

function plainLabel(children: MdNode[] | undefined): string | null {
  let label = "";
  for (const child of children ?? []) {
    if (child.type !== "text" || typeof child.value !== "string") return null;
    label += child.value;
  }
  return label;
}

/** The DOM side of the pill, shared by the editor node and `parseDOM`. */
function refPillDOM(node: PMNode): DOMOutputSpec {
  const { href, label, title, bare } = attrsOf(node);
  const kind = refKindOf(href);
  const attrs: Record<string, string> = {
    class: "md-ref",
    "data-ref-kind": kind,
    contenteditable: "false",
  };
  // The parse rules only admit custom-protocol hrefs. Re-check at render so a
  // node built some other way can never put `javascript:` into an anchor.
  if (CUSTOM_LINK_PROTOCOL_RE.test(href)) attrs.href = href;
  if (kind === "user") attrs.title = label;
  else if (title) attrs.title = title;
  if (bare) attrs["data-ref-bare"] = "";
  else {
    // `data-ref-foreign` comes from `refPillContextPlugin`, which knows the project.
    const project = labeledTaskRefProjectSlug(href, label);
    if (project !== null) attrs["data-ref-project"] = project;
  }
  return [
    "a",
    attrs,
    [
      `${SVG_NS} svg`,
      { class: "md-ref-icon", "aria-hidden": "true", focusable: "false" },
      [`${SVG_NS} use`, { href: `#ref-icon-${kind}` }],
    ],
    ["span", { class: "md-ref-label" }, label || href],
  ];
}

/**
 * The node spec as a plain value, so a node-env unit test can drive
 * `parseMarkdown`, `toMarkdown`, `parseDOM` and `toDOM` without a composed
 * editor.
 */
export const refPillSpec: NodeSchema = {
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  draggable: false,
  attrs: {
    href: { validate: "string" },
    label: { default: "", validate: "string" },
    title: { default: null, validate: "string|null" },
    bare: { default: false, validate: "boolean" },
  },
  // Marks are parsed before nodes at equal priority, so 60 is what lets this
  // rule claim `a.md-ref` ahead of the link mark's `a[href]`.
  parseDOM: [
    {
      tag: "a.md-ref",
      priority: 60,
      getAttrs: (dom) => {
        const href = dom.getAttribute("href") ?? "";
        if (!CUSTOM_LINK_PROTOCOL_RE.test(href)) return false;
        const label = dom.querySelector(".md-ref-label")?.textContent ?? dom.textContent;
        return {
          href,
          label,
          title: dom.getAttribute("title"),
          bare: dom.hasAttribute("data-ref-bare"),
        };
      },
    },
  ],
  toDOM: refPillDOM,
  leafText: (node) => {
    const { href, label } = attrsOf(node);
    return label || href;
  },
  parseMarkdown: {
    match: (node) => {
      const md = node as MdNode;
      return (
        md.type === "link" &&
        typeof md.url === "string" &&
        CUSTOM_LINK_PROTOCOL_RE.test(md.url) &&
        plainLabel(md.children) !== null
      );
    },
    runner: (state, node, type) => {
      const md = node as MdNode;
      const href = typeof md.url === "string" ? md.url : "";
      const bare = md.data?.uncBare === true;
      state.addNode(type, {
        href,
        label: bare ? href : (plainLabel(md.children) ?? ""),
        title: typeof md.title === "string" ? md.title : null,
        bare,
      });
    },
  },
  toMarkdown: {
    match: (node) => node.type.name === REF_PILL,
    runner: (state, node) => {
      const { href, label, title, bare } = attrsOf(node);
      if (bare) {
        state.addNode("text", undefined, href);
        return;
      }
      state.openNode("link", undefined, { url: href, title });
      if (label) state.addNode("text", undefined, label);
      state.closeNode();
    },
  },
};

export const refPillSchema = $nodeSchema(REF_PILL, () => refPillSpec);

// ---------------------------------------------------------------------------
// Bare refs in Markdown → `link { data: { uncBare: true } }`
// ---------------------------------------------------------------------------

/** mdast nodes whose children are one run of inline content. */
const INLINE_RUN_PARENTS = new Set(["paragraph", "heading", "tableCell"]);
/** Text inside these already belongs to a link. */
const LINKING_PARENTS = new Set(["link", "linkReference"]);

interface TextSegment {
  node: MdNode;
  parent: MdNode;
  runStart: number;
  length: number;
}

interface InlineRun {
  text: string;
  segments: TextSegment[];
}

function collectRun(parent: MdNode, run: InlineRun, insideLink: boolean): void {
  for (const child of parent.children ?? []) {
    if (child.type === "text" && typeof child.value === "string") {
      if (!insideLink) {
        run.segments.push({
          node: child,
          parent,
          runStart: run.text.length,
          length: child.value.length,
        });
      }
      run.text += child.value;
    } else if (typeof child.value === "string") {
      // inlineCode, inline html: visible to the boundary rules, never split.
      run.text += child.value;
    } else if (child.children) {
      collectRun(child, run, insideLink || LINKING_PARENTS.has(child.type));
    } else {
      // An inline leaf with no text (break, image) is one boundary character,
      // and whitespace is already a boundary for the matcher.
      run.text += "\n";
    }
  }
}

function bareRefLink(href: string): MdNode {
  return {
    type: "link",
    url: href,
    title: null,
    children: [{ type: "text", value: href }],
    data: { uncBare: true },
  };
}

function splitRun(block: MdNode): void {
  const run: InlineRun = { text: "", segments: [] };
  collectRun(block, run, false);
  if (run.segments.length === 0) return;

  const hitsBySegment = new Map<TextSegment, { index: number; length: number; href: string }[]>();
  for (const hit of findCustomLinks(run.text)) {
    const segment = run.segments.find(
      (candidate) =>
        hit.index >= candidate.runStart && hit.index < candidate.runStart + candidate.length,
    );
    // A hit crossing a text-node edge crosses a formatting edge, such as a
    // bold letter adjacent to a plain memory ref. Keep it as prose.
    if (!segment || hit.index + hit.length > segment.runStart + segment.length) continue;
    const list = hitsBySegment.get(segment) ?? [];
    list.push({ index: hit.index - segment.runStart, length: hit.length, href: hit.href });
    hitsBySegment.set(segment, list);
  }

  for (const [segment, hits] of hitsBySegment) {
    const value = typeof segment.node.value === "string" ? segment.node.value : "";
    const pieces: MdNode[] = [];
    let cursor = 0;
    for (const hit of hits) {
      if (hit.index > cursor) pieces.push({ type: "text", value: value.slice(cursor, hit.index) });
      pieces.push(bareRefLink(hit.href));
      cursor = hit.index + hit.length;
    }
    if (cursor < value.length) pieces.push({ type: "text", value: value.slice(cursor) });
    const siblings = segment.parent.children ?? [];
    const at = siblings.indexOf(segment.node);
    if (at !== -1) siblings.splice(at, 1, ...pieces);
  }
}

/**
 * The remark transformer: every bare ref in prose becomes a link node marked
 * `data.uncBare`, which `refPillSpec.parseMarkdown` turns into a bare pill.
 *
 * The boundary rules run over each block's whole visible text, the same text
 * `MarkdownView`'s `customAutolinks` sees, so both renderers agree on where a
 * ref starts and ends. Code and existing links are left alone.
 */
export function splitBareRefs(tree: MdNode): void {
  if (INLINE_RUN_PARENTS.has(tree.type)) {
    splitRun(tree);
    return;
  }
  for (const child of tree.children ?? []) splitBareRefs(child);
}

export const remarkBareRefs = $remark("uncBareRefs", () => () => (tree) => {
  splitBareRefs(tree);
});

// ---------------------------------------------------------------------------
// Editing
// ---------------------------------------------------------------------------

/**
 * Backspace (`backward`) or Delete (`forward`) next to a pill removes the pill.
 * Returns false when the caret is not beside one, so the default handlers run.
 */
export function deleteAdjacentRefPill(direction: "backward" | "forward"): Command {
  return (state, dispatch) => {
    const { selection } = state;
    if (!selection.empty) return false;
    const $pos = selection.$from;
    const node = direction === "backward" ? $pos.nodeBefore : $pos.nodeAfter;
    if (!node || node.type.name !== REF_PILL) return false;
    const from = direction === "backward" ? $pos.pos - node.nodeSize : $pos.pos;
    dispatch?.(state.tr.delete(from, from + node.nodeSize).scrollIntoView());
    return true;
  };
}

export const refPillKeymap = $prose(() =>
  keymap({
    Backspace: deleteAdjacentRefPill("backward"),
    Delete: deleteAdjacentRefPill("forward"),
  }),
);

function pillHrefs(doc: PMNode): Set<string> {
  const hrefs = new Set<string>();
  doc.descendants((node) => {
    if (node.type.name === REF_PILL) {
      hrefs.add(attrsOf(node).href);
      return false;
    }
    return true;
  });
  return hrefs;
}

/** Hrefs that had a pill in `prevDoc` and have none left in `nextDoc`. */
export function removedRefs(prevDoc: PMNode, nextDoc: PMNode): string[] {
  const next = pillHrefs(nextDoc);
  return [...pillHrefs(prevDoc)].filter((href) => !next.has(href));
}

export type RefsRemovedHandler = (hrefs: string[]) => void;

/**
 * Called with the hrefs whose last pill a user edit removed. MilkdownEditor
 * sets it from its `onRefsRemoved` prop. Programmatic writes (clear, value
 * swap) carry `addToHistory: false` and never report.
 */
export const refsRemovedCtx = $ctx<RefsRemovedHandler, "refsRemoved">(
  () => undefined,
  "refsRemoved",
);

interface Removal {
  hrefs: string[];
}

export const refRemovalPlugin = $prose((ctx) => {
  const key = new PluginKey<Removal | null>("UNC_REF_PILL_REMOVAL");
  return new Plugin<Removal | null>({
    key,
    state: {
      init: () => null,
      apply: (tr, value, oldState, newState) => {
        if (!tr.docChanged || tr.getMeta("addToHistory") === false) return value;
        const hrefs = removedRefs(oldState.doc, newState.doc);
        return hrefs.length > 0 ? { hrefs } : value;
      },
    },
    view: () => {
      let delivered: Removal | null = null;
      return {
        update: (view) => {
          const removal = key.getState(view.state) ?? null;
          if (!removal || removal === delivered) return;
          delivered = removal;
          ctx.get(refsRemovedCtx.key)(removal.hrefs);
        },
      };
    },
  });
});

/**
 * `data-ref-foreign` on every labeled task pill whose project is not
 * `contextSlug`; the stylesheet names the slug after its label. Presentation
 * only: the node, its Markdown and its href stay as they are.
 */
export function foreignRefPillDecorations(doc: PMNode, contextSlug: string | null): DecorationSet {
  if (contextSlug === null) return DecorationSet.empty;
  const decorations: Decoration[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name !== REF_PILL) return;
    const { href, label, title, bare } = attrsOf(node);
    if (bare) return false;
    const project = labeledTaskRefProjectSlug(href, label);
    if (project !== null && isForeignTaskRefProject(project, contextSlug))
      decorations.push(
        Decoration.node(pos, pos + node.nodeSize, {
          "data-ref-foreign": "",
          // The suffix may truncate; the hover title keeps the full project name.
          title: foreignRefPillTitle(label, project, title),
        }),
      );
    return false;
  });
  return DecorationSet.create(doc, decorations);
}

interface RefPillContextState {
  slug: string | null;
  /** File references have nowhere to open: they render as plain text. */
  inertFiles: boolean;
  decorations: DecorationSet;
}

const refPillContextKey = new PluginKey<RefPillContextState>("UNC_REF_PILL_CONTEXT");

/** The decoration spec that renders a file pill as plain text. */
const INERT_FILE_SPEC = { inertFile: true } as const;

function isFileHref(href: string): boolean {
  return refKindOf(href) === "file";
}

/** Every file pill, marked for the inert node view. */
export function inertFilePillDecorations(doc: PMNode): Decoration[] {
  const decorations: Decoration[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name !== REF_PILL) return;
    if (isFileHref(attrsOf(node).href))
      decorations.push(Decoration.node(pos, pos + node.nodeSize, {}, INERT_FILE_SPEC));
    return false;
  });
  return decorations;
}

function refPillContextDecorations(
  doc: PMNode,
  slug: string | null,
  inertFiles: boolean,
): DecorationSet {
  const foreign = foreignRefPillDecorations(doc, slug);
  if (!inertFiles) return foreign;
  return DecorationSet.create(doc, [...foreign.find(), ...inertFilePillDecorations(doc)]);
}

/**
 * Holds the project the document is read in and decorates the pills that
 * point out of it. The owner sets the project with `setRefPillContext` once
 * its slug is known; until then nothing is marked. It also holds whether file
 * references may open (`setFileLinksInert`).
 */
export function createRefPillContextPlugin(): Plugin<RefPillContextState> {
  return new Plugin<RefPillContextState>({
    key: refPillContextKey,
    state: {
      init: () => ({ slug: null, inertFiles: false, decorations: DecorationSet.empty }),
      apply: (tr, value, _oldState, newState) => {
        const meta = tr.getMeta(refPillContextKey) as
          | { slug?: string | null; inertFiles?: boolean }
          | undefined;
        if (meta === undefined && !tr.docChanged) return value;
        const slug = meta?.slug === undefined ? value.slug : meta.slug;
        const inertFiles = meta?.inertFiles ?? value.inertFiles;
        return {
          slug,
          inertFiles,
          decorations: refPillContextDecorations(newState.doc, slug, inertFiles),
        };
      },
    },
    props: {
      decorations: (state) => refPillContextKey.getState(state)?.decorations,
    },
  });
}

export const refPillContextPlugin = $prose(createRefPillContextPlugin);

/** Tell the editor which project it is read in. A no-op when it already knows. */
export function setRefPillContext(view: EditorView, slug: string | null): void {
  if (refPillContextKey.getState(view.state)?.slug === slug) return;
  view.dispatch(view.state.tr.setMeta(refPillContextKey, { slug }).setMeta("addToHistory", false));
}

/** Whether file references in this editor render as plain text. */
export function fileLinksInert(view: Pick<EditorView, "state">): boolean {
  return refPillContextKey.getState(view.state)?.inertFiles === true;
}

/** The file-link state requested during an editor's composition. */
const composedInert = new WeakMap<EditorView, boolean>();

/**
 * Make file references plain text, or links again. Pills follow their
 * decoration. A formatted file link is a link mark, and mark views see no
 * decorations, so the views are handed over anew, which makes ProseMirror
 * redraw the document. The stored Markdown is untouched either way. During
 * composition the redraw would break the composed text, so it waits for the
 * composition to end.
 */
export function setFileLinksInert(view: EditorView, inert: boolean): void {
  if (view.isDestroyed) return;
  if (view.composing) {
    // Only the latest request applies when the composition ends, whatever
    // the editor shows meanwhile.
    const waiting = composedInert.has(view);
    composedInert.set(view, inert);
    if (!waiting)
      view.dom.addEventListener(
        "compositionend",
        () => {
          const latest = composedInert.get(view);
          composedInert.delete(view);
          if (latest !== undefined) setFileLinksInert(view, latest);
        },
        { once: true },
      );
    return;
  }
  composedInert.delete(view);
  if (fileLinksInert(view) === inert) return;
  view.dispatch(
    view.state.tr.setMeta(refPillContextKey, { inertFiles: inert }).setMeta("addToHistory", false),
  );
  redrawViews(view);
}

/** Fresh view constructors: ProseMirror rebuilds every view when they change. */
function redrawViews(view: EditorView): void {
  const markViews: Record<string, MarkViewConstructor> = {};
  for (const [name, ctor] of Object.entries(view.props.markViews ?? {})) {
    markViews[name] = (mark, markView, inline) => ctor(mark, markView, inline);
  }
  view.setProps({ nodeViews: { ...view.props.nodeViews }, markViews });
}

/** The DOM of a pill that cannot open: no `href`, so no link role or tab stop. */
export function inertRefPillDOM(node: PMNode): DOMOutputSpec {
  const spec = refPillDOM(node) as [string, Record<string, string>, ...DOMOutputSpec[]];
  const [, attrs, ...children] = spec;
  const rest = Object.fromEntries(Object.entries(attrs).filter(([name]) => name !== "href"));
  return ["span", { ...rest, "data-ref-inert": "" }, ...children];
}

function decoratedInert(decorations: readonly Decoration[]): boolean {
  return decorations.some(
    (decoration) => (decoration.spec as { inertFile?: boolean }).inertFile === true,
  );
}

/** The pill's own DOM, or the inert span while its file has nowhere to open. */
export const refPillView: NodeViewConstructor = (node, view, _getPos, decorations): NodeView => {
  const inert = decoratedInert(decorations) && isFileHref(attrsOf(node).href);
  const { dom } = DOMSerializer.renderSpec(
    view.dom.ownerDocument,
    inert ? inertRefPillDOM(node) : refPillDOM(node),
  );
  return {
    dom,
    // Same pill, same rendering: keep the DOM. Anything else is rebuilt.
    update: (next, nextDecorations) =>
      next.sameMarkup(node) &&
      (decoratedInert(nextDecorations) && isFileHref(attrsOf(next).href)) === inert,
  };
};

export const refPillNodeView = $view(refPillSchema.node, () => refPillView);

export interface RefPillInput {
  href: string;
  label: string;
}

/**
 * One pill node per ref, each followed by a space text node, with the label
 * stored as given. Refs whose href is not a custom-protocol link are skipped.
 */
export function refPillNodes(schema: Schema, refs: readonly RefPillInput[]): PMNode[] {
  const type: NodeType | undefined = schema.nodes[REF_PILL];
  if (!type) return [];
  const nodes: PMNode[] = [];
  for (const ref of refs) {
    if (!CUSTOM_LINK_PROTOCOL_RE.test(ref.href)) continue;
    nodes.push(
      type.create({ href: ref.href, label: ref.label || ref.href, title: null, bare: false }),
      schema.text(" "),
    );
  }
  return nodes;
}

/**
 * Replace `[from, to)` with one pill per ref, each followed by a space, and
 * park the caret after the last space. The label is stored as given: no
 * Markdown parsing, so a backtick, `*` or `]` in a filename stays literal.
 * Refs whose href is not a custom-protocol link are skipped. Returns null when
 * nothing is left to insert.
 */
export function refPillsTransaction(
  state: EditorState,
  { from, to, refs }: { from: number; to: number; refs: readonly RefPillInput[] },
): Transaction | null {
  const nodes = refPillNodes(state.schema, refs);
  if (nodes.length === 0) return null;
  const tr = state.tr.replaceWith(from, to, nodes);
  const caret = from + nodes.reduce((size, node) => size + node.nodeSize, 0);
  tr.setSelection(TextSelection.create(tr.doc, caret));
  return tr.scrollIntoView();
}

export function insertRefPills(
  view: EditorView,
  range: { from: number; to: number; refs: readonly RefPillInput[] },
): boolean {
  const tr = refPillsTransaction(view.state, range);
  if (!tr) return false;
  view.dispatch(tr);
  return true;
}

export function insertRefPill(
  view: EditorView,
  { from, to, href, label }: { from: number; to: number } & RefPillInput,
): boolean {
  return insertRefPills(view, { from, to, refs: [{ href, label }] });
}

/**
 * Everything a Milkdown editor needs for pills, including paste and
 * trailing-space conversion of refs and app URLs (`milkdown-ref-input.ts`).
 * Register after `commonmark` and `customProtocolLinkSchema`.
 */
export const refPillPlugins: MilkdownPlugin[] = [
  refsRemovedCtx,
  appUrlRefCtx,
  refPillSchema,
  remarkBareRefs,
  refPillKeymap,
  refRemovalPlugin,
  refInputPlugin,
  refInputRule,
  refPillContextPlugin,
  refPillNodeView,
].flat();

/** Pill inputs for uploaded files: the filename is the label. */
export function uploadRefs(uploads: readonly { id: string; filename: string }[]): RefPillInput[] {
  return uploads.map((upload) => ({ href: `upload://${upload.id}`, label: upload.filename }));
}

/**
 * The Markdown a list of refs stores as, for a caller with no editor mounted:
 * `[label](href)` per ref, each followed by a space. Characters Markdown would
 * read as syntax are escaped, so the label comes back literal.
 */
export function refsMarkdown(refs: readonly RefPillInput[]): string {
  return refs
    .map((ref) => `[${(ref.label || ref.href).replace(/[\\[\]`*_<>]/g, "\\$&")}](${ref.href}) `)
    .join("");
}
