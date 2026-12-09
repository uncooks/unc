import { renderRead, renderDocumentList, renderDocumentDiff } from "@/server/mcp/render/reads";
import { describe, expect, it } from "vitest";
import {
  RuntimeMaterializationBuilder,
  runtimeMaterializationSchema,
} from "@/server/mcp/runtime-materialization";
import { renderMaterialization } from "../helpers/runtime-materialization";

function builder() {
  return new RuntimeMaterializationBuilder({
    agentId: 42,
    taskId: "task",
    runtimeId: "runtime",
    executionGeneration: 7,
    spawnIncarnationId: "incarnation",
    worktreePath: "/tree",
    devServerId: null,
    devServerUrl: null,
  });
}
const uploadId = "550e8400-e29b-41d4-a716-446655440055";

describe("runtime materialization producer contract", () => {
  it("keeps quoted and non-ASCII upload paths valid inside JSON-in-text responses", () => {
    const b = builder();
    const filename = 'résumé "final".txt';
    const paths = b.uploadPaths([
      {
        uploadId,
        filename,
        url: "https://example.com/capability",
        sizeBytes: 3,
        projectSlug: "source",
        taskNumber: 8,
      },
    ]);
    const canonical = { body: `See upload://${uploadId}` };
    const result = b.json(canonical, {
      path: b.file("source/doc/1-1.md", "canonical body"),
      body: b.rewriteUploads(canonical.body, paths),
    });
    expect(JSON.parse(result.text)).toEqual(canonical);
    expect(result.descriptor.text).toContainEqual({ t: "upload", uploadId, json: true });
    expect(result.descriptor.text).toContainEqual({ t: "file", index: 0, json: true });
    expect(JSON.parse(renderMaterialization(result.descriptor).text)).toEqual({
      path: "/repos/agents/42/source/doc/1-1.md",
      body: `See file:///repos/agents/42/source/upload/8/${uploadId}/${filename}`,
    });
  });

  it("keeps text-mode file and upload tokens unescaped while retaining canonical journal data", () => {
    const b = builder();
    const filename = 'résumé "final".txt';
    const uploads = b.uploadPaths([
      {
        uploadId,
        filename,
        url: "https://example.com/capability",
        sizeBytes: 3,
        projectSlug: "source",
        taskNumber: 8,
      },
    ]);
    const data = {
      ref: "unc://source/document/1-1",
      title: "Notes",
      kind: "general",
      body: `See upload://${uploadId}`,
    };
    const result = b.plain(
      renderRead(data),
      `file: ${b.file('source/doc/quote".md', "body")}\n${b.rewriteUploads(data.body, uploads)}`,
      data,
    );
    expect(result.data).toEqual(data);
    expect(result.text).toContain("body: See upload://");
    expect(result.descriptor.text).toContainEqual({ t: "file", index: 0 });
    expect(result.descriptor.text).toContainEqual({ t: "upload", uploadId });
    expect(renderMaterialization(result.descriptor).text).toBe(
      `file: /repos/agents/42/source/doc/quote".md\nSee file:///repos/agents/42/source/upload/8/${uploadId}/${filename}`,
    );
  });

  it("renders read containers and raw open-content blocks without protocol objects", () => {
    expect(
      renderRead({
        ref: "unc://p/result/1",
        task_ref: "unc://p/task/3",
        cycle: 2,
        state: "submitted",
        current_attempt_ref: "unc://p/result/1/1",
        attempts: ["unc://p/result/1/1"],
        accepted_at: null,
      }),
    ).toBe(
      "unc://p/result/1\ttask unc://p/task/3\tcycle 2\tsubmitted\ncurrent attempt: unc://p/result/1/1\nattempts: unc://p/result/1/1",
    );
    expect(
      renderRead({
        ref: "unc://p/plan/1",
        task_ref: "unc://p/task/2",
        cycle: 1,
        revisions: ["unc://p/plan/1-1", "unc://p/plan/1-2"],
      }),
    ).toBe("unc://p/plan/1\ttask unc://p/task/2\tcycle 1\nunc://p/plan/1-1\nunc://p/plan/1-2");
    expect(
      renderRead({
        ref: "unc://p/result/1/1",
        goal_review: {
          requests: [
            {
              position: 0,
              validationRef: "unc://p/validation/3",
              status: "running",
              topic: "Review",
              businessFlow: "A\nB",
            },
          ],
        },
      }),
    ).toBe("unc://p/result/1/1\nunc://p/validation/3\trequest 1\trunning\tReview\tA B");
    const content = { value: [1, true] };
    const output = renderRead({
      ref: "unc://p/result/1/1",
      provider_metadata: content,
      display_metadata: content,
      json: content,
    });
    for (const key of ["provider_metadata", "display_metadata", "json"])
      expect(output).toContain(`${key}:\n${JSON.stringify(content, null, 2)}`);
    expect(
      renderRead({
        ref: "unc://p/wireframe/1-2",
        title: "A\tB\nC",
        path: "/file",
        preview_path: "/png",
      }),
    ).toBe("unc://p/wireframe/1-2\tA B C\nfile: /file\npreview: /png");
  });

  it("renders document discovery exceptions and compact revision diffs", () => {
    expect(
      renderDocumentList({
        documents: [
          {
            result_ref: "unc://p/document/1-2",
            title: "A\tB",
            kind: "cases",
            backing: { kind: "native" },
            access: { edit: true },
          },
          {
            result_ref: "unc://p/document/2-1",
            title: "Report",
            kind: "notes",
            backing: {
              kind: "provider",
              provider: "slack",
              entityKind: "canvas",
              entityDisplayName: "#eng",
            },
            access: { edit: false, reason: "provider locked" },
          },
        ],
      }),
    ).toBe(
      "unc://p/document/1-2\tA B\t[cases]\nunc://p/document/2-1\tReport\t[notes]\tslack canvas #eng\tread-only: provider locked",
    );
    expect(renderDocumentList({ documents: [] })).toBe("none");
    expect(
      renderDocumentDiff({
        document_ref: "unc://p/document/1",
        from_ref: "unc://p/document/1-3",
        to_ref: "unc://p/document/1-4",
        path: "/tmp/one.diff",
      }),
    ).toBe("unc://p/document/1\trevision 3 → 4\nfile: /tmp/one.diff");
  });

  it("rejects an oversized UTF-8 file even when its character count fits", () => {
    expect(() => builder().file("doc.md", "é".repeat(524_289))).toThrow(/1 MiB UTF-8/);
  });

  it("enforces result-wide upload and file bounds", () => {
    const b = builder();
    for (let index = 0; index < 33; index++) b.file(`doc/${index}.md`, "body");
    expect(() => b.plain("inline", "rendered")).toThrow();
    const uploads = builder();
    uploads.uploadPaths(
      Array.from({ length: 101 }, (_, index) => ({
        uploadId: `550e8400-e29b-41d4-a716-${String(index).padStart(12, "0")}`,
        filename: "file.txt",
        url: "https://example.com/capability",
        sizeBytes: 0,
        projectSlug: "source",
        taskNumber: 8,
      })),
    );
    expect(() => uploads.plain("inline", "rendered")).toThrow();
  });

  it("rejects duplicate destinations and dangling upload or file references", () => {
    const b = builder();
    const descriptor = b.plain("inline", "rendered").descriptor;
    expect(
      runtimeMaterializationSchema.safeParse({
        ...descriptor,
        files: [
          { relativePath: "doc.md", content: [] },
          { relativePath: "doc.md", content: [] },
        ],
      }).success,
    ).toBe(false);
    expect(
      runtimeMaterializationSchema.safeParse({ ...descriptor, text: [{ t: "upload", uploadId }] })
        .success,
    ).toBe(false);
    expect(
      runtimeMaterializationSchema.safeParse({ ...descriptor, text: [{ t: "file", index: 0 }] })
        .success,
    ).toBe(false);
  });
});
