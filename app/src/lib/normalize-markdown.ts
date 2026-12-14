// Normalize markdown coming out of Milkdown's serializer when the input was
// typed on iOS Safari's contenteditable. iPad inserts U+00A0, <br>, and other
// artifacts that the serializer dutifully escapes (`&#x20;`, `<br />`, `\_`)
// but the parser doesn't fully reverse on next mount, so the literal escapes
// surface in the editor. We undo them at save time.
//
// WebKit also silently swaps regular spaces for U+00A0 in many cases (see
// webkit.org/b/14862, core.trac.wordpress.org/ticket/26842): trailing/leading
// spaces, double spaces, and edges of formatted spans. We collapse those back
// to regular spaces — intentional nbsp on a touch device is vanishingly rare,
// and any user who really wants one can re-insert it from the formatting menu.

const HARD_BREAK_HTML = /<br\s*\/?>/gi;
const NUMERIC_ENTITY_HEX = /&#x([0-9a-fA-F]+);/g;
const NUMERIC_ENTITY_DEC = /&#(\d+);/g;
const NBSP_NAMED_ENTITY = /&nbsp;/g;
// CommonMark-escapable ASCII punctuation: 0x21-0x2F, 0x3A-0x40, 0x5B-0x60, 0x7B-0x7E
const BACKSLASH_ESCAPE = /\\([!-/:-@[-`{-~])/g;
const NBSP_CHAR = / /g;

export function normalizeMarkdown(s: string): string {
  return s
    .replace(HARD_BREAK_HTML, "\n")
    .replace(NUMERIC_ENTITY_HEX, (m, hex: string) => {
      const cp = parseInt(hex, 16);
      return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    })
    .replace(NUMERIC_ENTITY_DEC, (m, dec: string) => {
      const cp = parseInt(dec, 10);
      return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    })
    .replace(NBSP_NAMED_ENTITY, " ")
    .replace(BACKSLASH_ESCAPE, "$1")
    .replace(NBSP_CHAR, " ");
}

const STRIPPED_BACKSLASH = /\\(?=[!-/:-@[-`{-~])/g;
const DECODED_ENTITY = /&#x[0-9a-fA-F]+;|&#\d+;|&nbsp;/g;

/**
 * Text that `normalizeMarkdown` turns back into `s`, for resending
 * already-stored Markdown through an input that normalizes. Text that already
 * survives goes out unchanged; otherwise only what normalization would rewrite
 * is escaped: a backslash before punctuation, the `>` of a `<br>`, the `;` of an
 * entity. A U+00A0 has no escape: check `normalizeMarkdown(result) === s`
 * before relying on it.
 */
export function escapeForNormalizeMarkdown(s: string): string {
  if (normalizeMarkdown(s) === s) return s;
  return s
    .replace(STRIPPED_BACKSLASH, "\\\\")
    .replace(HARD_BREAK_HTML, (match) => `${match.slice(0, -1)}\\>`)
    .replace(DECODED_ENTITY, (match) => `${match.slice(0, -1)}\\;`);
}
