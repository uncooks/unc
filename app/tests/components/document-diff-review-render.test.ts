import type { DiffPaneComment, DiffRevealRequest } from "@/components/diff-review/diff-pane";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ContentMode } from "@/components/content-mode-switcher";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  isNarrow: false,
  diffPaneProps: [] as {
    oldSource?: string | null;
    viewType?: string;
    file?: { path: string; kind: string; diff: string };
    onLineClick?: () => void;
    comments?: readonly DiffPaneComment[];
    activeCommentId?: string | null;
    revealRequest?: DiffRevealRequest | null;
    onCommentActivate?: (id: string) => void;
  }[],
  planDiffProps: [] as { oldContent: string; newContent: string; projectId?: string }[],
  taskChangesQuery: { isPending: true } as {
    isPending: boolean;
    isError?: boolean;
    data?: { changes: TaskMemoryChange[]; managerRepairRequired: boolean };
  },
}));

const commandDrafts = await vi.hoisted(async () => {
  const { CommandDraftStore } = await import("@/lib/command-drafts");
  return new CommandDraftStore();
});

vi.mock("@/components/command-draft-provider", () => ({
  useCommandDraftStore: () => commandDrafts,
  useCommandDraftState: (owner: string, field: string, initial: string) => [
    commandDrafts.get(owner)[field] ?? initial,
    vi.fn(),
  ],
}));

// Render the field without loading the interactive Milkdown editor.
vi.mock("@/components/comments/surface-note-field", () => ({
  SurfaceNoteField: ({ value }: { value: string }) =>
    createElement("textarea", { "aria-label": "General comment", value, readOnly: true, rows: 1 }),
}));

// The upload owner calls tRPC for deletes; the view under test sends nothing.
vi.mock("@/hooks/use-composer-upload-ownership", () => ({
  useComposerUploadOwnership: () => null,
}));
vi.mock("@/components/providers", () => ({
  trpc: {
    document: {
      submitDiffComments: {
        useMutation: () => ({ isPending: false, mutate: vi.fn() }),
      },
    },
    memory: {
      taskChanges: { useQuery: () => mocks.taskChangesQuery },
      // The shared memory is still there.
      getBySeq: {
        useQuery: (input: { seq: number }, opts: { enabled: boolean }) => ({
          data: opts.enabled ? { seq: input.seq } : undefined,
        }),
      },
    },
  },
}));
// The memory review renders drawer header parts outside a Vaul root.
vi.mock("@/components/ui/drawer", async (importOriginal) => {
  const box = ({ children }: { children?: ReactNode }) => createElement("div", null, children);
  return {
    ...(await importOriginal<typeof import("@/components/ui/drawer")>()),
    DrawerClose: box,
    DrawerHeader: box,
    DrawerTitle: box,
    DrawerDescription: box,
  };
});
vi.mock("@/contexts/route-entities", () => ({
  useRouteEntities: () => ({ projectId: "p" }),
}));
vi.mock("@/contexts/task-navigation", () => ({
  useTaskNavigation: () => null,
  useInPlaceTaskNavigate: () => null,
}));

// Comment rows render through MarkdownView, whose link interceptor reads tRPC
// procedures this file's `providers` mock leaves out.
vi.mock("@/hooks/use-custom-link-interceptor", () => ({
  useCustomLinkInterceptor: () => ({ onClickCapture: () => undefined }),
}));
vi.mock("@/hooks/use-keyboard-inset", () => ({ useKeyboardInset: () => 0 }));
vi.mock("@/hooks/use-mobile", () => ({ useIsNarrow: () => mocks.isNarrow }));
vi.mock("@/components/ui/scroll-area", async () => {
  const { createElement: h } = await import("react");
  return {
    ScrollArea: ({ children }: { children?: ReactNode }) => h("div", null, children),
  };
});
vi.mock("@/components/diff-review/diff-pane", async () => {
  const { createElement: h } = await import("react");
  return {
    getChangeKey: () => "change",
    DiffPane: (props: {
      oldSource?: string | null;
      viewType?: string;
      file?: { path: string; kind: string; diff: string };
    }) => {
      mocks.diffPaneProps.push(props);
      return h("div", { "data-testid": "mock-diff-pane" });
    },
  };
});

vi.mock("@/components/plan-diff-view", async () => {
  const { createElement: h } = await import("react");
  return {
    PlanDiffView: (props: { oldContent: string; newContent: string; projectId?: string }) => {
      mocks.planDiffProps.push(props);
      return h("div", { "data-testid": "mock-plan-diff" });
    },
  };
});

import { RenderedFieldDiffSection } from "@/components/diff-review/field-diff-section";

beforeAll(async () => {
  await RenderedFieldDiffSection.preload();
});

import { MemoryChangeFieldDiffs, MemoryChangeReview } from "@/components/memory-change-review";
import {
  groupTaskMemoryChanges,
  memoryRowClickMode,
  resolveMemoryRowTarget,
  type DirectMemoryChange,
  type StageMemoryChange,
  type TaskMemoryChange,
  type TaskMemoryChangeSummary,
} from "@/lib/task-memory-changes";
import {
  combinedMemoryChangeSides,
  memoryChangeFields,
  memoryChangeSides,
} from "@/lib/memory-change-review";
import { parseDiffFiles } from "@/lib/diff-tokenize";
import {
  DOCUMENT_DIFF_NO_CHANGES_COPY,
  DocumentDiffReview,
} from "@/components/document-diff-review";
import {
  DocumentDiffReviewView,
  type DocumentDiffReviewSubmitter,
} from "@/components/document-diff-review-view";

type Diff = Parameters<typeof DocumentDiffReview>[0]["diff"];

function makeDiff(overrides: Partial<Diff>): Diff {
  return {
    target: {
      kind: "revision_diff",
      documentRef: "unc://docs/document/7",
      fromRef: null,
      toRef: "unc://docs/document/7-1",
    },
    documentRef: "unc://docs/document/7",
    fromRef: null,
    toRef: "unc://docs/document/7-1",
    document: {
      projectSlug: "docs",
      sequence: 7,
      placement: "task",
      sourceTaskRef: "unc://docs/task/2",
      backing: "native",
    },
    from: null,
    to: {
      ref: "unc://docs/document/7-1",
      sourceKind: "document_revision",
      title: "After",
      kind: "general",
      body: "After body",
    },
    fields: [],
    ...overrides,
  };
}

function render(diff: Diff, expanded = false, mode: ContentMode = "new") {
  return renderToStaticMarkup(
    createElement(DocumentDiffReview, {
      projectId: "project-1",
      taskId: "task-1",
      diff,
      expanded,
      mode,
    }),
  );
}

const modifiedFrom: Diff["from"] = {
  ref: "unc://docs/document/7-0",
  sourceKind: "document_revision",
  title: "Old title",
  kind: "general",
  body: "Before body",
};

function textOf(html: string) {
  return html
    .replace(/<[^>]*>/g, "")
    .replaceAll("&quot;", '"')
    .replaceAll("&amp;", "&");
}

describe("DocumentDiffReview rendering", () => {
  beforeEach(() => {
    mocks.isNarrow = false;
    mocks.diffPaneProps.length = 0;
  });

  it("renders only fields returned by the changed-fields response", () => {
    const html = render(
      makeDiff({
        from: modifiedFrom,
        fields: [{ field: "title", before: "Old title", after: "New title" }],
      }),
      false,
      "changes",
    );
    const text = textOf(html);

    // The title is word-diffed: the shared word appears once.
    expect(text).toContain("OldNew title");
    expect(html).toContain('data-testid="document-diff-scalar-changes"');
    expect(html).not.toContain('data-testid="document-diff-kind-change"');
    expect(html).not.toContain('data-testid="document-diff-field-body"');
    expect(html).not.toMatch(/>(before|after)</i);
  });

  it("shows a title and kind change inline, with no no-change copy for a scalar-only edit", () => {
    const html = render(
      makeDiff({
        from: modifiedFrom,
        fields: [
          { field: "title", before: "Old title", after: "New title" },
          { field: "kind", before: null, after: "runbook" },
        ],
      }),
      false,
      "changes",
    );
    expect(html).toContain('<del class="doc-scalar-deleted">Old</del>');
    expect(html).toContain('<ins class="doc-scalar-inserted">New</ins>');
    expect(html).not.toContain("data-diff");
    expect(textOf(html)).toContain("Kind: none → runbook");
    expect(textOf(html)).not.toContain(DOCUMENT_DIFF_NO_CHANGES_COPY);
  });

  it.each([false, true])(
    "renders a new document as its markdown alone, with no title/kind cards or line diff (expanded: %s)",
    (expanded) => {
      mocks.planDiffProps.length = 0;
      const html = render(
        makeDiff({
          from: null,
          to: {
            ref: "unc://docs/document/7-1",
            sourceKind: "document_revision",
            title: "New guide",
            kind: "general",
            body: "## First\n\nNew body.",
          },
          fields: [
            { field: "title", before: "", after: "New guide" },
            { field: "kind", before: null, after: "general" },
            { field: "body", before: "", after: "## First\n\nNew body.", patch: "@@" },
          ],
        }),
        expanded,
      );
      expect(html).not.toContain('data-testid="document-diff-scalar-changes"');
      expect(html).toContain('data-testid="document-diff-new-body"');
      expect(textOf(html)).toContain("New body.");
      expect(mocks.diffPaneProps).toHaveLength(0);
      expect(mocks.planDiffProps).toHaveLength(0);
    },
  );

  it("renders the collapsed body as marked-up markdown and the expanded body as a line diff", () => {
    const diff = makeDiff({
      from: {
        ref: "unc://docs/document/7-1",
        sourceKind: "document_revision",
        title: "Before",
        kind: null,
        body: "Before body",
      },
      fields: [{ field: "body", before: "Before body", after: "After body", patch: "body patch" }],
    });

    mocks.diffPaneProps.length = 0;
    mocks.planDiffProps.length = 0;
    render(diff, false, "changes");
    expect(mocks.diffPaneProps).toHaveLength(0);
    expect(mocks.planDiffProps).toEqual([
      expect.objectContaining({
        oldContent: "Before body",
        newContent: "After body",
        projectId: "project-1",
      }),
    ]);

    render(diff, true);
    expect(mocks.diffPaneProps.at(-1)).toMatchObject({
      viewType: "split",
      file: { kind: "modified" },
    });

    mocks.isNarrow = true;
    render(diff, true);
    expect(mocks.diffPaneProps.at(-1)).toMatchObject({ viewType: "unified" });
  });

  it("shows New, Old and Changes as one body each, with comments only in New", () => {
    const diff = makeDiff({
      from: modifiedFrom,
      fields: [
        { field: "title", before: "Old title", after: "After" },
        { field: "body", before: "Before body", after: "After body", patch: "body patch" },
      ],
    });
    mocks.planDiffProps.length = 0;

    const fresh = render(diff);
    expect(fresh).toContain('data-testid="document-diff-new-body"');
    expect(textOf(fresh)).toContain("After body");
    expect(textOf(fresh)).not.toContain("Before body");
    expect(fresh).not.toContain('data-testid="document-diff-scalar-changes"');
    expect(fresh).toContain('data-testid="document-diff-comments-submit"');
    expect(fresh).toContain('aria-label="General comment"');

    const old = render(diff, false, "old");
    expect(old).toContain('data-testid="document-diff-old-body"');
    expect(textOf(old)).toContain("Before body");
    expect(textOf(old)).not.toContain("After body");
    expect(old).not.toContain('data-testid="comment-bar"');
    expect(old).not.toContain('aria-label="General comment"');
    expect(textOf(old)).not.toContain("Review feedback only");

    const changes = render(diff, false, "changes");
    expect(changes).toContain('data-testid="mock-plan-diff"');
    expect(changes).toContain('data-testid="document-diff-scalar-changes"');
    expect(changes).not.toContain("Comment on title");
    expect(changes).not.toContain('data-testid="comment-bar"');
    expect(changes).not.toContain('aria-label="General comment"');
    expect(mocks.planDiffProps).toHaveLength(1);

    // Expanded is the line diff whatever the mode, and comments there stay on.
    const expanded = render(diff, true, "old");
    expect(expanded).toContain('data-testid="mock-diff-pane"');
    expect(expanded).toContain('data-testid="document-diff-scalar-changes"');
    expect(expanded).not.toContain("Comment on title");
    expect(expanded).toContain('data-testid="comment-bar"');
    expect(expanded).toContain('aria-label="General comment"');
    expect(typeof mocks.diffPaneProps.at(-1)?.onLineClick).toBe("function");
  });

  it("draws the body unlabeled: bare when collapsed, a bordered line diff when expanded", () => {
    const diff = makeDiff({
      from: modifiedFrom,
      fields: [{ field: "body", before: "Before body", after: "After body", patch: "body patch" }],
    });
    const body = (html: string) =>
      html.slice(html.indexOf('data-testid="document-diff-field-body"'));
    const card = "rounded-8 border border-line bg-content";

    const collapsed = body(render(diff, false, "changes"));
    expect(textOf(collapsed)).not.toContain("Body");
    expect(collapsed).not.toContain(card);
    expect(collapsed).toContain('data-testid="mock-plan-diff"');

    // The expanded line diff keeps its bordered box, unlabeled.
    const expanded = body(render(diff, true));
    expect(textOf(expanded)).not.toContain("Body");
    expect(expanded).toContain(card);
    expect(expanded).toContain('data-testid="mock-diff-pane"');
  });

  it("has explicit no-change and state-neutral review copy", () => {
    // The drawer shows the document itself.
    const noResult = textOf(render(makeDiff({ fields: [] })));
    expect(noResult).not.toContain(DOCUMENT_DIFF_NO_CHANGES_COPY);
    expect(noResult).toContain("After body");
    expect(noResult).not.toMatch(/approve|reject/i);

    const withResult = textOf(
      render(
        makeDiff({
          resultAttemptRef: "unc://docs/result/4-2",
          fields: [{ field: "title", before: "Before", after: "After" }],
        }),
      ),
    );
    expect(withResult).toContain("The Result remains pending and is not rejected.");
  });

  describe("injected submitter", () => {
    const changed = makeDiff({
      from: {
        ref: "unc://docs/document/7-0",
        sourceKind: "document_revision",
        title: "Before",
        kind: "general",
        body: "Before body",
      },
      fields: [
        { field: "title", before: "Before", after: "After" },
        { field: "body", before: "Before body", after: "After body", patch: "@@ -1 +1 @@" },
      ],
    });

    function renderView(submitter: DocumentDiffReviewSubmitter, feedback = "") {
      commandDrafts.set(submitter.owner, "feedback", feedback);
      return renderToStaticMarkup(
        createElement(DocumentDiffReviewView, { diff: changed, expanded: true, submitter }),
      );
    }

    it("takes body line comments only and shows the host's note", () => {
      const html = renderView({
        pending: false,
        note: "Comments go to the coordinator.",
        owner: "rendered-document-diff",
        discardLateUploads: vi.fn(),
        submit: vi.fn(),
      });
      expect(html).not.toContain("Comment on title");
      expect(typeof mocks.diffPaneProps.at(-1)?.onLineClick).toBe("function");
      expect(mocks.diffPaneProps.at(-1)?.comments).toEqual([]);
      expect(mocks.diffPaneProps.at(-1)?.activeCommentId).toBeNull();
      expect(mocks.diffPaneProps.at(-1)?.revealRequest).toBeNull();
      expect(typeof mocks.diffPaneProps.at(-1)?.onCommentActivate).toBe("function");
      expect(textOf(html)).toContain("Comments go to the coordinator.");
      expect(html).toContain('data-testid="comment-bar"');
      expect(html).toContain('data-testid="document-diff-comments-submit"');
    });

    it("enables Send for overall feedback alone without a comment list", () => {
      const submitter = {
        pending: false,
        note: "Comments go to the coordinator.",
        owner: "rendered-document-diff",
        discardLateUploads: vi.fn(),
        submit: vi.fn(),
      };
      const html = renderView(submitter, "Overall feedback");
      expect(html).toContain("Overall feedback");
      const buttonPattern = /<button[^>]*data-testid="document-diff-comments-submit"[^>]*>/;
      const button = buttonPattern.exec(html)?.[0];
      expect(button).toBeDefined();
      expect(button).not.toMatch(/\sdisabled(?:=""|(?=\s|>))/);
      expect(html).not.toContain('data-testid="comment-list-trigger"');
      const blocked = renderView(submitter);
      expect(buttonPattern.exec(blocked)?.[0]).toMatch(/\sdisabled(?:=""|(?=\s|>))/);
    });
  });
});

describe("memory field diff presentation", () => {
  function memory(
    before: DirectMemoryChange["before"],
    after: DirectMemoryChange["after"],
  ): DirectMemoryChange {
    return {
      source: "changelog",
      id: "changelog:one",
      changelogId: "one",
      seq: 1,
      op: "update",
      status: "applied",
      title: "Stored title",
      updatedAt: new Date(),
      before,
      after,
    };
  }
  it("uses the identical DiffPane for every recorded changed field when expanded, split unless narrow", () => {
    mocks.diffPaneProps.length = 0;
    mocks.isNarrow = false;
    const change = memory(
      { description: "Old", content: "Before", kind: "entity", visibility: 4 },
      { description: "New", content: "After", kind: "flow", visibility: 7 },
    );
    const html = renderToStaticMarkup(
      createElement(MemoryChangeFieldDiffs, { changes: [change], expanded: true }),
    );
    expect(mocks.diffPaneProps.map((p) => p.file?.path)).toEqual([
      "description.md",
      "content.md",
      "kind.md",
      "visibility.md",
    ]);
    expect(
      mocks.diffPaneProps.every((p) => p.viewType === "split" && p.onLineClick === undefined),
    ).toBe(true);
    expect(mocks.diffPaneProps[0]?.file?.diff).toContain("-Old");
    expect(mocks.diffPaneProps[0]?.file?.diff).toContain("+New");
    for (const { file } of mocks.diffPaneProps) {
      expect(file?.diff.startsWith("--- ")).toBe(true);
      expect(
        file && parseDiffFiles([{ path: file.path, diff: file.diff }])[0]?.file?.hunks.length,
      ).toBeGreaterThan(0);
    }
    expect(html).not.toContain("BEFORE");
    expect(html).not.toContain("AFTER");
    expect(html).not.toContain("Apply proposal");
    mocks.diffPaneProps.length = 0;
    mocks.planDiffProps.length = 0;
    renderToStaticMarkup(
      createElement(MemoryChangeFieldDiffs, {
        changes: [change],
        expanded: false,
        projectId: "project-1",
      }),
    );
    expect(mocks.diffPaneProps).toHaveLength(0);
    expect(mocks.planDiffProps).toEqual([
      { oldContent: "Old", newContent: "New", projectId: "project-1", scrollable: false },
      { oldContent: "Before", newContent: "After", projectId: "project-1", scrollable: false },
      { oldContent: "entity", newContent: "flow", projectId: "project-1", scrollable: false },
      {
        oldContent: "Manager",
        newContent: "Worker, Coordinator, Manager",
        projectId: "project-1",
        scrollable: false,
      },
    ]);
    mocks.diffPaneProps.length = 0;
    mocks.isNarrow = true;
    renderToStaticMarkup(
      createElement(MemoryChangeFieldDiffs, { changes: [change], expanded: true }),
    );
    expect(mocks.diffPaneProps.every((p) => p.viewType === "unified")).toBe(true);
  });
  it("does not invent unrecorded fields or turn missing sides into deletes", () => {
    mocks.diffPaneProps.length = 0;
    mocks.isNarrow = false;
    renderToStaticMarkup(
      createElement(MemoryChangeFieldDiffs, {
        changes: [memory({ content: "Before" }, { content: "After" })],
        expanded: true,
      }),
    );
    expect(mocks.diffPaneProps).toHaveLength(1);
    expect(mocks.diffPaneProps[0]?.oldSource).toBe("Before");
    expect(mocks.diffPaneProps[0]?.file?.path).toBe("content.md");
    mocks.diffPaneProps.length = 0;
    renderToStaticMarkup(
      createElement(MemoryChangeFieldDiffs, {
        changes: [memory({ content: "Before" }, {})],
        expanded: true,
      }),
    );
    expect(mocks.diffPaneProps).toHaveLength(0);
  });
});

describe("memory stage snapshot adapter", () => {
  function stage(overrides: Partial<StageMemoryChange> = {}): StageMemoryChange {
    return {
      source: "stage",
      id: "stage:one",
      stageId: "one",
      ownerTaskId: "task-1",
      seq: 1,
      cycle: 1,
      op: "update",
      status: "pending",
      revision: 1,
      description: "Proposal",
      title: "Proposal",
      content: "Proposed content",
      kindId: "kind",
      visibility: 15,
      kindName: "entity",
      baseDescription: "Base",
      baseContent: "Base content",
      baseKindId: "kind",
      baseVisibility: 4,
      baseKindName: "entity",
      appliedBaseDescription: "Actual prior title",
      appliedBaseContent: "Actual prior content",
      appliedBaseKindId: "kind",
      appliedBaseVisibility: 4,
      appliedBaseKindName: "entity",
      appliedDescription: "Actual settled title",
      appliedContent: "Actual settled content",
      appliedKindId: "kind",
      appliedVisibility: 7,
      appliedKindName: "entity",
      appliedVersion: "2",
      conflict: null,
      conflictCurrentKindName: null,
      settleReason: null,
      settledAt: null,
      origins: [],
      updatedAt: new Date(),
      ...overrides,
    };
  }
  it("shows settled snapshots rather than the proposed or original base fields", () => {
    expect(memoryChangeSides(stage({ status: "applied" }))).toEqual({
      before: {
        description: "Actual prior title",
        content: "Actual prior content",
        kind: "entity",
        visibility: 4,
      },
      after: {
        description: "Actual settled title",
        content: "Actual settled content",
        kind: "entity",
        visibility: 7,
      },
    });
  });
  it("compares a conflict's current destination to its proposal and leaves markers separate", () => {
    const current = {
      description: "Current",
      content: "Current content",
      kindId: "kind",
      visibility: 4,
      version: "3",
    };
    const sides = memoryChangeSides(
      stage({
        status: "conflict",
        conflictCurrentKindName: "entity",
        conflict: {
          base: current,
          current,
          proposed: { ...current, content: "Proposed content" },
          categories: ["content"],
          markerContent: "<<<<<<< current",
        },
      }),
    );
    expect(sides.before.content).toBe("Current content");
    expect(sides.after.content).toBe("Proposed content");
    expect(sides.after.content).not.toContain("<<<<<<<");
    expect(memoryChangeSides(stage({ op: "delete", status: "discarded" })).after).toEqual({
      description: null,
      content: null,
      kind: null,
      visibility: null,
    });
  });

  it("keeps a single change's field diffs when combining", () => {
    for (const change of [
      stage(),
      stage({ status: "applied" }),
      stage({ op: "delete", status: "discarded" }),
    ])
      expect(memoryChangeFields(combinedMemoryChangeSides([change]))).toEqual(
        memoryChangeFields(memoryChangeSides(change)),
      );
  });
  it("ignores fields a full stage snapshot left alone, even when they moved between cycles", () => {
    const unchanged = { appliedBaseVisibility: 4, appliedVisibility: 4 };
    const first = stage({
      ...unchanged,
      id: "stage:first",
      status: "applied",
      appliedBaseDescription: "X",
      appliedDescription: "X",
      appliedBaseContent: "C0",
      appliedContent: "C1",
    });
    // Another writer renamed the memory to Y before the follow-up cycle.
    const second = stage({
      ...unchanged,
      id: "stage:second",
      status: "applied",
      appliedBaseDescription: "Y",
      appliedDescription: "Y",
      appliedBaseContent: "C1",
      appliedContent: "C2",
    });
    expect(combinedMemoryChangeSides([second, first])).toEqual({
      before: { content: "C0" },
      after: { content: "C2" },
    });
  });
});

describe("combined direct memory history", () => {
  function direct(
    id: string,
    before: DirectMemoryChange["before"],
    after: DirectMemoryChange["after"],
    overrides: Partial<DirectMemoryChange> = {},
  ): DirectMemoryChange {
    return {
      source: "changelog",
      id: `changelog:${id}`,
      changelogId: id,
      seq: 21,
      op: "update",
      status: "applied",
      title: "Visitor analytics",
      updatedAt: new Date(),
      before,
      after,
      ...overrides,
    };
  }
  it("takes each recorded field from its oldest change's before to its newest change's after", () => {
    // Newest first, as the server returns history.
    const sides = combinedMemoryChangeSides([
      direct("c", { content: "C2" }, { content: "C3" }),
      direct("b", { description: "Renamed" }, { description: "Original" }),
      direct(
        "a",
        { description: "Original", content: "C1" },
        { description: "Renamed", content: "C2" },
      ),
    ]);
    expect(sides).toEqual({
      before: { description: "Original", content: "C1" },
      after: { description: "Original", content: "C3" },
    });
    // The rename that was reverted drops out of the review.
    expect(memoryChangeFields(sides).map((field) => field.field)).toEqual(["content"]);
  });
  it("renders the clicked memory's combined change and nothing of another memory", () => {
    mocks.diffPaneProps.length = 0;
    mocks.isNarrow = false;
    mocks.taskChangesQuery = {
      isPending: false,
      data: {
        managerRepairRequired: false,
        changes: [
          direct("newest", { content: "Second" }, { content: "Third" }),
          direct(
            "other",
            { content: "Other before" },
            { content: "Other after" },
            { seq: 22, title: "Other memory" },
          ),
          direct("middle", { content: "First" }, { content: "Second" }),
          direct(
            "created",
            { description: null, content: null },
            { description: "Visitor analytics", content: "First" },
            { op: "create" },
          ),
        ],
      },
    };
    const html = renderToStaticMarkup(
      createElement(MemoryChangeReview, {
        entry: {
          projectId: "p",
          taskId: "t",
          target: { kind: "memory_diff", seq: 21 },
          expanded: true,
        },
      }),
    );
    expect(textOf(html)).toContain("Visitor analytics");
    expect(html).toContain("memory://21");
    expect(html).not.toContain("Other");
    expect(mocks.diffPaneProps.map((props) => [props.file?.path, props.oldSource])).toEqual([
      ["description.md", ""],
      ["content.md", ""],
    ]);
    expect(mocks.diffPaneProps[1]?.file?.diff).toContain("+Third");
    expect(mocks.diffPaneProps[1]?.file?.diff).not.toContain("Second");
  });
});

describe("task memory change groups", () => {
  function entry(
    id: string,
    seq: number,
    op: TaskMemoryChangeSummary["op"],
    status: TaskMemoryChangeSummary["status"] = "applied",
  ): TaskMemoryChangeSummary {
    return { source: "changelog", id, seq, op, status, title: id, updatedAt: new Date() };
  }
  it("folds newest-first history into one group per seq, ordered by its newest entry", () => {
    const groups = groupTaskMemoryChanges([
      entry("u3", 21, "update"),
      entry("c2", 22, "create"),
      entry("u2", 21, "update"),
      entry("c1", 21, "create"),
    ]);
    expect(
      groups.map((group) => [
        group.seq,
        group.op,
        group.title,
        group.changes.map((change) => change.id),
      ]),
    ).toEqual([
      [21, "create", "u3", ["u3", "u2", "c1"]],
      [22, "create", "c2", ["c2"]],
    ]);
  });
  it("describes a group by its effective entries, so a discarded follow-up never relabels it", () => {
    const [kept] = groupTaskMemoryChanges([
      entry("abandoned", 7, "update", "discarded"),
      entry("accepted", 7, "update"),
    ]);
    expect(kept).toMatchObject({ status: "applied", title: "accepted", op: "update" });
    expect(kept?.changes.map((change) => change.id)).toEqual(["accepted"]);
    const [dropped] = groupTaskMemoryChanges([
      entry("b", 7, "update", "discarded"),
      entry("a", 7, "create", "discarded"),
    ]);
    expect(dropped).toMatchObject({ status: "discarded", title: "b", op: "create" });
    expect(dropped?.changes).toHaveLength(2);
  });
  it("reports a delete when the newest entry deletes, else a create when the oldest creates", () => {
    expect(groupTaskMemoryChanges([entry("d", 7, "delete"), entry("c", 7, "create")])[0]?.op).toBe(
      "delete",
    );
    expect(
      groupTaskMemoryChanges([entry("u1", 7, "update"), entry("u0", 7, "update")])[0]?.op,
    ).toBe("update");
  });
});

describe("chat memory row target", () => {
  function entry(id: string, seq: number): TaskMemoryChange {
    return {
      source: "changelog",
      id,
      changelogId: id,
      seq,
      op: "update",
      status: "applied",
      title: id,
      updatedAt: new Date(),
      before: {},
      after: {},
    };
  }
  function deferred() {
    let resolve: (value: { changes: TaskMemoryChange[] }) => void = () => undefined;
    const promise = new Promise<{ changes: TaskMemoryChange[] }>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }

  it("waits for a delayed lookup before choosing a target", async () => {
    const lookup = deferred();
    let settled = false;
    const target = resolveMemoryRowTarget({
      seq: 7,
      deleted: false,
      fetchLatest: () => lookup.promise,
    }).then((value) => {
      settled = true;
      return value;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    lookup.resolve({ changes: [entry("changelog:a", 7)] });
    expect(await target).toEqual({ kind: "change" });
  });

  it("opens the task's change for the seq from one fresh read", async () => {
    const fetchLatest = vi.fn(() =>
      Promise.resolve({
        changes: [
          entry("changelog:newer", 7),
          entry("stage:other", 8),
          entry("changelog:older", 7),
        ],
      }),
    );
    expect(await resolveMemoryRowTarget({ seq: 7, deleted: false, fetchLatest })).toEqual({
      kind: "change",
    });
    expect(fetchLatest).toHaveBeenCalledTimes(1);
  });

  it("re-reads on every click, so a change created after an empty response opens", async () => {
    const responses = [{ changes: [] }, { changes: [entry("stage:created", 7)] }];
    const fetchLatest = vi.fn(() => Promise.resolve(responses.shift() ?? { changes: [] }));
    expect(await resolveMemoryRowTarget({ seq: 7, deleted: false, fetchLatest })).toEqual({
      kind: "shared",
    });
    expect(await resolveMemoryRowTarget({ seq: 7, deleted: false, fetchLatest })).toEqual({
      kind: "change",
    });
  });

  it("falls back to shared only on an authoritative miss, and to nothing for a delete", async () => {
    const fetchLatest = () => Promise.resolve({ changes: [entry("changelog:x", 9)] });
    expect(await resolveMemoryRowTarget({ seq: 7, deleted: false, fetchLatest })).toEqual({
      kind: "shared",
    });
    expect(await resolveMemoryRowTarget({ seq: 7, deleted: true, fetchLatest })).toEqual({
      kind: "none",
    });
  });

  it("keeps routed rows actionable regardless of cached history, deletes included", () => {
    for (const deleted of [false, true])
      for (const sharedLink of [false, true])
        expect(memoryRowClickMode({ routed: true, deleted, sharedLink })).toBe("routed");
    expect(memoryRowClickMode({ routed: false, deleted: false, sharedLink: true })).toBe("shared");
    expect(memoryRowClickMode({ routed: false, deleted: true, sharedLink: true })).toBeNull();
    expect(memoryRowClickMode({ routed: false, deleted: false, sharedLink: false })).toBeNull();
  });

  it("resolves a delete with no cached history to its change on the fresh read", async () => {
    const fetchLatest = () => Promise.resolve({ changes: [entry("stage:deleted", 7)] });
    expect(await resolveMemoryRowTarget({ seq: 7, deleted: true, fetchLatest })).toEqual({
      kind: "change",
    });
  });

  it("rejects on lookup failure instead of guessing the shared memory", async () => {
    await expect(
      resolveMemoryRowTarget({
        seq: 7,
        deleted: false,
        fetchLatest: () => Promise.reject(new Error("offline")),
      }),
    ).rejects.toThrow("offline");
  });
});
