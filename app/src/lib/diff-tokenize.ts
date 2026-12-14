import {
  computeNewLineNumber,
  computeOldLineNumber,
  markEdits,
  parseDiff,
  type FileData,
  type HunkData,
  type HunkTokens,
  type Pair,
  type TokenNode,
  type TokenPath,
} from "react-diff-view";
import { refractor } from "refractor/core";
import bash from "refractor/bash";
import css from "refractor/css";
import json from "refractor/json";
import jsx from "refractor/jsx";
import markdown from "refractor/markdown";
import python from "refractor/python";
import rust from "refractor/rust";
import sql from "refractor/sql";
import toml from "refractor/toml";
import tsx from "refractor/tsx";
import typescript from "refractor/typescript";
import yaml from "refractor/yaml";

refractor.register(bash);
refractor.register(css);
refractor.register(json);
refractor.register(jsx);
refractor.register(markdown);
refractor.register(python);
refractor.register(rust);
refractor.register(sql);
refractor.register(toml);
refractor.register(tsx);
refractor.register(typescript);
refractor.register(yaml);

/**
 * react-diff-view@3.3.3 was written against refractor ≤4, whose `highlight()`
 * returned an **array** of hast token nodes. refractor 5 changed `highlight()`
 * to return a hast `Root` object (`{ type: "root", children: [...] }`).
 *
 * The tokenizer below walks that return value as a list of nodes, the shape
 * react-diff-view's own `tokenize` does `for (const child of children)` over.
 * Handed a refractor 5 `Root` instead, iteration throws "Invalid attempt to
 * iterate non-iterable instance" and crashes the drawer.
 *
 * This adapter restores the array shape by handing back `Root.children`.
 */
const refractorAdapter = {
  highlight: (value: string, language: string) => refractor.highlight(value, language).children,
};

const EXT_TO_LANG: Record<string, string> = {
  ts: "typescript",
  tsx: "tsx",
  js: "javascript",
  jsx: "jsx",
  mjs: "javascript",
  cjs: "javascript",
  json: "json",
  css: "css",
  scss: "css",
  rs: "rust",
  sql: "sql",
  md: "markdown",
  mdx: "markdown",
  toml: "toml",
  yml: "yaml",
  yaml: "yaml",
  sh: "bash",
  bash: "bash",
  py: "python",
};

export function languageForPath(path: string): string | null {
  const lastDot = path.lastIndexOf(".");
  if (lastDot < 0) return null;
  const ext = path.slice(lastDot + 1).toLowerCase();
  return EXT_TO_LANG[ext] ?? null;
}

export type DiffFileKind = "added" | "modified" | "deleted" | "renamed" | "copied" | "type_changed";

export interface UnifiedDiffViewFile {
  path: string;
  diff: string;
  /** Authoritative kind from the runtime; preferred over parser inference. */
  kind?: DiffFileKind;
  /** Original path for renames/copies. */
  oldPath?: string;
  /** True when the diff body was capped at the runtime cap. */
  truncated?: boolean;
  /** Bytes the cap dropped off the end of the diff body. */
  truncatedBytes?: number;
  /** True when git reported the file as binary; `diff` is empty. */
  binary?: boolean;
  /** `git --numstat`; present even when the diff body is not. */
  additions?: number;
  deletions?: number;
}

export interface ParsedDiffFile {
  path: string;
  file: FileData | null;
  explicitKind?: DiffFileKind;
  oldPath?: string;
  truncated?: boolean;
  binary?: boolean;
}

/**
 * gitdiff-parser requires a `diff --git` / `---`/`+++` header to produce a FileData.
 * Worktree-emitted diffs may omit it, so we synthesize one when missing.
 */
export function ensureFileHeader(path: string, diff: string): string {
  if (!diff.trim()) return "";
  if (diff.startsWith("diff --git") || diff.startsWith("--- ")) return diff;
  return `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n${diff}`;
}

/**
 * Syntax-tokenize an arbitrary hunk list — the one tokenizer every diff view
 * uses, through `useDiffTokens`.
 *
 * It takes the hunk list being RENDERED, never the original patch: the
 * expansion hooks splice extra hunks into the list, and tokens built from the
 * ORIGINAL patch are indexed by the original line numbers. Tokens are padded
 * from line 1, so every line revealed *above* a hunk would map onto an
 * empty token row and render as a blank line with a correct line number —
 * upward expansion, the common case, silently losing its content.
 *
 * Pass `oldSource` (the full OLD file) whenever it is available: the real
 * documents are then highlighted rather than the sparse change list. Without
 * it, each run of consecutive visible lines is highlighted on its own: the
 * lines hidden between two hunks are unknown, so a comment or string the
 * first hunk leaves open must not swallow everything below it.
 *
 * Do NOT pass it for a truncated diff. The new file is reconstructed by
 * applying the hunks to `oldSource`, and a patch missing its tail produces the
 * wrong new document.
 */
export function tokenizeHunks(
  hunks: HunkData[],
  { path, oldSource }: { path: string; oldSource?: string | null },
): HunkTokens | null {
  if (hunks.length === 0) return null;
  const language = languageForPath(path);
  try {
    return tokenizeLinear(hunks, { language, oldSource: oldSource ?? null });
  } catch {
    // Same reasoning as `parseDiffFiles`: this runs outside any error boundary,
    // and unhighlighted code beats a white screen.
    return null;
  }
}

/** Past this many changed lines, intra-line edit marks are skipped. */
export const MAX_EDIT_MARK_CHANGES = 2_000;
/**
 * Past this many changed CHARACTERS, intra-line edit marks are skipped.
 *
 * diff-match-patch is driven by characters, not lines: a minified bundle or a
 * one-line JSON document is two changed lines and hundreds of KB, and one such
 * replacement costs ~1 s (its own timeout) where 10k characters cost ~0.14 s.
 */
export const MAX_EDIT_MARK_CHARS = 20_000;
/** Past this much text to highlight, the output is plain text only — no syntax, no edit marks. */
export const MAX_HIGHLIGHT_CHARS = 1_000_000;

/** How much work tokenizing these hunks is, in the units the gates are measured in. */
export interface DiffTokenWork {
  /** Inserted plus deleted lines. */
  changedLines: number;
  /** Characters in those lines — what edit marking diffs. */
  changedChars: number;
  /** Characters that would be highlighted, both sides together. */
  textChars: number;
  /**
   * Token rows built, both sides together. Tokens are indexed by line number,
   * so each side is padded from line 1: a three-line hunk at line 500000 is
   * 500000 rows a side, whatever its character count.
   */
  rows: number;
}

export function diffTokenWork(hunks: HunkData[], oldSource?: string | null): DiffTokenWork {
  let changedLines = 0;
  let changedChars = 0;
  let contextChars = 0;
  let inserts = 0;
  let deletes = 0;
  let oldLast = 0;
  let newLast = 0;
  for (const hunk of hunks) {
    for (const change of hunk.changes) {
      if (change.type === "normal") {
        contextChars += change.content.length;
      } else {
        changedLines++;
        changedChars += change.content.length;
        if (change.type === "insert") inserts++;
        else deletes++;
      }
      if (change.type !== "insert") oldLast = computeOldLineNumber(change);
      if (change.type !== "delete") newLast = computeNewLineNumber(change);
    }
  }
  if (oldSource != null) {
    // Both whole documents are highlighted.
    const oldRows = oldSource.split("\n").length;
    return {
      changedLines,
      changedChars,
      textChars: 2 * oldSource.length + changedChars,
      rows: 2 * oldRows + inserts - deletes,
    };
  }
  // The sparse sides (see `sparseLinePair`): a context line appears on each,
  // and every uncovered line above the last change is an empty row.
  return {
    changedLines,
    changedChars,
    textChars: 2 * contextChars + changedChars,
    rows: Math.max(0, oldLast) + Math.max(0, newLast),
  };
}

/**
 * react-diff-view's `tokenize`, rebuilt to run in linear time with the same
 * output.
 *
 * The library's `normalizeToLines` folds every syntax token into the line list
 * with `[...lines.slice(0, -1), [...current, token], ...next]`, copying the
 * whole list once per token: an 8000-line file took 5.6 s and froze the review
 * drawer on every file selection. Its `applyDiff` splices once per change,
 * quadratic again whenever `oldSource` is passed. The stages here are the
 * same — text pair, refractor, tree → per-line paths, enhancers, paths → tree —
 * each in one pass. `markEdits` is the library's own enhancer, run on the
 * output of these stages, behind the size gates above.
 */
function tokenizeLinear(
  hunks: HunkData[],
  { language, oldSource }: { language: string | null; oldSource: string | null },
): HunkTokens {
  const work = diffTokenWork(hunks);
  const nodeBuilder =
    (highlight: boolean) =>
    (text: string): TokenNode[] =>
      highlight && language !== null
        ? refractorAdapter.highlight(text, language)
        : [{ type: "text", value: text }];

  let plain: boolean;
  let pair: Pair<TokenPath[][]>;
  if (oldSource) {
    const newText = applyDiffLinear(oldSource, hunks);
    plain = oldSource.length + newText.length > MAX_HIGHLIGHT_CHARS;
    const toNodes = nodeBuilder(!plain);
    pair = [nodesToLines(toNodes(oldSource)), nodesToLines(toNodes(newText))];
  } else {
    const [oldSide, newSide] = sparseLinePair(hunks);
    plain = sparseTextLength(oldSide) + sparseTextLength(newSide) > MAX_HIGHLIGHT_CHARS;
    const toNodes = nodeBuilder(!plain);
    pair = [runsToLines(oldSide, toNodes), runsToLines(newSide, toNodes)];
  }
  const markEditsAllowed =
    !plain &&
    work.changedLines <= MAX_EDIT_MARK_CHANGES &&
    work.changedChars <= MAX_EDIT_MARK_CHARS;
  if (markEditsAllowed) pair = markEdits(hunks, { type: "block" })(pair);
  return { old: pair[0].map(linesToTree), new: pair[1].map(linesToTree) };
}

/** One side of the change list: the lines it shows by index, a hole for every line it hides. */
interface SparseSide {
  lines: (string | undefined)[];
  /** Rows the side spans: the line number of its LAST change, as the library's `toTextPair`. */
  length: number;
}

/**
 * The old and new sides as sparse documents: every line a hunk shows, at its
 * own line number. Mirrors the library's `toTextPair`, including its length —
 * the line number of the LAST change on each side, not the largest.
 */
function sparseLinePair(hunks: HunkData[]): [SparseSide, SparseSide] {
  const oldLines: (string | undefined)[] = [];
  const newLines: (string | undefined)[] = [];
  let oldLast = 0;
  let newLast = 0;
  for (const hunk of hunks) {
    for (const change of hunk.changes) {
      if (change.type !== "insert") {
        const n = computeOldLineNumber(change);
        if (n > 0) oldLines[n - 1] = change.content;
        oldLast = n;
      }
      if (change.type !== "delete") {
        const n = computeNewLineNumber(change);
        if (n > 0) newLines[n - 1] = change.content;
        newLast = n;
      }
    }
  }
  return [
    { lines: oldLines, length: Math.max(0, oldLast) },
    { lines: newLines, length: Math.max(0, newLast) },
  ];
}

/**
 * The characters of the side written out as one document, hidden lines empty:
 * what the highlight budget measures, so a small hunk deep in a long file
 * still counts every separator above it.
 */
function sparseTextLength({ lines, length }: SparseSide): number {
  let chars = Math.max(0, length - 1);
  for (let i = 0; i < length; i++) chars += lines[i]?.length ?? 0;
  return chars;
}

/**
 * Token rows for a sparse side, one per line. Each run of consecutive shown
 * lines is highlighted on its own, so a comment or string left open at the end
 * of a run stops there instead of swallowing the next hunk. A hidden line is
 * an empty row: no change renders it.
 */
function runsToLines(
  { lines, length }: SparseSide,
  toNodes: (text: string) => TokenNode[],
): TokenPath[][] {
  // An absent side (an added file's old side) is one empty document.
  if (length === 0) return nodesToLines(toNodes(""));
  const rows: TokenPath[][] = [];
  let i = 0;
  while (i < length) {
    if (lines[i] === undefined) {
      rows.push([]);
      i++;
      continue;
    }
    let end = i + 1;
    while (end < length && lines[end] !== undefined) end++;
    // The lines around a run are unknown, but a run below line 1 sits mid-
    // document and a hidden line after it still ends its last line. Rules that
    // look across a line break need that context: Markdown indented code wants
    // a blank line above, a table separator a line break after, front matter
    // opens only at the top. So a run below line 1 gets a `;` line (opens no
    // comment, string or bracket, and is no word a `/` could divide) and a
    // blank line in front, a run with hidden lines below a line break after;
    // their rows are dropped.
    const lead = i > 0 ? ";\n\n" : "";
    const tail = end < length ? "\n" : "";
    const runRows = nodesToLines(toNodes(lead + lines.slice(i, end).join("\n") + tail));
    const first = lead ? 2 : 0;
    for (let r = first; r < first + end - i; r++) rows.push(runRows[r] ?? []);
    i = end;
  }
  return rows;
}

/**
 * The new document: `oldSource` with the hunks applied, in one pass.
 *
 * Positions before a hunk's `newStart` are copied from the old file as they
 * are; inside it, a deletion consumes an old line, an insertion emits its own
 * content, and a context line keeps the OLD file's text.
 */
function applyDiffLinear(oldSource: string, hunks: HunkData[]): string {
  const old = oldSource.split("\n");
  const out: string[] = [];
  let i = 0;
  for (const hunk of hunks) {
    const start = hunk.newStart - 1;
    while (out.length < start && i < old.length) out.push(old[i++] ?? "");
    for (const change of hunk.changes) {
      if (change.type === "delete") {
        i++;
      } else if (change.type === "insert") {
        out.push(change.content);
      } else {
        if (i < old.length) out.push(old[i] ?? "");
        i++;
      }
    }
  }
  while (i < old.length) out.push(old[i++] ?? "");
  return out.join("\n");
}

/**
 * A highlighted tree as one list of root-to-leaf paths per line.
 *
 * A path is every element above a text leaf (without its `children`) and the
 * leaf itself; a leaf spanning a line break is cut into one leaf per line, each
 * under the same ancestors. Ancestors are shared between paths: nothing
 * downstream mutates them, and the rebuild copies every node it keeps.
 */
function nodesToLines(nodes: TokenNode[]): TokenPath[][] {
  const lines: TokenPath[][] = [[]];
  const ancestors: TokenNode[] = [];
  const walk = (node: TokenNode) => {
    if (node.children) {
      const { children, ...self } = node;
      ancestors.push(self);
      for (const child of children) walk(child);
      ancestors.pop();
      return;
    }
    const value = typeof node.value === "string" ? node.value : "";
    if (!value.includes("\n")) {
      (lines[lines.length - 1] ?? []).push([...ancestors, { ...node }]);
      return;
    }
    const parts = value.split("\n");
    for (let p = 0; p < parts.length; p++) {
      if (p > 0) lines.push([]);
      (lines[lines.length - 1] ?? []).push([...ancestors, { ...node, value: parts[p] }]);
    }
  };
  for (const node of nodes) walk(node);
  return lines;
}

/**
 * One line's paths back into a token list. The library's `backToTree` merge
 * rule: a text leaf joins the text sibling right before it, and an element is
 * never merged — every path gets fresh copies of its ancestors.
 */
function linesToTree(paths: TokenPath[]): TokenNode[] {
  const root: TokenNode[] = [];
  for (const path of paths) {
    let siblings = root;
    for (let i = 0; i < path.length; i++) {
      const node = path[i];
      if (!node) continue;
      if (i === path.length - 1) {
        const previous = siblings[siblings.length - 1];
        if (previous?.type === "text" && node.type === "text") {
          siblings[siblings.length - 1] = {
            ...previous,
            value: `${String(previous.value)}${String(node.value)}`,
          };
        } else {
          siblings.push({ ...node });
        }
      } else {
        const copy: TokenNode = { ...node, children: [] };
        siblings.push(copy);
        siblings = copy.children ?? [];
      }
    }
  }
  return root;
}

/**
 * Parse a list of diff files for rendering. Pure (no DOM), so it lives outside
 * the component and is unit-testable. Tokens are NOT built here: the view asks
 * for them per rendered hunk list through `useDiffTokens`, which keeps a big
 * file's tokenization off the render path.
 */
export function parseDiffFiles(files: UnifiedDiffViewFile[]): ParsedDiffFile[] {
  return files.map((f) => {
    // Binaries: skip the parse — diff body is empty by construction.
    if (f.binary) {
      return {
        path: f.path,
        file: null,
        explicitKind: f.kind,
        oldPath: f.oldPath,
        truncated: false,
        binary: true,
      };
    }
    // Parsing/tokenizing runs outside any React error boundary, so a throw here
    // (e.g. a malformed diff that gitdiff-parser chokes on) would crash the whole
    // tree. Degrade to a header-only entry instead of taking down the page.
    try {
      const blob = ensureFileHeader(f.path, f.diff);
      const fileList = blob ? parseDiff(blob, { nearbySequences: "zip" }) : [];
      const file = fileList[0] ?? null;
      return {
        path: f.path,
        file,
        explicitKind: f.kind,
        oldPath: f.oldPath,
        truncated: f.truncated,
      };
    } catch {
      return {
        path: f.path,
        file: null,
        explicitKind: f.kind,
        oldPath: f.oldPath,
        truncated: f.truncated,
      };
    }
  });
}
/** A file inside a whole-patch blob, parsed for rendering. */
export interface ParsedPatchFile extends ParsedDiffFile {
  kind: DiffFileKind;
  additions: number;
  deletions: number;
}

/** `gitdiff-parser` writes this sentinel into the side a change does not have. */
const DEV_NULL = "/dev/null";

function realPath(value: string | undefined | null): string | null {
  if (typeof value !== "string" || value.length === 0) return null;
  return value === DEV_NULL ? null : value;
}

/**
 * The path a patch entry is ABOUT: the old one for a deletion, the new one
 * otherwise.
 *
 * `newPath ?? oldPath` looks equivalent and is not: a deleted file's `newPath`
 * is the string `/dev/null`, so the coalesce picks the sentinel and a deleted
 * `.ts` loses both its displayed path and its syntax highlighting.
 */
function patchFilePath(kind: DiffFileKind, oldPath: string | null, newPath: string | null) {
  return kind === "deleted" ? (oldPath ?? newPath) : (newPath ?? oldPath);
}

function countChanges(file: FileData | null): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const hunk of file?.hunks ?? []) {
    for (const change of hunk.changes) {
      if (change.type === "insert") additions++;
      else if (change.type === "delete") deletions++;
    }
  }
  return { additions, deletions };
}

/** A `git format-patch` trailer: `-- ` then the git version that wrote it. */
const FORMAT_PATCH_SIGNATURE = /\n-- \n[^\n]*\n*$/;

/** Headers only the mail wrapper around a patch has. */
const MAIL_HEADER_LINE = /^(?:From [0-9a-f]{7,40} |From: |Subject: |Date: )/;

const HUNK_HEADER = /^@@+ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;

/**
 * What a patch line IS, structurally.
 *
 * Everything else here needs this distinction because a hunk body can hold any
 * text at all, one marker character in. A deleted line whose content is
 * `-- a/src/b.ts` arrives as `--- a/src/b.ts`, indistinguishable from a file
 * header by shape alone — only the hunk's own line budget tells them apart.
 */
type PatchLineRole = "top" | "hunk-header" | "hunk-body";

function classifyPatchLines(lines: readonly string[]): PatchLineRole[] {
  const roles: PatchLineRole[] = [];
  let oldLeft = 0;
  let newLeft = 0;
  for (const line of lines) {
    if (oldLeft > 0 || newLeft > 0) {
      const marker = line.slice(0, 1);
      // A context line can reach us with its leading space stripped, so an
      // empty line inside a live hunk counts as context rather than a
      // structural break.
      if (marker === " " || marker === "") {
        oldLeft = Math.max(0, oldLeft - 1);
        newLeft = Math.max(0, newLeft - 1);
        roles.push("hunk-body");
        continue;
      }
      if (marker === "-") {
        oldLeft = Math.max(0, oldLeft - 1);
        roles.push("hunk-body");
        continue;
      }
      if (marker === "+") {
        newLeft = Math.max(0, newLeft - 1);
        roles.push("hunk-body");
        continue;
      }
      if (marker === "\\") {
        roles.push("hunk-body");
        continue;
      }
      // Anything else means the hunk ended early — a truncated patch. Fall
      // through and read the line as structure.
      oldLeft = 0;
      newLeft = 0;
    }
    const header = HUNK_HEADER.exec(line);
    if (header) {
      // A single-line hunk omits the count: `@@ -3 +3 @@` means one line.
      oldLeft = header[1] === undefined ? 1 : Number(header[1]);
      newLeft = header[2] === undefined ? 1 : Number(header[2]);
      roles.push("hunk-header");
      continue;
    }
    roles.push("top");
  }
  return roles;
}

function topLevel(lines: readonly string[], roles: readonly PatchLineRole[], i: number): boolean {
  return roles[i] === "top" && i < lines.length;
}

/** `--- src/a.ts\t2026-09-17 10:00:00 +0000` reduces to `src/a.ts`. */
function headerPath(raw: string): string {
  const withoutTimestamp = (raw.split("\t")[0] ?? "").trim();
  if (withoutTimestamp === DEV_NULL) return DEV_NULL;
  return withoutTimestamp.replace(/^[ab]\//, "");
}

/**
 * Rewrite a plain `diff -u` blob as git-style sections.
 *
 * `gitdiff-parser` reads paths off `diff --git` and treats `---`/`+++` as
 * decoration, so without that line every path comes back empty (a `/dev/null`
 * path in the UI) and a second file in the same blob is absorbed into the
 * first as two hunks of one file. Synthesizing the header and canonicalizing
 * the two path lines makes such a blob byte-identical in shape to git's own
 * output, which is the only shape the parser is right about.
 *
 * Returns null when there is no `---`/`+++` pair at top level.
 */
function gitifyPlainUnifiedDiff(lines: readonly string[], roles: readonly PatchLineRole[]) {
  const out: string[] = [];
  let started = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const next = lines[i + 1] ?? "";
    const isPair =
      topLevel(lines, roles, i) &&
      line.startsWith("--- ") &&
      topLevel(lines, roles, i + 1) &&
      next.startsWith("+++ ");
    if (isPair) {
      const oldSide = headerPath(line.slice(4));
      const newSide = headerPath(next.slice(4));
      const left = oldSide === DEV_NULL ? newSide : oldSide;
      const right = newSide === DEV_NULL ? oldSide : newSide;
      if (left === DEV_NULL || right === DEV_NULL) continue;
      out.push(`diff --git a/${left} b/${right}`);
      out.push(oldSide === DEV_NULL ? `--- ${DEV_NULL}` : `--- a/${oldSide}`);
      out.push(newSide === DEV_NULL ? `+++ ${DEV_NULL}` : `+++ b/${newSide}`);
      i++;
      started = true;
      continue;
    }
    // Drop whatever sits before the first file header: prose, `diff -u`
    // command echoes, a mail wrapper.
    if (started) out.push(line);
  }
  return started ? out.join("\n") : null;
}

export interface NormalizedPatchBlob {
  text: string;
  /** True when a mail wrapper was recognized and cut off the front. */
  formatPatch: boolean;
}

/**
 * Trim a patch blob down to what `parseDiff` can actually read.
 *
 * Three shapes reach here. A plain `git diff` starts at its first file header
 * and needs nothing. `git format-patch` wraps the same body in mail headers
 * plus a commit message and closes with a `-- \n<git version>` signature —
 * `parseDiff` throws outright on the preamble ("Cannot read properties of
 * undefined (reading 'changes')"), and the signature's `-- ` line is swallowed
 * as a deletion in the last hunk. A plain `diff -u` has no `diff --git` line at
 * all and gets one synthesized per file.
 *
 * The signature strip is gated on the mail headers, not merely on a preamble
 * being present: `-- ` at the end of a hunk is also how an ordinary patch
 * encodes the deletion of a line whose content is `- `, and an ordinary patch
 * can perfectly well carry a prose paragraph in front of it. Stripping on
 * "something preceded the diff" drops real deletions.
 *
 * Returns null when there is no file header at all — a bare `@@` hunk body
 * included. `parseDiff` treats such input as its own two-line `---`/`+++`
 * header and hands back a file with no valid hunk, and there is no honest path
 * to print for it anyway, so the caller shows the raw text instead of inventing
 * a filename.
 */
export function normalizePatchBlob(patch: string): NormalizedPatchBlob | null {
  if (!patch.trim()) return null;

  const lines = patch.split("\n");
  const roles = classifyPatchLines(lines);
  const anchor = lines.findIndex((line, i) => roles[i] === "top" && line.startsWith("diff --git "));

  if (anchor >= 0) {
    const formatPatch = lines.slice(0, anchor).some((line) => MAIL_HEADER_LINE.test(line));
    let text = anchor > 0 ? lines.slice(anchor).join("\n") : patch;
    if (formatPatch) text = text.replace(FORMAT_PATCH_SIGNATURE, "\n");
    return { text, formatPatch };
  }

  const gitified = gitifyPlainUnifiedDiff(lines, roles);
  return gitified === null ? null : { text: gitified, formatPatch: false };
}

/** One file's section of a normalized blob, `diff --git` line included. */
function splitGitStanzas(text: string): string[] {
  const lines = text.split("\n");
  const roles = classifyPatchLines(lines);
  const stanzas: string[] = [];
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (roles[i] === "top" && (lines[i] ?? "").startsWith("diff --git ")) {
      if (start >= 0) stanzas.push(lines.slice(start, i).join("\n"));
      start = i;
    }
  }
  if (start >= 0) stanzas.push(lines.slice(start).join("\n"));
  return stanzas;
}

interface StanzaMeta {
  /** Status the stanza states outright, which beats any inference. */
  kind: DiffFileKind | null;
  /** `rename from` / `copy from`: the source path, which no hunk carries. */
  source: string | null;
  binary: boolean;
  headerOld: string | null;
  headerNew: string | null;
}

/**
 * Read a stanza's own metadata lines.
 *
 * Needed because `gitdiff-parser` reads `---`/`+++` last and lets them
 * overwrite what it learned from `copy from`/`copy to`, so a copy arrives as a
 * modify with two different paths, which is exactly what a rename looks like.
 * It also reports `isBinary` for only some binary shapes, and a binary stanza
 * has no hunks at all, so a missed one renders as a file with nothing in it.
 *
 * Only the lines above the first hunk count. Below it, `Binary files a and b
 * differ` is just a line someone deleted from a file.
 */
function stanzaMeta(stanza: string): StanzaMeta {
  const lines = stanza.split("\n");
  const roles = classifyPatchLines(lines);
  let renamed = false;
  let copied = false;
  let added = false;
  let deleted = false;
  let source: string | null = null;
  let binary = false;
  for (let i = 0; i < lines.length; i++) {
    if (roles[i] === "hunk-header") break;
    if (roles[i] !== "top") continue;
    const line = lines[i] ?? "";
    if (line.startsWith("copy from ")) {
      copied = true;
      source = line.slice("copy from ".length).trim() || null;
    } else if (line.startsWith("copy to ")) {
      copied = true;
    } else if (line.startsWith("rename from ")) {
      renamed = true;
      source = line.slice("rename from ".length).trim() || null;
    } else if (line.startsWith("rename to ")) {
      renamed = true;
    } else if (line.startsWith("new file mode ")) {
      added = true;
    } else if (line.startsWith("deleted file mode ")) {
      deleted = true;
    } else if (
      line.startsWith("GIT binary patch") ||
      (line.startsWith("Binary files ") && line.endsWith(" differ")) ||
      (line.startsWith("Files ") && line.endsWith(" differ"))
    ) {
      binary = true;
    }
  }
  const paths = gitHeaderPaths(lines[0] ?? "");
  return {
    kind: copied ? "copied" : renamed ? "renamed" : added ? "added" : deleted ? "deleted" : null,
    source,
    binary,
    headerOld: paths?.old ?? null,
    headerNew: paths?.new ?? null,
  };
}

/**
 * Paths off the `diff --git a/x b/y` line, as a fallback for the stanzas the
 * parser gives up on. Split on the last ` b/` because a path may contain
 * spaces; git quotes such paths, and this is a fallback either way.
 */
function gitHeaderPaths(first: string): { old: string | null; new: string | null } | null {
  const prefix = "diff --git ";
  if (!first.startsWith(prefix)) return null;
  const rest = first.slice(prefix.length);
  const split = rest.lastIndexOf(" b/");
  if (split < 0) return null;
  const old = rest.slice(0, split).replace(/^a\//, "");
  const next = rest.slice(split + " b/".length);
  return { old: old || null, new: next || null };
}

function parsePatchStanza(stanza: string): ParsedPatchFile | null {
  const meta = stanzaMeta(stanza);
  let file: FileData | null = null;
  try {
    file = parseDiff(stanza, { nearbySequences: "zip" })[0] ?? null;
  } catch {
    file = null;
  }

  const binary = meta.binary || file?.isBinary === true;
  const kind: DiffFileKind = meta.kind ?? (file ? inferFileAction(file) : "modified");
  const oldPath = realPath(file?.oldPath) ?? meta.source ?? meta.headerOld;
  const newPath = realPath(file?.newPath) ?? meta.headerNew;
  const path = patchFilePath(kind, oldPath, newPath);
  if (path === null) return null;

  const renamedFrom = kind === "renamed" || kind === "copied" ? (meta.source ?? oldPath) : null;
  return {
    path,
    file,
    explicitKind: kind,
    kind,
    oldPath: renamedFrom !== null && renamedFrom !== path ? renamedFrom : undefined,
    truncated: false,
    binary: binary ? true : undefined,
    ...(binary ? { additions: 0, deletions: 0 } : countChanges(file)),
  };
}

/**
 * Parse a whole patch blob — every file in it — for `PatchDiffView`.
 *
 * `parseDiffFiles` is the per-file entry point: its caller already knows the
 * path and holds one file's hunks. A `.diff` artifact is the opposite shape,
 * one blob whose file list is only known after parsing.
 *
 * Each stanza is parsed on its own rather than handing the blob over whole.
 * That is what keeps one unreadable file from costing the reader the other
 * nineteen, and it keeps each file's `copy from` and binary markers attached
 * to the file they describe.
 *
 * Returns `[]` for anything that does not parse into files, which the dialog
 * renders as raw text.
 */
export function parsePatch(patch: string): ParsedPatchFile[] {
  const normalized = normalizePatchBlob(patch);
  if (!normalized) return [];
  const out: ParsedPatchFile[] = [];
  for (const stanza of splitGitStanzas(normalized.text)) {
    const parsed = parsePatchStanza(stanza);
    if (parsed) out.push(parsed);
  }
  return out;
}

/** What a diff file's body shows, once its header is drawn. */
export type DiffFileBodyVisibility = "none" | "header-only" | "binary" | "empty" | "hunks";

/**
 * Whether one parsed file gets a diff body, and which one. `none` means the
 * file is not worth a row at all.
 *
 * `renameCopyBody` is the difference between the two consumers. The commit
 * manifest shows a rename as a header-only row: the path change is the story
 * and any incidental edits clutter a twenty-file overview. A patch artifact IS
 * the story, so a rename that also edits content must render its hunks rather
 * than silently dropping them.
 */
export function diffFileBodyVisibility(
  parsed: Pick<ParsedDiffFile, "file" | "explicitKind" | "binary">,
  { renameCopyBody }: { renameCopyBody: boolean },
): DiffFileBodyVisibility {
  const { file, explicitKind, binary } = parsed;
  const action = explicitKind ?? (file ? inferFileAction(file) : "modified");
  const isRenameOrCopy = action === "renamed" || action === "copied";
  if (isRenameOrCopy && !renameCopyBody) return "header-only";
  if (binary === true) return "binary";
  if (file !== null && file.hunks.length > 0) return "hunks";
  // An added or deleted file with no hunks is an empty file — a real change,
  // worth a line of text.
  if (action === "added" || action === "deleted") return "empty";
  if (isRenameOrCopy) return "header-only";
  return "none";
}

/** Status of a file from the parse alone, when no explicit kind was supplied. */
export function inferFileAction(file: FileData): DiffFileKind {
  if (file.type === "add") return "added";
  if (file.type === "delete") return "deleted";
  if (file.type === "copy") return "copied";
  if (file.type === "rename") return "renamed";
  const oldPath = realPath(file.oldPath);
  const newPath = realPath(file.newPath);
  if (oldPath && newPath && oldPath !== newPath) return "renamed";
  return "modified";
}
