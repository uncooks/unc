/**
 * How one artifact type is presented, decided in one place.
 *
 * Keep artifact preview and download decisions consistent across the
 * artifact-file route, `resolveArtifactBlob`, MCP `read`, the chat transcript,
 * the right sidebar, and the Result panel.
 *
 * These functions are pure (no React, no server imports) for a second reason:
 * the node-env Vitest cannot render the components that consume them —
 * `artifact-renderer.tsx` reaches `react-diff-view`'s stylesheet through
 * `PatchDiffView`, and `ArtifactRow` lives inside a 4000-line client module.
 * A pure function per decision makes the routing testable. For the same
 * reason the diff tokenizer lives in `diff-tokenize.ts`.
 */

import mime from "mime";
import textExtensions from "text-extensions";
import type { ArtifactType } from "@/server/db/schema";
import type { ParsedPatchFile } from "@/lib/diff-tokenize";
import type { JsonValue } from "@/lib/json-value";
import { isBlankMarkdown } from "@/lib/blank-markdown";
import { escapeForNormalizeMarkdown } from "@/lib/normalize-markdown";
import {
  codeSpan,
  formatCommentLines,
  formatRegionComment,
  type RegionCommentLine,
} from "@/lib/region-comment-lines";

/** Memory artifacts carry identities only; history owns authorized bodies and diffs. */
export function memoryArtifactReferences<
  T extends {
    type?: string;
    refData: Readonly<Record<string, JsonValue>>;
  },
>(artifact: T): T {
  if (
    !artifact.type ||
    !["memory-created", "memory-updated", "memory-deleted"].includes(artifact.type)
  )
    return artifact;
  const ref = artifact.refData;
  return {
    ...artifact,
    refData: {
      ...(typeof ref.memory_seq === "number" ? { memory_seq: ref.memory_seq } : {}),
      ...(typeof ref.changelog_id === "string" ? { changelog_id: ref.changelog_id } : {}),
      ...(typeof ref.stage_id === "string" ? { stage_id: ref.stage_id } : {}),
    },
  };
}

/**
 * Artifacts whose bytes use the configured file-storage backend: servable by the
 * artifact-file route, mirrorable to a runtime, and openable in the shared
 * `ArtifactDialog`. Every other type is a reference to something else (a
 * commit, a PR, a memory, a task).
 */
export const STORED_FILE_ARTIFACT_TYPES: ReadonlySet<ArtifactType> = new Set([
  "screenshot",
  "file",
  "html-snippet",
  "diff",
  "markdown",
  "text",
  "pdf",
  "video",
  "audio",
]);

/** An artifact type in the reader's words. */
export const ARTIFACT_TYPE_LABEL: Record<ArtifactType, string> = {
  "branch-pushed": "branch",
  commit: "commit",
  pr: "pull request",
  "memory-created": "memory",
  "memory-updated": "memory",
  "memory-deleted": "memory",
  task: "task",
  screenshot: "screenshot",
  file: "file",
  "html-snippet": "snippet",
  diff: "diff",
  markdown: "markdown",
  text: "text file",
  pdf: "PDF",
  video: "video",
  audio: "audio",
};

/**
 * Artifact types that are not evidence of the delivered work, so a Result
 * never carries them as items and no Result surface lists them. A pushed
 * branch is already the Result's code item, or the commits beside it.
 */
export const NON_DELIVERABLE_ARTIFACT_TYPES: ReadonlySet<ArtifactType> = new Set(["branch-pushed"]);

/**
 * Additional common text extensions used when classifying presented files.
 */
const EXTRA_TEXT_EXTENSIONS: ReadonlySet<string> = new Set([
  "toml",
  "jsonl",
  "ndjson",
  "kt",
  "kts",
  "proto",
  "env",
  "lock",
  "svelte",
  "tf",
  "tfvars",
  "hcl",
  "nix",
  "zig",
  "jl",
  "prisma",
  "astro",
]);

const TEXT_EXTENSIONS: ReadonlySet<string> = new Set([...textExtensions, ...EXTRA_TEXT_EXTENSIONS]);

/** Text files whose name has no extension. `Dockerfile` and dotfiles have none to look up. */
const TEXT_BASENAMES: ReadonlySet<string> = new Set([
  "dockerfile",
  "makefile",
  "license",
  ".env",
  ".gitignore",
  ".dockerignore",
  ".editorconfig",
  ".npmrc",
]);

function splitFilename(filename: string): { basename: string; ext: string } {
  const basename = (filename.split(/[\\/]/).pop() ?? "").toLowerCase();
  const dot = basename.lastIndexOf(".");
  return { basename, ext: dot > 0 ? basename.slice(dot + 1) : "" };
}

/** True for a filename that names a text format, by extension or by well-known basename. */
export function isTextFilename(filename: string): boolean {
  const { basename, ext } = splitFilename(filename);
  if (ext.length > 0 && TEXT_EXTENSIONS.has(ext)) return true;
  return (
    TEXT_BASENAMES.has(basename) ||
    basename.startsWith("dockerfile.") ||
    basename.startsWith(".env.")
  );
}

/** The stored-file type a MIME type alone decides, or null when it decides nothing. */
function mediaTypeForMime(mimeType: string): "pdf" | "video" | "audio" | null {
  if (mimeType === "application/pdf") return "pdf";
  if (mimeType.startsWith("video/")) return "video";
  if (mimeType.startsWith("audio/")) return "audio";
  return null;
}

/**
 * The filename-only part of classification at ingestion.
 * The text check precedes the MIME lookup: mime-db maps
 * `.ts` to `video/mp2t`.
 */
function typeForFilename(filename: string): ArtifactType | null {
  const { ext } = splitFilename(filename);
  if (ext === "diff" || ext === "patch") return "diff";
  if (ext === "md" || ext === "markdown") return "markdown";
  if (isTextFilename(filename)) return "text";
  const guessed = mime.getType(filename);
  return guessed === null ? null : mediaTypeForMime(guessed);
}

function isTextMime(mimeType: string): boolean {
  return (
    mimeType.startsWith("text/") ||
    mimeType === "application/json" ||
    mimeType === "application/xml" ||
    mimeType.endsWith("+json") ||
    mimeType.endsWith("+xml")
  );
}

/** Valid UTF-8 with no NUL byte: what a text file is when its name says nothing. */
function looksLikeUtf8Text(bytes: Uint8Array): boolean {
  if (bytes.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/**
 * The artifact type of a presented file. The runtime's `mime_from_extension`
 * reports `application/octet-stream` for anything outside a short list, so the
 * filename decides before the reported MIME type's catch-all branches, and the
 * bytes decide last.
 */
export function classifyPresentedFile(input: {
  filename: string;
  mimeType: string;
  bytes: Uint8Array;
}): ArtifactType {
  const { ext } = splitFilename(input.filename);
  if (ext === "diff" || ext === "patch") return "diff";
  if (ext === "md" || ext === "markdown") return "markdown";
  const mimeType = input.mimeType.toLowerCase();
  if (mimeType.startsWith("text/html")) return "html-snippet";
  if (mimeType.startsWith("image/")) return "screenshot";
  const byMime = mediaTypeForMime(mimeType);
  if (byMime) return byMime;
  const byName = typeForFilename(input.filename);
  if (byName) return byName;
  if (isTextMime(mimeType)) return "text";
  if (
    (mimeType === "" || mimeType === "application/octet-stream") &&
    looksLikeUtf8Text(input.bytes)
  ) {
    return "text";
  }
  return "file";
}

/**
 * The MIME type a `video`/`audio`/`pdf` row is served with. The stored one
 * wins when it is in the right family; otherwise infer it from the filename.
 */
export function inlineMediaMimeType(
  type: "pdf" | "video" | "audio",
  storedMimeType: JsonValue | undefined,
  filename: string,
): string {
  const fallback = type === "pdf" ? "application/pdf" : "application/octet-stream";
  const candidates = [
    typeof storedMimeType === "string" ? storedMimeType : null,
    mime.getType(filename),
  ];
  for (const candidate of candidates) {
    if (candidate && mediaTypeForMime(candidate.toLowerCase()) === type) return candidate;
  }
  return fallback;
}

export function isStoredFileArtifact(type: ArtifactType): boolean {
  return STORED_FILE_ARTIFACT_TYPES.has(type);
}

/** How the chat transcript renders one artifact event. */
export type ArtifactTranscriptPresentation = "thumbnail" | "chip" | "row";

/**
 * A screenshot is worth showing inline; a snippet and a diff are worth one
 * click; everything else is a line of text in the activity stream.
 */
export function artifactTranscriptPresentation(type: ArtifactType): ArtifactTranscriptPresentation {
  switch (type) {
    case "screenshot":
      return "thumbnail";
    case "html-snippet":
    case "diff":
    case "markdown":
    case "text":
    case "pdf":
    case "video":
    case "audio":
      return "chip";
    default:
      return "row";
  }
}

/**
 * Stored-file types the dialog renders in the page. A generic `file` is a
 * download affordance and nothing more.
 */
export function artifactHasInlineViewer(type: ArtifactType): boolean {
  return isStoredFileArtifact(type) && type !== "file";
}

/** What a right-sidebar artifact row does when clicked. */
export type ArtifactRowAction = "viewer" | "drawer" | "commit" | "link";

/**
 * The sidebar row's click target, in the precedence the rows already use:
 * the shared dialog first, then the local right-side drawer, then the commit
 * diff dispatcher, then the provider link.
 */
export function artifactRowAction(input: {
  type: ArtifactType;
  hasViewer: boolean;
  hasCommitDispatcher: boolean;
}): ArtifactRowAction {
  if (input.hasViewer && isStoredFileArtifact(input.type)) return "viewer";
  if (input.type === "task" || input.type === "memory-created" || input.type === "memory-updated") {
    return "drawer";
  }
  if (input.type === "commit" && input.hasCommitDispatcher) return "commit";
  return "link";
}

/**
 * Bytes past which a diff, Markdown or text artifact is not decoded at all.
 * `present_file` is capped near 1.5 MB of raw file. A file
 * that large opens through the download link: parsing and rendering it would
 * freeze the dialog.
 */
export const TEXT_ARTIFACT_RENDER_MAX_BYTES = 512 * 1024;

export type TextArtifactBodyState =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "too_large"; byteSize: number }
  | { kind: "text"; text: string };

/** What a Markdown or text artifact dialog body shows. */
export function textArtifactBodyState(input: {
  status: "loading" | "error" | "loaded";
  text: string | null;
  byteSize: number | null;
  message?: string | null;
}): TextArtifactBodyState {
  if (input.status === "loading") return { kind: "loading" };
  if (input.status === "error") {
    return { kind: "error", message: input.message ?? "Could not load this file." };
  }
  if (input.byteSize !== null && input.byteSize > TEXT_ARTIFACT_RENDER_MAX_BYTES) {
    return { kind: "too_large", byteSize: input.byteSize };
  }
  return { kind: "text", text: input.text ?? "" };
}

/**
 * A text file as Markdown: one fenced code block. The fence is one backtick
 * longer than the longest backtick run in the text, so nothing inside can
 * close it. The info string is the extension when it is a plain word.
 */
export function fencedTextMarkdown(text: string, filename: string | null): string {
  let longest = 0;
  for (const run of text.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
  const fence = "`".repeat(Math.max(3, longest + 1));
  const { ext } = splitFilename(filename ?? "");
  const info = /^[a-z0-9+#-]+$/.test(ext) ? ext : "";
  const body = text.endsWith("\n") ? text : `${text}\n`;
  return `${fence}${info}\n${body}${fence}\n`;
}

/** What the diff artifact dialog body shows. */
export type DiffArtifactBodyState =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "too_large"; byteSize: number }
  | { kind: "diff"; files: ParsedPatchFile[] }
  | { kind: "raw"; text: string };

/**
 * The dialog body's state, as a function of the fetch rather than of React.
 *
 * `files` is what the caller's `parsePatch` returned, or null when it did not
 * run (still loading, over the cap, failed). An empty parse is not an error:
 * a `.diff` can hold prose, or hunks with no file header at all, and raw text
 * is a better answer than a fabricated file path.
 */
export function diffArtifactBodyState(input: {
  status: "loading" | "error" | "loaded";
  text: string | null;
  byteSize: number | null;
  files: ParsedPatchFile[] | null;
  message?: string | null;
}): DiffArtifactBodyState {
  if (input.status === "loading") return { kind: "loading" };
  if (input.status === "error") {
    return { kind: "error", message: input.message ?? "Could not load this diff." };
  }
  if (input.byteSize != null && input.byteSize > TEXT_ARTIFACT_RENDER_MAX_BYTES) {
    return { kind: "too_large", byteSize: input.byteSize };
  }
  if (input.files != null && input.files.length > 0) return { kind: "diff", files: input.files };
  return { kind: "raw", text: input.text ?? "" };
}

/** Artifact types the dialog takes anchored comments on: region comments on text, pins on images. */
export const COMMENTABLE_ARTIFACT_TYPES: ReadonlySet<ArtifactType> = new Set([
  "markdown",
  "text",
  "screenshot",
]);

/**
 * The artifact before or after `currentId` in the owner task's chronological
 * list (oldest first), or null at either end and for an id not in the list.
 */
export function artifactNeighbor<T extends { id: string }>(
  list: readonly T[],
  currentId: string,
  direction: "previous" | "next",
): T | null {
  const index = list.findIndex((item) => item.id === currentId);
  if (index === -1) return null;
  return list[direction === "previous" ? index - 1 : index + 1] ?? null;
}

/** A pin on an image artifact, in the image's natural pixels. */
export interface ArtifactPointComment {
  x: number;
  y: number;
  body: string;
}

/**
 * One chat message carrying every comment on an artifact: a heading that
 * links the artifact, region comments as `L<line> \`<quote>\`: <body>`, image
 * pins as `(x, y) px: <body>`, then the general note. Blank entries drop out.
 * The title and quotes are code spans, escaped so chat's normalization gives
 * back exactly the file's text; only the reviewer's bodies are live Markdown.
 */
export function formatArtifactCommentsMessage(input: {
  title: string;
  ref: string | null;
  regions: readonly RegionCommentLine[];
  points: readonly ArtifactPointComment[];
  note: string;
}): string {
  const title = codeSpan(escapeForNormalizeMarkdown(input.title.replace(/\s+/g, " ").trim()));
  const lines = [`Comments on ${input.ref ? `[${title}](${input.ref})` : title}:`];
  for (const comment of input.regions) {
    if (isBlankMarkdown(comment.body)) continue;
    lines.push(
      formatRegionComment({ ...comment, quote: escapeForNormalizeMarkdown(comment.quote) }),
    );
  }
  for (const point of input.points) {
    if (isBlankMarkdown(point.body)) continue;
    lines.push(formatCommentLines(`(${String(point.x)}, ${String(point.y)}) px`, point.body));
  }
  if (!isBlankMarkdown(input.note)) lines.push(formatCommentLines("General", input.note));
  return lines.join("\n");
}
