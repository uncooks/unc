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

export type PatchScope = "commit" | "uncommitted" | "task";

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

/**
 * The whole patch: a commented preamble, then one stanza per file.
 *
 * `git apply` scans for the first `diff --git` and ignores everything above it,
 * which is what makes the preamble safe — and `#` on every line keeps it
 * readable as a comment rather than as a fragment of some other patch. The
 * comment prefix matters for the commit message specifically: it is arbitrary
 * user text that could otherwise open with `--- ` or `diff --git`.
 *
 * Returns `""` when no file produced a stanza, so the caller can refuse the
 * download instead of handing over a file with only a header in it.
 */
export function buildPatch(input: {
  preamble?: string[];
  files: readonly PatchInputFile[];
}): string {
  const stanzas = input.files.map(patchStanza).filter((s): s is string => s !== null);
  if (stanzas.length === 0) return "";
  const preamble = (input.preamble ?? []).map((line) => (line ? `# ${line}` : "#"));
  // Stanzas already end in a newline, so they concatenate; only the preamble
  // needs line joining.
  const head = preamble.length > 0 ? `${preamble.join("\n")}\n` : "";
  return head + stanzas.join("");
}

/** Paths excluded from the body because they carry no diff to write. */
export function binaryPaths(files: readonly PatchInputFile[]): string[] {
  return files.filter((f) => f.binary === true).map((f) => f.path);
}

/**
 * The preamble lines: what this diff is, and what was left out of it.
 *
 * Deliberately not a `git am` mailbox. The commit artifact carries sha, branch
 * and message and nothing else — there is no author and no date to write a
 * `From ` header with, and a mailbox missing those applies as a commit by
 * whoever ran `git am`.
 */
export function patchPreamble(input: {
  scope: PatchScope;
  sha: string;
  branch: string;
  message: string;
  base: string | null;
  head: string | null;
  binaries: readonly string[];
}): string[] {
  const lines: string[] = [];
  if (input.scope === "commit") {
    lines.push(`${input.sha} on ${input.branch}`, ...input.message.split("\n"));
  } else if (input.scope === "uncommitted") {
    lines.push(`uncommitted changes on ${input.branch}`);
  } else {
    lines.push(`${input.base ?? "base"}…${input.head ?? input.branch}`);
  }
  if (input.binaries.length > 0) {
    lines.push("", "binary files, not included in this patch:");
    lines.push(...input.binaries.map((p) => `  ${p}`));
  }
  lines.push("");
  return lines;
}

/**
 * Filesystem-safe stem. Branch names carry slashes (`unc/slug-509/coordinator`)
 * which a download filename must not.
 */
function slug(value: string): string {
  const cleaned = value
    .replaceAll(/[^A-Za-z0-9._-]+/g, "-")
    .replaceAll(/-{2,}/g, "-")
    .replace(/^[-.]+/, "")
    .replace(/[-.]+$/, "");
  return cleaned.slice(0, 60) || "diff";
}

export function patchFilename(input: { scope: PatchScope; sha: string; branch: string }): string {
  if (input.scope === "commit") return `${slug(input.sha.slice(0, 7))}.patch`;
  return `${slug(input.branch)}-${input.scope}.patch`;
}
