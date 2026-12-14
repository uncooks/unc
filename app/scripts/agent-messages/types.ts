/**
 * The shape of the agent-message catalogue.
 *
 * Metadata (what a message is, who sends it, who reads it, what fires it) is
 * hand-written. Message TEXT never is: every `text` field holds the return
 * value of the real exported formatter, so the catalogue cannot drift from the
 * code by transcription.
 */

/** One conditional in a formatter's own source. */
export interface Branch {
  /** Per-symbol id, `B1`, `B2`, ... */
  id: string;
  /** The condition, in words. */
  when: string;
  /** `#symbol` within the entry module; the branch condition is described by `when`. */
  source: string;
}

/** A branch that changes the message's shape, rendered in full. */
export interface Variant {
  /**
   * JSON preserves exact bytes when a literal block is impossible: document
   * normalization would alter it, or it carries an upload or artifact ref,
   * which document writes refuse.
   */
  byteEncoding?: "json";
  /** Exact shared-seed fields rendered by this sample; several when their output is identical. */
  loopFields?: string[];
  label: string;
  when: string;
  covers: string[];
  text: string;
}

/** An additive clause, rendered once with the condition that produces it. */
export interface Fragment {
  label: string;
  when: string;
  covers: string[];
  text: string;
}

/**
 * A branch with no renderable block.
 *
 * Some branches exist only because an interpolation at end of line can be
 * empty, so the return value ends in a space. `normalizeDocumentBody` strips
 * that, which means such a value cannot be shown verbatim inside the document
 * at all. Trimming it into a block would print something the formatter never
 * returns, so the bytes are DESCRIBED here instead, with the trailing space
 * written as `·`, and `reachability` records whether any caller can even
 * produce the state.
 */
export interface BranchNote {
  covers: string[];
  reachability: "unreachable" | "degenerate";
  /** The caller contract that decides it, with a file and symbol reference. */
  why: string;
  /**
   * The formatter's COMPLETE return value for this branch, as a call — never
   * a hand-written excerpt. The renderer marks the trailing whitespace; an
   * excerpt would print bytes the function never returns, which is the same
   * lie a trimmed block would tell.
   */
  exactReturn: string;
}

/** A code-to-string map, rendered as a table instead of N one-line blocks. */
export interface VariantTable {
  header: [string, string];
  rows: [string, string][];
  covers: string[];
}

export interface Entry {
  symbol: string;
  /** Owning module file name, e.g. `delivery.ts`. */
  module: string;
  /** False for `finding-decision-guidance.ts` and `replanning.ts`. */
  onBarrel: boolean;
  what: string;
  /** Call sites, as `path/to/file.ts`. */
  senders: string[];
  recipient: string;
  trigger: string;
  branches: Branch[];
  variants: Variant[];
  fragments?: Fragment[];
  branchNotes?: BranchNote[];
  table?: VariantTable;
  notes?: string[];
}

export interface Group {
  /** Anchor slug for the table of contents. */
  slug: string;
  title: string;
  blurb: string;
  entries: Entry[];
}
