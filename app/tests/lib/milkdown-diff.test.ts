import { describe, expect, it } from "vitest";
import { ParserReady } from "@milkdown/kit/core";
import { Schema, type DOMOutputSpec, type Node as PMNode } from "@milkdown/kit/prose/model";
import { markdownDiffPlugins } from "@/lib/markdown-diff-schema";
import { headlessMilkdown } from "../helpers/milkdown-headless";
import {
  DIFF_BLOCK_NOTE_NAME,
  DIFF_GAP_NAME,
  DIFF_MARK_NAME,
  diffChangedBlocks,
  diffMarkdownDocs,
  type DiffKind,
} from "@/lib/milkdown-diff";
import {
  mergeMarkdownThreeWay,
  planBlockEdits,
  restoreUntouchedBlocks,
  splitMarkdownBlocks,
} from "@/lib/markdown-merge";

describe("milkdown-diff", () => {
  /**
   * Unit tests for the pure markdown-diff algorithm (`src/lib/milkdown-diff.ts`).
   *
   * Runs against a minimal hand-built ProseMirror schema (doc / paragraph /
   * heading / text / an inline atom `pill` + `strong` + `diffMark`) so it needs
   * no Milkdown runtime.
   */

  const schema = new Schema({
    nodes: {
      doc: { content: "block+" },
      paragraph: { group: "block", content: "inline*" },
      heading: { group: "block", content: "inline*", attrs: { level: { default: 1 } } },
      blockquote: { group: "block", content: "block+" },
      text: { group: "inline" },
      pill: { group: "inline", inline: true, atom: true, attrs: { href: {} } },
      hr: { group: "block" },
      [DIFF_GAP_NAME]: { group: "block", atom: true },
      [DIFF_BLOCK_NOTE_NAME]: {
        group: "block",
        atom: true,
        attrs: { kind: { default: "inserted" }, label: { default: "" } },
      },
    },
    marks: {
      strong: {},
      link: { attrs: { href: {} }, inclusive: false },
      [DIFF_MARK_NAME]: { attrs: { kind: {} } },
    },
  });

  /** Build a paragraph from (text, marks?) tuples. */
  function para(...runs: (string | [string, string[]])[]): PMNode {
    return schema.node(
      "paragraph",
      null,
      runs.map((r) =>
        typeof r === "string"
          ? schema.text(r)
          : schema.text(
              r[0],
              r[1].map((m) => schema.mark(m)),
            ),
      ),
    );
  }

  function pill(href: string): PMNode {
    return schema.node("pill", { href });
  }

  /** Every pill in a merged doc with its diff kind. */
  function pills(node: PMNode): { href: string; diff: DiffKind | null }[] {
    const out: { href: string; diff: DiffKind | null }[] = [];
    node.descendants((n) => {
      if (n.type.name !== "pill") return;
      const diffMark = n.marks.find((m) => m.type.name === DIFF_MARK_NAME);
      out.push({
        href: String(n.attrs.href),
        diff: diffMark ? (diffMark.attrs.kind as DiffKind) : null,
      });
    });
    return out;
  }

  function heading(level: number, text: string): PMNode {
    return schema.node("heading", { level }, [schema.text(text)]);
  }

  function doc(...blocks: PMNode[]): PMNode {
    return schema.node("doc", null, blocks);
  }

  interface Run {
    text: string;
    diff: DiffKind | null;
    marks: string[];
  }

  /** Flatten a doc into a list of text runs with their diff kind + other marks. */
  function runs(node: PMNode): Run[] {
    const out: Run[] = [];
    node.descendants((n) => {
      if (!n.isText) return;
      const diffMark = n.marks.find((m) => m.type.name === DIFF_MARK_NAME);
      out.push({
        text: n.text ?? "",
        diff: diffMark ? (diffMark.attrs.kind as DiffKind) : null,
        marks: n.marks.filter((m) => m.type.name !== DIFF_MARK_NAME).map((m) => m.type.name),
      });
    });
    return out;
  }

  describe("diffMarkdownDocs", () => {
    it("marks nothing when the documents are identical", () => {
      const d = doc(heading(1, "Plan"), para("Do the thing."));
      const merged = diffMarkdownDocs(schema, d, d);
      expect(runs(merged).every((r) => r.diff === null)).toBe(true);
      expect(merged.textContent).toBe("PlanDo the thing.");
    });

    it("word-diffs an edited paragraph (insert + delete, unchanged words clean)", () => {
      const merged = diffMarkdownDocs(
        schema,
        doc(para("The quick brown fox")),
        doc(para("The slow brown fox")),
      );
      const r = runs(merged);
      const inserted = r.filter((x) => x.diff === "inserted").map((x) => x.text.trim());
      const deleted = r.filter((x) => x.diff === "deleted").map((x) => x.text.trim());
      expect(deleted).toContain("quick");
      expect(inserted).toContain("slow");
      // Unchanged words carry no diff mark.
      expect(r.some((x) => x.diff === null && x.text.includes("brown"))).toBe(true);
      expect(r.some((x) => x.diff === null && x.text.includes("fox"))).toBe(true);
    });

    it.each(["document", "blockquote"])(
      "keeps repeated catalog sections aligned across separated edits in a %s",
      (container) => {
        const catalog = (...titles: string[]) => {
          const blocks = titles.flatMap((title) => [heading(2, title), para("Module")]);
          return container === "document"
            ? doc(...blocks)
            : doc(schema.node("blockquote", null, blocks));
        };
        const before = catalog("Alpha", "Beta", "Retired", "Gamma", "Delta");
        const after = catalog("First", "Alpha", "Beta", "Gamma", "Extra", "Delta", "Last");
        const result = runs(diffMarkdownDocs(schema, before, after));
        // Identical labels can align with either neighbor. Each side must still
        // read in order, and every surviving section title must stay clean.
        const text = (r: Run) => r.text;
        expect(result.filter((r) => r.diff !== "inserted").map(text)).toEqual(
          runs(before).map(text),
        );
        expect(result.filter((r) => r.diff !== "deleted").map(text)).toEqual(runs(after).map(text));
        expect(result.filter((r) => !r.diff && r.text !== "Module").map((r) => r.text)).toEqual([
          "Alpha",
          "Beta",
          "Gamma",
          "Delta",
        ]);
      },
    );

    it("marks an added block as inserted", () => {
      const merged = diffMarkdownDocs(
        schema,
        doc(para("First.")),
        doc(para("First."), para("Second.")),
      );
      const r = runs(merged);
      expect(r.find((x) => x.text === "First.")?.diff).toBe(null);
      expect(r.find((x) => x.text === "Second.")?.diff).toBe("inserted");
    });

    it("keeps several appended blocks in document order", () => {
      const merged = diffMarkdownDocs(
        schema,
        doc(para("Kept.")),
        doc(para("Kept."), heading(2, "New section"), para("Intro."), para("Item.")),
      );
      expect(runs(merged)).toEqual([
        { text: "Kept.", diff: null, marks: [] },
        { text: "New section", diff: "inserted", marks: [] },
        { text: "Intro.", diff: "inserted", marks: [] },
        { text: "Item.", diff: "inserted", marks: [] },
      ]);
    });

    it("keeps inserted blocks in order before a right-paired block", () => {
      const merged = diffMarkdownDocs(
        schema,
        doc(para("Start."), heading(1, "Old tail")),
        doc(para("Start."), para("A."), para("B."), heading(1, "New tail")),
      );
      expect(merged.child(0).textContent).toBe("Start.");
      const order = runs(merged)
        .filter((r) => r.diff === "inserted")
        .map((r) => r.text);
      expect(order.indexOf("A.")).toBeLessThan(order.indexOf("B."));
      expect(order.indexOf("B.")).toBeLessThan(order.findIndex((t) => t.includes("New")));
    });

    it("marks a removed block as deleted", () => {
      const merged = diffMarkdownDocs(
        schema,
        doc(para("First."), para("Second.")),
        doc(para("First.")),
      );
      const r = runs(merged);
      expect(r.find((x) => x.text === "First.")?.diff).toBe(null);
      expect(r.find((x) => x.text === "Second.")?.diff).toBe("deleted");
      // The deleted block is retained inline so the reader sees what was removed.
      expect(merged.textContent).toContain("Second.");
    });

    it("preserves inline marks on unchanged words within an edited paragraph", () => {
      const merged = diffMarkdownDocs(
        schema,
        doc(para(["bold", ["strong"]], " old tail")),
        doc(para(["bold", ["strong"]], " new tail")),
      );
      const r = runs(merged);
      // The bold word is unchanged: keeps strong, gains no diff mark.
      const boldRun = r.find((x) => x.text.includes("bold"));
      expect(boldRun?.marks).toContain("strong");
      expect(boldRun?.diff).toBe(null);
      // The edited word pair is marked.
      expect(r.some((x) => x.diff === "deleted" && x.text.includes("old"))).toBe(true);
      expect(r.some((x) => x.diff === "inserted" && x.text.includes("new"))).toBe(true);
    });

    it("recurses into a changed heading without touching a sibling paragraph", () => {
      const merged = diffMarkdownDocs(
        schema,
        doc(heading(1, "Old Title"), para("Body stays.")),
        doc(heading(1, "New Title"), para("Body stays.")),
      );
      const r = runs(merged);
      expect(r.find((x) => x.text === "Body stays.")?.diff).toBe(null);
      expect(r.some((x) => x.diff === "deleted" && x.text.includes("Old"))).toBe(true);
      expect(r.some((x) => x.diff === "inserted" && x.text.includes("New"))).toBe(true);
    });
  });

  describe("diffChangedBlocks", () => {
    const link = (text: string, href: string) => schema.text(text, [schema.mark("link", { href })]);

    /** Each block of a changed-only doc, as the reader sees it. */
    function blocks(node: PMNode | "no_visible_change") {
      if (node === "no_visible_change") return node;
      const out: string[] = [];
      node.forEach((block) => {
        if (block.type.name === DIFF_GAP_NAME) out.push("⋯");
        else if (block.type.name === DIFF_BLOCK_NOTE_NAME)
          out.push(`[${String(block.attrs.label)} ${String(block.attrs.kind)}]`);
        else
          out.push(
            `${block.type.name}: ${runs(block)
              .map((r) => (r.diff ? `${r.diff === "inserted" ? "+" : "-"}{${r.text}}` : r.text))
              .join("")}`,
          );
      });
      return out;
    }

    it("returns no_visible_change for identical documents", () => {
      const d = doc(heading(1, "Plan"), para("Same."));
      expect(diffChangedBlocks(schema, d, d)).toBe("no_visible_change");
    });

    it("keeps only changed paragraphs, word-diffed, with a gap between ranges", () => {
      const merged = diffChangedBlocks(
        schema,
        doc(para("One old."), para("Two."), para("Three old."), para("Four."), para("Five old.")),
        doc(para("One new."), para("Two."), para("Three new."), para("Four."), para("Five new.")),
      );
      expect(blocks(merged)).toEqual([
        "paragraph: One -{old}+{new}.",
        "⋯",
        "paragraph: Three -{old}+{new}.",
        "⋯",
        "paragraph: Five -{old}+{new}.",
      ]);
    });

    it("shows a link-destination-only edit as the old paragraph deleted and the new inserted", () => {
      const merged = diffChangedBlocks(
        schema,
        doc(schema.node("paragraph", null, [schema.text("See "), link("docs", "https://a.test")])),
        doc(schema.node("paragraph", null, [schema.text("See "), link("docs", "https://b.test")])),
      );
      expect(blocks(merged)).toEqual(["paragraph: -{See }-{docs}", "paragraph: +{See }+{docs}"]);
      if (merged === "no_visible_change") throw new Error("expected a diff");
      const hrefs: string[] = [];
      merged.descendants((n) => {
        const mark = n.marks.find((m) => m.type.name === "link");
        if (mark) hrefs.push(String(mark.attrs.href));
      });
      expect(hrefs).toEqual(["https://a.test", "https://b.test"]);
    });

    it("falls back to deleted plus inserted for a link destination change beside a text edit", () => {
      const merged = diffChangedBlocks(
        schema,
        doc(schema.node("paragraph", null, [schema.text("Read "), link("docs", "https://a.test")])),
        doc(schema.node("paragraph", null, [schema.text("See "), link("docs", "https://b.test")])),
      );
      expect(blocks(merged)).toEqual(["paragraph: -{Read }-{docs}", "paragraph: +{See }+{docs}"]);
    });

    it("shows a heading level change as the old heading deleted and the new one inserted", () => {
      const merged = diffChangedBlocks(
        schema,
        doc(heading(1, "Draft rollout"), para("Body.")),
        doc(heading(2, "Final rollout"), para("Body.")),
      );
      expect(blocks(merged)).toEqual(["heading: -{Draft rollout}", "heading: +{Final rollout}"]);
      if (merged === "no_visible_change") throw new Error("expected a diff");
      expect(merged.child(0).attrs.level).toBe(1);
      expect(merged.child(1).attrs.level).toBe(2);
    });

    it("word-diffs a paragraph and notes an adjacent removed rule in the same range", () => {
      const merged = diffChangedBlocks(
        schema,
        doc(para("Intro."), para("Old text."), schema.node("hr"), para("Outro.")),
        doc(para("Intro."), para("New text."), para("Outro.")),
      );
      expect(blocks(merged)).toEqual(["paragraph: -{Old}+{New} text.", "[Hr deleted]"]);
    });
  });

  describe("diffMarkdownDocs with inline atoms", () => {
    const withPill = (href: string) =>
      doc(schema.node("paragraph", null, [schema.text("See "), pill(href), schema.text(" now")]));

    it("leaves an unchanged pill unmarked", () => {
      const merged = diffMarkdownDocs(schema, withPill("memory://1"), withPill("memory://1"));
      expect(pills(merged)).toEqual([{ href: "memory://1", diff: null }]);
    });

    it("shows a pill whose attrs changed as the old one deleted and the new one inserted", () => {
      const merged = diffMarkdownDocs(schema, withPill("memory://1"), withPill("memory://2"));
      expect(pills(merged)).toEqual([
        { href: "memory://1", diff: "deleted" },
        { href: "memory://2", diff: "inserted" },
      ]);
      expect(runs(merged).every((r) => r.diff === null)).toBe(true);
    });

    it("marks a pill inside an inserted paragraph", () => {
      const merged = diffMarkdownDocs(
        schema,
        doc(para("Intro.")),
        doc(para("Intro."), schema.node("paragraph", null, [pill("unc://p/task/7")])),
      );
      expect(pills(merged)).toEqual([{ href: "unc://p/task/7", diff: "inserted" }]);
    });

    it("marks a pill added inside an edited paragraph", () => {
      const merged = diffMarkdownDocs(
        schema,
        doc(para("See now")),
        doc(schema.node("paragraph", null, [schema.text("See "), pill("memory://1")])),
      );
      expect(pills(merged)).toEqual([{ href: "memory://1", diff: "inserted" }]);
    });
  });
});

describe("markdown-merge", () => {
  describe("splitMarkdownBlocks", () => {
    it("splits on blank lines and gives a heading its own block even hard against prose", () => {
      expect(splitMarkdownBlocks("## H\ntext\n\nmore\nprose\n\n\n# Top")).toEqual([
        "## H",
        "text",
        "more\nprose",
        "# Top",
      ]);
    });

    it("keeps a fence whole, blank lines and heading-looking lines included", () => {
      const fence = "```sh\n# not a heading\n\necho hi\n```";
      expect(splitMarkdownBlocks(`intro\n\n${fence}\nafter`)).toEqual(["intro", fence, "after"]);
    });

    it("does not close a longer fence on a shorter one, and runs an unclosed fence to the end", () => {
      const quoted = "````\n```\n# example\n```\n````";
      expect(splitMarkdownBlocks(`${quoted}\n\ntail`)).toEqual([quoted, "tail"]);
      expect(splitMarkdownBlocks("```\nopen\n\nstill open")).toEqual(["```\nopen\n\nstill open"]);
    });

    it("keeps a table run whole and separate from the paragraph above it", () => {
      const table = "| a | b |\n| --- | --- |\n| 1 | 2 |";
      expect(splitMarkdownBlocks(`text\n${table}\nafter`)).toEqual(["text", table, "after"]);
    });

    it("keeps a list run whole, nested items and lazy continuation lines included", () => {
      const list = "- a\n  continued\n  - b\n1. c";
      expect(splitMarkdownBlocks(`text\n${list}\n\n- other`)).toEqual(["text", list, "- other"]);
    });

    it("ends a paragraph where a quote, rule or fence starts", () => {
      expect(splitMarkdownBlocks("text\n> quote\n> more\n---\n```\nx\n```")).toEqual([
        "text",
        "> quote\n> more",
        "---",
        "```\nx\n```",
      ]);
    });

    it("returns nothing for blank input and drops surrounding blank lines", () => {
      expect(splitMarkdownBlocks("")).toEqual([]);
      expect(splitMarkdownBlocks("\n  \n")).toEqual([]);
      expect(splitMarkdownBlocks("\n\nonly\n\n")).toEqual(["only"]);
    });
  });

  describe("mergeMarkdownThreeWay", () => {
    const base = ["# Doc", "", "alpha", "", "beta", "", "gamma"].join("\n");

    it("applies disjoint edits from both sides", () => {
      const latest = base.replace("alpha", "alpha (human)");
      const proposal = base.replace("gamma", "gamma (agent)");
      const merged = mergeMarkdownThreeWay(base, latest, proposal);
      expect(merged.conflicts).toEqual([]);
      expect(merged.body).toBe(
        ["# Doc", "", "alpha (human)", "", "beta", "", "gamma (agent)"].join("\n"),
      );
    });

    it("takes latest on overlapping edits and records the conflict hunk", () => {
      const latest = base.replace("beta", "beta (human)");
      const proposal = base.replace("beta", "beta (agent)");
      const merged = mergeMarkdownThreeWay(base, latest, proposal);
      expect(merged.body).toBe(latest);
      expect(merged.conflicts).toEqual([
        { baseStart: 4, baseEnd: 5, latest: "beta (human)", proposal: "beta (agent)" },
      ]);
    });

    it("treats identical edits on both sides as one edit, not a conflict", () => {
      const both = base.replace("beta", "beta (same)");
      const merged = mergeMarkdownThreeWay(base, both, both);
      expect(merged.conflicts).toEqual([]);
      expect(merged.body).toBe(both);
    });

    it("conflicts when both sides insert different text at the same spot", () => {
      const latest = base.replace("beta", "beta\n\nhuman line");
      const proposal = base.replace("beta", "beta\n\nagent line");
      const merged = mergeMarkdownThreeWay(base, latest, proposal);
      expect(merged.body).toBe(latest);
      expect(merged.conflicts).toHaveLength(1);
      const conflict = merged.conflicts[0];
      expect(conflict?.baseStart).toBe(conflict?.baseEnd);
      expect(conflict?.latest).toContain("human line");
      expect(conflict?.proposal).toContain("agent line");
    });

    it("keeps an insertion at the edge of a replaced range on its side of it", () => {
      // Latest rewrites `beta`; the proposal appends after `beta` and, separately,
      // inserts above it. Neither touches the line itself.
      const latest = base.replace("beta", "BETA");
      const proposal = base.replace("beta", "above\nbeta\nbelow");
      const merged = mergeMarkdownThreeWay(base, latest, proposal);
      expect(merged.conflicts).toEqual([]);
      expect(merged.body).toBe(
        ["# Doc", "", "alpha", "", "above", "BETA", "below", "", "gamma"].join("\n"),
      );
    });

    it("merges a whole-body replacement against a one-line edit as a single conflict", () => {
      const latest = base.replace("alpha", "alpha (human)");
      const proposal = "entirely\nnew\nbody";
      const merged = mergeMarkdownThreeWay(base, latest, proposal);
      expect(merged.body).toBe(latest);
      expect(merged.conflicts).toEqual([{ baseStart: 0, baseEnd: 7, latest, proposal }]);
    });

    it("appends and deletes without touching the last line", () => {
      const latest = `${base}\n\ntail`;
      const proposal = base.replace("\nalpha\n", "\n");
      const merged = mergeMarkdownThreeWay(base, latest, proposal);
      expect(merged.conflicts).toEqual([]);
      expect(merged.body).toBe(["# Doc", "", "", "beta", "", "gamma", "", "tail"].join("\n"));
    });

    it("starts from an empty base", () => {
      expect(mergeMarkdownThreeWay("", "", "fresh")).toEqual({ body: "fresh", conflicts: [] });
      expect(mergeMarkdownThreeWay("", "x", "x")).toEqual({ body: "x", conflicts: [] });
      expect(mergeMarkdownThreeWay("", "x", "y")).toEqual({
        body: "x",
        conflicts: [{ baseStart: 0, baseEnd: 0, latest: "x", proposal: "y" }],
      });
    });

    it("returns the base untouched when neither side changed it", () => {
      expect(mergeMarkdownThreeWay(base, base, base)).toEqual({ body: base, conflicts: [] });
    });
  });

  describe("restoreUntouchedBlocks", () => {
    const original = [
      "## Goals",
      "- ship *it*",
      "- fast",
      "",
      "Body with *emphasis*.",
      "",
      "Tail.",
    ].join("\n");
    // What a CommonMark serializer makes of `original`: `*` bullets, `_` emphasis,
    // a blank line after the heading.
    const normalized = [
      "## Goals",
      "",
      "* ship _it_",
      "* fast",
      "",
      "Body with _emphasis_.",
      "",
      "Tail.",
    ].join("\n");

    it("returns the original spelling for blocks the editor did not touch", () => {
      const edited = normalized.replace("Tail.", "Tail, edited.");
      expect(restoreUntouchedBlocks(original, normalized, edited)).toBe(
        [
          "## Goals",
          "- ship *it*",
          "- fast",
          "",
          "Body with *emphasis*.",
          "",
          "Tail, edited.",
        ].join("\n"),
      );
    });

    it("is the identity when nothing changed", () => {
      expect(restoreUntouchedBlocks(original, normalized, normalized)).toBe(original);
    });

    it("keeps the edited spelling for changed blocks and lets new blocks through", () => {
      const edited = normalized
        .replace("* fast", "* faster")
        .replace("Body with _emphasis_.", "Body with _emphasis_.\n\nNew paragraph.");
      expect(restoreUntouchedBlocks(original, normalized, edited)).toBe(
        [
          "## Goals",
          "",
          "* ship _it_",
          "* faster",
          "",
          "Body with *emphasis*.",
          "",
          "New paragraph.",
          "",
          "Tail.",
        ].join("\n"),
      );
    });

    it("returns the edited body as is when the original and its round trip do not align", () => {
      // A table hard against a paragraph is two blocks here but one paragraph to
      // CommonMark, so the round trip has fewer blocks than the original.
      const tableAfterProse = "text\n| a |\n| --- |\n\nend";
      const roundTripped = "text \\| a \\| \\| --- \\|\n\nend";
      const edited = "text \\| a \\| \\| --- \\|\n\nend, edited";
      expect(restoreUntouchedBlocks(tableAfterProse, roundTripped, edited)).toBe(edited);
    });
  });

  describe("planBlockEdits", () => {
    const latest = [
      { id: "b1", markdown: "# Title" },
      { id: "b2", markdown: "alpha" },
      { id: "b3", markdown: "| a |\n| --- |\n| 1 |" },
      { id: "pad", markdown: "" },
      { id: "b4", markdown: "gamma" },
    ];
    const body = (...blocks: string[]) => blocks.join("\n\n");

    it("plans nothing when the proposal matches the canvas, padding ignored", () => {
      expect(
        planBlockEdits(latest, body("# Title", "alpha", "| a |\n| --- |\n| 1 |", "gamma")),
      ).toEqual([]);
    });

    it("replaces a changed run through its first block and joins multi-block replacements", () => {
      expect(
        planBlockEdits(
          latest,
          body("# Title", "alpha 2", "extra", "| a |\n| --- |\n| 1 |", "gamma"),
        ),
      ).toEqual([{ kind: "replace_run", targetIds: ["b2"], markdown: "alpha 2\n\nextra" }]);
    });

    it("anchors an insert on the kept block before it, or at the start / end", () => {
      expect(
        planBlockEdits(latest, body("# Title", "alpha", "| a |\n| --- |\n| 1 |", "gamma", "end")),
      ).toEqual([{ kind: "insert", atEnd: true, markdown: "end" }]);
      expect(
        planBlockEdits(latest, body("first", "# Title", "alpha", "| a |\n| --- |\n| 1 |", "gamma")),
      ).toEqual([{ kind: "insert", atStart: true, markdown: "first" }]);
      expect(
        planBlockEdits(latest, body("# Title", "alpha", "mid", "| a |\n| --- |\n| 1 |", "gamma")),
      ).toEqual([{ kind: "insert", afterId: "b2", markdown: "mid" }]);
    });

    it("never anchors on or deletes a padding block", () => {
      expect(
        planBlockEdits(
          latest,
          body("# Title", "alpha", "| a |\n| --- |\n| 1 |", "after table", "gamma"),
        ),
      ).toEqual([{ kind: "insert", afterId: "b3", markdown: "after table" }]);
      expect(planBlockEdits(latest, body("# Title", "alpha", "gamma"))).toEqual([
        { kind: "delete", ids: ["b3"] },
      ]);
    });

    it("emits ordered edits for several changed regions", () => {
      expect(
        planBlockEdits(latest, body("# Title", "| a |\n| --- |\n| 1 |", "gamma", "omega")),
      ).toEqual([
        { kind: "delete", ids: ["b2"] },
        { kind: "insert", atEnd: true, markdown: "omega" },
      ]);
    });

    it("replaces a removed run adjacent to an added run, several targets at once", () => {
      expect(planBlockEdits(latest, body("# Title", "new"))).toEqual([
        { kind: "replace_run", targetIds: ["b2", "b3", "b4"], markdown: "new" },
      ]);
    });

    it("inserts at the end of an empty canvas", () => {
      expect(planBlockEdits([], body("# Title", "alpha"))).toEqual([
        { kind: "insert", atEnd: true, markdown: "# Title\n\nalpha" },
      ]);
    });

    it("compares blocks up to trailing whitespace and line endings", () => {
      expect(
        planBlockEdits(latest, "# Title  \r\n\r\nalpha\r\n\r\n| a |\n| --- |\n| 1 |\n\ngamma"),
      ).toEqual([]);
    });
  });
});

describe("markdown diff schema (commonmark + gfm)", () => {
  type Attrs = Record<string, string | null>;
  /** Every element the embed would draw for a doc: tag and attributes. */
  function elements(schema: Schema, node: PMNode): { tag: string; attrs: Attrs }[] {
    const out: { tag: string; attrs: Attrs }[] = [];
    /** A spec array: tag, then attrs or the first child. */
    type Spec = readonly [string, (Attrs | DOMOutputSpec | 0)?];
    const collect = (output: DOMOutputSpec | undefined) => {
      if (!Array.isArray(output)) return;
      const [tag, second] = output as Spec;
      const attrs: Attrs =
        typeof second === "object" && !Array.isArray(second) && !("nodeType" in second)
          ? (second as Attrs)
          : {};
      out.push({ tag: tag.split(" ").at(-1) ?? tag, attrs });
    };
    node.descendants((child) => {
      if (child.type !== schema.topNodeType) collect(child.type.spec.toDOM?.(child));
      for (const mark of child.marks) collect(mark.type.spec.toDOM?.(mark, true));
    });
    return out;
  }

  async function embedSchema() {
    return headlessMilkdown(markdownDiffPlugins("embed", true), ParserReady);
  }

  it("draws only http(s) links with an href, in a new tab, and no ref pill href", async () => {
    const md = await embedSchema();
    const drawn = elements(
      md.schema,
      md.parse("[w](https://x.test) [r](/rel) [t](unc://p/task/1) see unc://p/task/2"),
    );
    const hrefs = drawn.filter((element) => "href" in element.attrs);
    expect(hrefs).toEqual([
      {
        tag: "a",
        attrs: { href: "https://x.test", target: "_blank", rel: "noopener noreferrer" },
      },
    ]);
    // The relative and unc links and the pill still draw, href-less.
    expect(drawn.filter((element) => element.tag === "a").length).toBeGreaterThan(1);
  });

  it("draws an image in a changed paragraph as its alt text, never an <img>", async () => {
    const md = await embedSchema();
    const merged = diffChangedBlocks(
      md.schema,
      md.parse("Old ![a](https://img.test/a.png)"),
      md.parse("New ![a](https://img.test/a.png)"),
    );
    if (merged === "no_visible_change") throw new Error("expected a diff");
    const drawn = elements(md.schema, merged);
    expect(drawn.some((element) => element.tag === "img")).toBe(false);
    expect(JSON.stringify(drawn)).not.toContain("img.test");
  });

  it("keeps app links and images for the app policy", async () => {
    const md = await headlessMilkdown(markdownDiffPlugins("app", false), ParserReady);
    const drawn = elements(md.schema, md.parse("[r](/rel) ![a](https://img.test/a.png)"));
    expect(drawn.find((element) => element.tag === "a")?.attrs.href).toBe("/rel");
    expect(drawn.some((element) => element.tag === "img")).toBe(true);
  });

  it("finds no visible change between two spellings of the same markdown", async () => {
    const md = await embedSchema();
    expect(diffChangedBlocks(md.schema, md.parse("a **b** c"), md.parse("a __b__ c"))).toBe(
      "no_visible_change",
    );
  });

  it.each([
    ["https://a.test", "https://b.test"],
    ["/v1", "/v2"],
  ])(
    "shows a parsed link-destination-only edit %s → %s as deleted plus inserted",
    async (from, to) => {
      const md = await embedSchema();
      const merged = diffChangedBlocks(
        md.schema,
        md.parse(`Read [docs](${from}).`),
        md.parse(`Read [docs](${to}).`),
      );
      if (merged === "no_visible_change") throw new Error("expected a diff");
      expect(merged.childCount).toBe(2);
      const kinds: string[] = [];
      merged.forEach((block) => {
        const marks = new Set<string>();
        block.descendants((child) => {
          const mark = child.marks.find((m) => m.type.name === DIFF_MARK_NAME);
          if (mark) marks.add(String(mark.attrs.kind));
        });
        kinds.push([...marks].join());
      });
      expect(kinds).toEqual(["deleted", "inserted"]);
      // The embed still draws neither relative destination.
      const hrefs = elements(md.schema, merged).flatMap((element) =>
        "href" in element.attrs ? [element.attrs.href] : [],
      );
      expect(hrefs).toEqual(from.startsWith("/") ? [] : [from, to]);
    },
  );
});
