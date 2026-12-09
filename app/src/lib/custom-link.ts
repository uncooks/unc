import { parseStoredSeq } from "@/lib/pg-limits";
import {
  parseDocumentTaskRefSource,
  parseUncRef,
  type DocumentProposalUncRef,
  type UncRef,
} from "@/lib/unc-ref";

/** The one list. Everything below is derived from it, and so are the four
 *  consumers that import `CUSTOM_LINK_PROTOCOL_RE` — the Milkdown href
 *  sanitizer re-admission, markdown-it's `validateLink`, its `normalizeLink`
 *  bypass, and the click interceptor's `preventDefault` gate. A protocol
 *  missing from here renders as bare text in `MarkdownView` and as `href=""`
 *  in the editors, which looks live, loses its pill styling and reloads the
 *  page on click. Stored markdown stays correct, so nothing in lint, typecheck
 *  or vitest goes red. */
export const CUSTOM_LINK_PROTOCOLS = ["memory", "agent", "upload", "file", "unc", "user"] as const;

const PROTOCOL_ALT = CUSTOM_LINK_PROTOCOLS.join("|");

export const CUSTOM_LINK_PROTOCOL_RE = new RegExp(`^(?:${PROTOCOL_ALT}):\\/\\/`);

export type CustomLink =
  | { kind: "user"; userId: string }
  | { kind: "memory"; seq: number }
  | { kind: "agent"; identifier: string }
  | { kind: "upload"; uploadId: string }
  | { kind: "file"; path: string }
  | { kind: "documentProposal"; ref: DocumentProposalUncRef }
  | { kind: "unc"; ref: UncRef };

export function formatUserMentionLink(userId: string): string {
  if (!userId) throw new Error("A user mention needs a user id");
  return `user://${encodeURIComponent(userId)}`;
}

export function parseCustomLink(href: string): CustomLink | null {
  if (href.startsWith("user://")) {
    try {
      const encoded = href.slice(7);
      const userId = decodeURIComponent(encoded);
      return userId && formatUserMentionLink(userId) === href ? { kind: "user", userId } : null;
    } catch {
      return null;
    }
  }

  const documentSource = parseDocumentTaskRefSource(href);
  if (documentSource?.kind === "documentProposal") {
    return { kind: "documentProposal", ref: documentSource };
  }
  const uncRef = parseUncRef(href);
  if (uncRef) return { kind: "unc", ref: uncRef };

  // Sequences are bounded here, unlike a task `number` below. A seq is an
  // opaque handle rather than a name the user typed, so there is nothing worth
  // echoing in a "#N not found" drawer: an unstorable one is simply malformed,
  // and the malformed branch of the click handler reports it. Bounding here
  // also keeps `Memory #1e+21` out of user-facing copy and skips the retry
  // storm an out-of-range query would otherwise spin through.
  const memory = /^memory:\/\/(\d+)$/.exec(href);
  if (memory) {
    const seq = parseStoredSeq(memory[1] ?? "");
    return seq === null ? null : { kind: "memory", seq };
  }

  const agent = /^agent:\/\/(.+)$/.exec(href);
  if (agent) return { kind: "agent", identifier: agent[1] ?? "" };

  const upload = /^upload:\/\/([0-9a-f-]{36})$/.exec(href);
  if (upload) return { kind: "upload", uploadId: upload[1] ?? "" };

  const file = /^file:\/\/(.+)$/.exec(href);
  if (file) return { kind: "file", path: file[1] ?? "" };

  return null;
}

// ---------------------------------------------------------------------------
// Bare refs in prose.
//
// Both renderers autolink a ref that was written as plain text, and they share
// the rules below so they cannot disagree about where a ref ends. "The longest
// prefix `parseCustomLink` accepts" would have been the obvious rule and is
// unusable: agent and repository-file links accept every non-empty remainder, so the
// parser can never tell a trailing period from part of a path, and shrinking a
// candidate until it parses could turn a malformed memory ID into a link to a shorter ID.
// Character class decides the token; the parser only ever sees the whole thing.
//
// 1. Left boundary: the character before the protocol is absent or outside the
//    URL-scheme charset, so an extra letter or hyphen before a known scheme prevents a match.
// 2. Candidate: the maximal run of `CANDIDATE_CHAR` after `://`. `#`, `?`, `=`
//    and `&` are in the class because they are legal in a repo path and never
//    separate words mid-token.
// 3. Right boundary: the character that ended the run is end-of-string,
//    whitespace, or one of `TERMINATOR_CHARS`. Anything else rejects the WHOLE
//    match. This protects repository-file links: `parseCustomLink`
//    accepts every non-empty path, so otherwise a path like `src/a(b).ts` can link
//    to `src/a`, which is not a dead link but the wrong file. Rejecting
//    leaves the path as prose, and prose is the safe failure.
// 4. Trailing trim: strip trailing `.` and `?`. Both are legal mid-path, so
//    only the trim can tell a sentence from a path, and prose wins. `!` needs
//    no trim; rule 3 already stopped the run before it.
// 5. The trimmed candidate parses in full, or there is no link.
// ---------------------------------------------------------------------------

/** The URL-scheme charset, per rule 1. */
const SCHEME_CHAR_RE = /[A-Za-z0-9+.-]/;

/** Rule 2's candidate charset. */
const CANDIDATE_CHAR_RE = /[A-Za-z0-9/._~%+@#?=&-]/;

/** Rule 3. `!` is a terminator without being a candidate character, or
 *  a valid memory reference followed by `!` would otherwise be rejected. */
const TERMINATOR_CHARS = new Set([",", ";", ":", "!", ")", "]", "}", ">", '"', "'", "`"]);

export interface CustomLinkMatch {
  /** The href, verbatim — what both the `href` attribute and the label carry. */
  href: string;
  index: number;
  length: number;
}

const PROTOCOL_AT_RE = new RegExp(`(?:${PROTOCOL_ALT}):\\/\\/`, "y");

/** A bare custom link starting exactly at `index`, or null. */
export function matchCustomLinkAt(text: string, index: number): CustomLinkMatch | null {
  PROTOCOL_AT_RE.lastIndex = index;
  const prefix = PROTOCOL_AT_RE.exec(text);
  if (!prefix) return null;

  const before = index > 0 ? (text[index - 1] ?? "") : "";
  if (before !== "" && SCHEME_CHAR_RE.test(before)) return null;

  const bodyStart = index + prefix[0].length;
  let end = bodyStart;
  while (end < text.length && CANDIDATE_CHAR_RE.test(text[end] ?? "")) end++;

  if (end < text.length) {
    const terminator = text[end] ?? "";
    if (!/\s/.test(terminator) && !TERMINATOR_CHARS.has(terminator)) return null;
  }

  let stop = end;
  while (stop > bodyStart) {
    const last = text[stop - 1] ?? "";
    if (last !== "." && last !== "?") break;
    stop--;
  }

  const href = text.slice(index, stop);
  if (!parseCustomLink(href)) return null;
  return { href, index, length: stop - index };
}

/** Every bare custom link in a run of text, left to right, non-overlapping. */
export function findCustomLinks(text: string): CustomLinkMatch[] {
  const matches: CustomLinkMatch[] = [];
  const scan = new RegExp(`(?:${PROTOCOL_ALT}):\\/\\/`, "g");
  let found = scan.exec(text);
  while (found !== null) {
    const match = matchCustomLinkAt(text, found.index);
    if (match) {
      matches.push(match);
      scan.lastIndex = match.index + match.length;
    }
    found = scan.exec(text);
  }
  return matches;
}

/** Whether Markdown carries a custom link a reader can click — written as a
 *  Markdown link, or bare in prose, since both render as one. Derived from the
 *  same list as the recognition regex — a second hand-written copy is how a new
 *  protocol renders as truncated plain text in the ask_user panel while working
 *  everywhere else. */
const CUSTOM_MARKDOWN_LINK_RE = new RegExp(`\\]\\((?:${PROTOCOL_ALT}):\\/\\/`);

export function containsCustomLink(markdown: string): boolean {
  return CUSTOM_MARKDOWN_LINK_RE.test(markdown) || findCustomLinks(markdown).length > 0;
}
