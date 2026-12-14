/**
 * One upload ref in Markdown text. `start`/`end` cover only the URL,
 * not the whole Markdown link, so a rewrite keeps what
 * surrounds it: the `[label](…)` of a link, a link title, or nothing for a
 * bare ref. `id` is lowercase.
 */
export interface UploadRefRange {
  start: number;
  end: number;
  id: string;
}

/**
 * The URL of every upload ref an editor or an agent writes:
 * Supports Markdown links with or without a title and bare refs.
 * The lookbehind refuses a ref embedded inside another URL;
 * the lookahead refuses a longer ID.
 */
const UPLOAD_REF_RE =
  /(?<![\w./:-])upload:\/\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?![\w-])/gi;

/** Every upload ref in `text`, in order. See `UPLOAD_REF_RE` for the forms. */
export function uploadRefRanges(text: string): UploadRefRange[] {
  const ranges: UploadRefRange[] = [];
  for (const match of text.matchAll(UPLOAD_REF_RE)) {
    const id = match[1];
    if (id === undefined) continue;
    ranges.push({ start: match.index, end: match.index + match[0].length, id: id.toLowerCase() });
  }
  return ranges;
}

/** Every upload id referenced in `text`, lowercase, in order of appearance. */
export function extractUploadIds(text: string): string[] {
  return uploadRefRanges(text).map((range) => range.id);
}
