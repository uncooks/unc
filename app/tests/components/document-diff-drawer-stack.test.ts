import { readFileSync } from "node:fs";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

type Target =
  | { kind: "memory_diff"; seq: number }
  | { kind: "proposal_diff"; proposalRef: string }
  | {
      kind: "revision_diff";
      documentRef: string;
      fromRef: string | null;
      toRef: string;
    };

interface DrawerEntryFixture {
  projectId: string;
  taskId: string;
  target: Target;
  resultAttemptRef?: string;
  expanded: boolean;
}

interface QueryInput {
  projectId: string;
  taskId: string;
  target: Target;
  resultAttemptRef?: string;
}

interface QueryResult {
  isPending: boolean;
  isError: boolean;
  data?: {
    target: Target;
    resultAttemptRef: string | null;
    documentRef: string;
    fromRef: string | null;
    toRef: string;
    document: {
      placement: string;
      backing: string;
      sourceTaskRef: string;
    };
    from?: { title: string } | null;
    to: { title: string };
    fields: { key: string }[];
  };
  error?: Error & { data?: { code: string } };
  refetch?: () => void;
}

interface DrawerContextFixture {
  stack: DrawerEntryFixture[];
  closeAt: ReturnType<typeof vi.fn>;
  setExpandedAt: ReturnType<typeof vi.fn>;
}

interface DrawerPropsCapture {
  onOpenChange?: (open: boolean) => void;
}

interface DrawerContentPropsCapture {
  expanded?: boolean;
  expandable?: boolean;
  style?: { maxWidth: string };
  onExpandedChange?: (expanded: boolean) => void;
}

const mocks = vi.hoisted(() => ({
  context: null as DrawerContextFixture | null,
  queryInputs: [] as QueryInput[],
  queryResults: [] as QueryResult[],
  drawerProps: [] as DrawerPropsCapture[],
  drawerContentProps: [] as DrawerContentPropsCapture[],
  isNarrow: false,
  routeProjectId: "p" as string | null,
  memoryQuery: { isPending: true, isError: false } as {
    isPending: boolean;
    isError: boolean;
    data?: object;
    refetch?: () => void;
  },
  reset: vi.fn(),
  liveMemoryInputs: [] as { projectId: string; seq: number }[],
  liveMemory: { seq: 7 } as object | null | undefined,
  stagedMemory: null as object | null,
  reviewProps: [] as {
    mode: string;
    switchGuardRef: { current: (() => boolean) | null };
    onRequestView: (view: { expanded: boolean; mode?: string }) => void;
  }[],
}));

vi.mock("@/contexts/document-diff-drawer", () => ({
  useDocumentDiffDrawer: () => mocks.context,
}));
vi.mock("@/hooks/use-mobile", () => ({ useIsNarrow: () => mocks.isNarrow }));
vi.mock("@/contexts/route-entities", () => ({
  useRouteEntities: () => ({ projectId: mocks.routeProjectId }),
}));
vi.mock("@/components/providers", () => ({
  trpc: {
    useUtils: () => ({ document: { diff: { reset: mocks.reset } } }),
    memory: {
      taskChanges: { useQuery: () => mocks.memoryQuery },
      getBySeq: {
        useQuery: (input: { projectId: string; seq: number }, opts: { enabled: boolean }) => {
          if (!opts.enabled) return { data: undefined };
          mocks.liveMemoryInputs.push(input);
          return { data: mocks.liveMemory, isPending: false, isError: false };
        },
      },
      getStage: {
        useQuery: (_input: { projectId: string; stageId: string }, opts: { enabled: boolean }) =>
          opts.enabled
            ? { data: mocks.stagedMemory, isPending: false, isError: false }
            : { data: undefined, isPending: true, isError: false },
      },
      kinds: { useQuery: () => ({ data: [] }) },
    },
    project: { get: { useQuery: () => ({ data: undefined }) } },
    document: {
      diff: {
        useQuery: (input: QueryInput) => {
          mocks.queryInputs.push(input);
          return mocks.queryResults[mocks.queryInputs.length - 1];
        },
      },
    },
  },
}));
vi.mock("@/components/task-link", () => ({ TaskLink: () => null }));
vi.mock("@/contexts/settings-modal", () => ({
  useSettingsModal: () => ({ openProjectSettings: vi.fn() }),
}));
vi.mock("@/components/memory-changelog", () => ({ MemoryChangelog: () => null }));
vi.mock("@/components/markdown-view", () => ({ MarkdownView: () => null }));
vi.mock("@/components/memory-change-review", async (original) => {
  const { createElement: h } = await import("react");
  return {
    ...(await original<typeof import("@/components/memory-change-review")>()),
    MemoryChangeReview: ({
      entry,
      mode,
      onModeChange,
    }: {
      entry: DrawerEntryFixture;
      mode: string;
      onModeChange?: (mode: string) => void;
    }) =>
      h("div", {
        "data-testid": "mock-memory-review",
        "data-memory-seq": entry.target.kind === "memory_diff" ? entry.target.seq : "",
        "data-mode": mode,
        "data-mode-switchable": typeof onModeChange === "function",
      }),
  };
});
vi.mock("@/components/diff-review/field-diff-section", async () => {
  const { createElement: h } = await import("react");
  return {
    FieldDiffSection: ({ testId }: { testId: string }) =>
      h("div", { "data-testid": testId, "data-view": "lines" }),
    RenderedFieldDiffSection: ({
      testId,
      view,
      before,
      after,
    }: {
      testId: string;
      view: string;
      before: string;
      after: string;
    }) =>
      h(
        "div",
        { "data-testid": testId, "data-view": view },
        view === "before" ? before : view === "after" ? after : `${before} → ${after}`,
      ),
  };
});
vi.mock("@/components/document-diff-review", async () => {
  const { createElement: h } = await import("react");
  return {
    DocumentDiffReview: (props: {
      diff: { toRef: string };
      mode: string;
      switchGuardRef: { current: (() => boolean) | null };
      onRequestView: (view: { expanded: boolean; mode?: string }) => void;
    }) => {
      mocks.reviewProps.push(props);
      const diff = props.diff;
      return h("div", { "data-testid": "mock-document-review", "data-to-ref": diff.toRef });
    },
  };
});
vi.mock("@/components/ui/drawer", async () => {
  const { createElement: h } = await import("react");
  return {
    Drawer: ({
      children,
      onOpenChange,
    }: {
      children?: ReactNode;
      onOpenChange?: (open: boolean) => void;
    }) => {
      mocks.drawerProps.push({ onOpenChange });
      return h("section", { "data-testid": "mock-drawer" }, children);
    },
    DrawerContent: ({
      children,
      expanded,
      expandControls,
      expandable,
      style,
      onExpandedChange,
    }: {
      children?: ReactNode;
      expanded?: boolean;
      expandable?: boolean;
      expandControls?: ReactNode;
      style?: { maxWidth: string };
      onExpandedChange?: (expanded: boolean) => void;
    }) => {
      mocks.drawerContentProps.push({ expanded, expandable, style, onExpandedChange });
      return h(
        "article",
        { "data-testid": "mock-drawer-content", style },
        h("aside", { "data-testid": "mock-expand-controls" }, expandControls),
        children,
      );
    },
    DrawerClose: ({ children }: { children?: ReactNode }) => h("div", null, children),
    DrawerHeader: ({ children }: { children?: ReactNode }) => h("header", null, children),
    DrawerTitle: ({ children }: { children?: ReactNode }) => h("h2", null, children),
    DrawerDescription: ({ children }: { children?: ReactNode }) => h("div", null, children),
  };
});

import {
  DOCUMENT_DIFF_UNAVAILABLE_COPY,
  DocumentDiffDrawerContent,
  DocumentDiffDrawerStack,
  documentDiffShownSide,
} from "@/components/document-diff-drawer-stack";
import { UNC_REF_DRAWER_COPY } from "@/components/unc-ref-state";
import { MemoryChangeFieldDiffs } from "@/components/memory-change-review";
import { MemoryPreviewDrawer } from "@/components/memory-preview-drawer";
import type { DirectMemoryChange, StageMemoryChange } from "@/lib/task-memory-changes";

const { MemoryChangeReview } = await vi.importActual<
  typeof import("@/components/memory-change-review")
>("@/components/memory-change-review");

const proposalEntry: DrawerEntryFixture = {
  projectId: "project-1",
  taskId: "task-1",
  target: { kind: "proposal_diff", proposalRef: "unc://docs/document/7/proposal/3" },
  resultAttemptRef: "unc://docs/result/4-2",
  expanded: false,
};

const revisionEntry: DrawerEntryFixture = {
  projectId: "project-1",
  taskId: "task-1",
  target: {
    kind: "revision_diff",
    documentRef: "unc://docs/document/7",
    fromRef: null,
    toRef: "unc://docs/document/7-1",
  },
  expanded: true,
};

function loaded(toRef: string, resultAttemptRef: string | null = null) {
  return {
    isPending: false,
    isError: false,
    data: {
      target: revisionEntry.target,
      resultAttemptRef,
      documentRef: "unc://docs/document/7",
      fromRef: null,
      toRef,
      document: {
        placement: "task",
        backing: "native",
        sourceTaskRef: "unc://docs/task/1",
      },
      to: { title: `Title ${toRef}` },
      fields: [],
    },
  };
}

/** A revision with a predecessor and a changed body: the switcher and Expand apply. */
function comparable(toRef: string) {
  const query = loaded(toRef);
  return {
    ...query,
    data: {
      ...query.data,
      fromRef: "unc://docs/document/7-1",
      from: { title: "Old title" },
      fields: [{ key: "body" }],
    },
  };
}

function notFound() {
  return Object.assign(new Error("secret database detail"), { data: { code: "NOT_FOUND" } });
}

function render() {
  return renderToStaticMarkup(createElement(DocumentDiffDrawerStack));
}

describe("DocumentDiffDrawerStack", () => {
  beforeEach(() => {
    mocks.queryInputs.length = 0;
    mocks.queryResults.length = 0;
    mocks.drawerProps.length = 0;
    mocks.drawerContentProps.length = 0;
    mocks.isNarrow = false;
    mocks.context = {
      stack: [],
      closeAt: vi.fn(),
      setExpandedAt: vi.fn(),
    };
  });

  it("renders nothing without a provider or open entries", () => {
    mocks.context = null;
    expect(render()).toBe("");

    mocks.context = { stack: [], closeAt: vi.fn(), setExpandedAt: vi.fn() };
    expect(render()).toBe("");
  });

  it("dispatches a memory entry without querying document.diff and retains expand/close", () => {
    if (!mocks.context) throw new Error("context fixture missing");
    mocks.context.stack = [
      {
        projectId: "p",
        taskId: "t",
        target: { kind: "memory_diff", seq: 7 },
        expanded: true,
      },
    ];
    const html = render();
    expect(html).toContain('data-memory-seq="7"');
    expect(html).not.toContain("content-mode-");
    expect(mocks.queryInputs).toEqual([]);
    expect(mocks.drawerContentProps[0]).toMatchObject({
      expanded: true,
      style: { maxWidth: "min(96vw, 1500px)" },
    });
    mocks.drawerProps[0]?.onOpenChange?.(false);
    mocks.drawerContentProps[0]?.onExpandedChange?.(false);
    expect(mocks.context.closeAt).toHaveBeenCalledWith(0);
    expect(mocks.context.setExpandedAt).toHaveBeenCalledWith(0, false);
  });

  it("starts the collapsed memory drawer on Changes, between Old and New", () => {
    if (!mocks.context) throw new Error("context fixture missing");
    mocks.context.stack = [
      {
        projectId: "p",
        taskId: "t",
        target: { kind: "memory_diff", seq: 7 },
        expanded: false,
      },
    ];
    const html = render();
    // The review renders the header, so the stack hands it the mode and its setter.
    expect(html).toContain('data-mode="changes"');
    expect(html).toContain('data-mode-switchable="true"');
    expect(html).not.toContain('data-slot="ref-header"');
    expect(html).not.toContain('data-testid="comment-bar"');
    expect(mocks.queryInputs).toEqual([]);
  });

  it("applies the selected memory mode to all recorded changed fields, including scalars", () => {
    const change: DirectMemoryChange = {
      source: "changelog",
      id: "change",
      changelogId: "change",
      seq: 7,
      op: "update",
      status: "applied",
      title: "Memory",
      updatedAt: new Date(),
      before: {
        description: "Old description",
        content: "Old body",
        kind: "entity",
        visibility: 1,
      },
      after: { description: "New description", content: "New body", kind: "flow", visibility: 2 },
    };
    const renderMode = (mode: "old" | "changes" | "new", expanded = false) =>
      renderToStaticMarkup(
        createElement(MemoryChangeFieldDiffs, { changes: [change], mode, expanded }),
      );
    const old = renderMode("old");
    const fresh = renderMode("new");
    const changes = renderMode("changes");
    for (const [before, after] of [
      ["Old description", "New description"],
      ["Old body", "New body"],
      ["entity", "flow"],
      ["Worker", "Coordinator"],
    ]) {
      expect(old).toContain(before);
      expect(old).not.toContain(after);
      expect(fresh).toContain(after);
      expect(fresh).not.toContain(before);
      expect(changes).toContain(`${before} → ${after}`);
    }
    expect([...old.matchAll(/data-view="before"/g)]).toHaveLength(4);
    expect([...fresh.matchAll(/data-view="after"/g)]).toHaveLength(4);
    expect([...changes.matchAll(/data-view="diff"/g)]).toHaveLength(4);
    expect([...renderMode("old", true).matchAll(/data-view="lines"/g)]).toHaveLength(4);
  });

  it("mounts one shared provider and stack around the app drawer consumers", () => {
    const source = readFileSync(new URL("../../src/app/(app)/layout.tsx", import.meta.url), "utf8");
    const providerOpen = source.indexOf("<DocumentDiffDrawerProvider>");
    const stack = source.indexOf("<DocumentDiffDrawerStack />");
    const providerClose = source.indexOf("</DocumentDiffDrawerProvider>");

    expect(providerOpen).toBeGreaterThan(-1);
    expect(stack).toBeGreaterThan(providerOpen);
    expect(providerClose).toBeGreaterThan(stack);
    expect(source.match(/<DocumentDiffDrawerProvider>/g)).toHaveLength(1);
    expect(source.match(/<DocumentDiffDrawerStack \/>/g)).toHaveLength(1);
  });

  it("queries proposal diffs with the exact target and Result attempt", () => {
    if (!mocks.context) throw new Error("context fixture missing");
    mocks.context.stack = [proposalEntry];
    mocks.queryResults.push(loaded("unc://docs/document/7/proposal/3"));

    render();

    expect(mocks.queryInputs).toEqual([
      {
        projectId: "project-1",
        taskId: "task-1",
        target: proposalEntry.target,
        resultAttemptRef: "unc://docs/result/4-2",
      },
    ]);
  });

  it("preserves exact null-to-revision refs and does not invent Result context", () => {
    if (!mocks.context) throw new Error("context fixture missing");
    mocks.context.stack = [revisionEntry];
    mocks.queryResults.push(loaded("unc://docs/document/7-1"));
    const html = render();

    expect(mocks.queryInputs).toEqual([
      {
        projectId: "project-1",
        taskId: "task-1",
        target: revisionEntry.target,
      },
    ]);
    // The header names the exact revision shown, never the bare document.
    expect(html).toContain("<h2>Title unc://docs/document/7-1</h2>");
    expect(html).toContain("Document revision changes");
    expect(html).not.toContain("empty");
    expect(html).not.toContain("unc://docs/task/1");
    expect(html).not.toContain(">native<");
    expect(html).not.toContain(">library<");
    expect(html).not.toContain("→");
    expect(html).toContain('data-copy-ref="unc://docs/document/7-1"');
    expect(html).not.toContain('data-copy-ref="unc://docs/document/7"');
    expect(html).not.toContain("Copy document ref");
  });

  it("shows no Result attempt ref in the header of a Result proposal review", () => {
    if (!mocks.context) throw new Error("context fixture missing");
    mocks.context.stack = [proposalEntry];
    const proposal = loaded("unc://docs/document/7/proposal/3", "unc://docs/result/4-2");
    mocks.queryResults.push({
      ...proposal,
      data: { ...proposal.data, target: proposalEntry.target },
    });
    const html = render();
    expect(html).not.toContain("unc://docs/result/4-2");
    expect(html).not.toContain(">proposal<");
    expect(html).toContain('data-copy-ref="unc://docs/document/7/proposal/3"');
    expect(html).toContain("Proposed document changes");
  });

  it("names the requested proposal ref while the diff loads and after it fails", () => {
    if (!mocks.context) throw new Error("context fixture missing");
    mocks.context.stack = [proposalEntry];
    const proposalRef = 'data-copy-ref="unc://docs/document/7/proposal/3"';
    for (const result of [
      { isPending: true, isError: false },
      { isPending: false, isError: true, error: notFound() },
      { isPending: false, isError: true, error: new Error("secret database detail") },
    ]) {
      mocks.queryInputs.length = 0;
      mocks.queryResults.length = 0;
      mocks.queryResults.push(result);
      expect(render()).toContain(proposalRef);
    }
    // A revision review names the exact revision it was opened for.
    mocks.queryInputs.length = 0;
    mocks.queryResults.length = 0;
    mocks.context.stack = [revisionEntry];
    mocks.queryResults.push({ isPending: true, isError: false });
    expect(render()).toContain('data-copy-ref="unc://docs/document/7-1"');
  });

  it("keeps stacked drawers independent and addresses close and expand by index", () => {
    if (!mocks.context) throw new Error("context fixture missing");
    mocks.context.stack = [proposalEntry, revisionEntry];
    mocks.queryResults.push(
      loaded("unc://docs/document/7/proposal/3"),
      loaded("unc://docs/document/7-1"),
    );
    const html = render();

    expect(html.match(/data-testid="mock-drawer"/g) ?? []).toHaveLength(2);
    expect(mocks.queryInputs).toHaveLength(2);

    mocks.drawerProps[0]?.onOpenChange?.(false);
    mocks.drawerContentProps[1]?.onExpandedChange?.(false);
    expect(mocks.context.closeAt).toHaveBeenCalledWith(0);
    expect(mocks.context.setExpandedAt).toHaveBeenCalledWith(1, false);
  });

  it("uses the wide review layout only when expanded and caps narrow screens", () => {
    if (!mocks.context) throw new Error("context fixture missing");
    mocks.context.stack = [revisionEntry];
    mocks.queryResults.push(comparable("unc://docs/document/7-2"));
    const html = render();
    expect(mocks.drawerContentProps[0]).toMatchObject({
      expanded: true,
      style: { maxWidth: "min(96vw, 1500px)" },
    });
    // A plain icon button, like every other drawer's expand.
    expect(html).toMatch(/<button[^>]*aria-label="Collapse drawer"[^>]*data-slot="drawer-expand"/);
    expect(html).not.toContain("ref-header-label");

    mocks.drawerContentProps.length = 0;
    mocks.queryInputs.length = 0;
    mocks.queryResults.push(loaded("unc://docs/document/7-1"));
    mocks.isNarrow = true;
    render();
    expect(mocks.drawerContentProps[0]?.style).toEqual({ maxWidth: "100vw" });
  });

  it("shows a source-neutral unavailable state for NOT_FOUND and neutral copy for other failures", () => {
    if (!mocks.context) throw new Error("context fixture missing");
    mocks.context.stack = [proposalEntry];
    mocks.queryResults.push({ isPending: false, isError: true, error: notFound() });
    const html = render();

    expect(html).toContain(DOCUMENT_DIFF_UNAVAILABLE_COPY);
    expect(html).not.toContain("secret database detail");
    expect(html).not.toMatch(/latest/i);

    mocks.queryInputs.length = 0;
    mocks.queryResults.length = 0;
    mocks.queryResults.push({
      isPending: false,
      isError: true,
      error: new Error("secret database detail"),
    });
    const failed = render();
    expect(failed).toContain(UNC_REF_DRAWER_COPY.error);
    expect(failed).not.toContain(DOCUMENT_DIFF_UNAVAILABLE_COPY);
    expect(failed).not.toContain("secret database detail");
    expect(failed).toContain('data-testid="document-diff-retry"');
  });

  it("offers the mode switcher and Expand only when there is something to compare", () => {
    if (!mocks.context) throw new Error("context fixture missing");
    mocks.context.stack = [{ ...proposalEntry, expanded: false }];
    mocks.queryResults.push(comparable("unc://docs/document/7-2"));
    const html = render();
    expect(html).toMatch(
      /data-slot="ref-header-view"><div[^>]*aria-label="Content view".*data-testid="content-mode-new"/,
    );
    expect(html).toMatch(
      /data-testid="content-mode-new"[^>]*aria-selected="true"|aria-selected="true"[^>]*data-testid="content-mode-new"/,
    );
    expect(html).toMatch(/aria-label="Expand drawer"[^>]*data-slot="drawer-expand"/);
    expect(html).not.toContain("ref-header-label");
    expect(mocks.drawerContentProps[0]).toMatchObject({ expanded: false });

    // A new document has nothing to diff against: no switcher, no Expand, and
    // an expanded entry renders collapsed.
    mocks.drawerContentProps.length = 0;
    mocks.queryInputs.length = 0;
    mocks.queryResults.length = 0;
    mocks.context.stack = [revisionEntry];
    mocks.queryResults.push(loaded("unc://docs/document/7-1"));
    const created = render();
    expect(created).not.toContain("content-mode-");
    expect(created).not.toContain('data-slot="drawer-expand"');
    expect(created).toContain('data-copy-ref="unc://docs/document/7-1"');
    expect(mocks.drawerContentProps[0]).toMatchObject({ expanded: false });
  });

  it("opens on New and refuses expand and collapse while the body holds an upload", () => {
    if (!mocks.context) throw new Error("context fixture missing");
    mocks.reviewProps.length = 0;
    mocks.context.stack = [{ ...proposalEntry, expanded: false }];
    mocks.queryResults.push(comparable("unc://docs/document/7-2"));
    render();
    const review = mocks.reviewProps[0];
    if (!review) throw new Error("review not rendered");
    expect(review.mode).toBe("new");

    review.switchGuardRef.current = () => true;
    mocks.drawerContentProps[0]?.onExpandedChange?.(true);
    expect(mocks.context.setExpandedAt).not.toHaveBeenCalled();

    review.switchGuardRef.current = () => false;
    mocks.drawerContentProps[0]?.onExpandedChange?.(true);
    expect(mocks.context.setExpandedAt).toHaveBeenCalledExactlyOnceWith(0, true);

    // A reveal the body asks for is its own decision, already past the gate.
    review.switchGuardRef.current = () => true;
    review.onRequestView({ expanded: false, mode: "new" });
    expect(mocks.context.setExpandedAt).toHaveBeenLastCalledWith(0, false);
  });

  it("renders the host fallback instead of the drawer when the read answers NOT_FOUND", () => {
    mocks.queryResults.push({ isPending: false, isError: true, error: notFound() });
    const html = renderToStaticMarkup(
      createElement(DocumentDiffDrawerContent, {
        projectId: "project-1",
        taskId: "task-1",
        target: {
          kind: "revision_diff",
          documentRef: "unc://docs/document/7",
          fromRef: null,
          toRef: "unc://docs/document/7-1",
        },
        expanded: false,
        onExpandedChange: vi.fn(),
        onClose: vi.fn(),
        onUnavailable: createElement("p", { "data-testid": "read-only-revision" }),
      }),
    );
    expect(html).toBe('<p data-testid="read-only-revision"></p>');
    expect(mocks.drawerContentProps).toEqual([]);
  });

  it("names the side Old shows by the revision it came from, every other view by its target", () => {
    const diff = comparable("unc://docs/document/7-2").data;
    expect(documentDiffShownSide(diff, { comparable: true, expanded: false, mode: "old" })).toEqual(
      { title: "Old title", ref: "unc://docs/document/7-1" },
    );
    for (const view of [
      { comparable: true, expanded: false, mode: "changes" },
      { comparable: true, expanded: false, mode: "new" },
      // Expanded is the line diff, whatever mode the collapsed body last showed.
      { comparable: true, expanded: true, mode: "old" },
      // Nothing to compare: there is no Old to show.
      { comparable: false, expanded: false, mode: "old" },
    ] as const) {
      expect(documentDiffShownSide(diff, view)).toEqual({
        title: "Title unc://docs/document/7-2",
        ref: "unc://docs/document/7-2",
      });
    }
  });

  it("keeps one header above the review in loading, unavailable and failed states", () => {
    if (!mocks.context) throw new Error("context fixture missing");
    mocks.context.stack = [proposalEntry];
    mocks.queryResults.push({ isPending: true, isError: false });
    const headers = (html: string) => html.match(/data-slot="ref-header"/g)?.length ?? 0;
    const loading = render();
    expect(headers(loading)).toBe(1);
    expect(loading).toMatch(/data-slot="ref-header-kind"[^>]*>.*?<h2>Document<\/h2>/);
    expect(loading).not.toContain('data-slot="drawer-expand"');

    mocks.queryInputs.length = 0;
    mocks.queryResults.length = 0;
    mocks.queryResults.push({ isPending: false, isError: true, error: notFound() });
    const missing = render();
    expect(headers(missing)).toBe(1);
    expect(missing).toMatch(
      new RegExp(
        `data-slot="ref-header"[\\s\\S]*${DOCUMENT_DIFF_UNAVAILABLE_COPY}[\\s\\S]*</header>`,
      ),
    );
  });
});

describe("MemoryChangeReview header", () => {
  const change: DirectMemoryChange = {
    source: "changelog",
    id: "change",
    changelogId: "change",
    seq: 7,
    op: "update",
    status: "applied",
    title: "Release checklist",
    updatedAt: new Date(),
    before: { description: "Old", content: "Old body", kind: "entity", visibility: 1 },
    after: { description: "New", content: "New body", kind: "flow", visibility: 1 },
  };
  const entry = (expanded = false) => ({
    projectId: "p",
    taskId: "t",
    target: { kind: "memory_diff" as const, seq: 7 },
    expanded,
  });
  const renderReview = (
    data: object | undefined,
    { expanded = false, onModeChange = vi.fn() as ((mode: string) => void) | undefined } = {},
  ) => {
    mocks.memoryQuery = {
      isPending: data === undefined,
      isError: false,
      data,
      refetch: vi.fn(),
    };
    return renderToStaticMarkup(
      createElement(MemoryChangeReview, { entry: entry(expanded), mode: "changes", onModeChange }),
    );
  };

  beforeEach(() => {
    mocks.routeProjectId = "p";
    mocks.liveMemory = { seq: 7 };
    mocks.liveMemoryInputs.length = 0;
  });

  it("titles the memory, names an applied one by ref and lays out its facts", () => {
    const html = renderReview({
      changes: [change],
      managerRepairRequired: false,
      waitingForRuntime: true,
      applying: true,
    });
    expect(html).toMatch(/data-slot="ref-header-kind"[^>]*>.*?Memory/);
    expect(html).toContain("<h2>Release checklist</h2>");
    expect(html).toContain('data-copy-ref="memory://7"');
    expect(html).toContain('<span class="chip">applied</span>');
    expect(html).toContain('<span role="status">Waiting for runtime…</span>');
    expect(html).toContain('<span role="status">Applying…</span>');
    expect(html).toContain("base → proposal");
    expect(
      [...html.matchAll(/data-testid="content-mode-(.*?)"/g)].map((match) => match[1]),
    ).toEqual(["old", "changes", "new"]);
    expect(html).toMatch(/aria-selected="true"[^>]*data-testid="content-mode-changes"/);
  });

  it("names no ref for a memory not applied or not in the reader's project", () => {
    const pending = renderReview({ changes: [{ ...change, status: "pending" }] });
    expect(pending).not.toContain("data-copy-ref");
    mocks.routeProjectId = "other";
    expect(renderReview({ changes: [change] })).not.toContain("data-copy-ref");
  });

  it("names no ref once the shared memory is gone, nor while that is being checked", () => {
    mocks.liveMemory = null;
    const deleted = renderReview({ changes: [change] });
    expect(mocks.liveMemoryInputs).toEqual([{ projectId: "p", seq: 7 }]);
    expect(deleted).toContain("<h2>Release checklist</h2>");
    expect(deleted).not.toContain("data-copy-ref");
    expect(deleted).toContain('data-testid="memory-diff-field-content"');
    mocks.liveMemory = undefined;
    expect(renderReview({ changes: [change] })).not.toContain("data-copy-ref");
  });

  it("names no ref for a deleted memory or a create applied to goal staging", () => {
    const deleted = renderReview({
      changes: [
        {
          ...change,
          id: "delete",
          op: "delete",
          after: { description: null, content: null, kind: null },
        },
        change,
      ],
    });
    expect(deleted).toContain('<span class="chip">applied</span>');
    expect(deleted).not.toContain("data-copy-ref");

    const goalStaged: StageMemoryChange = {
      source: "stage",
      id: "stage:goal",
      stageId: "goal",
      ownerTaskId: "t",
      seq: 7,
      cycle: 1,
      op: "create",
      status: "applied",
      revision: 2,
      description: "Release checklist",
      title: "Release checklist",
      content: "Body",
      kindId: "kind",
      visibility: 1,
      kindName: "entity",
      baseDescription: null,
      baseContent: null,
      baseKindId: null,
      baseVisibility: null,
      baseKindName: null,
      appliedBaseDescription: null,
      appliedBaseContent: null,
      appliedBaseKindId: null,
      appliedBaseVisibility: null,
      appliedBaseKindName: null,
      appliedDescription: "Release checklist",
      appliedContent: "Body",
      appliedKindId: "kind",
      appliedVisibility: 1,
      appliedKindName: "entity",
      appliedVersion: "sgoal.2",
      conflict: null,
      conflictCurrentKindName: null,
      settleReason: "late_goal_contribution",
      settledAt: new Date(),
      origins: [],
      updatedAt: new Date(),
    };
    const staged = renderReview({ changes: [goalStaged] });
    expect(staged).toContain("Applied to goal staging.");
    expect(staged).not.toContain("data-copy-ref");
    // The same create applied to shared memory is named by its ref.
    expect(renderReview({ changes: [{ ...goalStaged, appliedVersion: "1" }] })).toContain(
      'data-copy-ref="memory://7"',
    );
  });

  it("offers the mode switcher collapsed only, and leaves repair to the manager", () => {
    const expanded = renderReview(
      { changes: [change], managerRepairRequired: true, waitingForRuntime: true },
      { expanded: true },
    );
    expect(expanded).not.toContain("content-mode-");
    expect(expanded).toContain("Manager repair required.");
    expect(expanded).not.toContain("Waiting for runtime…");
  });

  it("keeps the kind-only header while loading and Retry in the body when the read fails", () => {
    const loading = renderReview(undefined);
    expect(loading.match(/data-slot="ref-header"/g)).toHaveLength(1);
    expect(loading).toMatch(/data-slot="ref-header-kind"[^>]*>.*?<h2>Memory<\/h2>/);
    mocks.memoryQuery = { isPending: false, isError: true, refetch: vi.fn() };
    const failed = renderToStaticMarkup(
      createElement(MemoryChangeReview, { entry: entry(), mode: "changes" }),
    );
    const header = /<header[\s\S]*?<\/header>/.exec(failed)?.[0] ?? "";
    expect(header).toContain("This exact memory change cannot be read.");
    expect(header).not.toContain(">Retry<");
    expect(failed.slice(header.length)).toContain(">Retry<");
  });
});

describe("MemoryPreviewDrawer ref", () => {
  const stage = {
    stageId: "stage-1",
    seq: 9,
    op: "create",
    status: "applied",
    description: "Validate tRPC inputs with Zod",
    content: "Every procedure declares a Zod schema.",
    kindId: "k",
    visibility: 0,
    updatedAt: new Date(0),
  };
  const preview = (stageId?: string) =>
    renderToStaticMarkup(
      createElement(MemoryPreviewDrawer, {
        projectId: "p",
        seq: 9,
        stageId,
        open: true,
        onClose: vi.fn(),
      }),
    );

  beforeEach(() => {
    mocks.routeProjectId = "p";
    mocks.liveMemoryInputs.length = 0;
  });

  it("names an applied stage by its ref only while the shared memory resolves", () => {
    mocks.stagedMemory = stage;
    // Applied only to a goal's staging, or deleted since: the shared read is empty.
    mocks.liveMemory = null;
    const goalOnly = preview("stage-1");
    expect(mocks.liveMemoryInputs).toEqual([{ projectId: "p", seq: 9 }]);
    expect(goalOnly).toContain("Validate tRPC inputs with Zod");
    expect(goalOnly).not.toContain("data-copy-ref");

    mocks.liveMemory = { ...stage, id: "m9" };
    expect(preview("stage-1")).toContain('data-copy-ref="memory://9"');
  });

  it("does not read shared memory for a pending stage, which has no ref", () => {
    mocks.stagedMemory = { ...stage, status: "pending" };
    mocks.liveMemory = { ...stage, id: "m9" };
    const html = preview("stage-1");
    expect(mocks.liveMemoryInputs).toEqual([]);
    expect(html).not.toContain("data-copy-ref");
  });
});
