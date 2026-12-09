/**
 * Shared vocabulary for the global (⌘K) search palette: the entity groups, and
 * the snippet-highlight encoding that `search.everything` emits and the palette
 * renders.
 *
 * Lives in `lib/` rather than in the router because the client needs both the
 * group list (for the filter chips) and the sentinels (to build `<mark>`s) —
 * importing them from `server/trpc/routers/search` would drag server-only code
 * into the browser bundle.
 */

/**
 * The entity groups the palette can search, in the order the segmented control
 * and the result sections both render: task-owned content first, then chat and
 * memory, then the two config groups.
 *
 * Tasks come in two groups, not one. `backlog` is every task still in play;
 * `archive` is the `completed`/`cancelled` ones (`ARCHIVED_TASK_STATUSES` —
 * `failed` stays in the backlog, since an errored task is surfaced rather than
 * filed away). Splitting them is what keeps a wall of finished work from
 * burying the task you are actually looking for: they rank in separate
 * populations and get separate row caps, so a done match can never take a live
 * task's slot.
 */
export const SEARCH_GROUPS = [
  "backlog",
  "archive",
  "document",
  "message",
  "memory",
  "workflow",
  "role",
] as const;
export type SearchGroup = (typeof SEARCH_GROUPS)[number];

/** Longest query `search.everything` accepts. Every word becomes two bound
 *  tsquery calls, so the cap bounds the generated SQL as well as the input. */
export const SEARCH_QUERY_MAX_CHARS = 256;

/**
 * `ts_headline` wraps matched lexemes in these markers. C0 control characters
 * are used deliberately: they cannot occur in the source prose, so splitting on
 * them can never produce a false highlight, and unlike the `<b>` default they
 * carry no markup — the client builds real `<mark>` elements from the split
 * instead of injecting server-produced HTML into the DOM.
 */
export const HL_START = "";
export const HL_STOP = "";

/** Matches one highlighted run, capturing its inner text. */
const HL_RE = new RegExp(`${HL_START}(.*?)${HL_STOP}`, "gs");

/**
 * Splits a `ts_headline` snippet into alternating plain/highlighted segments.
 * `String.split` with a capturing group yields plain text at EVEN indices and
 * the captured (highlighted) text at ODD ones, which is exactly the shape the
 * renderer maps over.
 *
 * Returns `[]` for an empty snippet so callers can drop the whole line rather
 * than render an empty element (Postgres returns '' when the document is empty,
 * and a headline of an empty document is not worth a row of vertical space).
 */
export function splitHighlight(snippet: string): { text: string; hit: boolean }[] {
  if (snippet === "") return [];
  return snippet
    .split(HL_RE)
    .map((text, i) => ({ text, hit: i % 2 === 1 }))
    .filter((p) => p.text !== "");
}
