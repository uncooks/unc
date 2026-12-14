import { extractUserMentions } from "@/server/engine/user-mentions";
import { describe, expect, it } from "vitest";
import {
  literalEmptyLinePlaceholders,
  mermaidFences,
  renderEmbedMarkdownToHtml,
  renderMarkdownToHtml,
} from "@/lib/markdown-render";
import { stripMarkdownForDisplay, stripMarkdownToPlainText } from "@/lib/strip-markdown";
import {
  containsCustomLink,
  CUSTOM_LINK_PROTOCOL_RE,
  findCustomLinks,
  matchCustomLinkAt,
  parseCustomLink,
  formatUserMentionLink,
} from "@/lib/custom-link";

describe("markdown-render", () => {
  /**
   * The read-only renderer replaced ~1000 Milkdown editors per large transcript,
   * so what it must not lose is everything those editors rendered. Each case here
   * pins one behaviour of Milkdown's commonmark+gfm that the static path has to
   * reproduce — or one documented divergence, so a future change to either side
   * shows up as a failing test rather than as a visual regression nobody notices.
   */
  describe("renderMarkdownToHtml", () => {
    it("renders GFM tables with alignment", () => {
      const html = renderMarkdownToHtml("| a | b |\n|---|--:|\n| 1 | 2 |");
      expect(html).toContain('<table data-line="1" data-line-end="3">');
      expect(html).toContain('<thead data-line="1" data-line-end="1">');
      expect(html).toContain('<th style="text-align:right">b</th>');
      expect(html).toContain('<td style="text-align:right">2</td>');
    });

    it("renders fenced code with its language class and escapes its contents", () => {
      const html = renderMarkdownToHtml("```ts\nconst x = `<b>` as unknown;\n```");
      expect(html).toContain('<pre><code data-line="1" data-line-end="3" class="language-ts">');
      expect(html).toContain("&lt;b&gt;");
      expect(html).not.toContain("<b>");
    });

    it("emits list-item paragraphs even for a tight list", () => {
      // Milkdown's list item is `content: 'paragraph block*'`, so ProseMirror
      // always wraps. markdown-it would drop the <p> here and the two would
      // render with different vertical rhythm.
      const html = renderMarkdownToHtml("- one\n- two");
      expect(html).toContain(
        '<li data-line="1" data-line-end="1">\n<p data-line="1" data-line-end="1">one</p>\n</li>',
      );
    });

    it("renders GFM task lists the way the stylesheet expects", () => {
      const html = renderMarkdownToHtml("- [x] done **now**\n- [ ] not\n- plain");
      expect(html).toContain('<li data-item-type="task" data-checked="true" data-line="1"');
      expect(html).toContain('<li data-item-type="task" data-checked="false" data-line="2"');
      // The marker itself is consumed, not printed…
      expect(html).not.toContain("[x]");
      expect(html).not.toContain("[ ]");
      // …and the rest of the item, including its inline markup, survives.
      expect(html).toContain("done <strong>now</strong>");
      // A non-task item stays a plain <li>.
      expect(html).toContain(
        '<li data-line="3" data-line-end="3">\n<p data-line="3" data-line-end="3">plain</p>\n</li>',
      );
    });

    it("renders a soft break as <br>, because the static side cannot use pre-wrap", () => {
      expect(renderMarkdownToHtml("one\ntwo")).toContain("one<br>two");
    });

    it("keeps the spacing inside a code span — the stylesheet exempts it from collapsing", () => {
      expect(renderMarkdownToHtml("`git log    --graph`")).toContain(
        "<code>git log    --graph</code>",
      );
    });

    it("treats a bare `- [x]` as a task item", () => {
      const html = renderMarkdownToHtml("- [x]\n- [ ]");
      expect(html).toContain('data-checked="true"');
      expect(html).toContain('data-checked="false"');
      expect(html).not.toContain("[x]");
    });

    it("escapes raw HTML instead of injecting it — same as Milkdown's html node", () => {
      const html = renderMarkdownToHtml('<img src=x onerror="alert(1)"> and <b>bold</b>');
      // Escaped, i.e. it reaches the reader as the text it is. The `<` of every
      // tag is gone, which is what makes injecting markup impossible.
      expect(html).toContain("&lt;img");
      expect(html).toContain("&lt;b&gt;bold&lt;/b&gt;");
      expect(html).not.toContain("<img");
      expect(html).not.toContain("<b>");
    });

    it("reads a paragraph of only `<br>` as an empty line — Milkdown's empty-paragraph placeholder", () => {
      // An empty bullet, as the editor writes `- ` typed alone.
      const bullet = renderMarkdownToHtml("* <br />");
      expect(bullet).toMatch(/<li[^>]*>\s*<p[^>]*><br>/);
      expect(bullet).not.toContain("&lt;br");
      for (const source of ["<BR/>", "> <br />", "* [x] <br />"]) {
        const html = renderMarkdownToHtml(source);
        expect(html, source).toContain("<br>");
        expect(html, source).not.toContain("&lt;br");
      }
    });

    it.each([
      "a <br /> b",
      "Before\n<br />\nAfter",
      "# <br />",
      "<br/ >",
      "\\<br />",
      "`<br />`",
      "    <br />",
    ])("keeps a `<br>` that is not a placeholder paragraph visible: %j", (source) => {
      expect(renderMarkdownToHtml(source)).toContain("&lt;br");
    });

    it("shows a placeholder literally once escaped for a surface that shows text as sent", () => {
      expect(renderMarkdownToHtml(literalEmptyLinePlaceholders("* <br />"))).toContain("&lt;br");
      expect(literalEmptyLinePlaceholders("a <br /> b")).toBe("a <br /> b");
    });

    it("keeps every supported custom protocol href verbatim", () => {
      const html = renderMarkdownToHtml(
        [
          "[m](memory://330)",
          "[a](agent://coordinator)",
          "[u](upload://0d5e2a1c-1111-4222-8333-444455556666)",
          "[f](file://app/src/components/chat-transcript.tsx)",
          "[ref](unc://p/result/7-2/3)",
        ].join("\n\n"),
      );
      expect(html).toContain('href="memory://330"');
      expect(html).toContain('href="agent://coordinator"');
      expect(html).toContain('href="upload://0d5e2a1c-1111-4222-8333-444455556666"');
      expect(html).toContain('href="file://app/src/components/chat-transcript.tsx"');
      expect(html).toContain('href="unc://p/result/7-2/3"');
    });

    it("does not percent-encode a custom href — the link parser reads it raw", () => {
      // `resolveFileLinkUrl` encodes the path itself; normalizing here would
      // double-encode it, and Milkdown passes the raw mdast url through.
      const html = renderMarkdownToHtml("[f](<file://app/src/a b.ts>)");
      expect(html).toContain('href="file://app/src/a b.ts"');
      expect(html).not.toContain("%20");
    });

    it("still drops the dangerous schemes markdown-it blocks by default", () => {
      const html = renderMarkdownToHtml(
        "[a](javascript:alert(1)) [b](vbscript:x) [c](data:text/html,<script>)",
      );
      // Blocked means "not a link": the scheme survives as literal TEXT (which
      // is inert), but no anchor is produced for it.
      expect(html).not.toContain("<a ");
      expect(html).not.toContain("href=");
    });

    it("keeps ordinary links", () => {
      expect(renderMarkdownToHtml("[x](https://example.com/a)")).toContain(
        '<a href="https://example.com/a">x</a>',
      );
    });

    it("autolinks a bare URL but not a bare domain (documented divergence)", () => {
      expect(renderMarkdownToHtml("see https://example.com/a")).toContain(
        '<a href="https://example.com/a">',
      );
      // KNOWN GAP vs remark-gfm: `www.` and bare domains are left as text.
      expect(renderMarkdownToHtml("see www.example.com")).not.toContain("<a ");
      expect(renderMarkdownToHtml("see example.com")).not.toContain("<a ");
    });

    it("renders the remaining inline vocabulary", () => {
      const html = renderMarkdownToHtml("**b** _i_ ~~s~~ `c`\n\n> quote\n\n---");
      expect(html).toContain("<strong>b</strong>");
      expect(html).toContain("<em>i</em>");
      expect(html).toContain("<s>s</s>");
      expect(html).toContain("<code>c</code>");
      expect(html).toContain('<blockquote data-line="3" data-line-end="3">');
      expect(html).toContain("<hr>");
    });

    it("is deterministic — the renderer carries no state between calls", () => {
      const src = "# Heading\n\nbody with `code` and a [link](memory://1)";
      const first = renderMarkdownToHtml(src);
      renderMarkdownToHtml("- [x] something else\n\n| a |\n|---|\n| 1 |");
      expect(renderMarkdownToHtml(src)).toBe(first);
    });
  });

  // Every row of the boundary table in `lib/custom-link.ts`, driven end to end
  // through the real renderer rather than through the matcher. A wrong offset
  // contract between the core rule and the matcher fails here instead of
  // shipping a link to the wrong file.
  describe("bare custom refs", () => {
    const anchors = (markdown: string): { href: string; label: string; pill: boolean }[] => {
      const html = renderMarkdownToHtml(markdown);
      return [...html.matchAll(/<a href="([^"]*)"([^>]*)>(.*?)<\/a>/g)].map((match) => ({
        href: match[1] ?? "",
        pill: (match[2] ?? "").includes('class="md-ref"'),
        label: (match[3] ?? "").replace(/<[^>]*>/g, ""),
      }));
    };

    it.each([
      ["See unc://p/task/7 for details.", ["unc://p/task/7"]],
      ["memory://12abc", []],
      ["xmemory://12", []],
      ["file://README.md.", ["file://README.md"]],
      ["agent://coordinator.", ["agent://coordinator"]],
      ["(see unc://p/task/7)", ["unc://p/task/7"]],
      ["unc://p/task/7, and unc://p/task/8;", ["unc://p/task/7", "unc://p/task/8"]],
      ["unc://p/task/0", []],
      ["see unc://p/task/7and8", []],
      ["unc://p/task/7.5", []],
      ["file://src/a#b.ts", ["file://src/a#b.ts"]],
      // `&amp;` is the HTML attribute encoding of `&`; the DOM reads it back as
      // `&`, which is what the click interceptor and `parseCustomLink` see.
      ["file://src/a?v=2&x=1", ["file://src/a?v=2&amp;x=1"]],
      ["file://src/a(b).ts", []],
      ["Is it file://a.ts?", ["file://a.ts"]],
      ["See memory://717!", ["memory://717"]],
      ["unc://p/task/7!", ["unc://p/task/7"]],
      [
        "upload://550e8400-e29b-41d4-a716-446655440000",
        ["upload://550e8400-e29b-41d4-a716-446655440000"],
      ],
    ])("%s", (markdown, hrefs) => {
      expect(anchors(markdown).map((anchor) => anchor.href)).toEqual(hrefs);
    });

    it("renders a bare ref as a pill labelled with the raw ref", () => {
      expect(anchors("See memory://717 here")).toEqual([
        { href: "memory://717", label: "memory://717", pill: true },
      ]);
    });

    it("renders a labelled custom link as a pill with its label", () => {
      expect(anchors("See [custom link click semantics](memory://717).")).toEqual([
        { href: "memory://717", label: "custom link click semantics", pill: true },
      ]);
    });

    it("does not render an ordinary autolinked URL as a pill", () => {
      expect(anchors("see https://example.com/a")).toEqual([
        { href: "https://example.com/a", label: "https://example.com/a", pill: false },
      ]);
    });

    it("links an inline code ref without a pill and leaves a fenced one alone", () => {
      expect(anchors("`memory://12` and\n\n```\nmemory://13\n```")).toEqual([
        { href: "memory://12", label: "memory://12", pill: false },
      ]);
    });

    it("leaves the href of a ref inside an existing link alone", () => {
      expect(anchors("[memory://12](memory://12)")).toEqual([
        { href: "memory://12", label: "memory://12", pill: true },
      ]);
    });

    // The reason the rule reconstructs a whole inline token's visible text
    // instead of scanning each text child: a mark edge hides the character the
    // boundary rules decide on, in both directions.
    it("reads across a mark edge, in both directions", () => {
      expect(anchors("**x**memory://12")).toEqual([]);
      expect(anchors("*file://src/a*(b).ts")).toEqual([]);
      expect(anchors("**bold** memory://12")).toEqual([
        { href: "memory://12", label: "memory://12", pill: true },
      ]);
    });

    it("drops a ref split across a mark edge rather than linking half of it", () => {
      expect(anchors("file://**src**/a.ts")).toEqual([]);
    });

    it("autolinks inside a task list item, after the marker is stripped", () => {
      expect(anchors("- [ ] see memory://12")).toEqual([
        { href: "memory://12", label: "memory://12", pill: true },
      ]);
    });
  });

  describe("ref pills", () => {
    it("renders the kind, the sprite icon and the label span, with no contenteditable", () => {
      const html = renderMarkdownToHtml("[Plan](unc://p/task/7)");
      expect(html).toBe(
        '<p data-line="1" data-line-end="1"><a href="unc://p/task/7" class="md-ref" data-ref-kind="task" data-ref-project="p">' +
          '<svg class="md-ref-icon" aria-hidden="true" focusable="false"><use href="#ref-icon-task"></use></svg>' +
          '<span class="md-ref-label">Plan</span></a></p>\n',
      );
      expect(html).not.toContain("contenteditable");
    });

    it("maps each protocol to its kind", () => {
      const kinds = (markdown: string) =>
        [...renderMarkdownToHtml(markdown).matchAll(/data-ref-kind="([^"]*)"/g)].map((m) => m[1]);
      expect(
        kinds(
          "memory://1 agent://coordinator upload://550e8400-e29b-41d4-a716-446655440000 file://a.ts unc://p/document/7-3",
        ),
      ).toEqual(["memory", "agent", "upload", "file", "document"]);
    });

    it("gives a malformed custom ref the link kind", () => {
      expect(renderMarkdownToHtml("[x](unc://nope)")).toContain('data-ref-kind="link"');
    });

    it("keeps a formatted label inside the label span", () => {
      expect(renderMarkdownToHtml("[x *y*](memory://3)")).toContain(
        '<span class="md-ref-label">x <em>y</em></span></a>',
      );
    });

    it("marks a ref written bare in prose, and only that one", () => {
      expect(renderMarkdownToHtml("see memory://3 now")).toBe(
        '<p data-line="1" data-line-end="1">see <a href="memory://3" class="md-ref" data-ref-kind="memory" data-ref-bare="">' +
          '<svg class="md-ref-icon" aria-hidden="true" focusable="false"><use href="#ref-icon-memory"></use></svg>' +
          '<span class="md-ref-label">memory://3</span></a> now</p>\n',
      );
      for (const written of ["[memory://3](memory://3)", "<memory://3>", "[x](memory://3)"]) {
        expect(renderMarkdownToHtml(written)).not.toContain("data-ref-bare");
      }
    });

    it("marks a labeled task pill into another project, and only that one", () => {
      const foreign = renderMarkdownToHtml("[#6 Title](unc://hub/task/6)", "go");
      expect(foreign).toContain(
        'data-ref-project="hub" data-ref-foreign="" title="#6 Title · hub"',
      );
      expect(foreign).toContain('<span class="md-ref-label">#6 Title</span>');
      expect(foreign).toContain('href="unc://hub/task/6"');
      const unmarked = [
        renderMarkdownToHtml("[#6 Title](unc://go/task/6)", "go"),
        renderMarkdownToHtml("see unc://hub/task/6 now", "go"),
        renderMarkdownToHtml("[unc://hub/task/6](unc://hub/task/6)", "go"),
        renderMarkdownToHtml("[Doc](unc://hub/document/2)", "go"),
        renderMarkdownToHtml("[#6 Title](unc://hub/task/6)"),
      ];
      for (const html of unmarked) expect(html).not.toContain("data-ref-foreign");
      // An authored link title is kept, and only gains the project.
      const authored = '[Runbook](unc://infra/task/6 "Run only after staging is green")';
      expect(renderMarkdownToHtml(authored, "platform")).toContain(
        'title="Run only after staging is green · infra"',
      );
      expect(renderMarkdownToHtml(authored, "infra")).toContain(
        'title="Run only after staging is green"',
      );
      expect(unmarked[0]).toContain('data-ref-project="go"');
      expect(unmarked[1]).not.toContain("data-ref-project");
    });

    it("labels an empty link with its href", () => {
      expect(renderMarkdownToHtml("[](memory://3)")).toContain(
        '<span class="md-ref-label">memory://3</span>',
      );
    });
  });

  describe("inline code refs", () => {
    it("wraps the code span in a link that is not a pill", () => {
      expect(renderMarkdownToHtml("see `unc://p/result/903-1` now")).toBe(
        '<p data-line="1" data-line-end="1">see <a href="unc://p/result/903-1" class="md-code-ref" data-ref-kind="result">' +
          "<code>unc://p/result/903-1</code></a> now</p>\n",
      );
    });

    it.each([
      ["memory://12", "memory"],
      ["agent://coordinator", "agent"],
      ["upload://550e8400-e29b-41d4-a716-446655440000", "upload"],
      ["file://src/a.ts", "file"],
      ["unc://p/task/7", "task"],
      ["user://u_1", "user"],
    ])("links %s as %s", (ref, kind) => {
      const html = renderMarkdownToHtml(`\`${ref}\``);
      expect(html).toContain(
        `<a href="${ref}" class="md-code-ref" data-ref-kind="${kind}"><code>${ref}</code></a>`,
      );
      expect(html).not.toContain('md-ref"');
    });

    it.each([
      "`memory://12abc`",
      "`see memory://12`",
      "`memory://12 and memory://13`",
      "`unc://p/task/0`",
      "`unc://nope`",
      "`https://example.com`",
      "`agent://`",
    ])("leaves %s as plain code", (markdown) => {
      const html = renderMarkdownToHtml(markdown);
      expect(html).not.toContain("<a ");
      expect(html).toContain("<code>");
    });

    it("leaves padding inside the span as plain code", () => {
      // CommonMark strips one space from each side of a code span, so two are
      // needed to keep content that is not exactly the ref.
      expect(renderMarkdownToHtml("`  memory://12  `")).not.toContain("<a ");
    });

    it("does not nest a code ref inside a link", () => {
      const html = renderMarkdownToHtml("[`memory://12`](https://example.com)");
      expect(html.match(/<a /g)).toHaveLength(1);
      expect(html).not.toContain("md-code-ref");
    });

    it("escapes the href and the code text", () => {
      expect(renderMarkdownToHtml('`file://src/a?v="2"&x=<1>`')).toContain(
        '<a href="file://src/a?v=&quot;2&quot;&amp;x=&lt;1&gt;" class="md-code-ref" data-ref-kind="file">' +
          "<code>file://src/a?v=&quot;2&quot;&amp;x=&lt;1&gt;</code></a>",
      );
    });
  });
});

describe("custom-link", () => {
  describe("parseCustomLink", () => {
    it.each([
      ["memory://123", { kind: "memory", seq: 123 }],
      ["user://jane%40example.com", { kind: "user", userId: "jane@example.com" }],
      ["agent://coordinator", { kind: "agent", identifier: "coordinator" }],
      [
        "agent://550e8400-e29b-41d4-a716-446655440000",
        {
          kind: "agent",
          identifier: "550e8400-e29b-41d4-a716-446655440000",
        },
      ],
      [
        "upload://550e8400-e29b-41d4-a716-446655440000",
        {
          kind: "upload",
          uploadId: "550e8400-e29b-41d4-a716-446655440000",
        },
      ],
      ["memory://2147483647", { kind: "memory", seq: 2147483647 }],
      ["file://app/src/example.ts", { kind: "file", path: "app/src/example.ts" }],
      ["unc://p/task/62", { kind: "unc", ref: { kind: "task", projectSlug: "p", taskNumber: 62 } }],
      [
        "unc://p/task/62/3",
        {
          kind: "unc",
          ref: { kind: "todo", projectSlug: "p", taskNumber: 62, todoSequence: 3 },
        },
      ],
      [
        "unc://p/document/7",
        {
          kind: "unc",
          ref: { kind: "document", projectSlug: "p", documentSequence: 7 },
        },
      ],
      [
        "unc://p/document/7-3",
        {
          kind: "unc",
          ref: {
            kind: "documentRevision",
            projectSlug: "p",
            documentSequence: 7,
            revision: 3,
          },
        },
      ],
      [
        "unc://p/document/7/proposal/3",
        {
          kind: "documentProposal",
          ref: {
            kind: "documentProposal",
            projectSlug: "p",
            documentSequence: 7,
            baseRevision: null,
            proposal: 3,
          },
        },
      ],
      [
        "unc://p/artifact/7",
        {
          kind: "unc",
          ref: { kind: "artifact", projectSlug: "p", artifactSequence: 7 },
        },
      ],
      ["unc://p/plan/7", { kind: "unc", ref: { kind: "plan", projectSlug: "p", planSequence: 7 } }],
      [
        "unc://p/plan/7-2",
        {
          kind: "unc",
          ref: { kind: "planRevision", projectSlug: "p", planSequence: 7, revision: 2 },
        },
      ],
      [
        "unc://p/result/7",
        { kind: "unc", ref: { kind: "result", projectSlug: "p", resultSequence: 7 } },
      ],
      [
        "unc://p/result/7-2",
        {
          kind: "unc",
          ref: { kind: "resultAttempt", projectSlug: "p", resultSequence: 7, attempt: 2 },
        },
      ],
      [
        "unc://p/result/7-2/3",
        {
          kind: "unc",
          ref: {
            kind: "resultItem",
            projectSlug: "p",
            resultSequence: 7,
            attempt: 2,
            itemPosition: 3,
          },
        },
      ],
      [
        "unc://p/validation/7",
        {
          kind: "unc",
          ref: { kind: "validation", projectSlug: "p", validationSequence: 7 },
        },
      ],
      [
        "unc://p/validation/7/8",
        {
          kind: "unc",
          ref: {
            kind: "validationFinding",
            projectSlug: "p",
            validationSequence: 7,
            findingPosition: 8,
          },
        },
      ],
      [
        "unc://p/slack/9",
        {
          kind: "unc",
          ref: {
            kind: "observation",
            projectSlug: "p",
            provider: "slack",
            observationSequence: 9,
          },
        },
      ],
    ])("parses %s", (href, expected) => {
      expect(parseCustomLink(href)).toEqual(expected);
    });

    it.each([
      "memory://",
      "memory://abc",
      "task://123",
      "task://task_abc",
      // Task numbers start at 1; `task_0` must not reach a positive-int input.
      "task://task_0",
      // Beyond `Number.isSafeInteger` the digits no longer survive as a number.
      "task://task_99999999999999999999",
      // Sequences ARE bounded at the parser (unlike a task number, which the
      // drawer echoes): out of range or zero is malformed, and the click handler's
      // malformed branch reports it. An overflowing artifact sequence must never
      // in the app still reaching Postgres as an out-of-range integer.
      "memory://0",
      "memory://2147483648",
      "todo://0",
      "todo://2147483648",
      "artifact://0",
      "artifact://2147483648",
      "artifact://project/2147483648",
      "artifact://999999999999999999999",
      "todo://-1",
      "upload://not-a-uuid",
      "artifact://1/more",
      // A document seq is bounded like a memory seq, not like a task number: an
      // unstorable value is malformed, and the interceptor's malformed branch
      // reports it rather than letting Postgres raise on an out-of-range integer.
      "document://0",
      "document://doc_0",
      "document://2147483648",
      "document://doc_2147483648",
      "document://abc",
      "document://doc_abc",
      "document://",
      "document://doc_",
      // One namespace only — no `doc_doc_1`, no bare `doc_1` without the scheme.
      "document://doc_doc_1",
      "unc://p/task/01",
      "unc://p/result/7/3",
      "unc://p/nosuchtype/1",
      "file://",
      "https://example.com",
    ])("rejects malformed or non-custom href %s", (href) => {
      expect(parseCustomLink(href)).toBeNull();
    });

    it("recognizes only supported custom schemes", () => {
      expect(CUSTOM_LINK_PROTOCOL_RE.test("task://123")).toBe(false);
      expect(CUSTOM_LINK_PROTOCOL_RE.test("unc://p/task/123")).toBe(true);
      expect(CUSTOM_LINK_PROTOCOL_RE.test("https://example.com")).toBe(false);
    });
  });

  describe("containsCustomLink", () => {
    it("detects custom links that need a rendered Markdown body", () => {
      expect(containsCustomLink("See [task](task://task_12).")).toBe(false);
      expect(containsCustomLink("See [spec](document://doc_1).")).toBe(false);
      expect(containsCustomLink("See [task](unc://p/task/12).")).toBe(true);
      expect(containsCustomLink("Review [draft](unc://p/document/7/proposal/3).")).toBe(true);
      expect(containsCustomLink("See [site](https://example.com).")).toBe(false);
    });

    it("detects a bare ref too, since it renders as a link as well", () => {
      expect(containsCustomLink("Bare memory://12 text")).toBe(true);
      expect(containsCustomLink("Bare memory://12abc text")).toBe(false);
    });
  });

  // One row per boundary rule. The matcher decides where a ref ends for BOTH
  // renderers, so a row that regresses here regresses every surface at once.
  describe("findCustomLinks", () => {
    const hrefs = (text: string) => findCustomLinks(text).map((match) => match.href);

    it.each([
      // Rule 5: the whole candidate parses, or nothing links.
      ["memory://12abc", []],
      ["unc://p/task/7.5", []],
      ["unc://p/task/0", []],
      ["see unc://p/task/7and8", []],
      // Rule 1: left boundary.
      ["xmemory://12", []],
      ["see-file://a.ts", []],
      ["(see unc://p/task/7)", ["unc://p/task/7"]],
      [">unc://p/task/7", ["unc://p/task/7"]],
      // Rule 2: the candidate charset covers a real repo path.
      ["file://src/a#b.ts", ["file://src/a#b.ts"]],
      ["file://src/a?v=2&x=1", ["file://src/a?v=2&x=1"]],
      // Rule 3: anything else rejects the whole match, wrong file included.
      ["file://src/a(b).ts", []],
      ["unc://<project>/document/<n>", []],
      ["unc://p/task/7,", ["unc://p/task/7"]],
      ["unc://p/task/7;", ["unc://p/task/7"]],
      ["See memory://717!", ["memory://717"]],
      ["unc://p/task/7!", ["unc://p/task/7"]],
      // Rule 4: a sentence's punctuation is prose, not path.
      ["file://README.md.", ["file://README.md"]],
      ["agent://coordinator.", ["agent://coordinator"]],
      ["Is it file://a.ts?", ["file://a.ts"]],
      // Plain hits.
      ["memory://717", ["memory://717"]],
      [
        "upload://550e8400-e29b-41d4-a716-446655440000",
        ["upload://550e8400-e29b-41d4-a716-446655440000"],
      ],
      ["https://example.com", []],
    ])("%s", (input, expected) => {
      expect(hrefs(input)).toEqual(expected);
    });

    it("reports every ref in a run, left to right, without overlapping", () => {
      const text = "See unc://p/task/7 and memory://717, then file://a.ts.";
      expect(findCustomLinks(text)).toEqual([
        { href: "unc://p/task/7", index: 4, length: 14 },
        { href: "memory://717", index: 23, length: 12 },
        { href: "file://a.ts", index: 42, length: 11 },
      ]);
    });
  });

  describe("matchCustomLinkAt", () => {
    it("only matches a ref starting exactly at the index", () => {
      const text = "See memory://717 here";
      expect(matchCustomLinkAt(text, 4)?.href).toBe("memory://717");
      expect(matchCustomLinkAt(text, 3)).toBeNull();
      expect(matchCustomLinkAt(text, 5)).toBeNull();
    });
  });
});

describe("user mention links", () => {
  it.each(["user-123", "name@example.com", "space / # ? %", "用户"])(
    "round-trips opaque id %s",
    (userId) => {
      const href = formatUserMentionLink(userId);
      expect(href).toBe(`user://${encodeURIComponent(userId)}`);
      expect(parseCustomLink(href)).toEqual({ kind: "user", userId });
    },
  );

  it.each([
    "user://",
    "user://%",
    "user://%FF",
    "user://raw/path",
    "user://name@example.com",
    "user://space here",
  ])("rejects malformed or noncanonical href %s", (href) => {
    expect(parseCustomLink(href)).toBeNull();
  });

  it("rejects an empty id and renders an encoded user target with its literal label", () => {
    expect(() => formatUserMentionLink("")).toThrow();
    const href = formatUserMentionLink("user@example.com");
    const html = renderMarkdownToHtml(`[Jane]( ${href} )`);
    expect(html).toContain(`href="${href}"`);
    expect(html).toContain('data-ref-kind="user"');
    expect(html).toContain('title="Jane"');
  });
});

describe("authored user mention extraction", () => {
  it("decodes canonical targets and deduplicates across authored bodies", () => {
    expect(
      extractUserMentions([
        "[Jane](user://jane%40example.com) and [Jane again](user://jane%40example.com)",
        "**[Bob](user://bob)**",
      ]),
    ).toEqual(["jane@example.com", "bob"]);
  });
  it.each([
    "user://bob",
    "<user://bob>",
    "`[Bob](user://bob)`",
    "```md\n[Bob](user://bob)\n```",
    "    [Bob](user://bob)",
    "> [Bob](user://bob)",
    "> nested\n> > [Bob](user://bob)",
    "![Bob](user://bob)",
    "[Bob][person]\n\n[person]: user://bob",
    "[Bad](user://%)",
    "[Bad](user://)",
    "[Agent](agent://bob)",
  ])("does not ping from non-authored or invalid source %s", (markdown) => {
    expect(extractUserMentions([markdown])).toEqual([]);
  });
  it("keeps a real mention beside quoted and code copies without leaking their recipients", () => {
    expect(
      extractUserMentions([
        "> [Quoted](user://quoted)\n\n[Human](user://human) ` [Code](user://code) `",
      ]),
    ).toEqual(["human"]);
  });
});

describe("stripMarkdownForDisplay", () => {
  it.each(["* <br />", "* [x] <br />", "> <br />", "<br />"])(
    "drops a placeholder paragraph: %j",
    (source) => {
      expect(stripMarkdownForDisplay(source)).toBe("");
    },
  );

  it("drops the placeholder and keeps the rest", () => {
    expect(stripMarkdownForDisplay("* <br />\n\nok")).toBe("ok");
  });

  it.each(["`<br />`", "`\n<br />\n`", "Before\n<br />\nAfter", "a <br /> b"])(
    "keeps a `<br>` that is not a placeholder paragraph: %j",
    (source) => {
      expect(stripMarkdownForDisplay(source)).toContain("<br />");
    },
  );

  it("splits lines where the parser does, carriage returns included", () => {
    expect(stripMarkdownForDisplay("* <br />\r\r* Keep this bullet")).toBe("Keep this bullet");
    expect(stripMarkdownForDisplay("Before\r\r<br />")).toBe("Before");
    expect(literalEmptyLinePlaceholders("Before\r\n\r\n<br />")).toBe("Before\r\n\r\n\\<br />");
  });

  it("leaves the plain-text helper used for outbound text unchanged", () => {
    expect(stripMarkdownToPlainText("* <br />\n\nok")).toBe("<br /> ok");
  });
});

describe("mermaidFences", () => {
  it("returns exactly the fences rendered as diagrams, with their opening line", () => {
    const markdown = [
      "# Title",
      "",
      "    ```mermaid",
      "    indented code, not a fence",
      "    ```",
      "",
      "```mermaid",
      "flowchart TD",
      "  A --> B",
      "```",
      "",
      "```ts",
      "const mermaid = 1;",
      "```",
      "",
      "- item",
      "",
      "  ```mermaid title",
      "  pie",
      "  ```",
    ].join("\n");
    expect(mermaidFences(markdown)).toEqual([
      { source: "flowchart TD\n  A --> B\n", line: 7 },
      { source: "pie\n", line: 18 },
    ]);
    expect(renderMarkdownToHtml(markdown).match(/class="md-diagram"/g)).toHaveLength(2);
  });

  it("returns nothing for markdown without a mermaid fence", () => {
    expect(mermaidFences("plain `mermaid` text")).toEqual([]);
  });
});

describe("renderEmbedMarkdownToHtml", () => {
  it("renders markdown with web links in a new tab and every other href dropped", () => {
    const html = renderEmbedMarkdownToHtml(
      "## Done\n\n**Bold** see [docs](https://example.test/x), unc://proj/task/12 and [rel](/a/b)",
    );
    expect(html).toContain("<h2");
    expect(html).toContain("<strong>Bold</strong>");
    expect(html).toContain(
      '<a href="https://example.test/x" target="_blank" rel="noopener noreferrer">docs</a>',
    );
    expect(html).not.toContain('href="unc://');
    expect(html).not.toContain('href="/a/b"');
    expect(html).toContain('class="md-ref"');
    expect(html).toContain(">rel</a>");
  });

  it("renders an image as its escaped alt text and fetches nothing", () => {
    const html = renderEmbedMarkdownToHtml("![a <b> shot](https://example.test/i.png)");
    expect(html).not.toContain("<img");
    expect(html).toContain('<span class="md-image-alt">a &lt;b&gt; shot</span>');
  });

  it("leaves the app renderer's links untouched", () => {
    expect(renderMarkdownToHtml("[rel](/a/b)")).toContain('href="/a/b"');
    expect(renderMarkdownToHtml("![x](https://example.test/i.png)")).toContain("<img");
  });
});
