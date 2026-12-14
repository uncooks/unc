import { MarkdownRenderCache, renderCachedMarkdown } from "@/lib/markdown-render-cache";
import { resetClientCacheGeneration } from "@/lib/client-cache/generation";
import * as markdownRenderer from "@/lib/markdown-render";
import { createElement } from "react";
import { SlackUserNamesContext } from "@/components/chat/slack-user-names";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

/**
 * `MarkdownView` is the read-only surface that replaced Milkdown everywhere the
 * reader cannot type. Two things are worth pinning at the component level (the
 * markdown itself is covered by `tests/lib/markdown-render.test.ts`):
 *
 *   1. it renders the prose statically — no ProseMirror, no contenteditable,
 *      and no per-message dialog tree, which is the whole point of the change;
 *   2. it keeps the wrapper contract the rest of the app leans on
 *      (`.milkdown-wrap` + `.md-prose`, `min-w-0`, the streaming pulse).
 *
 * The link interceptor is stubbed: it consumes `useSettingsModal` and tRPC
 * utils, which throw outside their providers, and its behaviour has its own
 * tests (`tests/lib/markdown-render.test.ts` plus the e2e link specs).
 */
vi.mock("@/hooks/use-custom-link-interceptor", () => ({
  useCustomLinkInterceptor: () => ({
    effectiveProjectId: "p1",
    effectiveTaskId: "t1",
    onClickCapture: () => undefined,
    onTouchStartCapture: () => undefined,
    onTouchEndCapture: () => undefined,
    onTouchMoveCapture: () => undefined,
  }),
}));

const { MarkdownView } = await import("@/components/markdown-view");

describe("MarkdownView", () => {
  it("renders markdown as static prose inside the shared wrapper", () => {
    const html = renderToStaticMarkup(
      createElement(MarkdownView, {
        value: "## Title\n\nBody with `code` and [a link](memory://330).",
        projectId: "p1",
      }),
    );

    expect(html).toContain('class="milkdown-wrap min-w-0"');
    expect(html).toContain('class="md-prose"');
    expect(html).toContain('<h2 data-line="1" data-line-end="1">Title</h2>');
    expect(html).toContain("<code>code</code>");
    expect(html).toContain('href="memory://330"');
  });

  it("shows a stored empty bullet as an empty bullet, not a literal `<br />`", () => {
    const html = renderToStaticMarkup(
      createElement(MarkdownView, { value: "* <br />", projectId: "p1" }),
    );

    expect(html).toContain("<br>");
    expect(html).not.toContain("&lt;br");
  });

  it("renders an inline code ref as a link the shared interceptor can open", () => {
    const html = renderToStaticMarkup(
      createElement(MarkdownView, { value: "Open `memory://330`.", projectId: "p1" }),
    );

    expect(html).toContain(
      '<a href="memory://330" class="md-code-ref" data-ref-kind="memory"><code>memory://330</code></a>',
    );
    expect(html).not.toContain('class="md-ref"');
  });

  it("instantiates no editor: no ProseMirror, nothing contenteditable", () => {
    const html = renderToStaticMarkup(
      createElement(MarkdownView, { value: "plain", projectId: "p1" }),
    );

    expect(html).not.toContain("ProseMirror");
    expect(html).not.toContain("contenteditable");
    // The artifact dialog lives once at the app layout now — a read-only body
    // must not carry a dialog of its own.
    expect(html).not.toContain('role="dialog"');
  });

  it("carries the streaming pulse and a caller's className", () => {
    const html = renderToStaticMarkup(
      createElement(MarkdownView, {
        value: "streaming…",
        streaming: true,
        className: "text-15 text-t1",
      }),
    );
    expect(html).toContain("animate-pulse");
    expect(html).toContain("text-15 text-t1");
  });
});

describe("core transcript Slack mentions", () => {
  it("resolves cached names as literal prose and retains unknown ids", () => {
    const html = renderToStaticMarkup(
      createElement(
        SlackUserNamesContext.Provider,
        {
          value: { names: new Map([["U04ABC", "robin**admin**\u202E"]]), register: vi.fn() },
        },
        createElement(MarkdownView, { value: "Ask <@U04ABC> and <@U05DEF>.", projectId: "p1" }),
      ),
    );
    expect(html).toContain("@robin**admin**");
    expect(html).not.toContain("<strong>admin</strong>");
    expect(html).not.toContain("\u202E");
    expect(html).toContain("&lt;@U05DEF&gt;");
  });
});

describe("bounded remount Markdown cache", () => {
  it("reuses exact sources and evicts the least recently used entry", () => {
    const render = vi.fn((source: string) => `<p>${source}</p>`);
    const cache = new MarkdownRenderCache(render, 2, 1024);
    cache.get("a");
    cache.get("b");
    cache.get("a");
    cache.get("c");
    cache.get("b");
    expect(render.mock.calls.map(([source]) => source)).toEqual(["a", "b", "c", "b"]);
    cache.clear();
    cache.get("b");
    expect(render).toHaveBeenCalledTimes(5);
  });
  it("keys entries by the project the prose is read in", () => {
    const render = vi.fn((source: string, slug: string | null) =>
      markdownRenderer.renderMarkdownToHtml(source, slug),
    );
    const cache = new MarkdownRenderCache(render, 10, 1024 * 1024);
    const source = "[#6 Title](unc://hub/task/6)";
    expect(cache.get(source, "go")).toContain("data-ref-foreign");
    expect(cache.get(source, "hub")).not.toContain("data-ref-foreign");
    expect(cache.get(source)).not.toContain("data-ref-foreign");
    expect(cache.get(source, "go")).toContain("data-ref-foreign");
    expect(render.mock.calls).toEqual([
      [source, "go"],
      [source, "hub"],
      [source, null],
    ]);
  });

  it("bounds source plus HTML UTF-16 bytes and bypasses oversized entries", () => {
    const render = vi.fn((source: string) => source);
    const cache = new MarkdownRenderCache(render, 10, 8);
    cache.get("a");
    cache.get("b");
    cache.get("c");
    cache.get("a");
    expect(render).toHaveBeenCalledTimes(4);
    cache.get("huge");
    cache.get("huge");
    expect(render).toHaveBeenCalledTimes(6);
    cache.get("c");
    expect(render).toHaveBeenCalledTimes(6);
  });
  it("keeps SSR uncached and clears browser entries with the auth/cache generation", () => {
    const render = vi.spyOn(markdownRenderer, "renderMarkdownToHtml");
    try {
      renderCachedMarkdown("server cache test");
      renderCachedMarkdown("server cache test");
      expect(render).toHaveBeenCalledTimes(2);
      vi.stubGlobal("window", {});
      resetClientCacheGeneration();
      render.mockClear();
      renderCachedMarkdown("browser cache test");
      renderCachedMarkdown("browser cache test");
      expect(render).toHaveBeenCalledTimes(1);
      resetClientCacheGeneration();
      renderCachedMarkdown("browser cache test");
      expect(render).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
      render.mockRestore();
      resetClientCacheGeneration();
    }
  });
});

describe("MarkdownView — CI failure notice through its loop template", () => {
  it("renders a composed summary's test diff as code and its logs as links", async () => {
    const { formatCiFailureNotice } = await import("@/server/engine/messages");
    const { render } = await import("@/server/integrations/routing/template-language/render");
    const diff = [
      "AssertionError: expected 'You are a [ROLE] agent' to contain 'no *other*'",
      "",
      "- Expected",
      "+ Received",
      "",
      "- no *other* `colleague`",
      "+ You are a [ROLE] agent",
    ].join("\n");
    const summary = formatCiFailureNotice(
      {
        headSha: "a".repeat(40),
        failedNames: ["test-app 1/4"],
        jobs: [
          { name: "test-app 1/4", log: { filename: "ci-test-app-1-4-45440.log", uploadId: "u1" } },
        ],
        checkOutputs: [],
        tests: [
          {
            suite: "test-app",
            name: "solo > defines [ROLE]",
            message: diff,
            jobs: ["test-app 1/4"],
            shared: false,
          },
        ],
        annotations: [],
        annotationsTruncated: [],
      },
      {
        overflowFiles: {
          checkOutput: { filename: "o.txt", uploadId: "u2" },
          tests: { filename: "t.txt", uploadId: "u3" },
          annotations: { filename: "a.txt", uploadId: "u4" },
        },
      },
    ).text;
    const body = render(
      "{payload.failureSummary}",
      {
        event: { provider: "gitlab", text: summary },
        payload: { kind: "ci", failureSummary: summary, failureSummaryFormat: "markdown" },
      },
      { mode: "markdown" },
    ).text;
    const html = renderToStaticMarkup(
      createElement(MarkdownView, { value: body, projectId: "p1" }),
    );
    const code = /<pre[^>]*><code[^>]*>([\s\S]*?)<\/code><\/pre>/.exec(html)?.[1] ?? "";
    const decoded = code
      .replaceAll("&#x27;", "'")
      .replaceAll("&quot;", '"')
      .replaceAll("&lt;", "<")
      .replaceAll("&gt;", ">")
      .replaceAll("&amp;", "&");
    expect(decoded.trimEnd()).toBe(diff);
    expect(html).toContain('href="upload://u1"');
    expect(html).toContain("solo &gt; defines [ROLE]");
    expect(html).not.toContain("\\[");
    expect(html).not.toContain("<li>Expected");
  });
});
