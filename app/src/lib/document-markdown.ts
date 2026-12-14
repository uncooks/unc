/**
 * The pure (no-DB) half of the `documents` entity.
 *
 * A document is `title + kind + body`: one markdown string under one document
 * version. This module holds the bounds every write path enforces, the
 * normalization every stored body goes through, and the literal-replace patch
 * `patch_document` applies. Nothing here knows about sections, providers or
 * the database.
 */

/**
 * Bounds every write path enforces, so anything STORED is re-importable.
 *
 * The write path is the side that has to hold the line: a bound checked only
 * on the read side lets an oversize value be written, exported, and then fail
 * the import together with the whole bundle.
 */
export const DOCUMENT_LIMITS = {
  title: 200,
  body: 262144,
  documentsPerProject: 5000,
} as const;

/**
 * The reserved kind seeded into every project, and `documents.kind`'s default.
 * It cannot be created or deleted through the API, so a project can always file
 * a document — the rest of the vocabulary is the project's own.
 *
 * Lives here rather than beside the table because the editor needs it too, and
 * a client component importing a value out of the Drizzle schema would pull the
 * whole schema module into the browser bundle.
 */
export const GENERAL_DOCUMENT_KIND_NAME = "general";
export const GENERAL_DOCUMENT_KIND_DESCRIPTION =
  "Documents that do not fall under a more specific kind.";

/**
 * The reserved kind for Slack Canvas scratch documents. Seeded into every
 * project next to `general` and refused by kind create/delete. A Slack task
 * writes documents of this kind directly; every other kind it writes becomes a
 * proposal that reaches the Library only through an accepted Result.
 */
export const CANVAS_DOCUMENT_KIND_NAME = "canvas";
export const CANVAS_DOCUMENT_KIND_DESCRIPTION =
  "Scratch space for reports and collaboration, synced to Slack Canvas.";

/** Kinds every project holds, which the API never creates or deletes. */
export const RESERVED_DOCUMENT_KIND_NAMES: ReadonlySet<string> = new Set([
  GENERAL_DOCUMENT_KIND_NAME,
  CANVAS_DOCUMENT_KIND_NAME,
]);

/** The rows `project.create`, the dev seed and test fixtures insert for a new project. */
export const RESERVED_DOCUMENT_KINDS: readonly { name: string; description: string }[] = [
  { name: GENERAL_DOCUMENT_KIND_NAME, description: GENERAL_DOCUMENT_KIND_DESCRIPTION },
  { name: CANVAS_DOCUMENT_KIND_NAME, description: CANVAS_DOCUMENT_KIND_DESCRIPTION },
];

/**
 * The one spelling of a body every write path stores.
 *
 * `\r\n` becomes `\n`, trailing whitespace goes from every line, and the
 * trailing newlines go. Idempotent, so a save that changes nothing compares
 * equal to what is stored, whichever editor or agent produced it.
 */
export function normalizeDocumentBody(body: string): string {
  return body
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/\n+$/, "");
}

export type LiteralPatchResult =
  | { kind: "replaced"; body: string }
  | { kind: "not_found" }
  | { kind: "ambiguous"; count: number };

/**
 * Replace exactly one literal occurrence of `oldString` (Edit-tool semantics,
 * the same contract as `patch_memory`). The content is the guard: a body in
 * which the text is absent or repeated is refused, and nothing is written.
 */
export function applyLiteralPatch(
  body: string,
  oldString: string,
  newString: string,
): LiteralPatchResult {
  if (oldString === "") return { kind: "not_found" };
  const count = body.split(oldString).length - 1;
  if (count === 0) return { kind: "not_found" };
  if (count > 1) return { kind: "ambiguous", count };
  // Function replacement: a string one would read `$&`, `` $` `` and `$1`
  // inside `newString` as patterns.
  return { kind: "replaced", body: body.replace(oldString, () => newString) };
}

/** The refusal an agent reads back; `patch_memory` wording with "document". */
export function literalPatchRefusalMessage(
  result: Exclude<LiteralPatchResult, { kind: "replaced" }>,
): string {
  if (result.kind === "not_found") {
    return "old_string was not found in the document body. It must match the existing text exactly.";
  }
  return `old_string is ambiguous — it matches ${String(result.count)} times. Add surrounding context so it matches exactly once.`;
}

/** Detect upload and artifact references using the custom-link scheme boundary. */
export function documentBodyHasAttachments(body: string): boolean {
  return (
    /(?<![A-Za-z0-9+.-])upload:\/\//i.test(body) ||
    /(?<![A-Za-z0-9+.-])unc:\/\/[^\s/<>()[\]]+\/artifact\/\d+/i.test(body)
  );
}
