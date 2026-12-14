import { type EditorState, Plugin, PluginKey, type Transaction } from "@milkdown/kit/prose/state";
import { Decoration, DecorationSet } from "@milkdown/kit/prose/view";
import { $prose } from "@milkdown/kit/utils";
import { type RefPillInput, refPillNodes } from "@/lib/milkdown-ref-pill";

/**
 * Pending upload pills. A file in flight shows at the caret (or at a
 * reservation, see `UploadPlaceholderState`) as a pill with a
 * spinner and its filename. The pill is a widget decoration held in plugin
 * state, so the document, its Markdown and `onChange` never contain it. When
 * the upload returns, the real upload pill goes in at the widget's
 * position and the widget goes away.
 */

const SVG_NS = "http://www.w3.org/2000/svg";
/** Lucide `Loader2`, the icon `Spinner` draws. */
const SPINNER_PATH = "M21 12a9 9 0 1 1-6.219-8.56";

export interface UploadPlaceholder {
  /** Unique across editors; also the creation order. */
  id: number;
  pos: number;
  label: string;
}

/**
 * `reservation` is where the next batch of pending pills goes instead of the
 * caret: the slash menu's Upload file records the `/` position before the file
 * picker opens, because the caret cannot be trusted across the picker (a tap
 * can move it, and a mobile browser restores focus on its own terms). Mapped
 * like a placeholder; the next `add` consumes it.
 */
interface UploadPlaceholderState {
  entries: UploadPlaceholder[];
  reservation: number | null;
}

type Meta =
  | { type: "add"; at: number; placeholders: readonly { id: number; label: string }[] }
  | { type: "remove"; id: number; inserted?: { at: number; end: number } }
  | { type: "reserve"; at: number }
  | { type: "release" };

export const uploadPlaceholderKey = new PluginKey<UploadPlaceholderState>("uncUploadPlaceholder");

const EMPTY_STATE: UploadPlaceholderState = { entries: [], reservation: null };

// Module-wide, so an id never repeats between editors or across a remount and
// a later id always means a later placeholder.
let nextId = 1;

/** A position mapped through `tr`, left of text inserted at it; null once an edit deletes across it. */
function mapPosition(tr: Transaction, pos: number): number | null {
  if (!tr.docChanged) return pos;
  const mapped = tr.mapping.mapResult(pos, -1);
  return mapped.deletedAcross ? null : mapped.pos;
}

function applyMeta(state: UploadPlaceholderState, tr: Transaction): UploadPlaceholderState {
  // A placeholder keeps to the left of text inserted at its position (assoc
  // -1), so typing right after a drop goes after the pill. It goes when an edit
  // deletes across it: a select-all delete or a value swap. A reservation
  // follows the same rule.
  let entries = state.entries.flatMap((entry) => {
    const pos = mapPosition(tr, entry.pos);
    return pos === null ? [] : [{ ...entry, pos }];
  });
  const reservation = state.reservation === null ? null : mapPosition(tr, state.reservation);
  const meta = tr.getMeta(uploadPlaceholderKey) as Meta | undefined;
  if (!meta) return { entries, reservation };
  if (meta.type === "reserve") return { entries, reservation: tr.mapping.map(meta.at, -1) };
  if (meta.type === "release") return { entries, reservation: null };
  if (meta.type === "add") {
    const at = tr.mapping.map(meta.at, -1);
    return {
      entries: [...entries, ...meta.placeholders.map(({ id, label }) => ({ id, label, pos: at }))],
      reservation: null,
    };
  }
  entries = entries.filter((entry) => entry.id !== meta.id);
  const { inserted } = meta;
  if (!inserted) return { entries, reservation };
  // Placeholders created after this one at the same spot belong after its
  // pill, from this batch or any other, so the pills keep creation order
  // whichever file lands first.
  return {
    entries: entries.map((entry) =>
      entry.pos === inserted.at && entry.id > meta.id ? { ...entry, pos: inserted.end } : entry,
    ),
    reservation,
  };
}

function placeholderDOM(label: string): HTMLElement {
  const pill = document.createElement("span");
  pill.className = "md-ref md-ref-pending";
  pill.setAttribute("data-ref-kind", "upload");
  pill.setAttribute("data-testid", "prose-upload-pending");
  pill.setAttribute("contenteditable", "false");
  pill.setAttribute("aria-busy", "true");
  pill.title = "Uploading…";
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "md-ref-icon");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", SPINNER_PATH);
  svg.append(path);
  const text = document.createElement("span");
  text.className = "md-ref-label";
  text.textContent = label;
  pill.append(svg, text);
  return pill;
}

/** The plugin itself, for a plain `EditorState` in tests. */
export function uploadPlaceholderPlugin(): Plugin<UploadPlaceholderState> {
  return new Plugin<UploadPlaceholderState>({
    key: uploadPlaceholderKey,
    state: {
      init: () => EMPTY_STATE,
      apply: (tr, current) => applyMeta(current, tr),
    },
    props: {
      decorations(state) {
        const entries = uploadPlaceholders(state);
        if (entries.length === 0) return null;
        return DecorationSet.create(
          state.doc,
          entries.map((entry) =>
            Decoration.widget(entry.pos, () => placeholderDOM(entry.label), {
              // Negative keeps the widget left of the caret; ascending ids
              // order widgets that share a position.
              side: entry.id - Number.MAX_SAFE_INTEGER,
              key: `upload-placeholder-${String(entry.id)}`,
            }),
          ),
        );
      },
      // The empty-field prompt hides on this: the document is still empty.
      attributes(state): Record<string, string> {
        return uploadPlaceholders(state).length > 0 ? { "data-upload-pending": "" } : {};
      },
    },
  });
}

export const uploadPlaceholderProse = $prose(() => uploadPlaceholderPlugin());

export function uploadPlaceholders(state: EditorState): UploadPlaceholder[] {
  return (uploadPlaceholderKey.getState(state) ?? EMPTY_STATE).entries;
}

/** Where the next pending pills go when they must not follow the caret. */
export function uploadReservation(state: EditorState): number | null {
  return (uploadPlaceholderKey.getState(state) ?? EMPTY_STATE).reservation;
}

/** Reserve the caret's position for the next `addUploadPlaceholders`. Changes no content. */
export function reserveUploadPosition(state: EditorState): Transaction {
  const meta: Meta = { type: "reserve", at: state.selection.from };
  return state.tr.setMeta(uploadPlaceholderKey, meta).setMeta("addToHistory", false);
}

/** Drop the reservation: the picker closed without files. Null when there is none. */
export function releaseUploadReservation(state: EditorState): Transaction | null {
  if (uploadReservation(state) === null) return null;
  const meta: Meta = { type: "release" };
  return state.tr.setMeta(uploadPlaceholderKey, meta).setMeta("addToHistory", false);
}

/**
 * One placeholder per label, in label order: at the reservation when there is
 * one (consuming it), otherwise at the caret. Changes no content.
 */
export function addUploadPlaceholders(
  state: EditorState,
  labels: readonly string[],
): { tr: Transaction; ids: number[] } {
  const placeholders = labels.map((label) => ({ id: nextId++, label }));
  const at = uploadReservation(state) ?? state.selection.from;
  const meta: Meta = { type: "add", at, placeholders };
  const tr = state.tr.setMeta(uploadPlaceholderKey, meta).setMeta("addToHistory", false);
  return { tr, ids: placeholders.map((placeholder) => placeholder.id) };
}

/**
 * Settle placeholder `id`: with a ref, the pill and a space go in at its
 * position; with null it just goes. Null when the placeholder is gone.
 * `inserted` is false when the ref could not be placed there, and the caller
 * inserts it some other way.
 */
export function resolveUploadPlaceholder(
  state: EditorState,
  id: number,
  ref: RefPillInput | null,
): { tr: Transaction; inserted: boolean } | null {
  const entry = uploadPlaceholders(state).find((candidate) => candidate.id === id);
  if (!entry) return null;
  const tr = state.tr;
  if (ref) {
    const nodes = refPillNodes(state.schema, [ref]);
    const $pos = state.doc.resolve(entry.pos);
    if (nodes.length > 0 && $pos.parent.inlineContent) {
      tr.insert(entry.pos, nodes);
      // A parent that takes no pill (a code block) gets split around a new
      // paragraph, so the insert spans more than the nodes. The mapped
      // bounds are where it actually went.
      const inserted = {
        at: tr.mapping.map(entry.pos, -1),
        end: tr.mapping.map(entry.pos, 1),
      };
      const meta: Meta = { type: "remove", id, inserted };
      return { tr: tr.setMeta(uploadPlaceholderKey, meta), inserted: true };
    }
  }
  const meta: Meta = { type: "remove", id };
  return {
    tr: tr.setMeta(uploadPlaceholderKey, meta).setMeta("addToHistory", false),
    inserted: false,
  };
}
