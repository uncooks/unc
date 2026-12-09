/**
 * Mask fenced code blocks (triple-backtick) and inline backtick spans with
 * equivalent-length whitespace so downstream matching ignores code while
 * preserving character offsets in the remaining text.
 *
 * Shared by the memory reference parser (`references.ts`) and the
 * task-ref guard (`task-refs.ts`): both must recognise text but skip anything a
 * memory author deliberately quoted inside backticks.
 *
 * Indexing is done in UTF-16 code units (`split("")`, not `Array.from`) so that
 * the array positions line up exactly with the offsets `RegExp.exec` reports.
 * Mixing code-point iteration with UTF-16 match offsets would drift whenever an
 * astral character (emoji, etc.) precedes a span, blanking real text past the
 * span's end — and for the guard that would silently let a prose task-ref
 * through. Astral chars outside spans keep both surrogate halves and rejoin
 * intact; ones inside spans are blanked wholesale, which is fine.
 */
export function maskCode(input: string): string {
  const chars = input.split("");
  const fencePattern = /```[\s\S]*?```/g;
  for (let match = fencePattern.exec(input); match !== null; match = fencePattern.exec(input)) {
    const start = match.index;
    const end = start + match[0].length;
    for (let i = start; i < end; i++) {
      if (chars[i] !== "\n") chars[i] = " ";
    }
  }

  const masked = chars.join("");
  const out = masked.split("");
  const inlinePattern = /`[^`\n]*`/g;
  for (let match = inlinePattern.exec(masked); match !== null; match = inlinePattern.exec(masked)) {
    const start = match.index;
    const end = start + match[0].length;
    for (let i = start; i < end; i++) {
      out[i] = " ";
    }
  }
  return out.join("");
}
