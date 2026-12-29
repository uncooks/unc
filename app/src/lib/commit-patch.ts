import type { DiffFileKind } from "@/lib/diff-tokenize";

/**
 * A file as any diff tier hands it over — the runtime, either git provider, or
 * the stored commit artifact. Only what a patch stanza needs.
 */
export interface PatchInputFile {
  path: string;
  /** Set for renames and copies; the path on the OLD side. */
  oldPath?: string;
  kind?: DiffFileKind;
  diff: string;
  binary?: boolean;
}

/**
 * One file's `diff --git` stanza, or `null` when there is nothing to write.
 *
 * The tiers disagree about headers: the runtime emits full stanzas, while
 * GitHub's `patch` and GitLab's `diff` start straight at `@@`. A body that
 * already carries its header is passed through untouched — it knows things a
 * synthesized header cannot, such as the mode line on a new file and the
 * `similarity index` on a rename.
 *
 * `ensureFileHeader` in `diff-tokenize.ts` does the same job for the PARSER,
 * which only needs enough shape to produce hunks. This is stricter because the
 * result is a file someone runs `git apply` on: renames need old→new rather
 * than the new path on both sides, and an add or a delete needs `/dev/null` on
 * its missing side or git reports the file as already existing.
 */
export function patchStanza(file: PatchInputFile): string | null {
  if (file.binary === true) return null;
  const body = file.diff;
  if (!body.trim()) return null;
  if (body.startsWith("diff --git")) return withTrailingNewline(body);

  const oldPath = file.oldPath ?? file.path;
  const header = [`diff --git a/${oldPath} b/${file.path}`];
  // A body that brought its own `---`/`+++` pair keeps it; only the `diff --git`
  // line is missing in that case.
  if (!body.startsWith("--- ")) {
    header.push(file.kind === "added" ? "--- /dev/null" : `--- a/${oldPath}`);
    header.push(file.kind === "deleted" ? "+++ /dev/null" : `+++ b/${file.path}`);
  }
  return withTrailingNewline(`${header.join("\n")}\n${body}`);
}

function withTrailingNewline(text: string): string {
  return text.endsWith("\n") ? text : `${text}\n`;
}
