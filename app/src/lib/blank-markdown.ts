/**
 * Whether serialised editor Markdown says nothing. remark encodes a space at a
 * paragraph edge as `&#x20;` and a non-breaking space as `&#xA0;`, so a value
 * of only spaces can serialise to entities that `trim()` alone keeps.
 */
export function isBlankMarkdown(markdown: string): boolean {
  return (
    markdown
      .replace(/&#x(?:20|a0);|&#(?:32|160);|&nbsp;/gi, " ")
      .replace(/ /g, " ")
      .trim() === ""
  );
}
