import MarkdownIt from "markdown-it";
import type Token from "markdown-it/lib/token.mjs";
import { parseUncRef } from "@/lib/unc-ref";

export interface AuthorControlledWireframeText {
  /**
   * Pass only prose written by the actor. Do not pass rendered task context,
   * quoted provider messages, transcript projections, or generated packets.
   */
  kind: "author_controlled_wireframe_text";
  /** One message, or separate Markdown fields in source order. */
  markdown: string | readonly string[];
  /** Canonical refs supplied by a trusted picker outside the Markdown body. */
  selectedWireframeRefs?: readonly string[];
}

export interface ParsedWireframeReference {
  projectSlug: string;
  wireframeSequence: number;
  revision: number | null;
  source: "selected" | "prose" | "markdown_destination";
  value: string;
}

function parseCandidate(
  value: string,
  source: ParsedWireframeReference["source"],
): ParsedWireframeReference | null {
  const ref = parseUncRef(value);
  if (ref?.kind === "wireframe") {
    return {
      projectSlug: ref.projectSlug,
      wireframeSequence: ref.wireframeSequence,
      revision: null,
      source,
      value,
    };
  }
  if (ref?.kind === "wireframeRevision") {
    return {
      projectSlug: ref.projectSlug,
      wireframeSequence: ref.wireframeSequence,
      revision: ref.revision,
      source,
      value,
    };
  }
  return null;
}

/** Slack's flat link form is transport syntax. Stored text remains unchanged. */
export function normalizeSlackWireframeRefText(value: string): string {
  return value
    .replace(/<((?:unc:\/\/)[^<>|\s]+)(?:\|[^<>]*)?>/g, "$1")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

const WIREFRAME_CANDIDATE = /unc:\/\/[^\s<>()\[\]{}"'`]+/g;
const LEADING_BOUNDARY = /[\s([<{]/;
const TRAILING_PUNCTUATION = /[.,;:!?]+$/;

function candidatesInText(value: string): string[] {
  const found: string[] = [];
  for (const match of value.matchAll(WIREFRAME_CANDIDATE)) {
    const index = match.index;
    if (index > 0 && !LEADING_BOUNDARY.test(value[index - 1] ?? "")) continue;
    found.push(match[0].replace(TRAILING_PUNCTUATION, ""));
  }
  return found;
}

function authoredSource(value: string): string {
  let generatedFence: string | null = null;
  return value
    .split("\n")
    .map((line) => {
      if (generatedFence === null) {
        const opening = /^<<<([a-z][a-z\d-]*)\s*$/.exec(line)?.[1];
        if (opening !== undefined) {
          generatedFence = opening;
          return "";
        }
        return line;
      }
      if (line === `${generatedFence}>>>`) generatedFence = null;
      return "";
    })
    .join("\n");
}

const markdown = new MarkdownIt("commonmark");

function inlineCandidates(children: readonly Token[]): ParsedWireframeReference[] {
  const found: ParsedWireframeReference[] = [];
  let visible = "";
  let destination: string | null = null;
  let destinationLabel = "";

  const flushVisible = () => {
    for (const value of candidatesInText(visible)) {
      const parsed = parseCandidate(value, "prose");
      if (parsed !== null) found.push(parsed);
    }
    visible = "";
  };

  for (const token of children) {
    if (token.type === "code_inline") {
      flushVisible();
      continue;
    }
    if (token.type === "link_open") {
      flushVisible();
      destination = token.attrGet("href");
      destinationLabel = "";
      continue;
    }
    if (token.type === "link_close") {
      flushVisible();
      if (destination !== null && destination !== destinationLabel) {
        for (const value of candidatesInText(destination)) {
          const parsed = parseCandidate(value, "markdown_destination");
          if (parsed !== null) found.push(parsed);
        }
      }
      destination = null;
      destinationLabel = "";
      continue;
    }
    if (token.type === "image") {
      flushVisible();
      const source = token.attrGet("src");
      if (source !== null) {
        for (const value of candidatesInText(source)) {
          const parsed = parseCandidate(value, "markdown_destination");
          if (parsed !== null) found.push(parsed);
        }
      }
      continue;
    }
    if (token.type === "text") {
      visible += token.content;
      if (destination !== null) destinationLabel += token.content;
      continue;
    }
    if (token.type === "softbreak" || token.type === "hardbreak") {
      visible += "\n";
      if (destination !== null) destinationLabel += "\n";
    }
  }
  flushVisible();
  return found;
}

function markdownCandidates(source: string): ParsedWireframeReference[] {
  const found: ParsedWireframeReference[] = [];
  let blockquoteDepth = 0;
  for (const token of markdown.parse(authoredSource(source), {})) {
    if (token.type === "blockquote_open") {
      blockquoteDepth += 1;
      continue;
    }
    if (token.type === "blockquote_close") {
      blockquoteDepth -= 1;
      continue;
    }
    if (blockquoteDepth > 0 || token.type !== "inline") continue;
    found.push(...inlineCandidates(token.children ?? []));
  }
  return found;
}

/** Parse spelling and source position only. Server helpers enforce authority. */
export function extractWireframeReferences(
  input: AuthorControlledWireframeText,
): ParsedWireframeReference[] {
  const found: ParsedWireframeReference[] = [];
  for (const value of input.selectedWireframeRefs ?? []) {
    const parsed = parseCandidate(value, "selected");
    if (parsed !== null) found.push(parsed);
  }
  const fields = typeof input.markdown === "string" ? [input.markdown] : input.markdown;
  for (const field of fields) found.push(...markdownCandidates(field));
  return found;
}
