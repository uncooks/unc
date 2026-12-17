import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  documentBodyCommentAnchor,
  documentDiffCommentsRequest,
  filledDocumentDiffComments,
  resolveDocumentDiffCommentAttempt,
  type DocumentDiffCommentDraft,
} from "@/lib/document-diff-client";
import { DOCUMENT_DIFF_NO_CHANGES_COPY } from "@/components/document-diff-review";
import { DOCUMENT_DIFF_UNAVAILABLE_COPY } from "@/components/document-diff-drawer-stack";
import {
  attachmentAccessDraft,
  type AttachmentAccessProjection,
} from "@/components/document-meta-panel";

describe("document-diff-review", () => {
  const proposalContext = {
    projectId: "project-1",
    taskId: "task-1",
    target: {
      kind: "proposal_diff" as const,
      proposalRef: "unc://docs/document/7/proposal/3",
    },
    resultAttemptRef: "unc://code/result/4-2",
  };

  const comments: DocumentDiffCommentDraft[] = [
    {
      id: "body:after:8:N8",
      field: "body",
      side: "after",
      line: 8,
      quote: "Exact changed line",
      body: "  Tighten this.  ",
      changeKey: "N8",
    },
  ];

  describe("document diff review", () => {
    it("anchors body comments to the revised line; a deleted line takes none", () => {
      expect(documentBodyCommentAnchor({ type: "insert", lineNumber: 7 })).toEqual({
        side: "after",
        line: 7,
      });
      expect(documentBodyCommentAnchor({ type: "delete", lineNumber: 4 })).toBeNull();
      expect(
        documentBodyCommentAnchor({ type: "normal", oldLineNumber: 11, newLineNumber: 13 }),
      ).toEqual({ side: "after", line: 13 });
    });

    it("submits the canonical target, exact Result context, anchor, and trimmed body", () => {
      expect(documentDiffCommentsRequest(proposalContext, comments, "command-1")).toEqual({
        ...proposalContext,
        commandId: "command-1",
        comments: [
          {
            field: "body",
            side: "after",
            line: 8,
            quote: "Exact changed line",
            body: "Tighten this.",
          },
        ],
      });
    });

    it("omits empty drafts and preserves null revision operands without adding Result context", () => {
      const revisionContext = {
        projectId: "project-1",
        taskId: "task-1",
        target: {
          kind: "revision_diff" as const,
          documentRef: "unc://docs/document/7",
          fromRef: null,
          toRef: "unc://docs/document/7-1",
        },
      };
      const drafts: DocumentDiffCommentDraft[] = [
        { id: "body:blank", field: "body", side: "after", line: 2, quote: "Old", body: "  " },
        {
          id: "body:after",
          field: "body",
          side: "after",
          line: 3,
          quote: "New",
          body: " Keep it ",
        },
      ];

      expect(filledDocumentDiffComments(drafts)).toEqual([
        { field: "body", side: "after", line: 3, quote: "New", body: "Keep it" },
      ]);
      expect(documentDiffCommentsRequest(revisionContext, drafts, "command-revision")).toEqual({
        ...revisionContext,
        commandId: "command-revision",
        comments: [{ field: "body", side: "after", line: 3, quote: "New", body: "Keep it" }],
      });
    });

    it("preserves revision Result context on retries and rotates the command for another frozen pair", () => {
      const context = {
        projectId: "project-1",
        taskId: "task-1",
        target: {
          kind: "revision_diff" as const,
          documentRef: "unc://docs/document/7",
          fromRef: "unc://docs/document/7-1",
          toRef: "unc://docs/document/7-3",
        },
        resultAttemptRef: "unc://docs/result/4-2",
      };
      expect(documentDiffCommentsRequest(context, comments, "revision-command")).toMatchObject({
        target: context.target,
        resultAttemptRef: context.resultAttemptRef,
        commandId: "revision-command",
      });
      const create = vi.fn().mockReturnValueOnce("command-1").mockReturnValueOnce("command-2");
      const first = resolveDocumentDiffCommentAttempt(null, context, comments, create);
      expect(resolveDocumentDiffCommentAttempt(first, context, comments, create)).toEqual(first);
      const differentPair = { ...context, target: { ...context.target, fromRef: null } };
      expect(
        resolveDocumentDiffCommentAttempt(first, differentPair, comments, create).commandId,
      ).toBe("command-2");
      expect(create).toHaveBeenCalledTimes(2);
    });

    it("keeps one command identity for an unchanged retry and rotates it after an edit", () => {
      const create = vi.fn().mockReturnValueOnce("command-1").mockReturnValueOnce("command-2");
      const original = comments[0];
      if (!original) throw new Error("missing comment fixture");
      const first = resolveDocumentDiffCommentAttempt(null, proposalContext, comments, create);
      const retry = resolveDocumentDiffCommentAttempt(first, proposalContext, comments, create);
      const edited = resolveDocumentDiffCommentAttempt(
        retry,
        proposalContext,
        [{ ...original, body: "A different request." }],
        create,
      );

      expect(retry.commandId).toBe("command-1");
      expect(edited.commandId).toBe("command-2");
      expect(create).toHaveBeenCalledTimes(2);
    });

    it("sends note-only feedback and binds retries to the trimmed note", () => {
      const create = vi.fn().mockReturnValueOnce("first").mockReturnValueOnce("second");
      const request = documentDiffCommentsRequest(proposalContext, [], "first", "  Overall  ");
      expect(request).toEqual({
        ...proposalContext,
        commandId: "first",
        comments: [],
        feedback: "Overall",
      });
      const first = resolveDocumentDiffCommentAttempt(null, proposalContext, [], create, "Overall");
      expect(
        resolveDocumentDiffCommentAttempt(first, proposalContext, [], create, " Overall "),
      ).toEqual(first);
      expect(
        resolveDocumentDiffCommentAttempt(first, proposalContext, [], create, "Different")
          .commandId,
      ).toBe("second");
      expect(documentDiffCommentsRequest(proposalContext, comments, "first", " &#x20; ")).toEqual(
        documentDiffCommentsRequest(proposalContext, comments, "first"),
      );
    });

    it("has explicit unavailable and no-change states with no latest-document fallback", () => {
      expect(DOCUMENT_DIFF_UNAVAILABLE_COPY).toContain("exact document source");
      expect(DOCUMENT_DIFF_NO_CHANGES_COPY).toBe("No changes between these document snapshots.");

      const source = readFileSync(
        new URL("../../src/components/document-diff-drawer-stack.tsx", import.meta.url),
        "utf8",
      );
      expect(source).toMatch(/trpc\.document\.diff\.useQuery/);
      expect(source).not.toMatch(/trpc\.document\.(get|revision)\.useQuery/);
      expect(source).not.toMatch(/query\.error\.message/);
    });

    it("keeps drafts and the command identity on submission failure", () => {
      const source = readFileSync(
        new URL("../../src/components/document-diff-review.tsx", import.meta.url),
        "utf8",
      );
      const onError = source.slice(
        source.indexOf("catch (error)"),
        source.indexOf("return false;"),
      );
      expect(onError).toContain("toast.error(");
      expect(onError).not.toMatch(/setComments|commandRef\.current\s*=\s*null/);
    });
  });
});

describe("diff-review-review-target", () => {
  /**
   * Where DiffReview gets the Result it is reviewing.
   *
   * `resultReviewTarget` belongs to `useTaskHeavySlices`, which recomputes it
   * from the versioned Result and action slices through `bindResultReviewTarget`.
   * Exact owner binding prevents a review for attempt A from acting on attempt B.
   */

  const source = readFileSync(
    new URL("../../src/components/diff-review/diff-review.tsx", import.meta.url),
    "utf8",
  );
  const resultRowSource = readFileSync(
    new URL("../../src/components/chat/result-row.tsx", import.meta.url),
    "utf8",
  );

  describe("diff review target", () => {
    it("derives the target from the heavy slices", () => {
      expect(source).toMatch(/useTaskHeavySlices\(/);
      expect(source).toMatch(/taskSnapshot\?\.resultReviewTarget/);
    });

    it("does not re-derive the action or gate it on a version comparison", () => {
      expect(source).not.toMatch(/viewVersion/);
      expect(source).not.toMatch(/reject_deliverable/);
      expect(source).not.toMatch(/trpc\.task\.actions\.useQuery/);
    });
  });

  describe("result transcript review target", () => {
    it("reads the target from the live Result slice", () => {
      expect(resultRowSource).toContain("useTaskResultView(projectId, taskId)");
      expect(resultRowSource).toContain("resultView?.resultReviewTarget");
      expect(resultRowSource).not.toContain("snapshotQuery.data?.resultReviewTarget");
    });
  });
});

describe("document-meta-panel-access-draft", () => {
  function projection(
    documentId: string,
    attachment: AttachmentAccessProjection["attachment"],
    actingTaskId: string | undefined = "task-1",
  ): AttachmentAccessProjection {
    return { projectId: "project-1", documentId, actingTaskId, attachment };
  }

  const readReference = (id: string) => ({ id, role: "reference", agentAccess: "read" }) as const;

  describe("attachment access draft", () => {
    it("keeps an unsaved choice while the same attachment and stored values stay", () => {
      const a = projection("doc-a", readReference("attachment-a"));
      const initial = attachmentAccessDraft(null, a);
      const edited = { ...initial, agentAccess: "edit" as const };
      expect(attachmentAccessDraft(edited, a)).toBe(edited);
    });

    it("drops an unsaved choice when the view moves to another attachment with equal values", () => {
      const edited = {
        ...attachmentAccessDraft(null, projection("doc-a", readReference("attachment-a"))),
        role: "dependency" as const,
        agentAccess: "edit" as const,
      };
      expect(
        attachmentAccessDraft(edited, projection("doc-b", readReference("attachment-b"))),
      ).toMatchObject({ role: "reference", agentAccess: "read" });
    });

    it("drops an unsaved choice when the acting task changes on the same document", () => {
      const edited = {
        ...attachmentAccessDraft(null, projection("doc-a", readReference("attachment-a"))),
        agentAccess: "edit" as const,
      };
      expect(
        attachmentAccessDraft(
          edited,
          projection("doc-a", readReference("attachment-other-task"), "task-2"),
        ),
      ).toMatchObject({ agentAccess: "read" });
    });

    it("drops an unsaved choice between unattached documents", () => {
      const edited = {
        ...attachmentAccessDraft(null, projection("doc-a", null)),
        agentAccess: "edit" as const,
      };
      expect(attachmentAccessDraft(edited, projection("doc-b", null))).toMatchObject({
        role: "reference",
        agentAccess: "read",
      });
    });

    it("restarts from the stored values after they change", () => {
      const a = projection("doc-a", readReference("attachment-a"));
      const edited = { ...attachmentAccessDraft(null, a), agentAccess: "edit" as const };
      expect(
        attachmentAccessDraft(
          edited,
          projection("doc-a", { id: "attachment-a", role: "dependency", agentAccess: "read" }),
        ),
      ).toMatchObject({ role: "dependency", agentAccess: "read" });
    });
  });
});

describe("task-drawer-attachments", () => {
  const taskBodySource = readFileSync(
    new URL("../../src/components/unc-ref/task-body.tsx", import.meta.url),
    "utf8",
  );
  const sidebarSource = readFileSync(
    new URL("../../src/components/app-sidebar-right.tsx", import.meta.url),
    "utf8",
  );

  function functionBody(source: string, name: string, nextName?: string): string {
    const start = source.indexOf(`function ${name}(`);
    if (start < 0) throw new Error(`${name} is missing`);
    const end = nextName ? source.indexOf(`function ${nextName}(`, start + 1) : source.length;
    if (end < 0) throw new Error(`${nextName ?? "next function"} is missing`);
    return source.slice(start, end);
  }

  describe("task detail drawers", () => {
    it("uses the shared read-only attachment projection in the unified task drawer", () => {
      const body = functionBody(taskBodySource, "TaskBody");
      expect(
        body.match(
          /<TaskAttachedDocuments\s+projectId=\{projectId\}\s+taskId=\{entity\.id\}\s*\/>/g,
        ),
      ).toHaveLength(1);
      expect(body).not.toMatch(/document\.(?:attach|revoke|advance)\.useMutation/);
    });

    it("leaves the right sidebar's task rows to the unified task drawer", () => {
      // Its rows open TaskBody through the ref drawer stack; it renders no task body of its own.
      const body = functionBody(sidebarSource, "TaskRightSidebar");
      expect(body).toMatch(/uncLink\?\.open\(\{ kind: "task", taskId: data\.task\.id \}/);
      expect(body).toMatch(/kind: "handoff", taskId, handoffId: opens\.handoffId/);
      expect(sidebarSource).not.toMatch(/<TaskAttachedDocuments\b/);
      expect(sidebarSource).not.toMatch(/function \w*ArtifactDrawer\w*\(/);
    });
  });
});
