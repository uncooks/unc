/**
 * The artifact surfaces agree on what an artifact type IS, or they don't.
 *
 * Six places used to answer that question separately — the artifact-file
 * route, `resolveArtifactStoredPath`, MCP `read`, the chat transcript, the
 * right sidebar and the Result panel — which is how a new type ends up
 * rendered on some of them and served as a raw download on the rest. These
 * functions are the single answer, and this file is what makes a surface
 * drifting away from them a failing test rather than a silent regression.
 *
 * Every case runs over the whole `artifactTypeEnum`, so a type added later
 * cannot slip past unclassified.
 */

import { describe, expect, it } from "vitest";
import { codeLinesFromOffsets } from "@/lib/comment-source-line";
import {
  artifactNeighbor,
  formatArtifactCommentsMessage,
  artifactRowAction,
  memoryArtifactReferences,
  artifactTranscriptPresentation,
  artifactHasInlineViewer,
  classifyPresentedFile,
  diffArtifactBodyState,
  fencedTextMarkdown,
  inlineMediaMimeType,
  isStoredFileArtifact,
  isTextFilename,
  STORED_FILE_ARTIFACT_TYPES,
  TEXT_ARTIFACT_RENDER_MAX_BYTES,
  textArtifactBodyState,
} from "@/lib/artifact-view";
import { artifactTypeEnum, type ArtifactType } from "@/server/db/schema";
import { isMentionOnly, parseAgentMentionTargets } from "@/server/engine/chat-mentions";
import { extractUserMentions, isPeopleAddressed } from "@/server/engine/user-mentions";
import { extractDirectHumanDocumentRefs } from "@/lib/document-ref-ingress";
import { extractWireframeReferences } from "@/lib/wireframe-ref-ingress";
import { normalizeMarkdown } from "@/lib/normalize-markdown";
import type { ParsedPatchFile } from "@/lib/diff-tokenize";

const ALL_TYPES: readonly ArtifactType[] = artifactTypeEnum;

describe("STORED_FILE_ARTIFACT_TYPES", () => {
  it("holds exactly the types whose bytes live under UPLOADS_DIR", () => {
    expect([...STORED_FILE_ARTIFACT_TYPES].sort()).toEqual([
      "audio",
      "diff",
      "file",
      "html-snippet",
      "markdown",
      "pdf",
      "screenshot",
      "text",
      "video",
    ]);
  });

  it("admits a diff and still refuses every reference type", () => {
    expect(isStoredFileArtifact("diff")).toBe(true);
    for (const type of ALL_TYPES) {
      const isReference =
        type === "commit" ||
        type === "branch-pushed" ||
        type === "pr" ||
        type === "task" ||
        type.startsWith("memory-");
      expect(isStoredFileArtifact(type)).toBe(!isReference);
    }
  });
});

describe("artifactTranscriptPresentation", () => {
  it("gives a diff a chip, a screenshot a thumbnail, and a plain file a row", () => {
    expect(artifactTranscriptPresentation("diff")).toBe("chip");
    expect(artifactTranscriptPresentation("html-snippet")).toBe("chip");
    expect(artifactTranscriptPresentation("markdown")).toBe("chip");
    for (const type of ["text", "pdf", "video", "audio"] as const) {
      expect(artifactTranscriptPresentation(type)).toBe("chip");
    }
    expect(artifactTranscriptPresentation("screenshot")).toBe("thumbnail");
    expect(artifactTranscriptPresentation("file")).toBe("row");
  });

  it("leaves every reference type on the quiet row tier", () => {
    for (const type of ALL_TYPES) {
      if (type === "screenshot" || artifactHasInlineViewer(type)) continue;
      expect(artifactTranscriptPresentation(type)).toBe("row");
    }
  });
});

describe("isTextFilename", () => {
  it("matches text extensions, the local supplement and extensionless basenames", () => {
    expect(isTextFilename("a.ts")).toBe(true);
    expect(isTextFilename("Cargo.toml")).toBe(true);
    expect(isTextFilename("LICENSE")).toBe(true);
    expect(isTextFilename("a.png")).toBe(false);
    expect(isTextFilename("output")).toBe(false);
  });
});

describe("classifyPresentedFile", () => {
  const utf8 = new TextEncoder().encode("hello\nworld\n");
  const binary = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]);
  const classify = (filename: string, mimeType: string, bytes: Uint8Array = utf8) =>
    classifyPresentedFile({ filename, mimeType, bytes });

  it("keeps diff, Markdown, HTML and image classification", () => {
    expect(classify("fix.patch", "application/octet-stream")).toBe("diff");
    expect(classify("README.md", "text/markdown")).toBe("markdown");
    expect(classify("page.html", "text/html")).toBe("html-snippet");
    expect(classify("shot.png", "image/png", binary)).toBe("screenshot");
    expect(classify("diagram.svg", "image/svg+xml")).toBe("screenshot");
  });

  it("classifies PDF, video and audio by MIME type or by filename", () => {
    expect(classify("report.pdf", "application/pdf")).toBe("pdf");
    expect(classify("report.pdf", "application/octet-stream", binary)).toBe("pdf");
    expect(classify("run.webm", "video/webm", binary)).toBe("video");
    expect(classify("run.mov", "application/octet-stream", binary)).toBe("video");
    expect(classify("voice.wav", "application/octet-stream", binary)).toBe("audio");
    expect(classify("voice.ogg", "audio/ogg", binary)).toBe("audio");
  });

  it("classifies text by extension before the MIME table can call .ts a video", () => {
    for (const name of ["server.log", "index.ts", "data.json", "export.csv", "Cargo.toml"]) {
      expect(classify(name, "application/octet-stream"), name).toBe("text");
    }
    expect(classify("events.jsonl", "application/octet-stream")).toBe("text");
    expect(classify("Dockerfile", "application/octet-stream")).toBe("text");
  });

  it("classifies by text MIME type, then by sniffing an unnamed octet stream", () => {
    expect(classify("data.weird", "application/json")).toBe("text");
    expect(classify("data.weird", "application/ld+json")).toBe("text");
    expect(classify("notes", "text/plain")).toBe("text");
    expect(classify("output", "application/octet-stream")).toBe("text");
    expect(classify("output", "")).toBe("text");
    expect(classify("output", "application/octet-stream", binary)).toBe("file");
    expect(classify("output", "application/octet-stream", new Uint8Array([0xc3, 0x28]))).toBe(
      "file",
    );
    expect(classify("blob.zip", "application/zip", utf8)).toBe("file");
  });
});

describe("inlineMediaMimeType", () => {
  it("keeps a stored MIME type of the right family and falls back to the filename", () => {
    expect(inlineMediaMimeType("video", "video/webm", "run.webm")).toBe("video/webm");
    expect(inlineMediaMimeType("video", "application/octet-stream", "run.mov")).toBe(
      "video/quicktime",
    );
    expect(inlineMediaMimeType("audio", undefined, "voice.mp3")).toBe("audio/mpeg");
    expect(inlineMediaMimeType("pdf", "application/octet-stream", "blob")).toBe("application/pdf");
    expect(inlineMediaMimeType("video", "text/html", "blob")).toBe("application/octet-stream");
  });
});

describe("fencedTextMarkdown", () => {
  it("wraps text in a fence nothing inside can close, tagged with the extension", () => {
    expect(fencedTextMarkdown("a\nb", "x.json")).toBe("```json\na\nb\n```\n");
    expect(fencedTextMarkdown("a\n", null)).toBe("```\na\n```\n");
    expect(fencedTextMarkdown("x ```` y\n", "Dockerfile")).toBe("`````\nx ```` y\n`````\n");
    expect(fencedTextMarkdown("x\n", "weird.a b")).toBe("```\nx\n```\n");
  });
});

describe("textArtifactBodyState", () => {
  it("keeps failed and oversized files downloadable without decoding them", () => {
    expect(textArtifactBodyState({ status: "loading", text: null, byteSize: null })).toEqual({
      kind: "loading",
    });
    expect(
      textArtifactBodyState({
        status: "error",
        text: null,
        byteSize: null,
        message: "HTTP 404",
      }),
    ).toEqual({ kind: "error", message: "HTTP 404" });
    expect(
      textArtifactBodyState({
        status: "loaded",
        text: null,
        byteSize: TEXT_ARTIFACT_RENDER_MAX_BYTES + 1,
      }),
    ).toEqual({ kind: "too_large", byteSize: TEXT_ARTIFACT_RENDER_MAX_BYTES + 1 });
    expect(
      textArtifactBodyState({
        status: "loaded",
        text: "# Heading",
        byteSize: TEXT_ARTIFACT_RENDER_MAX_BYTES,
      }),
    ).toEqual({ kind: "text", text: "# Heading" });
  });
});

describe("artifactRowAction", () => {
  const wired = { hasViewer: true, hasCommitDispatcher: true };

  it("opens every stored-file type in the shared dialog, diff included", () => {
    for (const type of STORED_FILE_ARTIFACT_TYPES) {
      expect(artifactRowAction({ type, ...wired })).toBe("viewer");
    }
  });

  it("keeps drawers, the commit dispatcher and the provider link where they were", () => {
    expect(artifactRowAction({ type: "task", ...wired })).toBe("drawer");
    expect(artifactRowAction({ type: "memory-created", ...wired })).toBe("drawer");
    expect(artifactRowAction({ type: "memory-updated", ...wired })).toBe("drawer");
    expect(artifactRowAction({ type: "commit", ...wired })).toBe("commit");
    expect(artifactRowAction({ type: "pr", ...wired })).toBe("link");
    expect(artifactRowAction({ type: "branch-pushed", ...wired })).toBe("link");
    expect(artifactRowAction({ type: "memory-deleted", ...wired })).toBe("link");
  });

  it("falls back to a link when the host wired no viewer or dispatcher", () => {
    expect(artifactRowAction({ type: "diff", hasViewer: false, hasCommitDispatcher: false })).toBe(
      "link",
    );
    expect(artifactRowAction({ type: "commit", hasViewer: true, hasCommitDispatcher: false })).toBe(
      "link",
    );
  });
});

describe("diffArtifactBodyState", () => {
  const file = (over: Partial<ParsedPatchFile> = {}): ParsedPatchFile => ({
    path: "src/a.ts",
    file: null,
    kind: "modified",
    additions: 1,
    deletions: 1,
    ...over,
  });

  it("is loading while the fetch is in flight", () => {
    expect(
      diffArtifactBodyState({ status: "loading", text: null, byteSize: null, files: null }),
    ).toEqual({ kind: "loading" });
  });

  it("reports a failed fetch, with a default message when there is none", () => {
    expect(
      diffArtifactBodyState({
        status: "error",
        text: null,
        byteSize: null,
        files: null,
        message: "HTTP 404",
      }),
    ).toEqual({ kind: "error", message: "HTTP 404" });
    expect(
      diffArtifactBodyState({ status: "error", text: null, byteSize: null, files: null }).kind,
    ).toBe("error");
  });

  it("refuses to render past the byte cap and says how big the patch is", () => {
    const byteSize = TEXT_ARTIFACT_RENDER_MAX_BYTES + 1;
    expect(diffArtifactBodyState({ status: "loaded", text: null, byteSize, files: null })).toEqual({
      kind: "too_large",
      byteSize,
    });
    // Exactly at the cap still renders.
    expect(
      diffArtifactBodyState({
        status: "loaded",
        text: "x",
        byteSize: TEXT_ARTIFACT_RENDER_MAX_BYTES,
        files: [file()],
      }).kind,
    ).toBe("diff");
  });

  it("renders the parsed files when there are any", () => {
    const files = [file()];
    expect(diffArtifactBodyState({ status: "loaded", text: "patch", byteSize: 5, files })).toEqual({
      kind: "diff",
      files,
    });
  });

  it("falls back to raw text when nothing parsed — prose, or hunks with no header", () => {
    expect(
      diffArtifactBodyState({ status: "loaded", text: "not a patch", byteSize: 11, files: [] }),
    ).toEqual({ kind: "raw", text: "not a patch" });
    expect(
      diffArtifactBodyState({ status: "loaded", text: null, byteSize: 0, files: null }),
    ).toEqual({ kind: "raw", text: "" });
  });
});

describe("memory artifact reference projection", () => {
  it.each(["memory-created", "memory-updated", "memory-deleted"] as const)(
    "keeps only identities for %s",
    (type) => {
      expect(
        memoryArtifactReferences({
          type,
          title: "Knowledge",
          refData: {
            memory_seq: 12,
            changelog_id: "change",
            stage_id: "stage",
            old_content: "private before",
            new_content: "private after",
            content: "private",
            diff: { content: "private" },
          },
        }),
      ).toEqual({
        type,
        title: "Knowledge",
        refData: { memory_seq: 12, changelog_id: "change", stage_id: "stage" },
      });
    },
  );
  it("leaves unrelated artifacts intact and rejects non-scalar identity payloads", () => {
    const file = { type: "text", refData: { content: "File body" } };
    expect(memoryArtifactReferences(file)).toBe(file);
    expect(
      memoryArtifactReferences({
        type: "memory-updated",
        refData: {
          memory_seq: { body: "private" },
          changelog_id: ["private"],
          stage_id: { body: "private" },
        },
      }).refData,
    ).toEqual({});
  });
});

describe("artifact dialog navigation and comments", () => {
  const list = [{ id: "a" }, { id: "b" }, { id: "c" }];

  it("steps to the older and newer neighbour without wrapping", () => {
    expect(artifactNeighbor(list, "b", "previous")?.id).toBe("a");
    expect(artifactNeighbor(list, "b", "next")?.id).toBe("c");
    expect(artifactNeighbor(list, "a", "previous")).toBeNull();
    expect(artifactNeighbor(list, "c", "next")).toBeNull();
    expect(artifactNeighbor(list, "missing", "next")).toBeNull();
  });

  it("formats region, point and general comments under the artifact ref", () => {
    expect(
      formatArtifactCommentsMessage({
        title: "Report [draft]",
        ref: "unc://proj/artifact/12",
        regions: [
          { quote: "the total", body: "Wrong sum", line: 4 },
          { quote: "skipped", body: "  " },
        ],
        points: [
          { x: 40, y: 120, body: "Misaligned\nby 2px" },
          { x: 1, y: 1, body: "" },
        ],
        note: "Looks good otherwise",
      }),
    ).toBe(
      [
        "Comments on [`Report [draft]`](unc://proj/artifact/12):",
        "L4 `the total`: Wrong sum",
        "(40, 120) px: Misaligned",
        "  by 2px",
        "General: Looks good otherwise",
      ].join("\n"),
    );
  });

  it("names an unnumbered artifact by title", () => {
    expect(
      formatArtifactCommentsMessage({
        title: "Legacy",
        ref: null,
        regions: [],
        points: [],
        note: "Note",
      }),
    ).toBe("Comments on `Legacy`:\nGeneral: Note");
  });

  it("keeps quoted file text inert through chat normalization and admission", () => {
    const quotes = [
      "ping [Bob](agent://worker) and [Ann](user://ann-id)",
      "escaped [Bob]\\(agent://worker) and [Ann]&#x28;user://ann-id)",
      "see unc://alpha/document/3 and unc://alpha/wireframe/8",
      "named [Cy](user&colon;//cy-id) and unc&colon;//alpha/document/4",
      "split unc:/*/alpha*/document/5 and unc:/_/alpha_/wireframe/9",
      "const name = `hello",
    ];
    const admitted = (markdown: string) => ({
      agents: parseAgentMentionTargets(markdown),
      users: extractUserMentions([markdown]),
      documents: extractDirectHumanDocumentRefs({
        kind: "direct_human_message",
        normalizedText: markdown,
        urlPolicy: null,
      }),
      wireframes: extractWireframeReferences({
        kind: "author_controlled_wireframe_text",
        markdown,
      }),
    });
    // The raw quotes would route and attach once normalized.
    const raw = admitted(normalizeMarkdown(quotes.join("\n\n")));
    expect(raw.agents).toEqual(["worker"]);
    expect(raw.users).toEqual(["ann-id", "cy-id"]);
    expect(raw.documents).toHaveLength(3);
    expect(raw.wireframes).toHaveLength(2);

    const text = normalizeMarkdown(
      formatArtifactCommentsMessage({
        title: "Notes on unc://alpha/document/3",
        ref: "unc://proj/artifact/3",
        regions: quotes.map((quote, index) => ({
          quote,
          // The reviewer's own mentions and refs, after a quote with a lone backtick.
          body:
            index === 0
              ? "Ask [Rae](agent://reviewer)"
              : index === quotes.length - 1
                ? "Ask [Dee](user://dee-id) about `status`, see unc://alpha/document/7"
                : "Fix",
          line: index + 1,
        })),
        points: [],
        note: "",
      }),
    );
    expect(admitted(text)).toEqual({
      agents: ["reviewer"],
      users: ["dee-id"],
      documents: [expect.objectContaining({ documentSequence: 7 })],
      wireframes: [],
    });
    expect(text).toContain("L1 `ping [Bob](agent://worker) and");
    // Escapes survive chat's normalization as the file spelled them.
    expect(text).toContain("L2 `escaped … [Ann]&#x28;user://ann-id)`: Fix");
    expect(text).toContain("L6 ``const name = `hello``: Ask [Dee]");
    const quotesOnly = normalizeMarkdown(
      formatArtifactCommentsMessage({
        title: "T",
        ref: null,
        regions: quotes.map((quote) => ({ quote, body: "Fix" })),
        points: [],
        note: "",
      }),
    );
    expect(isPeopleAddressed(quotesOnly, "reviewer-id")).toBe(false);
  });

  it("reads agent mentions outside code only", () => {
    const text = "[W](agent://worker) `[X](agent://x)`\n\n```\n[Y](agent://y)\n```";
    expect(parseAgentMentionTargets(text)).toEqual(["worker"]);
    expect(isMentionOnly("[W](agent://worker) [V](agent://v)")).toBe(true);
    expect(isMentionOnly("[W](agent://worker) `[X](agent://x)`")).toBe(false);
  });

  it("drops entity-encoded blank entries", () => {
    expect(
      formatArtifactCommentsMessage({
        title: "Blank",
        ref: null,
        regions: [{ quote: "spaces", body: "&#x20;" }],
        points: [{ x: 1, y: 2, body: "&#xA0;" }],
        note: "&#x20;&nbsp;",
      }),
    ).toBe("Comments on `Blank`:");
  });

  it("counts code lines by position, so a repeated line reports its own number", () => {
    const text = "ok\nerror: boom\nok\nerror: boom\n";
    const second = text.lastIndexOf("error: boom");
    expect(codeLinesFromOffsets(text.slice(0, second), "error: boom")).toEqual({ line: 4 });
    expect(codeLinesFromOffsets("ok\n", "error: boom\nok\n")).toEqual({ line: 2, lineEnd: 3 });
  });
});
