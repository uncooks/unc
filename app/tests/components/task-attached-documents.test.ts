import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const attachmentsQuery = vi.hoisted(() => vi.fn());
const memoryQuery = vi.hoisted(() => vi.fn());

vi.mock("@/components/providers", () => ({
  trpc: {
    task: { documentsSlice: { useQuery: attachmentsQuery } },
    memory: { taskChangeSummaries: { useQuery: memoryQuery } },
  },
}));

vi.mock("@/components/memory-change-diff", () => ({
  MemoryChangeDiff: () => null,
  MemoryChangeStatus: () => null,
}));

vi.mock("@/components/document-link", () => ({
  DocumentLink: ({
    target,
    children,
    title,
  }: {
    target: Record<string, string>;
    children: ReactNode;
    title?: string;
  }) =>
    createElement(
      "a",
      {
        "data-target": JSON.stringify(target),
        title,
      },
      children,
    ),
}));

import { TaskAttachedDocuments } from "@/components/task-attached-documents";

function render(taskId = "task-host") {
  return renderToStaticMarkup(
    createElement(TaskAttachedDocuments, { taskId, projectId: "project-host" }),
  );
}

describe("TaskAttachedDocuments", () => {
  beforeEach(() => attachmentsQuery.mockReset());

  it("renders an explicit loading state without inventing an empty result", () => {
    attachmentsQuery.mockReturnValue({ isPending: true, isError: false });

    const html = render();
    expect(attachmentsQuery).toHaveBeenCalledWith({
      taskId: "task-host",
      projectId: "project-host",
    });
    expect(html).toContain('data-testid="task-attached-documents-loading"');
    expect(html).toContain("Attached documents");
  });

  it("renders a useful error and no attachment controls", () => {
    attachmentsQuery.mockReturnValue({ isPending: false, isError: true });

    const html = render();
    expect(html).toContain('data-testid="task-attached-documents-error"');
    expect(html).toContain("Attached documents could not be loaded.");
    expect(html).not.toMatch(/>\s*(?:Attach|Detach|Revoke|Advance|Update access)\s*</i);
  });

  it("omits the whole section when the settled result is empty", () => {
    attachmentsQuery.mockReturnValue({
      isPending: false,
      isError: false,
      data: { attachments: [] },
    });
    expect(render()).toBe("");
  });

  it("links the exact consumed revision and carries acting-task authority only in-project", () => {
    attachmentsQuery.mockReturnValue({
      isPending: false,
      isError: false,
      data: {
        attachments: [
          {
            id: "attachment-same",
            taskProjectId: "project-host",
            documentProjectId: "project-host",
            documentId: "document-same",
            consumedRevisionId: "revision-consumed-same",
            title: "Same project spec",
            revisionRef: "unc://host/document/3-2",
            role: "dependency",
          },
          {
            id: "attachment-cross",
            taskProjectId: "project-host",
            documentProjectId: "project-source",
            documentId: "document-cross",
            consumedRevisionId: "revision-consumed-cross",
            title: "Cross project guide",
            revisionRef: "unc://source/document/7-4",
            role: "reference",
          },
        ],
      },
    });

    const html = render();
    expect(html).toContain('data-testid="task-attached-documents"');
    expect(html).toContain("Same project spec");
    expect(html).toContain("unc://host/document/3-2");
    expect(html).toContain("Dependency");
    expect(html).toContain("Cross project guide");
    expect(html).toContain("unc://source/document/7-4");
    expect(html).toContain("Reference");
    expect(html).toContain(
      "&quot;revisionId&quot;:&quot;revision-consumed-same&quot;,&quot;actingTaskId&quot;:&quot;task-host&quot;",
    );
    expect(html).toContain(
      "&quot;projectId&quot;:&quot;project-source&quot;,&quot;documentId&quot;:&quot;document-cross&quot;,&quot;revisionId&quot;:&quot;revision-consumed-cross&quot;",
    );
    expect(html).not.toContain(
      "&quot;revisionId&quot;:&quot;revision-consumed-cross&quot;,&quot;actingTaskId&quot;",
    );
    expect(html).not.toMatch(/>\s*(?:Attach|Detach|Revoke|Advance|Update access)\s*</i);
  });
});

describe("TaskMemoryChanges sidebar rhythm", () => {
  it("uses the shared section label and one sb-row with inline status per memory", async () => {
    const { TaskMemoryChanges } = await import("@/components/task-memory-changes");
    memoryQuery.mockReturnValue({
      data: {
        changes: ["pending", "conflict", "applied", "discarded"].map((status, i) => ({
          id: "change-" + String(i),
          seq: i + 1,
          op: "update",
          source: "stage",
          title: "Reusable convention " + String(i),
          status,
          origins: [],
          conflict: status === "conflict" ? { categories: ["content"] } : null,
          appliedVersion: status === "applied" ? "sgoal.2" : null,
        })),
      },
    });
    const html = renderToStaticMarkup(
      createElement(TaskMemoryChanges, { projectId: "project-host", taskId: "task-host" }),
    );
    expect(html).toContain('class="sect mb-1.5">Memories</h3>');
    expect(html.match(/class="sb-row /g)).toHaveLength(4);
    for (let i = 0; i < 4; i++) expect(html).toContain("Reusable convention " + String(i));
    expect(html.match(/class="chip /g)).toHaveLength(4);
    expect(html).not.toContain("<h4");
    expect(html).not.toContain("flex-col gap-0.5 rounded px-1.5");
  });
});
