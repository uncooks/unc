import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { lineInBlock } from "@/lib/comment-source-line";
import { boundedCommentQuote, DOCUMENT_DIFF_COMMENT_QUOTE_MAX } from "@/lib/document-diff-client";
import { renderMarkdownToHtml } from "@/lib/markdown-render";

/**
 * The renderer stamps each block with its source lines, and a comment takes
 * the line within its block that holds the selected text. The DOM step between
 * them, `closest("[data-line]")` from the selection, is stood in for here by
 * the last stamped block opened before `anchor`, the selected text as it
 * appears in the HTML.
 */
const plan = readFileSync(
  new URL("../components/fixtures/sample-plan.md", import.meta.url),
  "utf8",
);
const planLines = plan.split("\n");

function lineOf(text: string): number {
  return planLines.findIndex((l) => l.includes(text)) + 1;
}

/** The innermost stamped block holding `anchor` in the rendered HTML. */
function blockAt(html: string, anchor: string): { start: number; end: number } {
  const at = html.indexOf(anchor);
  expect(at).toBeGreaterThan(-1);
  expect(html.indexOf(anchor, at + 1)).toBe(-1);
  const stamps = [...html.slice(0, at).matchAll(/data-line="(\d+)" data-line-end="(\d+)"/g)];
  const last = stamps[stamps.length - 1];
  expect(last).toBeDefined();
  return { start: Number(last?.[1]), end: Number(last?.[2]) };
}

function commentLine(markdown: string, text: string, anchor = text): number {
  return lineInBlock(markdown.split("\n"), blockAt(renderMarkdownToHtml(markdown), anchor), text);
}

describe("comment-source-line", () => {
  describe("source line stamps", () => {
    it("puts each block's 1-based source lines on it", () => {
      const html = renderMarkdownToHtml(
        "# Title\n\nfirst\nsecond\n\n- item\n\n```ts\nconst a = 1;\n```",
      );
      expect(html).toContain('<h1 data-line="1" data-line-end="1">');
      expect(html).toContain('<p data-line="3" data-line-end="4">');
      expect(html).toContain('<li data-line="6" data-line-end="7">');
      expect(html).toContain('data-line="8" data-line-end="10"');
    });

    it("stamps a diagram block with its whole fence", () => {
      const html = renderMarkdownToHtml("text\n\n```mermaid\nflowchart LR\n  A --> B\n```");
      expect(html).toContain(
        '<div class="md-diagram" data-diagram="mermaid" data-line="3" data-line-end="6">',
      );
    });
  });

  describe("lineInBlock", () => {
    it("takes a deep list item's own line, not the same words in earlier prose", () => {
      const trueLine = lineOf("     - Validate the country we ship to");
      expect(lineOf("Validate the country we ship to in a couple")).toBeLessThan(trueLine);
      expect(
        commentLine(plan, "Validate the country we ship to", ">Validate the country we ship to<"),
      ).toBe(trueLine);
    });

    it("matches a line whose source has inline markdown the selection lacks", () => {
      expect(
        commentLine(
          plan,
          "Disable the Pay now button while validation is pending.",
          "Disable the <strong>Pay now</strong> button",
        ),
      ).toBe(lineOf("Disable the **Pay now** button while validation is pending."));
    });

    it("finds the source line a soft-wrapped paragraph's text is on", () => {
      expect(commentLine(plan, "cart itself accepts any input")).toBe(
        lineOf("cart itself accepts any input"),
      );
    });

    it("takes a diagram label's line inside its fence, not the same word in prose", () => {
      const markdown = [
        "Workers run the jobs.",
        "",
        "```mermaid",
        "flowchart LR",
        "  Q[Job queue] --> W[Workers]",
        "  W --> S[(Blob store)]",
        "```",
      ].join("\n");
      const block = { start: 3, end: 7 };
      expect(lineInBlock(markdown.split("\n"), block, "Workers")).toBe(5);
      expect(lineInBlock(markdown.split("\n"), block, "Blob store")).toBe(6);
    });

    it("falls back to the block's first line when the text is not in its source", () => {
      expect(lineInBlock(["a", "b", "c"], { start: 2, end: 3 }, "rendered differently")).toBe(2);
    });
  });
});

describe("document diff comment quote bound", () => {
  it("keeps a quote within the comment API limit and marks a cut", () => {
    expect(boundedCommentQuote("short")).toBe("short");
    const exact = "x".repeat(DOCUMENT_DIFF_COMMENT_QUOTE_MAX);
    expect(boundedCommentQuote(exact)).toBe(exact);
    const cut = boundedCommentQuote("y".repeat(DOCUMENT_DIFF_COMMENT_QUOTE_MAX + 10));
    expect(cut).toHaveLength(DOCUMENT_DIFF_COMMENT_QUOTE_MAX);
    expect(cut.endsWith("…")).toBe(true);
  });

  it("cuts before an emoji the limit would split, leaving no lone surrogate", () => {
    const quote = `${"a".repeat(DOCUMENT_DIFF_COMMENT_QUOTE_MAX - 2)}😀b`;
    const cut = boundedCommentQuote(quote);
    expect(cut).toBe(`${"a".repeat(DOCUMENT_DIFF_COMMENT_QUOTE_MAX - 2)}…`);
    expect(cut.isWellFormed()).toBe(true);
    expect(cut.length).toBeLessThanOrEqual(DOCUMENT_DIFF_COMMENT_QUOTE_MAX);
  });
});
