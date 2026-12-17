import MarkdownIt from "markdown-it";
import type Token from "markdown-it/lib/token.mjs";

import type { UrlPolicy } from "@/lib/tenant-host";
import { parseAppEntityUrl } from "@/lib/app-url-ref";
import { findCustomLinks } from "@/lib/custom-link";
import {
  formatDocumentRef,
  formatTaskRef,
  parseDocumentTaskRefSource,
  parseUncRef,
  type DocumentProposalUncRef,
  type UncRef,
} from "@/lib/unc-ref";

export interface DirectHumanDocumentRefInput {
  /**
   * Text authored directly by an authenticated human. Callers must not pass
   * agent output, relayed messages, unfurls, or quoted provider content here.
   */
  kind: "direct_human_message";
  /** One message, or separate Markdown fields in source order. */
  normalizedText: string | readonly string[];
  /** Canonical refs selected by a trusted picker, outside the Markdown body. */
  selectedDocumentRefs?: readonly string[];
  selectedWireframeRefs?: readonly string[];
  /** External app URL policy. Without it, pasted browser links are inert. */
  urlPolicy: UrlPolicy | null;
}

export interface ParsedHumanDocumentRef {
  projectSlug: string;
  documentSequence: number;
  revision: number | null;
  accountSlug: string | null;
  source: "selected" | "message";
  value: string;
}

function parseCandidate(
  value: string,
  source: ParsedHumanDocumentRef["source"],
  urlPolicy: UrlPolicy | null,
): ParsedHumanDocumentRef | null {
  const ref = parseUncRef(value);
  if (ref?.kind === "document") {
    return {
      projectSlug: ref.projectSlug,
      documentSequence: ref.documentSequence,
      revision: null,
      accountSlug: null,
      source,
      value,
    };
  }
  if (ref?.kind === "documentRevision") {
    return {
      projectSlug: ref.projectSlug,
      documentSequence: ref.documentSequence,
      revision: ref.revision,
      accountSlug: null,
      source,
      value,
    };
  }
  if (urlPolicy === null || !value.startsWith("https://")) return null;
  const parsed = parseAppEntityUrl(value, urlPolicy);
  if (parsed?.kind !== "document") return null;
  return {
    projectSlug: parsed.projectSlug,
    documentSequence: parsed.documentSeq,
    revision: null,
    accountSlug: parsed.accountSlug,
    source,
    value,
  };
}

const markdown = new MarkdownIt("commonmark");

/** Drop delimited context blocks, keeping line count for the Markdown parser. */
export function withoutProviderQuotedContent(value: string): string {
  let fence: string | null = null;
  return value
    .split("\n")
    .map((line) => {
      const start = /^<<<([a-z][a-z0-9-]*)\s*$/.exec(line)?.[1];
      if (fence === null && start) {
        fence = start;
        return "";
      }
      if (fence !== null) {
        if (line === `${fence}>>>`) fence = null;
        return "";
      }
      return line;
    })
    .join("\n");
}

const DOCUMENT_CANDIDATE = /(?:unc:\/\/[^\s<>|()\[\]{}"'`]+|https:\/\/[^\s<>|()\[\]{}"'`]+)/g;
const LEADING_BOUNDARY = /[\s([<{]/;
const TRAILING_PUNCTUATION = /[.,;:!?]+$/;

function candidatesInText(value: string): string[] {
  const found: string[] = [];
  for (const match of value.matchAll(DOCUMENT_CANDIDATE)) {
    const index = match.index;
    const raw = match[0];
    if (index > 0 && !LEADING_BOUNDARY.test(value[index - 1] ?? "")) continue;
    found.push(raw.replace(TRAILING_PUNCTUATION, ""));
  }
  return found;
}

function inlineCandidates(
  children: readonly Token[],
  /**
   * `agent`: inline code spans holding one ref count, and visible text uses
   * the renderer's bare custom-link rules, so every ref a reader sees as a link
   * is found.
   */
  options: { agent: boolean } = { agent: false },
): string[] {
  const found: string[] = [];
  let visible = "";
  let linkHref: string | null = null;
  let linkLabel = "";

  const flushVisible = () => {
    found.push(
      ...(options.agent
        ? findCustomLinks(visible).map((match) => match.href)
        : candidatesInText(visible)),
    );
    visible = "";
  };

  for (const token of children) {
    if (token.type === "code_inline") {
      flushVisible();
      if (options.agent) {
        const content = token.content.trim();
        if (parseUncRef(content) ?? parseDocumentTaskRefSource(content)) found.push(content);
      }
      continue;
    }
    if (token.type === "link_open") {
      flushVisible();
      linkHref = token.attrGet("href");
      linkLabel = "";
      continue;
    }
    if (token.type === "link_close") {
      flushVisible();
      // An agent's explicit target is one identity, never prose to trim.
      if (linkHref !== null && options.agent) found.push(linkHref);
      else if (linkHref !== null && linkHref !== linkLabel) {
        found.push(...candidatesInText(linkHref));
      }
      linkHref = null;
      linkLabel = "";
      continue;
    }
    if (token.type === "image") {
      flushVisible();
      const source = token.attrGet("src");
      if (source !== null) {
        if (options.agent) found.push(source);
        else found.push(...candidatesInText(source));
      }
      continue;
    }
    if (token.type === "text") {
      // Inside an agent's link only its target names a document.
      if (options.agent && linkHref !== null) continue;
      visible += token.content;
      if (linkHref !== null) linkLabel += token.content;
      continue;
    }
    if (token.type === "softbreak" || token.type === "hardbreak") {
      visible += "\n";
      if (linkHref !== null) linkLabel += "\n";
    }
  }
  flushVisible();
  return found;
}

function messageCandidates(markdownSource: string | readonly string[]): string[] {
  if (typeof markdownSource !== "string") {
    return [...new Set(markdownSource.flatMap((source) => messageCandidates(source)))];
  }
  const found: string[] = [];
  let blockquoteDepth = 0;
  const source = withoutProviderQuotedContent(markdownSource);
  for (const token of markdown.parse(source, {})) {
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

/**
 * Extract document identities only from a normalized, direct human message.
 * Parsing proves spelling, not authority. Server ingress resolves every result
 * under the authenticated member and host-task transaction.
 */
export function extractDirectHumanDocumentRefs(
  input: DirectHumanDocumentRefInput,
): ParsedHumanDocumentRef[] {
  const { urlPolicy } = input;
  const results: ParsedHumanDocumentRef[] = [];
  for (const value of input.selectedDocumentRefs ?? []) {
    const parsed = parseCandidate(value, "selected", urlPolicy);
    if (parsed !== null) results.push(parsed);
  }
  for (const value of messageCandidates(input.normalizedText)) {
    const parsed = parseCandidate(value, "message", urlPolicy);
    if (parsed !== null) results.push(parsed);
  }
  return results;
}

export interface ParsedAgentDocumentRef {
  projectSlug: string;
  documentSequence: number;
  revision: number | null;
  value: string;
}

/**
 * Extract canonical document refs from agent-authored Markdown:
 * visible text, link targets, blockquotes and inline code spans holding exactly
 * one ref. Fenced and indented code blocks stay inert; browser links are not
 * identities for agents.
 */
export function extractAgentDocumentRefs(markdownSource: string): ParsedAgentDocumentRef[] {
  const results: ParsedAgentDocumentRef[] = [];
  for (const token of markdown.parse(markdownSource, {})) {
    if (token.type !== "inline") continue;
    for (const value of inlineCandidates(token.children ?? [], { agent: true })) {
      const parsed = parseCandidate(value, "message", null);
      if (parsed === null) continue;
      results.push({
        projectSlug: parsed.projectSlug,
        documentSequence: parsed.documentSequence,
        revision: parsed.revision,
        value: parsed.value,
      });
    }
  }
  return results;
}

export interface ParsedAuthoredTaskRef {
  ref: UncRef | DocumentProposalUncRef;
  /** Exact spelling from the accepted text (or trusted picker). */
  value: string;
  /** Canonical address after URL normalization. */
  canonicalRef: string;
  accountSlug: string | null;
  source: "selected" | "message";
}

function authoredRef(
  value: string,
  source: ParsedAuthoredTaskRef["source"],
  policy: UrlPolicy | null,
): ParsedAuthoredTaskRef | null {
  const ref = parseUncRef(value) ?? parseDocumentTaskRefSource(value);
  if (ref) return { ref, value, canonicalRef: value, accountSlug: null, source };
  if (!policy || !value.startsWith("https://")) return null;
  const parsed = parseAppEntityUrl(value, policy);
  if (parsed?.kind !== "task" && parsed?.kind !== "document") return null;
  try {
    const canonicalRef =
      parsed.kind === "task"
        ? formatTaskRef(parsed.projectSlug, parsed.taskNumber)
        : formatDocumentRef(parsed.projectSlug, parsed.documentSeq);
    const canonical = parseUncRef(canonicalRef);
    return (
      canonical && { ref: canonical, value, canonicalRef, accountSlug: parsed.accountSlug, source }
    );
  } catch {
    // App paths admit slugs that cannot be rendered as unc refs.
    return null;
  }
}

function deduplicateAuthoredRefs(refs: (ParsedAuthoredTaskRef | null)[]): ParsedAuthoredTaskRef[] {
  const seen = new Set<string>();
  return refs.filter((ref): ref is ParsedAuthoredTaskRef => {
    if (!ref) return false;
    const key = JSON.stringify([ref.accountSlug, ref.ref]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Human prose and trusted selections, without provider quotes or Markdown code. */
export function extractDirectHumanTaskRefs(
  input: DirectHumanDocumentRefInput,
): ParsedAuthoredTaskRef[] {
  const documents = (input.selectedDocumentRefs ?? []).map((value) => {
    const candidate = authoredRef(value, "selected", input.urlPolicy);
    return candidate?.ref.kind === "document" || candidate?.ref.kind === "documentRevision"
      ? candidate
      : null;
  });
  const wireframes = (input.selectedWireframeRefs ?? []).map((value) => {
    const candidate = authoredRef(value, "selected", null);
    return candidate?.ref.kind === "wireframe" || candidate?.ref.kind === "wireframeRevision"
      ? candidate
      : null;
  });
  return deduplicateAuthoredRefs([
    ...documents,
    ...wireframes,
    ...messageCandidates(input.normalizedText).map((value) =>
      authoredRef(value, "message", input.urlPolicy),
    ),
  ]);
}

/** Authored collab Markdown only; the caller must never pass generated or relayed text. */
export function extractAgentTaskRefs(markdownSource: string): ParsedAuthoredTaskRef[] {
  return deduplicateAuthoredRefs(
    markdown
      .parse(withoutProviderQuotedContent(markdownSource), {})
      .filter((token) => token.type === "inline")
      .flatMap((token) => inlineCandidates(token.children ?? [], { agent: true }))
      .map((value) => authoredRef(value, "message", null)),
  );
}
