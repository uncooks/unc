import { findCustomLinks } from "@/lib/custom-link";
import { describe, expect, it, vi } from "vitest";
import {
  DOCUMENT_LIMITS,
  documentBodyHasAttachments,
  applyLiteralPatch,
  literalPatchRefusalMessage,
  normalizeDocumentBody,
} from "@/lib/document-markdown";
import { formatDocumentCommentsBrief } from "@/lib/document-comments-brief";
import { readFileSync } from "node:fs";
import { userSignalSchema } from "@/lib/user-event-wire";
import {
  DOCUMENT_RETENTION_REASONS,
  formatDocumentRetentionReason,
  formatDocumentRetentionReasons,
} from "@/lib/document-retention";
import {
  extractAgentDocumentRefs,
  extractAgentTaskRefs,
  extractDirectHumanTaskRefs,
  extractDirectHumanDocumentRefs,
} from "@/lib/document-ref-ingress";
import {
  managerTitleFromBrief,
  serializeQuickCreateBrief,
  slugFromBrief,
} from "@/lib/quick-create-brief";
import { documentSections, type SectionHeading } from "@/lib/document-sections";

describe("document-markdown", () => {
  describe("DOCUMENT_LIMITS", () => {
    it("bounds title, body and documents per project", () => {
      expect(DOCUMENT_LIMITS).toEqual({ title: 200, body: 262144, documentsPerProject: 5000 });
    });
  });

  describe("normalizeDocumentBody", () => {
    it("unifies line endings, strips trailing whitespace per line and trailing newlines", () => {
      expect(normalizeDocumentBody("a  \r\nb\t\r\nc\n")).toBe("a\nb\nc");
    });

    it("is a fixed point, so a no-op save compares equal", () => {
      const once = normalizeDocumentBody("# T \n\ntext   \n\n");
      expect(normalizeDocumentBody(once)).toBe(once);
      expect(once).toBe("# T\n\ntext");
    });

    it("keeps blank lines inside the body and leading whitespace on a line", () => {
      expect(normalizeDocumentBody("- a\n  - b\n\n\ntext")).toBe("- a\n  - b\n\n\ntext");
    });

    it("leaves an empty body empty", () => {
      expect(normalizeDocumentBody("")).toBe("");
      expect(normalizeDocumentBody("\n")).toBe("");
    });
  });

  describe("applyLiteralPatch", () => {
    it("replaces a single occurrence literally, with no regex or replacement patterns", () => {
      expect(applyLiteralPatch("a.b a-b", "a.b", "$& $1 $`")).toEqual({
        kind: "replaced",
        body: "$& $1 $` a-b",
      });
    });

    it("refuses text that is absent", () => {
      expect(applyLiteralPatch("hello", "missing", "x")).toEqual({ kind: "not_found" });
      expect(applyLiteralPatch("hello", "", "x")).toEqual({ kind: "not_found" });
    });

    it("refuses text that occurs more than once and reports the count", () => {
      expect(applyLiteralPatch("ab ab ab", "ab", "x")).toEqual({ kind: "ambiguous", count: 3 });
    });

    it("deletes the region when the replacement is empty", () => {
      expect(applyLiteralPatch("keep drop keep", " drop", "")).toEqual({
        kind: "replaced",
        body: "keep keep",
      });
    });

    it("spells refusals the way patch_memory does", () => {
      expect(literalPatchRefusalMessage({ kind: "not_found" })).toBe(
        "old_string was not found in the document body. It must match the existing text exactly.",
      );
      expect(literalPatchRefusalMessage({ kind: "ambiguous", count: 2 })).toBe(
        "old_string is ambiguous — it matches 2 times. Add surrounding context so it matches exactly once.",
      );
    });
  });
});

describe("document-comments-brief", () => {
  describe("formatDocumentCommentsBrief", () => {
    it("links the exact revision and separates comments with blank lines", () => {
      expect(
        formatDocumentCommentsBrief({
          title: "Runbook [draft]",
          ref: "unc://proj/document/3-2",
          comments: [
            { quote: "first line\n\nsecond line", body: " Fix this ", line: 4, lineEnd: 6 },
            { quote: "", body: "General note" },
            { quote: "ignored", body: "   " },
          ],
        }),
      ).toBe(
        [
          "Comments on [Runbook \\[draft\\]](unc://proj/document/3-2):",
          "",
          "L4–6 `first line second line`: Fix this",
          "",
          "General: General note",
        ].join("\n"),
      );
    });

    it("preserves multiline bodies and separates the next comment", () => {
      expect(
        formatDocumentCommentsBrief({
          title: "Runbook",
          ref: "unc://proj/document/3-2",
          comments: [
            { quote: "Workers", body: " First line\nsecond line\n\nthird line ", line: 4 },
            { quote: "", body: "Follow-up" },
          ],
        }),
      ).toBe(
        [
          "Comments on [Runbook](unc://proj/document/3-2):",
          "",
          "L4 `Workers`: First line",
          "  second line",
          "",
          "  third line",
          "",
          "General: Follow-up",
        ].join("\n"),
      );
    });

    it("filters blank comments without adding empty paragraphs", () => {
      const blankComments = [
        { quote: "ignored", body: "", line: 1 },
        { quote: "ignored", body: " \t\n ", line: 2 },
      ];
      const input = { title: "Runbook", ref: "unc://proj/document/3-2" };
      const header = "Comments on [Runbook](unc://proj/document/3-2):";

      expect(formatDocumentCommentsBrief({ ...input, comments: blankComments })).toBe(header);
      expect(
        formatDocumentCommentsBrief({
          ...input,
          comments: [
            ...blankComments,
            { quote: "", body: " First note " },
            ...blankComments,
            { quote: "", body: "Last note" },
            ...blankComments,
          ],
        }),
      ).toBe(`${header}\n\nGeneral: First note\n\nGeneral: Last note`);
    });

    it("names an untitled document", () => {
      expect(
        formatDocumentCommentsBrief({ title: " ", ref: "unc://p/document/1-1", comments: [] }),
      ).toBe("Comments on [Untitled document](unc://p/document/1-1):");
    });
  });
});

describe("document-freshness", () => {
  const engineSource = readFileSync(
    new URL("../../src/server/engine/documents.ts", import.meta.url),
    "utf8",
  );
  const clientSource = readFileSync(
    new URL("../../src/contexts/user-ui-events.tsx", import.meta.url),
    "utf8",
  );

  describe("documentChanged freshness contract", () => {
    it("is a strict project-scoped public signal", () => {
      expect(userSignalSchema.parse({ type: "documentChanged", projectId: "project-1" })).toEqual({
        type: "documentChanged",
        projectId: "project-1",
      });
      expect(userSignalSchema.safeParse({ type: "documentChanged" }).success).toBe(false);
      expect(
        userSignalSchema.safeParse({ type: "documentChanged", projectId: "p", taskId: "t" })
          .success,
      ).toBe(false);
    });

    it("publishes after the fallible journal catch, independently of transcript persistence", () => {
      const journalCatch = engineSource.indexOf("DocumentUpdated journal failed");
      const publication = engineSource.indexOf("await publishDocumentChanged(db, doc.projectId)");
      expect(journalCatch).toBeGreaterThan(-1);
      expect(publication).toBeGreaterThan(journalCatch);
    });

    it("invalidates every list and detail query for only the signalled project", () => {
      expect(clientSource).toContain(
        "utils.document.list.invalidate({ projectId: signal.projectId })",
      );
      expect(clientSource).toContain(
        "utils.document.get.invalidate({ projectId: signal.projectId })",
      );
    });
  });
});

describe("document-retention", () => {
  describe("document retention labels", () => {
    it("formats every internal pin reason without exposing storage codes", () => {
      expect(DOCUMENT_RETENTION_REASONS.map(formatDocumentRetentionReason)).toEqual([
        "explicit retention policy",
        "task attachment",
        "Result reference",
        "document proposal",
        "provider binding",
      ]);

      const summary = formatDocumentRetentionReasons(DOCUMENT_RETENTION_REASONS);
      expect(summary).not.toContain("retention_state");
      expect(summary).toContain("explicit retention policy");
    });
  });
});

describe("document-ref-ingress", () => {
  const ORIGIN = "https://unc.example";

  function extract(
    normalizedText: string,
    selectedDocumentRefs?: readonly string[],
    canonicalOrigin: string | null = ORIGIN,
    subdomains = false,
  ) {
    return extractDirectHumanDocumentRefs({
      kind: "direct_human_message",
      normalizedText,
      selectedDocumentRefs,
      urlPolicy: canonicalOrigin ? { canonicalOrigin, subdomains } : null,
    });
  }

  describe("direct human document ref extraction", () => {
    it("accepts selected and pasted bare and exact unc refs without changing their order", () => {
      expect(
        extract("Use unc://beta/document/8 and unc://beta/document/8-3.", [
          "unc://alpha/document/2",
          "unc://alpha/document/2-4",
        ]),
      ).toEqual([
        {
          projectSlug: "alpha",
          documentSequence: 2,
          revision: null,
          accountSlug: null,
          source: "selected",
          value: "unc://alpha/document/2",
        },
        {
          projectSlug: "alpha",
          documentSequence: 2,
          revision: 4,
          accountSlug: null,
          source: "selected",
          value: "unc://alpha/document/2-4",
        },
        {
          projectSlug: "beta",
          documentSequence: 8,
          revision: null,
          accountSlug: null,
          source: "message",
          value: "unc://beta/document/8",
        },
        {
          projectSlug: "beta",
          documentSequence: 8,
          revision: 3,
          accountSlug: null,
          source: "message",
          value: "unc://beta/document/8-3",
        },
      ]);
    });

    it("accepts only the configured canonical HTTPS document route", () => {
      const canonical = "https://unc.example/acme/source/documents/doc_12";
      expect(extract(`Selected [document](${canonical}).`, [canonical])).toEqual([
        {
          projectSlug: "source",
          documentSequence: 12,
          revision: null,
          accountSlug: "acme",
          source: "selected",
          value: canonical,
        },
        {
          projectSlug: "source",
          documentSequence: 12,
          revision: null,
          accountSlug: "acme",
          source: "message",
          value: canonical,
        },
      ]);

      for (const value of [
        "https://foreign.example/acme/source/documents/doc_12",
        `${canonical}?actingTaskId=task`,
        `${canonical}#revision`,
        "https://unc.example/acme/source/documents/doc_12/revisions/rev",
        "http://unc.example/acme/source/documents/doc_12",
        "https://user@unc.example/acme/source/documents/doc_12",
      ]) {
        expect(extract(value)).toEqual([]);
      }
      expect(extract(canonical, undefined, null)).toEqual([]);
      expect(extract(canonical, undefined, "http://unc.example")).toEqual([]);
    });

    it("extracts a tenant document URL only with subdomains enabled", () => {
      const url = "https://acme.unc.example/source/documents/doc_12";
      expect(extract(url, undefined, ORIGIN, true)).toEqual([
        expect.objectContaining({
          accountSlug: "acme",
          projectSlug: "source",
          documentSequence: 12,
        }),
      ]);
      expect(extract(url)).toEqual([]);
      expect(extract(`${url}?view=read`, undefined, ORIGIN, true)).toEqual([]);
    });

    it("ignores quoted and code-shaped refs", () => {
      expect(
        extract(
          [
            "> unc://alpha/document/1",
            "> Quoted example:",
            "unc://alpha/document/6",
            "`unc://alpha/document/2`",
            "    unc://alpha/document/3",
            "```text",
            "unc://alpha/document/4",
            "```",
            "~~~",
            "unc://alpha/document/5",
            "~~~",
          ].join("\n"),
        ),
      ).toEqual([]);
    });

    it("keeps authored refs after a quote and selected refs outside Markdown parsing", () => {
      expect(
        extract(
          [
            "> Quoted example:",
            "unc://alpha/document/1",
            "",
            "Use unc://alpha/document/2 and `unc://alpha/document/3`.",
          ].join("\n"),
          ["unc://alpha/document/4"],
        ),
      ).toEqual([
        {
          projectSlug: "alpha",
          documentSequence: 4,
          revision: null,
          accountSlug: null,
          source: "selected",
          value: "unc://alpha/document/4",
        },
        {
          projectSlug: "alpha",
          documentSequence: 2,
          revision: null,
          accountSlug: null,
          source: "message",
          value: "unc://alpha/document/2",
        },
      ]);
    });

    it("rejects substrings, non-document refs, and noncanonical spellings", () => {
      expect(
        extract(
          [
            "prefixunc://alpha/document/1",
            "https://unc.example/acme/source/documents/doc_12suffix",
            "unc://alpha/task/1",
            "unc://alpha/artifact/2",
            "unc://alpha/document/01",
            "unc://alpha/document/1/proposal/2",
            "unc://alpha/document/1-2/proposal/3",
          ].join("\n"),
        ),
      ).toEqual([]);
    });
  });

  describe("agent document ref extraction", () => {
    it("reads every rendered ref, linked, quoted and whole-code-span refs but not code blocks or browser links", () => {
      expect(
        extractAgentDocumentRefs(
          [
            "Read unc://alpha/document/1 and [spec](unc://alpha/document/2-3).",
            'Use "unc://alpha/document/11" with Spec:unc://alpha/document/12.',
            "Not [notes](unc://alpha/document/13.) nor [unc://alpha/document/14.](unc://alpha/document/14.).",
            "",
            "> unc://alpha/document/4",
            "",
            "Also `unc://alpha/document/5` and `see unc://alpha/document/6`.",
            "",
            "    unc://alpha/document/7",
            "```",
            "unc://alpha/document/8",
            "```",
            "https://unc.example/acme/alpha/documents/doc_9",
            "unc://alpha/task/10",
          ].join("\n"),
        ).map((ref) => ref.value),
      ).toEqual([
        "unc://alpha/document/1",
        "unc://alpha/document/2-3",
        "unc://alpha/document/11",
        "unc://alpha/document/12",
        "unc://alpha/document/4",
        "unc://alpha/document/5",
      ]);
    });
  });
});

describe("quick-create-brief", () => {
  describe("serializeQuickCreateBrief", () => {
    it("reads the live editor once when selection, typing, and submit beat the debounced state", () => {
      const documentRef = "unc://picker-source-123/document/1";
      const liveBrief = `[PickerHandbook123](${documentRef}) pasted ${documentRef}`;
      const getMarkdown = vi.fn(() => liveBrief);

      expect(serializeQuickCreateBrief({ getMarkdown }, "@PickerHandbook123")).toBe(liveBrief);
      expect(getMarkdown).toHaveBeenCalledOnce();
    });

    it("keeps quick-create hard-break normalization and trimming at submit", () => {
      expect(serializeQuickCreateBrief(null, "  first\\\nsecond  ")).toBe("first\nsecond");
    });
  });

  describe("slugFromBrief", () => {
    it("never ends on the hyphen the 31-character cut can leave", () => {
      expect(slugFromBrief("Plan the billing rewrite. Split it")).toBe(
        "plan-the-billing-rewrite-split",
      );
      expect(slugFromBrief("42 — !!", "manager")).toBe("manager");
    });
  });

  describe("managerTitleFromBrief", () => {
    it("takes the first non-empty line without markdown markers", () => {
      expect(managerTitleFromBrief("\n## Seed memories\n\nMore detail")).toBe("Seed memories");
      expect(managerTitleFromBrief("- [ ] Propose  workflows")).toBe("Propose workflows");
      expect(managerTitleFromBrief("   ")).toBe("Manager");
    });

    it("cuts a long line at a word boundary", () => {
      const title = managerTitleFromBrief(`${"word ".repeat(40)}end`);
      expect(title.length).toBeLessThanOrEqual(121);
      expect(title.endsWith("word…")).toBe(true);
    });
  });
});

describe("document attachment rejection", () => {
  it.each([
    "upload://123",
    "[file](upload://123)",
    "![image](unc://unc/artifact/4)",
    "unc://unc/artifact/4",
  ])("rejects %s", (body) => {
    expect(documentBodyHasAttachments(body)).toBe(true);
  });
  it.each(["plain prose", "[task](unc://unc/task/4)", "unc://unc/document/4-1"])(
    "allows %s",
    (body) => {
      expect(documentBodyHasAttachments(body)).toBe(false);
    },
  );
});

describe("document attachment delimiters", () => {
  it.each([":", ";", ",", "!", "(", "[", "_", "/"])(
    "rejects bare attachments after %s",
    (delimiter) => {
      for (const ref of [
        "upload://12345678-1234-1234-1234-123456789abc",
        "unc://unc/artifact/42",
      ]) {
        const body = `File${delimiter}${ref}`;
        expect(findCustomLinks(body).map((match) => match.href)).toEqual([ref]);
        expect(documentBodyHasAttachments(body)).toBe(true);
      }
    },
  );
});

describe("documentSections", () => {
  const h = (level: number, title: string): SectionHeading => ({ level, title });

  it("passes over a lone h1 title for the h2 sections under it", () => {
    expect(
      documentSections([h(1, "Handbook"), h(2, "Alpha"), h(3, "Alpha one"), h(2, "Beta")]),
    ).toEqual([
      { index: 1, title: "Alpha", detail: "Alpha one" },
      { index: 3, title: "Beta", detail: "" },
    ]);
  });

  it("navigates two h1 parts, with their h2 headings as the detail", () => {
    expect(
      documentSections([
        h(1, "Operations"),
        h(2, "On-call"),
        h(3, "Paging"),
        h(2, "Incidents"),
        h(1, "Releases"),
        h(2, "Rollout"),
      ]),
    ).toEqual([
      { index: 0, title: "Operations", detail: "On-call · Incidents" },
      { index: 4, title: "Releases", detail: "Rollout" },
    ]);
  });

  it("takes the shallowest level present when the document has no h1", () => {
    expect(documentSections([h(2, "Alpha"), h(2, "Beta")]).map((s) => s.index)).toEqual([0, 1]);
  });

  it("keeps a deeper section's detail to the level right below it", () => {
    expect(
      documentSections([h(2, "Alpha"), h(4, "Deep"), h(3, "Near"), h(2, "Beta")])[0]?.detail,
    ).toBe("Near");
  });

  it("offers nothing for one heading, one heading per level, or none", () => {
    expect(documentSections([h(1, "Only")])).toEqual([]);
    expect(documentSections([h(1, "Title"), h(2, "Only h2"), h(3, "Only h3")])).toEqual([]);
    expect(documentSections([])).toEqual([]);
  });

  it("ignores headings with blank text", () => {
    expect(documentSections([h(2, "Alpha"), h(2, "  ")])).toEqual([]);
    expect(
      documentSections([h(2, " "), h(2, "Alpha"), h(2, "Beta")]).map((s) => [s.index, s.title]),
    ).toEqual([
      [1, "Alpha"],
      [2, "Beta"],
    ]);
  });
});

describe("authored task refs", () => {
  it("finds typed and selected refs without admitting inert Markdown or provider quotes", () => {
    const task = "unc://alpha/task/8";
    const item = "unc://alpha/result/3-2/item";
    const todo = "unc://alpha/task/8/2";
    const wireframe = "unc://alpha/wireframe/8-2";
    const human = extractDirectHumanTaskRefs({
      kind: "direct_human_message",
      normalizedText: [
        `[${task}](${task}) and ${task}.`,
        `Use ${todo} and ${wireframe}.`,
        "https://example.test/other/alpha/8",
        `> unc://alpha/plan/9`,
        "<<<slack-context",
        "unc://alpha/validation/4",
        "slack-context>>>",
        "",
        "```",
        "unc://alpha/artifact/5",
        "```",
        "",
        "`unc://alpha/plan/7`",
        item,
      ].join("\n"),
      selectedDocumentRefs: ["unc://alpha/task/10", "unc://alpha/wireframe/9"],
      selectedWireframeRefs: [wireframe, "unc://alpha/document/6", "unc://alpha/task/11"],
      urlPolicy: { canonicalOrigin: "https://example.test", subdomains: false },
    });
    expect(human.map(({ value, ref, source }) => [value, ref.kind, source])).toEqual([
      [wireframe, "wireframeRevision", "selected"],
      [task, "task", "message"],
      [todo, "todo", "message"],
      ["https://example.test/other/alpha/8", "task", "message"],
    ]);
    expect(human.at(-1)).toMatchObject({ canonicalRef: task, accountSlug: "other" });

    const exact = "unc://alpha/result/3-2/1";
    const agent = extractAgentTaskRefs(
      [
        `See: \`${exact}\` or [attempt](${exact}).`,
        "<<<provider-context",
        "unc://alpha/task/99",
        "provider-context>>>",
        "",
        "    unc://alpha/artifact/5",
        "",
        `[unc://beta/task/2](${task})`,
      ].join("\n"),
    );
    expect(agent.map(({ value, ref }) => [value, ref.kind])).toEqual([
      [exact, "resultItem"],
      [task, "task"],
    ]);
  });
});
