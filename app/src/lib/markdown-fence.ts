/** A backtick fence longer than any backtick run in `content`, so the content cannot close it. */
export function markdownFence(content: string): string {
  const longest = (content.match(/`+/g) ?? []).reduce(
    (length, run) => Math.max(length, run.length),
    0,
  );
  return "`".repeat(Math.max(3, longest + 1));
}
