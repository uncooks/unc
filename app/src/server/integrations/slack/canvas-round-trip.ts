import { createHash } from "node:crypto";
import type { JsonValue } from "@/lib/json-value";
import { mergeMarkdownThreeWay, type MergeConflict } from "@/lib/markdown-merge";
import { normalizeProviderDocumentTitle } from "@/lib/provider-document-title";
import {
  readCanvasBlocks,
  type CanvasContainerSections,
  type ExtractedCanvasBlock,
} from "./canvas-mirror";

export interface CanvasFormattingLoss {
  kind: "fenced_code_language_unavailable" | "unresolved_container";
  blockId: string | null;
}

/**
 * One canvas download, read into the shape every provider-backed path stores:
 * the whole body as Markdown, and the blocks it came from with Slack's own
 * `temp:C:` ids in document order. The blocks are the only place block identity
 * lives; every targeted write resolves its Slack ids from the latest
 * observation's `blocks[]`.
 */
export interface CanvasObservationEnvelope {
  title: string;
  markdown: string;
  blocks: readonly Readonly<{
    id: string;
    tag: string;
    markdown: string;
  }>[];
  exactFingerprint: string;
  semanticFingerprint: string;
  losses: readonly CanvasFormattingLoss[];
  unresolvedContainers: boolean;
}

/** A document as the merge sees it: a title and one Markdown body. */
export interface CanvasDocument {
  title: string;
  body: string;
}

export type CanvasMergeConflict =
  | Readonly<{ kind: "title"; base: string; latest: string; proposal: string }>
  | Readonly<{ kind: "body" } & MergeConflict>;

export interface CanvasMergeResult {
  title: string;
  body: string;
  /** Empty when both sides' changes merged cleanly. */
  conflicts: readonly CanvasMergeConflict[];
}

function sha256(value: JsonValue): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function normalized(value: string): string {
  return value
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+$/gm, "")
    .trim();
}

function runMarkdown(blocks: readonly Pick<ExtractedCanvasBlock, "markdown">[]): string {
  return blocks
    .map((block) => normalized(block.markdown))
    .filter(Boolean)
    .join("\n\n");
}

/** An observation's body Markdown from its blocks, as a read-back renders it. */
export function canvasBodyMarkdown(
  blocks: readonly Pick<ExtractedCanvasBlock, "markdown">[],
): string {
  return runMarkdown(blocks);
}

export function parseCanvasObservation(
  html: string,
  title: string,
  options: {
    containers?: CanvasContainerSections;
    lookupIds?: readonly string[];
  } = {},
): CanvasObservationEnvelope {
  const displayTitle = normalizeProviderDocumentTitle(title);
  const read = readCanvasBlocks(html, options);
  const titleMarkdown = `# ${title}`;
  const leading = read.blocks[0];
  const injectedTitle =
    leading?.tag === "h1" && normalized(leading.markdown) === normalized(titleMarkdown);
  const body = injectedTitle ? read.blocks.slice(1) : read.blocks;
  const blocks = body.map((block) => ({
    id: block.id,
    tag: block.tag,
    markdown: normalized(block.markdown),
  }));
  const losses: CanvasFormattingLoss[] = body.flatMap((block) =>
    block.markdown.startsWith("```\n")
      ? [{ kind: "fenced_code_language_unavailable" as const, blockId: block.id || null }]
      : [],
  );
  if (read.unresolvedContainers) {
    losses.push({ kind: "unresolved_container", blockId: null });
  }
  const markdown = runMarkdown(blocks);
  return {
    title: displayTitle,
    markdown,
    blocks,
    semanticFingerprint: sha256({ title: displayTitle, markdown }),
    exactFingerprint: sha256({ title, blocks }),
    losses,
    unresolvedContainers: read.unresolvedContainers,
  };
}

/**
 * Three-way merge of a Canvas-backed document: the title is one region, the
 * body merges line by line. Both sides changing the title to different values
 * is a conflict; body conflicts come from `mergeMarkdownThreeWay`, whose merged
 * body already carries `latest` for every overlapping hunk. The caller decides
 * what a non-empty `conflicts` means: the editor shows both readings, the
 * provider writer stops before it dispatches.
 */
export function mergeCanvasDocuments(
  base: CanvasDocument,
  slackLatest: CanvasDocument,
  proposed: CanvasDocument,
): CanvasMergeResult {
  const conflicts: CanvasMergeConflict[] = [];
  const remoteTitleChanged = slackLatest.title !== base.title;
  const localTitleChanged = proposed.title !== base.title;
  if (remoteTitleChanged && localTitleChanged && slackLatest.title !== proposed.title) {
    conflicts.push({
      kind: "title",
      base: base.title,
      latest: slackLatest.title,
      proposal: proposed.title,
    });
  }
  const merged = mergeMarkdownThreeWay(base.body, slackLatest.body, proposed.body);
  for (const hunk of merged.conflicts) conflicts.push({ kind: "body", ...hunk });
  return {
    title: localTitleChanged ? proposed.title : slackLatest.title,
    body: merged.body,
    conflicts,
  };
}
