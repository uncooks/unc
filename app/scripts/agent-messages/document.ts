// Markdown helpers and body checks shared by the generated catalogue documents
// (`render-agent-messages.ts`, `render-agent-prompts.ts`). Blocks hold
// production output untouched; only chrome lines are authored here.
import { extractUploadIds } from "@/lib/upload-refs";
import { markdownEntityRefs } from "@/lib/markdown-render";
import {
  DOCUMENT_LIMITS,
  documentBodyHasAttachments,
  normalizeDocumentBody,
} from "@/lib/document-markdown";
import { parseDocumentTaskRefSource, parseUncRef } from "@/lib/unc-ref";

/**
 * A fence wider than the widest backtick run inside the text.
 *
 * Message samples can embed fenced code blocks. The wrapper keeps their
 * entire text literal rather than interpreting nested fences as page markdown.
 */
export function fence(text: string): string {
  let widest = 0;
  for (const run of text.matchAll(/`+/g)) widest = Math.max(widest, run[0].length);
  return "`".repeat(Math.max(3, widest + 1));
}

/**
 * A block holding formatter output.
 *
 * The text goes in untouched. Only the fence line and the blank line after it
 * are ours, so there is nothing here that could edit a message.
 */
export function block(text: string): string[] {
  const f = fence(text);
  return [f, text, f];
}

/**
 * A sample's text as a JSON string literal, decoding to its exact bytes.
 *
 * Document writes refuse upload and artifact refs, so the `//` of each is
 * written `\/\/`: the same string to a JSON parser, but no longer a ref.
 */
export function jsonBytes(text: string): string {
  return JSON.stringify(text).replace(
    /(?<![A-Za-z0-9+.-])(upload:|unc:(?=\/\/[^\s/<>()[\]"]+\/artifact\/\d))\/\//gi,
    "$1\\/\\/",
  );
}

/** A sample as it is embedded: literal, or {@link jsonBytes} when marked JSON. */
export function sampleBytes(source: { text: string; byteEncoding?: "json" }): string {
  return source.byteEncoding === "json" ? jsonBytes(source.text) : source.text;
}

/** Chrome only. Never reached by formatter output. */
export function chrome(line: string): string {
  return line.trimEnd();
}

/**
 * Drop a blank line that follows another blank line.
 *
 * Operates on ARRAY ENTRIES, not on the joined text. A block is one entry
 * carrying its own newlines, so its interior is never examined — which is the
 * point. Collapsing blank runs with a regex over the joined document would
 * reach inside a message and quietly rewrite a formatter that emits two blank
 * lines in a row.
 */
export function compactBlankLines(lines: readonly string[]): string[] {
  return lines.filter((line, index) => line !== "" || lines[index - 1] !== "");
}

/**
 * Every canonical ref printed in the document is one the product would accept.
 *
 * The catalogue is read as a reference for what these messages really look
 * like, so a ref the parser rejects teaches a shape that `read`, `create_child`
 * and the Result tooling all refuse. Fixtures use the production formatters,
 * and this assertion checks that the rendered text preserves valid refs.
 *
 * Ignore the placeholder example in `renderResultContract`: angle brackets are
 * never part of a real ref.
 */
export function assertRefsParse(body: string): void {
  const problems = new Set<string>();
  for (const match of body.matchAll(/unc:\/\/[^\s`'"<>()\[\]]+/g)) {
    const ref = match[0].replace(/[.,;:]+$/, "");
    if (parseUncRef(ref) !== null || parseDocumentTaskRefSource(ref) !== null) continue;
    problems.add(ref);
  }
  for (const match of body.matchAll(/upload:\/\/([0-9A-Za-z-]+)/g)) {
    if (extractUploadIds(match[0]).length !== 1) problems.add(match[0]);
  }
  if (problems.size > 0) {
    throw new Error(
      `refs the product would reject:\n  ${[...problems].join("\n  ")}\n` +
        "Mint refs with the formatters in @/lib/unc-ref rather than spelling them.",
    );
  }
}

export function assertSize(body: string): void {
  if (body.length > DOCUMENT_LIMITS.body) {
    throw new Error(
      `document body is ${String(body.length)} characters, over the ${String(DOCUMENT_LIMITS.body)} limit`,
    );
  }
}

/** The document write path refuses a body carrying upload or artifact refs. */
export function assertNoAttachments(body: string): void {
  if (documentBodyHasAttachments(body)) {
    throw new Error(
      "document body carries an upload or artifact ref, which document writes refuse; the sample holding it must be JSON-encoded",
    );
  }
}

export function assertNoEntityRefs(body: string): void {
  const [ref] = markdownEntityRefs(body);
  if (ref !== undefined) {
    throw new Error(
      `document body cites \`${ref}\`, which agent document writes refuse; keep refs inside fenced samples`,
    );
  }
}

export function assertNormalizationStable(body: string): void {
  if (normalizeDocumentBody(body) !== body) {
    throw new Error("assembled document is not normalization-stable; check the chrome lines");
  }
}

/** Every check a document body must pass before it is written. */
export function assertDocumentBody(body: string): void {
  assertRefsParse(body);
  assertSize(body);
  assertNoAttachments(body);
  assertNoEntityRefs(body);
  assertNormalizationStable(body);
}
