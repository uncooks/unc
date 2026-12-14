import { describe, expect, it } from "vitest";
import {
  canvasSemanticHash,
  normalizeSafeCanvasLinkTarget,
  readCanvasBlocks,
  renderCanvasDocument,
  sanitizeCanvasMarkdown,
  canvasMirrorPostIdempotencyKey,
  canvasMirrorRefreshDue,
} from "@/server/integrations/slack/canvas-mirror";
import {
  parseCanvasObservation,
  mergeCanvasDocuments,
  type CanvasDocument,
} from "@/server/integrations/slack/canvas-round-trip";
import {
  normalizeCanvasBody,
  planCanvasOperation,
  UnsafeCanvasRebuildError,
} from "@/server/integrations/slack/canvas-mutation-service";
import { type CanvasObservationMetadata } from "@/server/db/json-types";
import { normalizeProviderDocumentTitle } from "@/lib/provider-document-title";
import { type JsonValue } from "@/lib/json-value";
import {
  extractSlackCanvasRefs,
  slackCanvasIdFromUrl,
} from "@/server/integrations/slack/canvas-import";

describe("canvas markdown", () => {
  /** The whole document as one read-back gives it: every block, in order. */
  const readBack = (html: string, title = "Untitled") =>
    parseCanvasObservation(html, title).markdown;

  /**
   * The two sides of every content comparison the mirror makes: the read-back
   * hashed as downloaded, and the source hashed as it is written to the canvas.
   */
  const readBackHash = (html: string, title = "Untitled") =>
    canvasSemanticHash(readBack(html, title));
  const projectedHash = (markdown: string) => canvasSemanticHash(renderCanvasDocument(markdown));

  describe("Slack canvas Markdown projection", () => {
    it("normalizes only public HTTP(S) Canvas link targets", () => {
      expect(normalizeSafeCanvasLinkTarget("https://example.com/a(b)/[guide]?q=ok#part")).toBe(
        "https://example.com/a%28b%29/%5Bguide%5D?q=ok#part",
      );
      expect(normalizeSafeCanvasLinkTarget("http://example.com/plain")).toBe(
        "http://example.com/plain",
      );
      for (const target of [
        "https://user:secret@example.com/private",
        "https://example.com/line\nbreak",
        "https://example.com/raw\\path",
        "https://example.com/%0Ahidden",
        "https://example.com/%ZZ",
        "https://example.com/%E0%A4%A",
        "file:///etc/passwd",
        "data:text/html,unsafe",
        "javascript:alert(1)",
        "//example.com/protocol-relative",
        "https://localhost/admin",
        "https://service.internal/admin",
        "https://127.0.0.1/admin",
        "https://10.0.0.2/admin",
        "https://169.254.169.254/latest/meta-data",
        "https://[::1]/admin",
        "https://[fe80::1]/admin",
        "https://[::ffff:127.0.0.1]/admin",
      ]) {
        expect(normalizeSafeCanvasLinkTarget(target), target).toBeNull();
      }
    });

    it("imports unsafe Canvas hrefs as escaped text and keeps one legitimate HTTPS link", () => {
      const html = `<html><body><p id="S2" class="line">
      <lnk href="https://example.com/a(b)/[guide]">safe [guide] \\ label</lnk>
      <lnk href="https://example.com/line&#10;break">newline</lnk>
      <lnk href="https://user:secret@example.com/private">userinfo</lnk>
      <lnk href="file:///etc/passwd">file target</lnk>
      <lnk href="data:text/html,unsafe">data target</lnk>
      <lnk href="javascript:alert(1)">script target</lnk>
      <lnk href="//example.com/relative">protocol relative</lnk>
      <lnk href="https://localhost/admin">localhost target</lnk>
      <lnk href="https://10.0.0.2/admin">private target</lnk>
      <lnk href="https://169.254.169.254/meta">link local target</lnk>
      <lnk href="https://example.com/%ZZ">malformed encoding</lnk>
    </p></body></html>`;
      const markdown = readCanvasBlocks(html).blocks[0]?.markdown;
      expect(markdown).toContain(
        "[safe \\[guide\\] \\\\ label](https://example.com/a%28b%29/%5Bguide%5D)",
      );
      for (const label of [
        "newline",
        "userinfo",
        "file target",
        "data target",
        "script target",
        "protocol relative",
        "localhost target",
        "private target",
        "link local target",
        "malformed encoding",
      ]) {
        expect(markdown).toContain(label);
      }
      expect(markdown?.match(/\]\(/g)).toHaveLength(1);
      expect(markdown).not.toMatch(
        /file:\/{3}|data:text|javascript:|https:\/\/(?:localhost|10\.0\.0\.2|169\.254\.169\.254|user:secret)|%ZZ/,
      );
    });

    it("preserves safe block Markdown while neutralizing active and spoofed syntax", () => {
      const source = [
        "## Plan *today*",
        "",
        "- one",
        "- [safe](https://example.test/path)",
        "- [bad](javascript:alert(1))",
        "",
        "| A | B |",
        "| - | - |",
        "| 1 | 2 |",
        "",
        "<script>alert(1)</script>",
        "<@U123> <!channel> <https://evil.test|autolink>",
        "",
        "```html",
        "<b>literal code</b>",
        "```",
      ].join("\n");

      const safe = sanitizeCanvasMarkdown(source);
      expect(safe).toContain("## Plan *today*");
      expect(safe).toContain("- one");
      expect(safe).toContain("[safe](https://example.test/path)");
      // Tables are flattened to plain rows, and the delimiter row is dropped: a
      // Slack canvas renders a table as an id-less `<table>` container that
      // `canvases.edit` can empty but never delete, so a section holding one
      // accumulates an empty grid skeleton on every update (live probe,
      // 2026-08-25). Losing the grid is the cheaper failure.
      expect(safe).toContain("A | B");
      expect(safe).not.toContain("| - | - |");
      // Slack drops a fence's info string on the way in and returns a bare
      // `<p class="prettyprint">`, so the projection drops it too — otherwise the
      // section could never match its own read-back.
      expect(safe).toContain("```\n<b>literal code</b>\n```");
      expect(safe).not.toContain("javascript:");
      expect(safe).not.toContain("<script>");
      expect(safe).not.toContain("<@U123>");
      expect(safe).not.toContain("<!channel>");
      expect(safe).not.toContain("<https://evil.test|autolink>");
      expect(safe).not.toContain("https://evil.test");
    });

    it("neutralizes multiline active tags and comments without rewriting fenced code", () => {
      const source = [
        "Before",
        "<script",
        ' src="https://evil.test/payload">',
        "alert(1)",
        "</script",
        ">",
        "<!--",
        "<@UCOMMENT>",
        "-->",
        "After",
        "",
        "```html",
        "<script",
        ' src="javascript:literal">',
        "<@ULITERAL>",
        "</script>",
        "```",
      ].join("\n");

      const safe = sanitizeCanvasMarkdown(source);
      expect(safe).toContain("Before");
      expect(safe).toContain("After");
      expect(safe).not.toContain("https://evil.test/payload");
      expect(safe).not.toContain("<@UCOMMENT>");
      // Fenced bytes survive verbatim; only the info string is normalized away.
      expect(safe).toContain(
        ["```", "<script", ' src="javascript:literal">', "<@ULITERAL>", "</script>", "```"].join(
          "\n",
        ),
      );
    });

    it.each([
      ["a backtick in the info string", "```lang `not-a-fence`\n![](@U_INFO)\n```"],
      ["four-space indentation", "    ```\n![](@U_INDENT)\n```"],
      ["a tab indentation", "\t```\n![](@U_TAB)\n```"],
      ["an unverified tilde fence", "~~~lang `still-unverified`\n![](@U_TILDE)\n~~~"],
      ["a container fence", "> ```\n![](@U_CONTAINER)\n> ```"],
    ])("fails closed for %s", (_label, source) => {
      const safe = sanitizeCanvasMarkdown(source);
      expect(safe).not.toContain("![](");
      expect(safe).not.toMatch(/unc-canvas-section-(?:start|end):/i);
    });

    it("requires an exact parser-aligned closer and preserves fenced bytes", () => {
      const source = [
        "```js",
        "",
        "  <@ULITERAL>",
        "",
        "",
        "`` trailing text",
        "~~~",
        "```` trailing text",
        "```",
        "after <@ULIVE>",
        "",
      ].join("\n");
      const safe = sanitizeCanvasMarkdown(source);
      expect(safe).toContain(
        [
          "```",
          "",
          "  <@ULITERAL>",
          "",
          "",
          "`` trailing text",
          "~~~",
          "```` trailing text",
          "```",
        ].join("\n"),
      );
      expect(safe).not.toContain("<@ULIVE>");
      expect(safe.endsWith("\n")).toBe(true);
    });

    it("keeps nested shorter runs literal inside a three-space root fence", () => {
      const source = ["   ````ts", "```", "<@ULITERAL>", "   `````   ", "after <@ULIVE>"].join(
        "\n",
      );
      const safe = sanitizeCanvasMarkdown(source);
      // The fence is dedented and loses its info string — Slack refuses to create
      // a canvas whose fence is indented into a list item, and drops the language
      // regardless — but the bytes BETWEEN the fences are still untouched,
      // including the shorter nested run and the literal mention.
      expect(safe).toContain("````\n```\n<@ULITERAL>\n````");
      expect(safe).not.toContain("<@ULIVE>");
    });

    it("preserves only matched maximal inline-code runs", () => {
      const source = [
        "literal `<@U_INLINE> ![](@U_INLINE)` end",
        "literal ``one ` tick <@U_DOUBLE>`` end",
        "unmatched ` <@U_UNMATCHED> ![](@U_UNMATCHED)",
        "live <@U_LIVE> ![](#C_LIVE)",
      ].join("\n");
      const safe = sanitizeCanvasMarkdown(source);
      expect(safe).toContain("`<@U_INLINE> ![](@U_INLINE)`");
      expect(safe).toContain("``one ` tick <@U_DOUBLE>``");
      expect(safe).not.toContain("<@U_UNMATCHED>");
      expect(safe).not.toContain("![](@U_UNMATCHED)");
      expect(safe).not.toContain("<@U_LIVE>");
      expect(safe).not.toContain("![](#C_LIVE)");
    });

    it("neutralizes native canvas controls, unfurls, and reference images", () => {
      const safe = sanitizeCanvasMarkdown(
        [
          "![](@U123) ![](#C123) ![site](https://evil.test/pixel)",
          "![profile][person] ![][channel]",
          "[person]: @U456",
          "[channel]: #C456",
        ].join("\n"),
      );
      expect(safe).not.toContain("![");
      expect(safe).not.toContain("https://evil.test/pixel");
      expect(safe).not.toMatch(/!\[[^\]]*\]\[(?:person|channel)\]/);
    });

    it("balances a root fence the source left open", () => {
      // An unterminated fence would swallow whatever follows it in the canvas —
      // every block after it.
      const markdown = renderCanvasDocument("# Snippet\n\n```\n<@ULITERAL>\n\n");
      expect(markdown).toMatch(/```\n<@ULITERAL>\n\n```$/);
    });

    it("renders a document as prose alone, with one blank line between blocks", () => {
      const markdown = renderCanvasDocument(
        "# Decision\n\nFirst paragraph.\n\n- alpha\n- beta\n\n```ts\nconst ok = true;\n```\n\nAfter the fence.",
      );
      expect(markdown).toMatch(/^# Decision\n/);
      expect(markdown).toContain("\n\n- alpha\n- beta\n\n");
      // A fence followed by prose is two blocks joined by exactly one blank
      // line, the way the read-back joins them; three newlines here would make
      // the projection disagree with every read-back of its own fence.
      expect(markdown).toContain("```\nconst ok = true;\n```\n\nAfter the fence.");
      expect(renderCanvasDocument("")).toBe("");
      expect(renderCanvasDocument("\n\n")).toBe("");
    });

    it("reads the whole document back across the block shapes Slack really returns", () => {
      // Every element here is copied from a live canvas download (2026-08-25),
      // not composed from what the parser wanted to see. Slack returns lists
      // wrapped in an id-less `<div data-section-style>`, fenced code as a
      // `prettyprint` paragraph, links as `<lnk>` and strikethrough as `<del>` —
      // and it returns no `<table id>` or `<pre id>` at all.
      const html = `<html><body>
      <h1 id="S2">Decision</h1>
      <p id="S3" class="line">First <b>paragraph</b>.</p>
      <div data-section-style='5' style="--indent0: 0"><ul id="S4"><li id="L1" value='1'><span id="L1">alpha</span><br/></li><li id="L2"><span id="L2">beta</span><br/></li></ul></div>
      <p id="S5" class="prettyprint line">const ok = true;</p>
      <p id="S6" class="line"><lnk href="https://example.test/x">docs</lnk> and <del>gone</del></p>
      <p id="S7"><code>literal code span</code></p>
      <p id="S8">human drift</p>
    </body></html>`;
      const observation = parseCanvasObservation(html, "Canvas");
      expect(observation.blocks.map((block) => block.id)).toEqual([
        "S2",
        "S3",
        "S4",
        "S5",
        "S6",
        "S7",
        "S8",
      ]);
      expect(observation.markdown).toBe(
        [
          "# Decision",
          "",
          "First **paragraph**.",
          "",
          "- alpha",
          "- beta",
          "",
          "```",
          "const ok = true;",
          "```",
          "",
          "[docs](https://example.test/x) and ~~gone~~",
          "",
          "`literal code span`",
          "",
          "human drift",
        ].join("\n"),
      );
      expect(observation.losses).toEqual([
        { kind: "fenced_code_language_unavailable", blockId: "S5" },
      ]);
    });

    it("canonicalizes Slack nested-list HTML to the same stable source hash", () => {
      const html = `<html><body>
      <h1 id="S2">Plan</h1>
      <ul id="S3">
        <li>parent<ul id="S3_NESTED"><li>child one</li><li>child two<ol id="S3_DEEP"><li>deep one</li><li>deep two</li></ol></li></ul></li>
        <li>next</li>
      </ul>
    </body></html>`;
      const desired =
        "# Plan\n\n- parent\n    - child one\n    - child two\n        7. deep one\n        8. deep two\n- next";
      expect(readBackHash(html)).toBe(projectedHash(desired));
      expect(readBackHash(html)).toBe(projectedHash(desired));
    });

    it("canonicalizes adjacent root list type boundaries to Slack block separators", () => {
      // Ordered-ness is on the wrapper div, never on the tag: Slack emits `<ul>`
      // for a numbered list too, so a reader keyed off the tag name reads every
      // numbered list back as bullets and the section can never converge.
      const html = `<html><body>
      <div data-section-style='5' style="--indent0: 0"><ul id="S2"><li value='1'>bullet one</li><li>bullet two</li></ul></div>
      <div data-section-style='6' style="--indent0: 0"><ul id="S3"><li value='1'>number one</li><li>number two</li></ul></div>
      <div data-section-style='5' style="--indent0: 0"><ul id="S4"><li value='1'>bullet again</li></ul></div>
    </body></html>`;
      const desired = "- bullet one\n- bullet two\n7. number one\n8. number two\n- bullet again";

      const observation = parseCanvasObservation(html, "Untitled");
      expect(canvasSemanticHash(observation.markdown)).toBe(projectedHash(desired));
      expect(observation.blocks.map((block) => block.id)).toEqual(["S2", "S3", "S4"]);
    });

    it("reads Slack's sibling-nested list, checklist state and numbering", () => {
      // A nested list is a SIBLING of the `<li>` it belongs under, not a child.
      // Scanning inside the item found nothing, so nesting read back flat.
      const html = `<html><body>
      <div data-section-style='5' style="--indent0: 0"><ul id="S2"><li value='1'><span>parent</span><br/></li><ul><li><span>child</span><br/></li></ul><li><span>next</span><br/></li></ul></div>
      <div data-section-style='7' style="--indent0: 0"><ul id="S3"><li value='1'><span>open</span><br/></li><li class='checked'><span>done</span><br/></li></ul></div>
    </body></html>`;
      expect(readBackHash(html)).toBe(
        projectedHash("- parent\n  - child\n- next\n\n- [ ] open\n- [x] done"),
      );
    });

    it("round-trips a hyperlink block from Slack's <lnk> element", () => {
      // A reader that cannot rebuild a link from Slack's `<lnk>` never matches a
      // document holding a link, so the mirror loops before the grant that
      // publishes the Canvas. This is the smallest test that fails without the
      // `<lnk>` branch.
      const html = `<html><body>
      <p id="S2" class="line"><lnk href="https://unc.sh/acct/proj/11">task_11</lnk></p>
    </body></html>`;
      expect(readBackHash(html)).toBe(projectedHash("[task_11](https://unc.sh/acct/proj/11)"));
    });

    it("reads a fenced block back from Slack's prettyprint paragraph", () => {
      // Slack returns fenced code as one `<p class="prettyprint">` with `<br>`
      // line joins — never `<pre><code>` — and drops the info string on the way
      // in, which is why the projection drops it too.
      const html = `<html><body>
      <p id="S2" class="prettyprint line">const a = 1;<br>const b = 2;</p>
    </body></html>`;
      expect(readBackHash(html)).toBe(projectedHash("```ts\nconst a = 1;\nconst b = 2;\n```"));
    });

    it("keeps the containers Slack really can give back", () => {
      // Tables, quotes and dividers were flattened here on the belief that their
      // id-less containers could be emptied but never deleted. Live probe,
      // 2026-08-25: `canvases.sections.lookup` returns a real id for each under
      // `section_types`, and deleting by it removes the container with no skeleton
      // left behind. So the grid, the quote and the rule all survive.
      const safe = sanitizeCanvasMarkdown(
        [
          "| a | b |",
          "| --- | --- |",
          "| c | d |",
          "",
          "> quoted line",
          "> second line",
          "",
          "---",
          "",
          "1. one",
          "2. two",
          "   - nested",
        ].join("\n"),
      );
      expect(safe).toContain("| a | b |");
      expect(safe).toContain("| --- | --- |");
      expect(safe).toContain("| c | d |");
      expect(safe).toMatch(/^---$/m);
      // A quote is ONE canvas block: Slack folds its lines into a single
      // paragraph, so the projection has to spell it the way it reads back.
      expect(safe).toContain("> quoted line second line");
      // Mixed nesting is refused outright — "Unsupported list type (bullet) within
      // numbered list" — and numbered nesting is accepted and then flattened into
      // the parent item's text, so a nesting block goes to bullets. It keeps the
      // structure, which is the half that survives; the numbering does not.
      expect(safe).toContain("- one");
      expect(safe).toMatch(/^ {3}- nested$/m);
      expect(safe).not.toMatch(/^\d+\. /m);
    });

    it("holds a nested list to one type, and spells a demoted checklist with glyphs", () => {
      // Every mixed pairing is refused in both directions, checklist included:
      // "(checklist) within bullet list", "(bullet) within checklist list",
      // "(numbered) within checklist list".
      const ordered = sanitizeCanvasMarkdown("- outer\n  1. inner");
      expect(ordered).toBe("- outer\n  - inner");

      const mixedChecklist = sanitizeCanvasMarkdown("- plain\n  - [x] done\n  - [ ] open");
      // A checklist mixed with anything else collapses to bullets, and the task
      // state survives as a glyph — `- [ ]` would rebuild the refused shape.
      expect(mixedChecklist).toBe("- plain\n  - ☑ done\n  - ☐ open");

      // Numbered is the one type that will not nest even uniformly: the write is
      // accepted and the nested item is folded into its parent's text, so the
      // block trades its numbering for its structure.
      expect(sanitizeCanvasMarkdown("1. one\n2. two\n   3. deep")).toBe("- one\n- two\n   - deep");
      // Flat numbering is untouched — the two cases must not be confused.
      expect(sanitizeCanvasMarkdown("1. one\n2. two")).toBe("1. one\n2. two");

      // Bullets and checklists both nest for real, live-probed 2026-08-25 with
      // this exact input, so a uniform block of either is left alone.
      const uniform = "- [ ] outer\n  - [x] inner";
      expect(sanitizeCanvasMarkdown(uniform)).toBe(uniform);
      expect(sanitizeCanvasMarkdown("- a\n  - b")).toBe("- a\n  - b");
    });

    it("folds a lazy continuation into the quote above it, the way Slack does", () => {
      // CommonMark says a plain line under a quote continues its paragraph, and
      // Slack agrees: `Before.\n> quoted\nAfter.` reads back as `> quoted After.`
      // (live probe, 2026-08-25). A projection that kept "After." on its own line
      // could never match its own read-back, so the section would be re-edited
      // until its budget ran out and the document quarantined.
      expect(sanitizeCanvasMarkdown("Before.\n> quoted\nAfter.")).toBe("Before.\n> quoted After.");
      // An author who left blank lines meant three blocks and still gets them.
      expect(sanitizeCanvasMarkdown("Before.\n\n> quoted\n\nAfter.")).toBe(
        "Before.\n\n> quoted\n\nAfter.",
      );
      // A continuation stops at anything that opens a block of its own.
      expect(sanitizeCanvasMarkdown("> quoted\n## Next")).toBe("> quoted\n## Next");
      expect(sanitizeCanvasMarkdown("> quoted\n- item")).toBe("> quoted\n- item");
    });

    it("flattens a table past Slack's 300-cell cap", () => {
      const rows = Array.from({ length: 160 }, (_, index) => `| ${String(index)} | b |`);
      const safe = sanitizeCanvasMarkdown(["| a | b |", "| --- | --- |", ...rows].join("\n"));
      expect(safe).not.toContain("| --- |");
      expect(safe).toContain("a | b");
    });

    it("canonicalizes the reflow Slack applies to a document on the way in", () => {
      // Four measured behaviours, each of which alone is enough to keep a
      // document from ever matching its own read-back.
      const reflowed = projectedHash(
        [
          "**Lead in:**", // block boundary with no blank line
          "- first",
          "- second",
          "Lazy continuation.", // absorbed into the item above it
          "",
          "  Indented paragraph.", // up to three leading spaces are dropped
          "Soft break folds up.", // adjacent plain lines join with a space
          "",
          "",
          "",
          "Escaped \\* star.", // the escape is consumed
        ].join("\n"),
      );
      expect(reflowed).toBe(
        projectedHash(
          [
            "**Lead in:**",
            "",
            "- first",
            "- second Lazy continuation.",
            "",
            "Indented paragraph. Soft break folds up.",
            "",
            "Escaped * star.",
          ].join("\n"),
        ),
      );
    });
  });
});

describe("canvas mirror unit", () => {
  /**
   * Verbatim from `pnpm probe:slack --operation canvas --dump-round-trip`,
   * 2026-08-25, against the real workspace, writing unc's real marker-free
   * projection of `CANVAS_ROUND_TRIP_SECTIONS`.
   *
   * Not hand-authored, and deliberately not produced by the integration fake —
   * that fake renders each Markdown chunk to exactly the `<p id>` the parser
   * expects, so it asserts the round trip it is supposed to be testing. Every
   * canvas mirrored in production quarantined while those tests stayed green.
   *
   * It is kept whole, including the blocks that do NOT round-trip, because those
   * are the cases the whole-document comparison has to report as drift.
   */
  const PROBE_TITLE = "unc live probe";
  const PROBE_HTML =
    '<div class="quip-canvas-content">' +
    '<h1 id="temp:C:IJAbe228330fc6bfa5bc1db11433">unc live probe</h1>' +
    '<h1 id="temp:C:IJAd9a195ae6974aa20a572f0f41">Inline marks</h1>' +
    '<p id="temp:C:IJA5dc5ca99ce90d784821a7dd98" class="line">A <lnk href="https://example.com/docs">labelled link</lnk> plus <b>bold</b>, <i>italic</i>, <code>code</code>, <del>strike</del>.</p>' +
    '<h2 id="temp:C:IJA94d4b2de5152d33650ca29706">Paragraph then list</h2>' +
    '<p id="temp:C:IJA6eb673cddd791823c674b9784" class="line">' +
    "<b>Lead in:</b>" +
    "</p>" +
    '<div data-section-style=\'5\' class="list-numbering-restart-at" style="--indent0: 0">' +
    "<ul id='temp:C:IJA23d8d9d8da0c2f5894ba12abc'>" +
    "<li id='temp:C:IJA250931b3039322dcf35007e79' value='1'>" +
    '<span id="temp:C:IJA250931b3039322dcf35007e79">first</span>' +
    "<br/>" +
    "</li>" +
    "<li id='temp:C:IJA4c6528b2fb1cd6ffd88dd8f11'>" +
    '<span id="temp:C:IJA4c6528b2fb1cd6ffd88dd8f11">second</span>' +
    "<br/>" +
    "</li>" +
    "</ul>" +
    "</div>" +
    '<h3 id="temp:C:IJA07160c20a7c1e5c5be5b514a1">List then paragraph</h3>' +
    '<div data-section-style=\'5\' class="list-numbering-restart-at" style="--indent0: 0">' +
    "<ul id='temp:C:IJA52f5fbd42c8606abf19b6533d'>" +
    "<li id='temp:C:IJAed289ea34a6d5a64ba98ca682' value='1'>" +
    '<span id="temp:C:IJAed289ea34a6d5a64ba98ca682">first</span>' +
    "<br/>" +
    "</li>" +
    "<li id='temp:C:IJA505ff3c5a0b9ed8102f34660b'>" +
    '<span id="temp:C:IJA505ff3c5a0b9ed8102f34660b">second Trailing.</span>' +
    "<br/>" +
    "</li>" +
    "</ul>" +
    "</div>" +
    '<h1 id="temp:C:IJAc413024f3b5b5a3f44ad5caf2">Heading adjacency</h1>' +
    '<p id="temp:C:IJA3fdd407d0ba47ac8c4322e279" class="line">Before.</p>' +
    '<h2 id="temp:C:IJA9a5357d2d202302e5cef00ba8">Inner</h2>' +
    '<p id="temp:C:IJA0abbfa46b185cd45b06535551" class="line">After.</p>' +
    '<h2 id="temp:C:IJAc6f42c637131d6ac0627cc775">Numbered and nested</h2>' +
    '<div data-section-style=\'6\' class="list-numbering-restart-at" style="--indent0: 0">' +
    "<ul id='temp:C:IJA4de6894f6ac4750dde6e8683f'>" +
    "<li id='temp:C:IJA5a513c07a3e0ad2e7abd4347f' value='1'>" +
    '<span id="temp:C:IJA5a513c07a3e0ad2e7abd4347f">one</span>' +
    "<br/>" +
    "</li>" +
    "<li id='temp:C:IJA7fbf24dcafb69c97f35e89f66'>" +
    '<span id="temp:C:IJA7fbf24dcafb69c97f35e89f66">two 3. deep</span>' +
    "<br/>" +
    "</li>" +
    "</ul>" +
    "</div>" +
    '<h2 id="temp:C:IJAa3e7f6dcf10861be91b19bcce">Checklist</h2>' +
    '<div data-section-style=\'7\' class="list-numbering-restart-at" style="--indent0: 0">' +
    "<ul id='temp:C:IJA5dccfa1eff6bf1222a09d0f33'>" +
    "<li id='temp:C:IJA03d9c692c6efb7ef6a6f1f4ef' value='1'>" +
    '<span id="temp:C:IJA03d9c692c6efb7ef6a6f1f4ef">open</span>' +
    "<br/>" +
    "</li>" +
    "<li id='temp:C:IJA3a6875f5ba5f0d2cdd4d88fd7' class='checked'>" +
    '<span id="temp:C:IJA3a6875f5ba5f0d2cdd4d88fd7">done</span>' +
    "<br/>" +
    "</li>" +
    "</ul>" +
    "</div>" +
    '<h2 id="temp:C:IJA1e6810a6f5849e460d1beb059">Fenced code</h2>' +
    '<p id="temp:C:IJAdff9ba6af4af14b01efb05ba3" class="line">Before.</p>' +
    '<p id="temp:C:IJA623eb7e1ddb01bb0cf037b241" class="prettyprint line">const x = 1;</p>' +
    '<p id="temp:C:IJA681786b61f7f94140f6ab4919" class="line">After.</p>' +
    '<h2 id="temp:C:IJAfa2761cf95387e62168d81c75">Block quote</h2>' +
    '<p id="temp:C:IJA469e777756a95249feb04257a" class="line">Before.</p>' +
    '<p id="temp:C:IJA4dd1194735bbd40529b7bd1a6" class="line">' +
    "</p>" +
    "<blockquote>" +
    '<p id="temp:C:IJA2a05d175e2266b921ba2fafab" class="line">quoted After.</p>' +
    "</blockquote>" +
    '<h2 id="temp:C:IJA011c525240783dc7eacdbbd2e">Table</h2>' +
    "<table>" +
    "<tr>" +
    "<td>" +
    '<p id="temp:C:IJA089f93a7d68f29d7e1d9445ca" class="line">a</p>' +
    "</td>" +
    "<td>" +
    '<p id="temp:C:IJA4662ef20bba59d3f7b979ef6c" class="line">b</p>' +
    "</td>" +
    "</tr>" +
    "<tr>" +
    "<td>" +
    '<p id="temp:C:IJAa5aac56359a58fb391be113b9" class="line">c</p>' +
    "</td>" +
    "<td>" +
    '<p id="temp:C:IJAe9026db43d725d1bd68653e45" class="line">d</p>' +
    "</td>" +
    "</tr>" +
    "</table>" +
    '<h2 id="temp:C:IJAcebba46b073e6f2697709c794">Rule and emoji</h2>' +
    '<p id="temp:C:IJA0101d77fff0018e47395b6b6e" class="line">Above.</p>' +
    "<hr style='width:100%'>" +
    '<p id="temp:C:IJAc83b8a8e7677e5dbe4ad2d8c0" class="line">Below <control id="temp:C:IJA8d8b9a741e62293b3ec3225c9" data-remapped="true">' +
    '<img src="" alt="tada" data-is-slack style="width: 18px; height: 18px">:tada:</img>' +
    "</control>.</p>" +
    '<h3 id="temp:C:IJA9952c0dd0f8b3a8a64d7cbc62">Empty body</h3>' +
    '<p id="temp:C:IJAb5953fd9be38c3a9a1905ccc9" class="line">' +
    '<lnk href="https://example.com/acct/proj/1">task_1</lnk>' +
    "</p>" +
    "</div>";

  /** The corpus `slack-live-probe.ts` wrote to produce PROBE_HTML, in order. */
  const PROBE_SECTIONS = [
    {
      heading: "# Inline marks",
      body: "A [labelled link](https://example.com/docs) plus **bold**, *italic*, `code`, ~~strike~~.",
    },
    { heading: "## Paragraph then list", body: "**Lead in:**\n- first\n- second" },
    { heading: "### List then paragraph", body: "- first\n- second\nTrailing." },
    { heading: "# Heading adjacency", body: "Before.\n## Inner\nAfter." },
    { heading: "## Numbered and nested", body: "1. one\n2. two\n   3. deep" },
    { heading: "## Checklist", body: "- [ ] open\n- [x] done" },
  ];

  const sourceOf = (sections: readonly { heading: string; body: string }[]) =>
    sections.map((section) => `${section.heading}\n\n${section.body}`).join("\n\n");

  /** Block ids from PROBE_HTML, by the source section that wrote them. */
  const SEC_01 = ["temp:C:IJAd9a195ae6974aa20a572f0f41", "temp:C:IJA5dc5ca99ce90d784821a7dd98"];
  const SEC_02 = [
    "temp:C:IJA94d4b2de5152d33650ca29706",
    "temp:C:IJA6eb673cddd791823c674b9784",
    "temp:C:IJA23d8d9d8da0c2f5894ba12abc",
  ];
  const SEC_03 = ["temp:C:IJA07160c20a7c1e5c5be5b514a1", "temp:C:IJA52f5fbd42c8606abf19b6533d"];
  const SEC_04 = [
    "temp:C:IJAc413024f3b5b5a3f44ad5caf2",
    "temp:C:IJA3fdd407d0ba47ac8c4322e279",
    "temp:C:IJA9a5357d2d202302e5cef00ba8",
    "temp:C:IJA0abbfa46b185cd45b06535551",
  ];
  const SEC_05 = ["temp:C:IJAc6f42c637131d6ac0627cc775", "temp:C:IJA4de6894f6ac4750dde6e8683f"];

  const runMarkdown = (
    observation: ReturnType<typeof parseCanvasObservation>,
    ids: readonly string[],
  ) =>
    observation.blocks
      .filter((block) => ids.includes(block.id))
      .map((block) => block.markdown)
      .join("\n\n");

  describe("Slack canvas mirror representation", () => {
    it("scopes every canvas disclosure key to its generation and ref", () => {
      const reasons = [
        "canvas",
        "capability",
        "missing_scope",
        "overflow",
        "ambiguous",
        "quarantined",
      ] as const;
      expect(
        reasons.map((reason) =>
          canvasMirrorPostIdempotencyKey({
            documentId: "doc-id",
            generation: 7,
            refId: "ref-id",
            reason,
          }),
        ),
      ).toEqual([
        "canvas-mirror:doc-id:7:ref-id:link",
        "canvas-mirror:doc-id:7:ref-id:capability:notice",
        "canvas-mirror:doc-id:7:ref-id:missing_scope:notice",
        "canvas-mirror:doc-id:7:ref-id:overflow:notice",
        "canvas-mirror:doc-id:7:ref-id:ambiguous:notice",
        "canvas-mirror:doc-id:7:ref-id:quarantined:notice",
      ]);
      expect(
        canvasMirrorPostIdempotencyKey({
          documentId: "doc-id",
          generation: 8,
          refId: "ref-id",
          reason: "overflow",
        }),
      ).not.toBe(
        canvasMirrorPostIdempotencyKey({
          documentId: "doc-id",
          generation: 7,
          refId: "ref-id",
          reason: "overflow",
        }),
      );
    });

    it("projects a document as bare prose, naming it nowhere in the canvas", () => {
      const rendered = renderCanvasDocument("# A # heading\n\n- list-looking\n\n## nested-looking");
      expect(rendered).toContain("- list-looking");
      expect(rendered).toContain("## nested-looking");

      const document = renderCanvasDocument("# One\n\nbody\n\n# Two\n\nbody");
      expect(document).not.toMatch(/sec_|unc-canvas/);
      // Empty runs contribute no block and leave no blank one behind: a run of
      // blank lines is one block boundary to Slack, never several.
      expect(renderCanvasDocument("")).toBe("");
      expect(renderCanvasDocument("# One\n\n\n\n\n# Three\n\n\n")).toBe("# One\n\n# Three");
    });

    it("reads every block back in order, excluding only Slack's injected title", () => {
      const observation = parseCanvasObservation(PROBE_HTML, PROBE_TITLE);
      // Slack injects the title `<h1>` itself — unc's markdown never contained it.
      // `h1` is in the block whitelist and carries an id, so without the title
      // rule it is read as content the projection can never remove: a permanent
      // drift, and the entire quarantine bug of 2026-08-18.
      expect(observation.blocks[0]).toMatchObject({
        id: SEC_01[0],
        tag: "h1",
        markdown: "# Inline marks",
      });
      expect(observation.markdown.startsWith("# Inline marks\n\nA [labelled link]")).toBe(true);
      expect(observation.markdown).not.toContain("# unc live probe");
      expect(observation.title).toBe(PROBE_TITLE);
      expect(observation.blocks.slice(0, 11).map((block) => block.id)).toEqual([
        ...SEC_01,
        ...SEC_02,
        ...SEC_03,
        ...SEC_04,
      ]);
      expect(observation.markdown).toContain("```\nconst x = 1;\n```");
      expect(observation.markdown).toContain("> quoted After.");
      expect(observation.markdown).toContain("| a | b |\n| --- | --- |\n| c | d |");
      expect(observation.markdown).toContain("---\n\nBelow");
      expect(observation.markdown.endsWith("[task\\_1](https://example.com/acct/proj/1)")).toBe(
        true,
      );
    });

    it("round-trips the blocks Slack gives back exactly as written", () => {
      // The state right after `canvases.create`: the only thing that can say
      // the projection landed is the read-back equalling it, and these four
      // sections come back exactly as sent.
      const observation = parseCanvasObservation(PROBE_HTML, PROBE_TITLE);
      const written = runMarkdown(observation, [...SEC_01, ...SEC_02, ...SEC_03, ...SEC_04]);
      expect(canvasSemanticHash(written)).toBe(
        canvasSemanticHash(renderCanvasDocument(sourceOf(PROBE_SECTIONS.slice(0, 4)))),
      );
    });

    it("reports drift when Slack mangled what it was sent", () => {
      // `1. one / 2. two / ␣␣␣3. deep` comes back as two list items reading
      // "two 3. deep". The whole-document comparison is the only thing that can
      // notice, and it must: that is what schedules the repair.
      const observation = parseCanvasObservation(PROBE_HTML, PROBE_TITLE);
      const nested = PROBE_SECTIONS[4];
      if (!nested) throw new Error("missing fixture section");
      expect(canvasSemanticHash(runMarkdown(observation, SEC_05))).not.toBe(
        canvasSemanticHash(renderCanvasDocument(sourceOf([nested]))),
      );
    });

    it("resolves the id-less containers through the lookup, and reports them when it cannot", () => {
      const unresolved = parseCanvasObservation(PROBE_HTML, PROBE_TITLE);
      expect(unresolved.unresolvedContainers).toBe(true);
      expect(unresolved.losses).toContainEqual({ kind: "unresolved_container", blockId: null });
      expect(
        unresolved.blocks.filter((block) => block.id === "").map((block) => block.tag),
      ).toEqual(["blockquote", "table", "hr"]);

      const resolved = parseCanvasObservation(PROBE_HTML, PROBE_TITLE, {
        containers: {
          // Matched on the paragraph ids INSIDE each container, never on the
          // order the lookup happens to list them in.
          table: [{ id: "T_SECTION", childSectionIds: ["temp:C:IJA089f93a7d68f29d7e1d9445ca"] }],
          blockquote: [
            { id: "Q_SECTION", childSectionIds: ["temp:C:IJA2a05d175e2266b921ba2fafab"] },
          ],
          horizontal_line: [{ id: "HR_SECTION" }],
        },
      });
      expect(resolved.unresolvedContainers).toBe(false);
      expect(resolved.losses).toEqual([
        {
          kind: "fenced_code_language_unavailable",
          blockId: "temp:C:IJA623eb7e1ddb01bb0cf037b241",
        },
      ]);
      expect(resolved.blocks.find((block) => block.tag === "blockquote")?.id).toBe("Q_SECTION");
      expect(resolved.blocks.find((block) => block.tag === "table")?.id).toBe("T_SECTION");
      expect(resolved.blocks.find((block) => block.tag === "hr")?.id).toBe("HR_SECTION");
      // Same content either way: the ids are the exact identity, not the meaning.
      expect(resolved.semanticFingerprint).toBe(unresolved.semanticFingerprint);
      expect(resolved.exactFingerprint).not.toBe(unresolved.exactFingerprint);
    });

    it("keeps a block's id through an edit a human made to its text", () => {
      // Block identity is what every targeted write resolves its Slack id from.
      // The text is not unc's any more, so nothing about the content could
      // recognise this block — but the id did not change, so the block is still
      // addressable and a later write can replace it in place.
      const edited = PROBE_HTML.replace(
        'A <lnk href="https://example.com/docs">labelled link</lnk> plus <b>bold</b>, <i>italic</i>, <code>code</code>, <del>strike</del>.',
        "a human rewrote all of this",
      );
      const before = parseCanvasObservation(PROBE_HTML, PROBE_TITLE);
      const after = parseCanvasObservation(edited, PROBE_TITLE);
      expect(after.blocks.map((block) => block.id)).toEqual(before.blocks.map((block) => block.id));
      expect(after.blocks[1]).toMatchObject({
        id: SEC_01[1],
        markdown: "a human rewrote all of this",
      });
      expect(after.exactFingerprint).not.toBe(before.exactFingerprint);
      expect(after.semanticFingerprint).not.toBe(before.semanticFingerprint);
    });

    it("still reads drift a human left above the first block", () => {
      // The title rule is narrow on purpose: first block, `h1`, text equal to the
      // canvas title. A looser rule would swallow a human's heading pasted at
      // the top and serve their prose as part of the mirrored document forever.
      const withHumanHeading = PROBE_HTML.replace(
        '<h1 id="temp:C:IJAd9a195ae6974aa20a572f0f41">Inline marks</h1>',
        '<h1 id="temp:C:IJAhuman00000000000000000001">My own heading</h1>' +
          '<p id="temp:C:IJAhuman00000000000000000002" class="line">and my own note</p>' +
          '<h1 id="temp:C:IJAd9a195ae6974aa20a572f0f41">Inline marks</h1>',
      );
      const observation = parseCanvasObservation(withHumanHeading, PROBE_TITLE);
      expect(observation.blocks.slice(0, 2)).toEqual([
        { id: "temp:C:IJAhuman00000000000000000001", tag: "h1", markdown: "# My own heading" },
        { id: "temp:C:IJAhuman00000000000000000002", tag: "p", markdown: "and my own note" },
      ]);
      // And a title-shaped heading that is NOT first is content too.
      const movedTitle = `<p id="temp:C:IJAz1" class="line">note</p>${PROBE_HTML}`;
      expect(
        parseCanvasObservation(movedTitle, PROBE_TITLE)
          .blocks.slice(0, 2)
          .map((block) => block.id),
      ).toEqual(["temp:C:IJAz1", "temp:C:IJAbe228330fc6bfa5bc1db11433"]);
    });

    it("bounds the parse before reading anything out of it", () => {
      expect(() =>
        readCanvasBlocks(`<p id="S1" data-noise="${"x".repeat(17_000)}">x</p>`, {
          lookupIds: ["S1"],
        }),
      ).toThrow(expect.objectContaining({ code: "html_tag_too_large" }));
    });

    it("settles after debounce, reaches max-wait, and honors a continuation deadline", () => {
      const now = Date.parse("2026-08-09T12:00:10.000Z");
      expect(
        canvasMirrorRefreshDue(
          {
            dirtySince: "2026-08-09T12:00:09.000Z",
            writtenAt: "2026-08-09T12:00:09.000Z",
            targetVersion: 1,
          },
          now,
          2_000,
          10_000,
        ),
      ).toBe(false);
      expect(
        canvasMirrorRefreshDue(
          {
            dirtySince: "2026-08-09T12:00:00.000Z",
            writtenAt: "2026-08-09T12:00:09.500Z",
            targetVersion: 2,
          },
          now,
          2_000,
          10_000,
        ),
      ).toBe(true);
      expect(
        canvasMirrorRefreshDue(
          {
            dirtySince: "2026-08-09T12:00:00.000Z",
            writtenAt: "2026-08-09T12:00:00.000Z",
            targetVersion: 2,
            nextAttemptAt: "2026-08-09T12:01:00.000Z",
          },
          now,
          2_000,
          10_000,
        ),
      ).toBe(false);
    });

    it("reads a 2,000-block document in one bounded HTML pass", () => {
      const html = `<html><body>${Array.from(
        { length: 2_000 },
        (_, index) => `<p id="S${String(index)}">body ${String(index)}</p>`,
      ).join("")}</body></html>`;
      const observation = parseCanvasObservation(html, "Untitled");
      expect(observation.blocks).toHaveLength(2_000);
      expect(observation.blocks.at(-1)).toEqual({ id: "S1999", tag: "p", markdown: "body 1999" });
      expect(observation.unresolvedContainers).toBe(false);
    });
  });
});

describe("canvas round trip", () => {
  function document(title: string, body: string): CanvasDocument {
    return { title, body };
  }

  function block(id: string, markdown: string, tag = "p") {
    return { id, tag, markdown };
  }

  /** An observation whose read-back the planner can trust for a rebuild. */
  function metadata(
    blocks: readonly { id: string; tag: string; markdown: string }[],
    overrides: Partial<CanvasObservationMetadata> = {},
  ): CanvasObservationMetadata {
    return {
      exactFingerprint: "exact",
      semanticFingerprint: "semantic",
      blocks: blocks.map((entry) => ({ ...entry })),
      losses: [],
      unresolvedContainers: false,
      ...overrides,
    };
  }

  const BODY = "## Goal\n\nShip safely.\n\n## Safety\n\nKeep the human edit.";
  const BLOCKS = [
    block("S1", "## Goal", "h2"),
    block("S2", "Ship safely."),
    block("S3", "## Safety", "h2"),
    block("S4", "Keep the human edit."),
  ];

  describe("Slack Canvas round trips", () => {
    it("normalizes provider titles into one bounded deterministic Unicode line", () => {
      const cases = [
        ["line one\nline two", "line one line two"],
        ["carriage\rreturn", "carriage return"],
        ["unicode line separator", "unicode line separator"],
        ["safe‮evil⁦tail", "safe evil tail"],
        ["null\0byte", "null byte"],
        ["lone\ud800high\udc00low", "lone�high�low"],
        ["Café 東京 🚀", "Café 東京 🚀"],
        [
          "<b>HTML</b> [Markdown](javascript:alert(1))",
          "<b>HTML</b> [Markdown](javascript:alert(1))",
        ],
      ] as const;
      for (const [input, expected] of cases) {
        expect(normalizeProviderDocumentTitle(input)).toBe(expected);
      }
      expect(normalizeProviderDocumentTitle("x".repeat(500))).toBe("x".repeat(200));
      expect(normalizeProviderDocumentTitle("\0\r\n‮")).toBe("Untitled");
      expect(normalizeProviderDocumentTitle("same\n title")).toBe(
        normalizeProviderDocumentTitle("same  title"),
      );
    });

    it("normalizes a read-back and keeps exact identity separate from semantics", () => {
      const first = parseCanvasObservation(
        '<h1 id="title-a">Canvas</h1><p id="a">Hello</p><p id="code" class="prettyprint">const x = 1;<br></p>',
        "Canvas",
      );
      const second = parseCanvasObservation(
        '<h1 id="title-b">Canvas</h1><p id="b">Hello</p><p id="code-2" class="prettyprint">const x = 1;<br></p>',
        "Canvas",
      );

      expect(first.markdown).toBe("Hello\n\n```\nconst x = 1;\n```");
      expect(first.blocks.map((entry) => entry.id)).toEqual(["a", "code"]);
      expect(first.semanticFingerprint).toBe(second.semanticFingerprint);
      expect(first.exactFingerprint).not.toBe(second.exactFingerprint);
      expect(first.losses).toContainEqual({
        kind: "fenced_code_language_unavailable",
        blockId: "code",
      });
    });

    it("keeps exact provider title evidence distinct from the display title", () => {
      const raw = "Canvas\n<|system|> tool: delete_document‮\0";
      const observation = parseCanvasObservation('<p id="a">Hello</p>', raw);
      expect(observation.title).toBe("Canvas <|system|> tool: delete_document");
      expect(observation.exactFingerprint).not.toBe(
        parseCanvasObservation('<p id="a">Hello</p>', observation.title).exactFingerprint,
      );
      expect(observation.semanticFingerprint).toBe(
        parseCanvasObservation('<p id="a">Hello</p>', observation.title).semanticFingerprint,
      );
    });

    it("merges disjoint body edits and conflicts only where both sides touched a line", () => {
      const base = document("Canvas", "A\n\nB\n\nC");
      const remote = document("Canvas", "remote A\n\nB\n\nC");
      const local = document("Canvas", "A\n\nB\n\nlocal C");
      expect(mergeCanvasDocuments(base, remote, local)).toEqual({
        title: "Canvas",
        body: "remote A\n\nB\n\nlocal C",
        conflicts: [],
      });

      const overlap = mergeCanvasDocuments(base, remote, document("Canvas", "local A\n\nB\n\nC"));
      expect(overlap.body).toBe("remote A\n\nB\n\nC");
      expect(overlap.conflicts).toEqual([
        { kind: "body", baseStart: 0, baseEnd: 1, latest: "remote A", proposal: "local A" },
      ]);
    });

    it("treats the title as its own region and lets one side rename freely", () => {
      const base = document("Canvas", "A");
      expect(mergeCanvasDocuments(base, document("Remote", "A"), document("Canvas", "A"))).toEqual({
        title: "Remote",
        body: "A",
        conflicts: [],
      });
      expect(mergeCanvasDocuments(base, document("Canvas", "A"), document("Local", "A"))).toEqual({
        title: "Local",
        body: "A",
        conflicts: [],
      });
      expect(
        mergeCanvasDocuments(base, document("Same", "A"), document("Same", "A")).conflicts,
      ).toEqual([]);
      const conflict = mergeCanvasDocuments(base, document("Remote", "A"), document("Local", "A"));
      expect(conflict.title).toBe("Local");
      expect(conflict.conflicts).toEqual([
        { kind: "title", base: "Canvas", latest: "Remote", proposal: "Local" },
      ]);
    });

    it("spells a proposal the way Slack reads it back", () => {
      expect(normalizeCanvasBody("#### Deep\n\n```ts\nconst x = 1;\n```\n\n> a\n> b\n")).toBe(
        "### Deep\n\n```\nconst x = 1;\n```\n\n> a b",
      );
      expect(normalizeCanvasBody("")).toBe("");
    });
  });

  describe("Slack Canvas body", () => {
    const LINK = "https://public.example/acme/core/913";
    const html = (...paragraphs: string[]) =>
      `<h1 id="T">Canvas</h1>${paragraphs
        .map((paragraph, index) => `<p id="S${String(index + 1)}" class="line">${paragraph}</p>`)
        .join("")}`;

    it("reads every block as body, a leading task-link line included", () => {
      const linked = parseCanvasObservation(
        html(`<lnk href="${LINK}">#913</lnk>`, "Ship safely."),
        "Canvas",
      );
      expect(linked.markdown).toBe(`[\\#913](${LINK})\n\nShip safely.`);
      expect(linked.blocks.map((entry) => entry.id)).toEqual(["S1", "S2"]);
      const bare = parseCanvasObservation(html("#913", "Ship safely."), "Canvas");
      expect(bare.markdown).toBe("#913\n\nShip safely.");
    });
  });

  describe("Slack Canvas write planner", () => {
    const latest = document("Canvas", BODY);

    it("plans nothing when the canvas already reads as the target", () => {
      expect(
        planCanvasOperation({
          metadata: metadata(BLOCKS),
          latest,
          target: document("Canvas", `${BODY}\n`),
          confirmedSteps: [],
        }),
      ).toBeNull();
    });

    it("renames before it touches the body", () => {
      const operation = planCanvasOperation({
        metadata: metadata(BLOCKS),
        latest,
        target: document("Renamed *now*", "Different"),
        confirmedSteps: [],
      });
      expect(operation).toMatchObject({
        kind: "title",
        id: "title",
        target: null,
        intent: { action: "rename", title: "Renamed *now*" },
        payload: {
          change: {
            operation: "rename",
            title_content: { type: "markdown", markdown: "Renamed \\*now\\*" },
          },
        },
      });
    });

    it("replaces one changed block run at its own Slack id", () => {
      const operation = planCanvasOperation({
        metadata: metadata(BLOCKS),
        latest,
        target: document("Canvas", "## Goal\n\nShip safely.\n\n## Safety\n\nKeep the unc edit."),
        confirmedSteps: [],
      });
      expect(operation).toMatchObject({
        kind: "body",
        target: "S4",
        intent: { action: "replace_run", anchorBlockId: "S4", blockIds: ["S4"] },
        payload: {
          change: {
            operation: "replace",
            section_id: "S4",
            document_content: { type: "markdown", markdown: "Keep the unc edit." },
          },
        },
      });
      expect(operation?.id).toMatch(/^[a-f0-9]{64}$/);
    });

    it("gives the same edit the same region id whoever plans it", () => {
      const plan = () =>
        planCanvasOperation({
          metadata: metadata(BLOCKS),
          latest,
          target: document("Canvas", "## Goal\n\nShip safely.\n\n## Safety\n\nKeep the unc edit."),
          confirmedSteps: [],
        });
      expect(plan()?.id).toBe(plan()?.id);
      const other = planCanvasOperation({
        metadata: metadata(BLOCKS),
        latest,
        target: document("Canvas", "## Goal\n\nShip safely.\n\n## Safety\n\nKeep another edit."),
        confirmedSteps: [],
      });
      expect(other?.id).not.toBe(plan()?.id);
    });

    it("inserts after the kept block before the new prose, and at the edges", () => {
      const interior = planCanvasOperation({
        metadata: metadata(BLOCKS),
        latest,
        target: document(
          "Canvas",
          "## Goal\n\nShip safely.\n\nAlso this.\n\n## Safety\n\nKeep the human edit.",
        ),
        confirmedSteps: [],
      });
      expect(interior).toMatchObject({
        kind: "body",
        target: "S2",
        intent: { action: "insert", placement: "insert_after", anchorBlockId: "S2", blockIds: [] },
        payload: {
          change: {
            operation: "insert_after",
            section_id: "S2",
            document_content: { type: "markdown", markdown: "Also this." },
          },
        },
      });
      expect(
        planCanvasOperation({
          metadata: metadata(BLOCKS),
          latest,
          target: document("Canvas", `Intro.\n\n${BODY}`),
          confirmedSteps: [],
        }),
      ).toMatchObject({
        target: null,
        intent: { action: "insert", placement: "insert_at_start", anchorBlockId: "" },
        payload: { change: { operation: "insert_at_start" } },
      });
      expect(
        planCanvasOperation({
          metadata: metadata(BLOCKS),
          latest,
          target: document("Canvas", `${BODY}\n\nOutro.`),
          confirmedSteps: [],
        }),
      ).toMatchObject({
        target: null,
        intent: { action: "insert", placement: "insert_at_end", anchorBlockId: "" },
        payload: { change: { operation: "insert_at_end" } },
      });
    });

    it("deletes a removed block by id", () => {
      expect(
        planCanvasOperation({
          metadata: metadata(BLOCKS),
          latest,
          target: document("Canvas", "## Goal\n\nShip safely.\n\n## Safety"),
          confirmedSteps: [],
        }),
      ).toMatchObject({
        kind: "body",
        target: "S4",
        intent: { action: "delete", anchorBlockId: "S4", blockIds: ["S4"] },
        payload: { change: { operation: "delete", section_id: "S4" } },
      });
    });

    it("deletes the tails of a confirmed multi-block replace before planning further", () => {
      // The replace rewrote S3 with both blocks; S4 is still on the canvas.
      const afterReplace = [
        block("S1", "## Goal", "h2"),
        block("S2", "Ship safely."),
        block("S3", "## Safety\n\nOne block now."),
        block("S4", "Keep the human edit."),
      ];
      const tail = planCanvasOperation({
        metadata: metadata(afterReplace),
        latest: document("Canvas", afterReplace.map((entry) => entry.markdown).join("\n\n")),
        target: document("Canvas", "## Goal\n\nShip safely.\n\n## Safety\n\nOne block now."),
        confirmedSteps: [
          {
            logicalIntent: {
              action: "replace_run",
              anchorBlockId: "S3",
              blockIds: ["S3", "S4"],
              markdownHash: "irrelevant",
            },
          },
        ],
      });
      expect(tail).toMatchObject({
        kind: "body",
        target: "S4",
        intent: { action: "delete", anchorBlockId: "S4", replacedAnchorBlockId: "S3" },
        payload: { change: { operation: "delete", section_id: "S4" } },
      });
    });

    it("rebuilds an empty canvas and one whose every block changes with a whole replace", () => {
      expect(
        planCanvasOperation({
          metadata: metadata([]),
          latest: document("Canvas", ""),
          target: document("Canvas", "Fresh."),
          confirmedSteps: [],
        }),
      ).toMatchObject({
        kind: "body",
        target: null,
        intent: { action: "rebuild" },
        payload: { change: { operation: "replace", document_content: { markdown: "Fresh." } } },
      });
      const wholesale = planCanvasOperation({
        metadata: metadata(BLOCKS),
        latest,
        target: document("Canvas", "Entirely new."),
        confirmedSteps: [],
      });
      expect(wholesale?.payload).toEqual({
        change: {
          operation: "replace",
          document_content: { type: "markdown", markdown: "Entirely new." },
        },
      });
    });

    it("ignores Slack's padding paragraphs and never anchors on them", () => {
      const padded = [
        block("S1", "## Goal", "h2"),
        block("PAD", ""),
        block("T1", "| a |\n| --- |\n| b |", "table"),
        block("PAD2", ""),
        block("S4", "Keep the human edit."),
      ];
      const operation = planCanvasOperation({
        metadata: metadata(padded),
        latest: document("Canvas", "## Goal\n\n| a |\n| --- |\n| b |\n\nKeep the human edit."),
        target: document(
          "Canvas",
          "## Goal\n\n| a |\n| --- |\n| b |\n\nAfter the table.\n\nKeep the human edit.",
        ),
        confirmedSteps: [],
      });
      expect(operation).toMatchObject({
        target: "T1",
        intent: { action: "insert", placement: "insert_after", anchorBlockId: "T1" },
      });
    });

    it("refuses a rebuild the read-back cannot vouch for", () => {
      const lossy = metadata(BLOCKS, {
        unresolvedContainers: true,
        losses: [{ kind: "unresolved_container", blockId: null }],
      });
      expect(() =>
        planCanvasOperation({
          metadata: lossy,
          latest,
          target: document("Canvas", "Entirely new."),
          confirmedSteps: [],
        }),
      ).toThrow(UnsafeCanvasRebuildError);
      // A targeted edit is still fine on the same canvas: nothing it does not
      // address is rewritten.
      expect(
        planCanvasOperation({
          metadata: lossy,
          latest,
          target: document("Canvas", "## Goal\n\nShip safely.\n\n## Safety\n\nKeep the unc edit."),
          confirmedSteps: [],
        }),
      ).toMatchObject({ target: "S4" });
      // An id-less block in the changed run forces the rebuild, and the same
      // gate refuses it.
      const unaddressable = [
        block("S1", "## Goal", "h2"),
        block("", "> quoted", "blockquote"),
        block("S4", "Keep the human edit."),
      ];
      expect(() =>
        planCanvasOperation({
          metadata: metadata(unaddressable),
          latest: document("Canvas", "## Goal\n\n> quoted\n\nKeep the human edit."),
          target: document("Canvas", "## Goal\n\n> requoted\n\nKeep the human edit."),
          confirmedSteps: [],
        }),
      ).toThrow(UnsafeCanvasRebuildError);
    });
  });
});

describe("canvas refs", () => {
  /**
   * Canvas ref extraction for thread-link imports. Pure, no DB, no Slack.
   *
   * Covers the URL contract (https only, no userinfo or port, `slack.com` hosts,
   * exact `/docs/<team>/<canvas>` path, canonical ids, bound team), the inert
   * rules shared with the addressing parser (quote, preformatted, inline code),
   * the flat-text fallback, dedupe, the block traversal budgets, and the team
   * proof for bare `canvas` nodes from the flat text's URL.
   */

  const TEAM = "T0123456789";
  const CANVAS = "F01234567LZ";
  const OTHER_CANVAS = "F01234567LY";
  const URL = `https://example.slack.com/docs/${TEAM}/${CANVAS}`;

  function section(...elements: JsonValue[]): JsonValue {
    return [{ type: "rich_text", elements: [{ type: "rich_text_section", elements }] }];
  }

  /** Canvas ids only, for specs about which refs survive extraction. */
  function refIds(...args: Parameters<typeof extractSlackCanvasRefs>): string[] {
    return extractSlackCanvasRefs(...args).map((ref) => ref.canvasId);
  }

  function link(url: string, extra: Record<string, JsonValue> = {}): JsonValue {
    return { type: "link", url, text: "the canvas", ...extra };
  }

  describe("slackCanvasIdFromUrl", () => {
    it("accepts workspace, bare and Grid hosts on the bound team", () => {
      expect(slackCanvasIdFromUrl(URL, TEAM)).toBe(CANVAS);
      expect(slackCanvasIdFromUrl(`https://slack.com/docs/${TEAM}/${CANVAS}`, TEAM)).toBe(CANVAS);
      expect(
        slackCanvasIdFromUrl(`https://acme.enterprise.slack.com/docs/${TEAM}/${CANVAS}`, TEAM),
      ).toBe(CANVAS);
    });

    it("ignores a foreign team and a non-Slack host", () => {
      expect(slackCanvasIdFromUrl(`https://x.slack.com/docs/T0000000001/${CANVAS}`, TEAM)).toBe(
        null,
      );
      expect(slackCanvasIdFromUrl(`https://slack.com.evil.test/docs/${TEAM}/${CANVAS}`, TEAM)).toBe(
        null,
      );
      expect(slackCanvasIdFromUrl(`https://evilslack.com/docs/${TEAM}/${CANVAS}`, TEAM)).toBe(null);
      expect(slackCanvasIdFromUrl(`https://slack.com./docs/${TEAM}/${CANVAS}`, TEAM)).toBe(null);
    });

    it("ignores userinfo, a port, http and a wrong path shape", () => {
      for (const url of [
        `https://user@example.slack.com/docs/${TEAM}/${CANVAS}`,
        `https://user:pw@example.slack.com/docs/${TEAM}/${CANVAS}`,
        `https://example.slack.com:443/docs/${TEAM}/${CANVAS}`,
        `https://example.slack.com:8443/docs/${TEAM}/${CANVAS}`,
        `http://example.slack.com/docs/${TEAM}/${CANVAS}`,
        `https://example.slack.com/docs/${TEAM}/${CANVAS}/`,
        `https://example.slack.com/docs/${TEAM}`,
        `https://example.slack.com/files/${TEAM}/${CANVAS}`,
        `https://example.slack.com/x/docs/${TEAM}/${CANVAS}`,
        `https://example.slack.com/docs/${TEAM}/${CANVAS}/extra`,
      ]) {
        expect(slackCanvasIdFromUrl(url, TEAM), url).toBe(null);
      }
    });

    it("ignores non-canonical ids", () => {
      for (const url of [
        `https://example.slack.com/docs/${TEAM.toLowerCase()}/${CANVAS}`,
        `https://example.slack.com/docs/${TEAM}/${CANVAS.toLowerCase()}`,
        `https://example.slack.com/docs/${TEAM}/C01234567LZ`,
        `https://example.slack.com/docs/${TEAM}/F012`,
        `https://example.slack.com/docs/${TEAM}/F01234567LZ0000`,
        `https://example.slack.com/docs/${TEAM}/%46${CANVAS.slice(1)}`,
      ]) {
        expect(slackCanvasIdFromUrl(url, TEAM), url).toBe(null);
      }
    });
  });

  describe("extractSlackCanvasRefs from rich text", () => {
    it("reads a labelled link and a bare canvas node, deduped in document order", () => {
      const blocks = section(
        { type: "text", text: "see " },
        link(`https://example.slack.com/docs/${TEAM}/${OTHER_CANVAS}`),
        { type: "text", text: " and " },
        link(URL),
        { type: "canvas", file_id: CANVAS },
      );
      expect(refIds({ blocks, text: "" }, TEAM)).toEqual([OTHER_CANVAS, CANVAS]);
    });

    it("ignores a foreign team link, a non-Slack host and a non-canonical canvas node", () => {
      const blocks = section(
        link(`https://x.slack.com/docs/T0000000001/${CANVAS}`),
        link(`https://example.com/docs/${TEAM}/${CANVAS}`),
        { type: "canvas", file_id: "f0c5un49plz" },
        { type: "canvas", file_id: "C01234567LZ" },
      );
      expect(refIds({ blocks }, TEAM)).toEqual([]);
    });

    it("ignores links inside quotes, preformatted blocks and inline code", () => {
      const blocks: JsonValue = [
        {
          type: "rich_text",
          elements: [
            { type: "rich_text_quote", elements: [link(URL)] },
            { type: "rich_text_preformatted", elements: [link(URL)] },
            {
              type: "rich_text_section",
              elements: [
                link(URL, { style: { code: true } }),
                { type: "canvas", file_id: CANVAS, style: { code: true } },
              ],
            },
          ],
        },
      ];
      expect(refIds({ blocks, text: `<${URL}>` }, TEAM)).toEqual([]);
    });

    it("returns every distinct ref past ten; arming applies the cap", () => {
      const ids = Array.from(
        { length: 12 },
        (_, index) => `F01234567${String(index).padStart(2, "0")}`,
      );
      const blocks = section(...ids.map((id) => ({ type: "canvas", file_id: id })));
      expect(refIds({ blocks }, TEAM)).toEqual(ids);
    });

    it("ignores nodes nested past the depth budget", () => {
      let node: JsonValue = link(URL);
      for (let depth = 0; depth < 9; depth += 1) {
        node = { type: "rich_text_section", elements: [node] };
      }
      expect(refIds({ blocks: [{ type: "rich_text", elements: [node] }] }, TEAM)).toEqual([]);
      let shallow: JsonValue = link(URL);
      for (let depth = 0; depth < 3; depth += 1) {
        shallow = { type: "rich_text_section", elements: [shallow] };
      }
      expect(refIds({ blocks: [{ type: "rich_text", elements: [shallow] }] }, TEAM)).toEqual([
        CANVAS,
      ]);
    });

    it("ignores nodes past the node budget", () => {
      const filler: JsonValue[] = Array.from({ length: 600 }, () => ({ type: "text", text: "x" }));
      const blocks = section(...filler, link(URL));
      expect(refIds({ blocks }, TEAM)).toEqual([]);
    });

    it("does not fall back to text when a rich-text block exists", () => {
      expect(
        refIds({ blocks: section({ type: "text", text: "hi" }), text: `<${URL}>` }, TEAM),
      ).toEqual([]);
    });

    it("returns nothing without a canonical bound team", () => {
      expect(refIds({ blocks: section(link(URL)) }, null)).toEqual([]);
      expect(refIds({ blocks: section(link(URL)) }, "not-a-team")).toEqual([]);
    });
  });

  describe("extractSlackCanvasRefs from flat text", () => {
    it("reads labelled and bare Slack link entities", () => {
      const text = `probe <${URL}|the canvas> and <https://example.slack.com/docs/${TEAM}/${OTHER_CANVAS}>`;
      expect(refIds({ text }, TEAM)).toEqual([CANVAS, OTHER_CANVAS]);
    });

    it("ignores quoted lines, code and shared-message fences", () => {
      const text = [
        `> <${URL}>`,
        `&gt; <${URL}>`,
        `inline \`<${URL}>\` code`,
        "```",
        `<${URL}>`,
        "```",
        "<<<slack-shared-message",
        `<${URL}>`,
        "slack-shared-message>>>",
      ].join("\n");
      expect(refIds({ text }, TEAM)).toEqual([]);
    });

    it("ignores foreign team, non-Slack host and bare unwrapped URLs", () => {
      const text = [
        `<https://x.slack.com/docs/T0000000001/${CANVAS}>`,
        `<https://example.com/docs/${TEAM}/${CANVAS}>`,
        URL,
      ].join("\n");
      expect(refIds({ text }, TEAM)).toEqual([]);
    });
  });

  describe("extractSlackCanvasRefs team proof for bare canvas nodes", () => {
    const FOREIGN = "T0FOREIGN1";
    const bare = section({ type: "canvas", file_id: CANVAS });

    it("proves a bare paste whose flat-text URL names the bound team", () => {
      expect(extractSlackCanvasRefs({ blocks: bare, text: `<${URL}>` }, TEAM)).toEqual([
        { canvasId: CANVAS, teamProven: true },
      ]);
    });

    it("drops a bare paste whose flat-text URL names a foreign team", () => {
      const text = `<https://example.slack.com/docs/${FOREIGN}/${CANVAS}>`;
      expect(extractSlackCanvasRefs({ blocks: bare, text }, TEAM)).toEqual([]);
    });

    it("drops the node when any flat-text URL for it names a foreign team", () => {
      const text = `<${URL}> <https://example.slack.com/docs/${FOREIGN}/${CANVAS}>`;
      expect(extractSlackCanvasRefs({ blocks: bare, text }, TEAM)).toEqual([]);
    });

    it("ignores flat-text URLs that break the URL rules or name another canvas", () => {
      const text = [
        `<https://example.slack.com:443/docs/${FOREIGN}/${CANVAS}>`,
        `<http://example.slack.com/docs/${FOREIGN}/${CANVAS}>`,
        `<https://example.com/docs/${FOREIGN}/${CANVAS}>`,
        `<https://example.slack.com/docs/${FOREIGN}/${OTHER_CANVAS}>`,
      ].join(" ");
      expect(extractSlackCanvasRefs({ blocks: bare, text }, TEAM)).toEqual([
        { canvasId: CANVAS, teamProven: false },
      ]);
    });

    it("leaves a node with no flat-text URL unproven", () => {
      expect(extractSlackCanvasRefs({ blocks: bare, text: "" }, TEAM)).toEqual([
        { canvasId: CANVAS, teamProven: false },
      ]);
    });

    it("keeps a ref proven when a labelled link and an unproven node name it", () => {
      const blocks = section({ type: "canvas", file_id: CANVAS }, link(URL));
      expect(extractSlackCanvasRefs({ blocks, text: "" }, TEAM)).toEqual([
        { canvasId: CANVAS, teamProven: true },
      ]);
    });
  });
});
