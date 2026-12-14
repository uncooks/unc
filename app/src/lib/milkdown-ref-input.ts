import type { UrlPolicy } from "@/lib/tenant-host";
import { InputRule } from "@milkdown/kit/prose/inputrules";
import type { Mark, Node as PMNode, Schema } from "@milkdown/kit/prose/model";
import {
  type EditorState,
  Plugin,
  PluginKey,
  TextSelection,
  type Transaction,
} from "@milkdown/kit/prose/state";
import type { EditorView } from "@milkdown/kit/prose/view";
import { $ctx, $inputRule, $prose } from "@milkdown/kit/utils";
import { appUrlToUncRef, type DocumentRevisionLookup } from "@/lib/app-url-ref";
import { CUSTOM_LINK_PROTOCOL_RE, findCustomLinks, parseCustomLink } from "@/lib/custom-link";
import { REF_PILL } from "@/lib/ref-pill-node";

/**
 * Pasted or typed refs become pills.
 *
 * - A recognized custom ref always converts.
 * - An app URL for a task or document in the editor's account converts to its
 *   canonical entity ref. Conversion needs the account slug and origin, which
 *   MilkdownEditor sets through {@link appUrlRefCtx}; without them app URLs
 *   stay as text.
 * - A document revision URL names the revision by id and its ref needs the
 *   version, so the URL is inserted as text, looked up, and replaced by a pill
 *   if the text is still there when the answer arrives. A failed lookup leaves
 *   the text.
 *
 * Code blocks and inline code are never converted.
 */

export interface AppUrlRefContext {
  policy: UrlPolicy;
  accountSlug: string;
  /** The revision's canonical ref, or null when it cannot be resolved. */
  resolveRevision: (lookup: DocumentRevisionLookup) => Promise<string | null>;
}

/** A getter, so a project query that settles after the editor mounts still applies. */
export type AppUrlRefContextReader = () => AppUrlRefContext | null;

export const appUrlRefCtx = $ctx<AppUrlRefContextReader, "appUrlRef">(() => null, "appUrlRef");

type Conversion =
  | { kind: "pill"; href: string }
  | { kind: "revision"; lookup: DocumentRevisionLookup };

/** What `href` converts to, or null when it stays as it is. */
export function convertHref(href: string, context: AppUrlRefContext | null): Conversion | null {
  if (CUSTOM_LINK_PROTOCOL_RE.test(href)) {
    return parseCustomLink(href) ? { kind: "pill", href } : null;
  }
  if (!context) return null;
  const ref = appUrlToUncRef(href, context);
  if (!ref) return null;
  return ref.kind === "ref"
    ? { kind: "pill", href: ref.href }
    : { kind: "revision", lookup: ref.lookup };
}

export interface RefToken {
  index: number;
  length: number;
  /** The text as written: a custom ref, or an app URL. */
  text: string;
  conversion: Conversion;
}

const APP_URL_RE = /https?:\/\/[^\s<>"'`]+/g;
/** Characters a sentence puts after a URL. Same rule as bare custom refs: prose wins. */
const URL_TRAILING_RE = /[.,;:!?)\]}]+$/;
const SCHEME_CHAR_RE = /[A-Za-z0-9+.-]/;

/** Every convertible ref or app URL in `text`, left to right, non-overlapping. */
export function findRefTokens(text: string, context: AppUrlRefContext | null): RefToken[] {
  const tokens: RefToken[] = findCustomLinks(text).map((match) => ({
    index: match.index,
    length: match.length,
    text: match.href,
    conversion: { kind: "pill", href: match.href },
  }));
  if (context) {
    for (const found of text.matchAll(APP_URL_RE)) {
      const index = found.index;
      const before = index > 0 ? (text[index - 1] ?? "") : "";
      if (before !== "" && SCHEME_CHAR_RE.test(before)) continue;
      const url = found[0].replace(URL_TRAILING_RE, "");
      const conversion = convertHref(url, context);
      if (conversion) tokens.push({ index, length: url.length, text: url, conversion });
    }
  }
  tokens.sort((a, b) => a.index - b.index);
  const out: RefToken[] = [];
  for (const token of tokens) {
    const last = out[out.length - 1];
    if (!last || token.index >= last.index + last.length) out.push(token);
  }
  return out;
}

function pillNode(
  schema: Schema,
  href: string,
  label: string,
  bare: boolean,
  title: string | null = null,
): PMNode | null {
  const type = schema.nodes[REF_PILL];
  if (!type || !CUSTOM_LINK_PROTOCOL_RE.test(href)) return null;
  return type.create({
    href,
    label: bare ? href : label || href,
    title: bare ? null : title,
    bare,
  });
}

function isCode(mark: Mark): boolean {
  return mark.type.spec.code === true;
}

function linkMark(node: PMNode): Mark | undefined {
  return node.marks.find((mark) => mark.type.name === "link");
}

type PendingInput = Omit<PendingRevision, "id">;

interface Edit {
  from: number;
  to: number;
  /** Replace the range with this pill. */
  pill?: PMNode;
  /** Drop this link mark from the range, leaving its text for a revision lookup. */
  unlink?: Mark;
}

/**
 * Convert the refs and app URLs whose text overlaps `from..to` in `tr.doc`:
 * link marks become one pill per link, bare text tokens become bare pills.
 * Returns the revision URLs left to look up, in `tr`'s final coordinates.
 */
export function convertRange(
  tr: Transaction,
  from: number,
  to: number,
  context: AppUrlRefContext | null,
): PendingInput[] {
  const doc = tr.doc;
  const schema = doc.type.schema;
  const edits: Edit[] = [];
  const pending: PendingInput[] = [];
  doc.nodesBetween(from, to, (block, blockPos) => {
    if (block.type.spec.code) return false;
    if (!block.isTextblock) return true;
    let pos = blockPos + 1;
    for (let i = 0; i < block.childCount; i++) {
      const node = block.child(i);
      const nodeFrom = pos;
      pos += node.nodeSize;
      if (!node.isText) continue;
      const link = linkMark(node);
      if (!link) {
        if (node.marks.some(isCode) || pos <= from || nodeFrom >= to) continue;
        for (const token of findRefTokens(node.text ?? "", context)) {
          const tokenFrom = nodeFrom + token.index;
          const tokenTo = tokenFrom + token.length;
          if (tokenTo <= from || tokenFrom >= to) continue;
          if (token.conversion.kind === "revision") {
            pending.push({
              from: tokenFrom,
              to: tokenTo,
              url: token.text,
              lookup: token.conversion.lookup,
            });
            continue;
          }
          const pill = pillNode(schema, token.conversion.href, "", true);
          if (pill) edits.push({ from: tokenFrom, to: tokenTo, pill });
        }
        continue;
      }
      // One link is the run of text nodes sharing its mark. A label with
      // formatting (any mark beside the link) stays a link mark, as the
      // Markdown parser leaves it, so its formatting and title survive.
      let label = node.text ?? "";
      let formatted = node.marks.length > 1;
      while (i + 1 < block.childCount) {
        const next = block.child(i + 1);
        if (!next.isText || !link.isInSet(next.marks)) break;
        label += next.text ?? "";
        formatted ||= next.marks.length > 1;
        pos += next.nodeSize;
        i++;
      }
      if (formatted || pos <= from || nodeFrom >= to) continue;
      const href = typeof link.attrs.href === "string" ? link.attrs.href : "";
      const title =
        typeof link.attrs.title === "string" && link.attrs.title ? link.attrs.title : null;
      const conversion = convertHref(href, context);
      if (conversion?.kind === "pill") {
        const pill = pillNode(schema, conversion.href, label, label === href, title);
        if (pill) edits.push({ from: nodeFrom, to: pos, pill });
      } else if (conversion?.kind === "revision" && label === href) {
        edits.push({ from: nodeFrom, to: pos, unlink: link });
        pending.push({ from: nodeFrom, to: pos, url: href, lookup: conversion.lookup });
      }
    }
    return false;
  });
  const firstStep = tr.steps.length;
  // Right to left, so each edit's positions are still those of `doc`.
  for (const edit of edits.sort((a, b) => b.from - a.from)) {
    if (edit.pill) tr.replaceWith(edit.from, edit.to, edit.pill);
    else if (edit.unlink) tr.removeMark(edit.from, edit.to, edit.unlink);
  }
  const mapping = tr.mapping.slice(firstStep);
  return pending.map((entry) => ({
    ...entry,
    from: mapping.map(entry.from, 1),
    to: mapping.map(entry.to, -1),
  }));
}

interface PendingRevision {
  id: number;
  from: number;
  to: number;
  url: string;
  lookup: DocumentRevisionLookup;
}

interface RefInputMeta {
  add?: PendingInput[];
  done?: number;
}

const refInputKey = new PluginKey<PendingRevision[]>("UNC_REF_INPUT");

/** The span of `doc` that `trs` wrote to, in the final document's coordinates. */
function changedRange(trs: readonly Transaction[]): { from: number; to: number } | null {
  let from = Number.POSITIVE_INFINITY;
  let to = Number.NEGATIVE_INFINITY;
  trs.forEach((tr, trIndex) => {
    const later = trs.slice(trIndex + 1);
    tr.mapping.maps.forEach((map, index) => {
      const rest = tr.mapping.slice(index + 1);
      map.forEach((_oldStart, _oldEnd, newStart, newEnd) => {
        let start = rest.map(newStart, -1);
        let end = rest.map(newEnd, 1);
        for (const next of later) {
          start = next.mapping.map(start, -1);
          end = next.mapping.map(end, 1);
        }
        from = Math.min(from, start);
        to = Math.max(to, end);
      });
    });
  });
  return from <= to ? { from, to } : null;
}

function hasLink(doc: PMNode, from: number, to: number): boolean {
  const link = doc.type.schema.marks.link;
  return link !== undefined && doc.rangeHasMark(from, to, link);
}

/** Swap a looked-up revision URL for its pill, if the URL text is still there. */
function finishRevision(view: EditorView, pending: PendingRevision, ref: string | null): void {
  const current = refInputKey.getState(view.state)?.find((entry) => entry.id === pending.id);
  if (!current) return;
  const tr = view.state.tr.setMeta(refInputKey, { done: pending.id } satisfies RefInputMeta);
  const pill = ref === null ? null : pillNode(view.state.schema, ref, "", true);
  if (
    pill &&
    current.to <= tr.doc.content.size &&
    tr.doc.textBetween(current.from, current.to) === current.url &&
    !hasLink(tr.doc, current.from, current.to)
  ) {
    tr.replaceWith(current.from, current.to, pill);
  }
  view.dispatch(tr);
}

/**
 * Paste conversion plus the revision lookups that paste and typing start.
 *
 * Milkdown's clipboard plugin answers `handlePaste` itself, so ProseMirror's
 * `transformPasted` never sees a plain-text paste. The DOM paste event comes
 * first on every path, so it marks the paste, and `appendTransaction` converts
 * whatever range the paste wrote.
 */
export const refInputPlugin = $prose((ctx) => {
  let nextId = 1;
  let pasting = false;
  const readContext = () => ctx.get(appUrlRefCtx.key)();
  return new Plugin<PendingRevision[]>({
    key: refInputKey,
    state: {
      init: () => [],
      apply: (tr, value) => {
        let next = value;
        if (tr.docChanged) {
          next = next.flatMap((entry) => {
            const from = tr.mapping.map(entry.from, 1);
            const to = tr.mapping.map(entry.to, -1);
            return to > from ? [{ ...entry, from, to }] : [];
          });
        }
        const meta = tr.getMeta(refInputKey) as RefInputMeta | undefined;
        if (meta?.done !== undefined) next = next.filter((entry) => entry.id !== meta.done);
        if (meta?.add && meta.add.length > 0) {
          next = [...next, ...meta.add.map((entry) => ({ ...entry, id: nextId++ }))];
        }
        return next;
      },
    },
    appendTransaction: (trs, _oldState, newState) => {
      if (!pasting) return null;
      const written = trs.filter((tr) => tr.docChanged);
      if (written.length === 0) return null;
      pasting = false;
      const range = changedRange(written);
      if (!range || newState.selection.$from.parent.type.spec.code) return null;
      const tr = newState.tr;
      const add = convertRange(tr, range.from, range.to, readContext());
      if (add.length > 0) tr.setMeta(refInputKey, { add } satisfies RefInputMeta);
      return tr.docChanged || add.length > 0 ? tr : null;
    },
    props: {
      handleDOMEvents: {
        paste: () => {
          pasting = true;
          // The paste dispatches inside this event. Anything later is not it.
          setTimeout(() => {
            pasting = false;
          }, 0);
          return false;
        },
      },
    },
    view: () => {
      const started = new Set<number>();
      let destroyed = false;
      return {
        update: (view) => {
          const context = readContext();
          for (const pending of refInputKey.getState(view.state) ?? []) {
            if (started.has(pending.id)) continue;
            started.add(pending.id);
            const lookup = context
              ? context.resolveRevision(pending.lookup).catch(() => null)
              : Promise.resolve(null);
            void lookup.then((ref) => {
              if (!destroyed) finishRevision(view, pending, ref);
            });
          }
        },
        destroy: () => {
          destroyed = true;
        },
      };
    },
  });
});

/**
 * The input rule's transaction for `match`, or null to let the space through
 * untouched. `typedFrom..end` is where the typed space goes; the token ends at
 * `typedFrom`. A text input longer than the space (`insertText("a b ")`, an
 * IME commit) puts part of the token in the input rather than in `state.doc`;
 * that input goes through as typed.
 */
export function refInputRuleTransaction(
  state: EditorState,
  token: string,
  typedFrom: number,
  end: number,
  context: AppUrlRefContext | null,
): Transaction | null {
  const tokenFrom = typedFrom - token.length;
  if (tokenFrom < 0 || typedFrom > end) return null;
  if (state.doc.textBetween(tokenFrom, typedFrom, undefined, "\ufffc") !== token) return null;
  if (hasLink(state.doc, tokenFrom, typedFrom)) return null;
  const first = findRefTokens(token, context)[0];
  if (first?.index !== 0) return null;
  const tokenTo = tokenFrom + first.length;
  const tr = state.tr.insertText(" ", typedFrom, end);
  if (first.conversion.kind === "revision") {
    const add: PendingInput = {
      from: tokenFrom,
      to: tokenTo,
      url: first.text,
      lookup: first.conversion.lookup,
    };
    return tr.setMeta(refInputKey, { add: [add] } satisfies RefInputMeta);
  }
  const pill = pillNode(state.schema, first.conversion.href, "", true);
  if (!pill) return null;
  tr.replaceWith(tokenFrom, tokenTo, pill);
  return tr.setSelection(TextSelection.create(tr.doc, tr.mapping.map(end)));
}

/** A token is a run of non-space text; `￼` is how an inline atom reads. */
const TRAILING_SPACE_RE = /(?:^|[\s￼])([^\s￼]+)\s$/;

export const refInputRule = $inputRule(
  (ctx) =>
    new InputRule(
      TRAILING_SPACE_RE,
      (state, match, start, end) => {
        const token = match[1];
        if (!token) return null;
        const typedFrom = start + match[0].length - 1;
        return refInputRuleTransaction(state, token, typedFrom, end, ctx.get(appUrlRefCtx.key)());
      },
      { inCodeMark: false },
    ),
);
