import { toast } from "sonner";
import { readFileSync } from "node:fs";
import ts from "@typescript/typescript6";
import {
  Children,
  isValidElement,
  type ChangeEvent,
  type ReactElement,
  type ReactNode,
} from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@/server/trpc/router";
import { beforeEach, describe, expect, it, vi } from "vitest";

type ChannelList = inferRouterOutputs<AppRouter>["task"]["channels"]["list"];
const sidebarHooks = await vi.hoisted(async () =>
  (await import("../helpers/shallow-hooks")).shallowHooks(),
);
const channelRpc = vi.hoisted(() => ({
  data: undefined as ChannelList | undefined,
  query: vi.fn(),
  invalidate: vi.fn(),
  detach: vi.fn(),
  onDetach: undefined as
    | { onError: (error: Error, variables: { taskId: string; channelId: string }) => void }
    | undefined,
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useState: sidebarHooks.hooks.useState,
  useRef: sidebarHooks.hooks.useRef,
}));
vi.mock("@/components/providers", async (original) => {
  const actual = await original<typeof import("@/components/providers")>();
  const overrides = {
    channels: {
      list: {
        useQuery: (input: { taskId: string }) => {
          channelRpc.query(input);
          return { data: channelRpc.data };
        },
      },
    },
    detachChannel: {
      useMutation: (options: NonNullable<typeof channelRpc.onDetach>) => {
        channelRpc.onDetach = options;
        return { mutate: channelRpc.detach, isPending: false };
      },
    },
  };
  return {
    ...actual,
    trpc: new Proxy(actual.trpc, {
      get(target, prop) {
        if (prop === "useUtils")
          return () => ({ task: { channels: { list: { invalidate: channelRpc.invalidate } } } });
        if (prop === "task") {
          return new Proxy(target.task, {
            get(task, key) {
              return Object.hasOwn(overrides, key)
                ? overrides[key as keyof typeof overrides]
                : (Reflect.get(task, key) as object | undefined);
            },
          });
        }
        return Reflect.get(target, prop) as object | undefined;
      },
    }),
  };
});

const drawer = vi.hoisted(() => ({
  value: null as null | {
    openMemoryDiff: ReturnType<typeof vi.fn>;
    openDocumentProposalDiff: ReturnType<typeof vi.fn>;
    openDocumentRevisionDiff: ReturnType<typeof vi.fn>;
  },
}));

const pointer = vi.hoisted(() => ({ coarse: false }));
vi.mock("@/components/ui/tooltip", async (original) => ({
  ...(await original<typeof import("@/components/ui/tooltip")>()),
  useCoarsePointer: () => pointer.coarse,
}));

vi.mock("@/contexts/document-diff-drawer", () => ({
  useDocumentDiffDrawer: () => drawer.value,
}));

import {
  artifactDrawerTarget,
  SidebarDocumentsSection,
  SidebarFileArtifactsSection,
  SidebarSubtaskArtifactRows,
  type SidebarArtifact,
  shortSidebarDocumentRef,
  sidebarDocumentBadge,
  type SidebarDocumentItem,
} from "@/components/app-sidebar-right";
import { TaskChannelsSection } from "@/components/task-channels-section";
import { SidebarMemoriesSection } from "@/components/task-memory-changes";
import { FoldedRows, SectionMoreRow } from "@/components/sidebar-section-more-row";
import type { DirectMemoryChange, TaskMemoryChangeSummary } from "@/lib/task-memory-changes";
import { DocumentLink } from "@/components/document-link";
import { SidebarChangeRowContent } from "@/components/sidebar-change-row";
import { Tooltip } from "@/components/ui/tooltip";

interface TestElementProps {
  ref?: (node: HTMLLIElement | null) => void;
  children?: ReactNode;
  disabled?: boolean;
  onChange?: (event: ChangeEvent<HTMLInputElement>) => void;
  onSubmit?: (event: { preventDefault: () => void }) => void;
  "aria-label"?: string;
  role?: string;
  onClick?: () => void;
  target?: {
    projectId: string;
    documentId: string;
    revisionId?: string;
    actingTaskId?: string;
  };
  "data-testid"?: string;
  hiddenCount?: number;
  noun?: string;
  open?: boolean;
  onToggle?: () => void;
  render?: ReactNode;
}

/** An element's children plus a `render` element (a tooltip trigger's row). */
function descendants(element: ReactElement<TestElementProps>): ReactNode[] {
  const { children, render } = element.props;
  return isValidElement(render) ? [render, children] : [children];
}

function findAllElements(
  node: ReactNode,
  predicate: (element: ReactElement<TestElementProps>) => boolean,
): ReactElement<TestElementProps>[] {
  const found: ReactElement<TestElementProps>[] = [];
  for (const child of Children.toArray(node)) {
    if (!isValidElement(child)) continue;
    const element = child as ReactElement<TestElementProps>;
    if (predicate(element)) found.push(element);
    found.push(...findAllElements(descendants(element), predicate));
  }
  return found;
}

function findElement(
  node: ReactNode,
  predicate: (element: ReactElement<TestElementProps>) => boolean,
): ReactElement<TestElementProps> | undefined {
  for (const child of Children.toArray(node)) {
    if (!isValidElement(child)) continue;
    const element = child as ReactElement<TestElementProps>;
    if (predicate(element)) return element;
    const nested = findElement(descendants(element), predicate);
    if (nested) return nested;
  }
  return undefined;
}

function item(
  target: SidebarDocumentItem["target"],
  overrides: Partial<Omit<SidebarDocumentItem, "target">> = {},
): SidebarDocumentItem {
  return {
    documentRef: "unc://docs/document/7",
    projectId: "source-project",
    title: "Design notes",
    kind: "notes",
    status: "updated",
    target,
    ...overrides,
  };
}

function section(documents: SidebarDocumentItem[] | undefined) {
  return SidebarDocumentsSection({
    projectId: "task-project",
    taskId: "task-1",
    documents,
  });
}

function row(tree: ReactNode, ref = "unc://docs/document/7") {
  const found = findElement(
    tree,
    (element) => element.props["data-testid"] === `sidebar-document-${ref}`,
  );
  if (!found) throw new Error("document row missing");
  return found;
}

describe("right sidebar documents", () => {
  beforeEach(() => {
    drawer.value = {
      openMemoryDiff: vi.fn(),
      openDocumentProposalDiff: vi.fn(),
      openDocumentRevisionDiff: vi.fn(),
    };
  });

  it("opens a cross-project approved revision without leaking the host task authority", () => {
    const tree = section([
      item({
        kind: "revision",
        documentId: "document-id",
        revisionId: "revision-id",
        ref: "unc://docs/document/7-4",
      }),
    ]);
    const revision = row(tree);

    expect(revision.type).toBe(DocumentLink);
    expect(revision.props.target).toEqual({
      projectId: "source-project",
      documentId: "document-id",
      revisionId: "revision-id",
    });
  });

  it("carries same-project task authority to the approved revision", () => {
    const tree = section([
      item(
        {
          kind: "revision",
          documentId: "document-id",
          revisionId: "revision-id",
          ref: "unc://docs/document/7-4",
        },
        { projectId: "task-project" },
      ),
    ]);

    expect(row(tree).props.target).toEqual({
      projectId: "task-project",
      documentId: "document-id",
      revisionId: "revision-id",
      actingTaskId: "task-1",
    });
  });

  it("dispatches a proposal row to its exact proposal ref", () => {
    const proposalRef = "unc://docs/document/7/proposal/3";
    const proposal = row(section([item({ kind: "proposal_diff", proposalRef })]));

    proposal.props.onClick?.();

    expect(drawer.value?.openDocumentProposalDiff).toHaveBeenCalledWith({
      projectId: "task-project",
      taskId: "task-1",
      proposalRef,
    });
    expect(drawer.value?.openDocumentRevisionDiff).not.toHaveBeenCalled();
  });

  it("opens a staged goal head in the goal context without a global revision target", () => {
    const proposalRef = "unc://docs/document/7-4/proposal/9";
    const tree = SidebarDocumentsSection({
      projectId: "goal-project",
      taskId: "goal-task",
      documents: [item({ kind: "proposal_diff", proposalRef }, { status: "updated" })],
    });
    const staged = row(tree);
    expect(staged.type).toBe("button");
    expect(staged.props.target).toBeUndefined();
    staged.props.onClick?.();
    expect(drawer.value?.openDocumentProposalDiff).toHaveBeenCalledWith({
      projectId: "goal-project",
      taskId: "goal-task",
      proposalRef,
    });
    expect(drawer.value?.openDocumentRevisionDiff).not.toHaveBeenCalled();
  });

  it("mounts the documents section without excluding goal tasks", () => {
    const text = readFileSync(
      new URL("../../src/components/app-sidebar-right.tsx", import.meta.url),
      "utf8",
    );
    const source = ts.createSourceFile(
      "app-sidebar-right.tsx",
      text,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX,
    );
    const sections: ts.JsxSelfClosingElement[] = [];
    const visit = (node: ts.Node) => {
      if (
        ts.isJsxSelfClosingElement(node) &&
        node.tagName.getText(source) === "SidebarDocumentsSection"
      )
        sections.push(node);
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(sections).toHaveLength(1);
    for (const section of sections) {
      let parent = section.parent;
      while (!ts.isSourceFile(parent)) {
        if (
          ts.isBinaryExpression(parent) &&
          parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
        ) {
          expect(parent.left.getText(source)).not.toBe("!isGoal");
        }
        parent = parent.parent;
      }
    }
  });

  it("dispatches a revision comparison without replacing its null from ref", () => {
    const comparison = row(
      section([
        item({
          kind: "revision_diff",
          documentRef: "unc://docs/document/7",
          fromRef: null,
          toRef: "unc://docs/document/7-1",
        }),
      ]),
    );

    comparison.props.onClick?.();

    expect(drawer.value?.openDocumentRevisionDiff).toHaveBeenCalledWith({
      projectId: "task-project",
      taskId: "task-1",
      documentRef: "unc://docs/document/7",
      fromRef: null,
      toRef: "unc://docs/document/7-1",
    });
    expect(drawer.value?.openDocumentProposalDiff).not.toHaveBeenCalled();
  });

  it("disables diff rows when the shared drawer provider is unavailable", () => {
    drawer.value = null;
    const proposal = row(
      section([item({ kind: "proposal_diff", proposalRef: "unc://docs/document/7/proposal/3" })]),
    );

    expect(proposal.props.disabled).toBe(true);
    proposal.props.onClick?.();
  });

  it("does not mount a heading before the empty projection settles", () => {
    expect(section(undefined)).toBeNull();
    expect(section([])).toBeNull();
  });

  it("puts the #N id between badge and title and names the project in the row label", () => {
    const tree = section([
      item(
        { kind: "revision", documentId: "d7", revisionId: "r7", ref: "unc://docs/document/7-1" },
        { status: "updated" },
      ),
      item(
        { kind: "revision", documentId: "d7b", revisionId: "r7b", ref: "unc://ops/document/7-1" },
        { documentRef: "unc://ops/document/7", projectId: "ops-project", status: "created" },
      ),
    ]);
    // Two projects' document 7 share the visible id; the row label tells them apart.
    expect(row(tree).props["aria-label"]).toBe("Updated: Design notes · unc://docs/document/7");
    expect(row(tree, "unc://ops/document/7").props["aria-label"]).toBe(
      "Created: Design notes · unc://ops/document/7",
    );
    const contents = findAllElements(tree, (el) => el.type === SidebarChangeRowContent);
    expect(contents.map((el) => (el.props as { id?: string }).id)).toEqual(["#7", "#7"]);
    const first = contents[0];
    if (!first) throw new Error("document row content missing");
    // Badge, then the id, then the title — nothing trails it.
    const parts = Children.toArray(
      (
        SidebarChangeRowContent(
          first.props as Parameters<typeof SidebarChangeRowContent>[0],
        ) as ReactElement<{
          children: ReactNode;
        }>
      ).props.children,
    ).filter(isValidElement) as ReactElement<TestElementProps>[];
    expect(parts.map((part) => part.props.children)).toEqual([undefined, "#7", "Design notes"]);
  });

  it("keeps a document row one tap on touch: no tooltip takes the first tap", () => {
    const tree = () =>
      section([
        item({
          kind: "revision",
          documentId: "d7",
          revisionId: "r7",
          ref: "unc://docs/document/7-1",
        }),
      ]);
    const tooltipOf = (node: ReactNode) =>
      findElement(node, (el) => el.type === Tooltip) as ReactElement<{ disabled?: boolean }>;
    expect(tooltipOf(tree()).props.disabled).toBe(false);
    pointer.coarse = true;
    try {
      expect(tooltipOf(tree()).props.disabled).toBe(true);
      expect(row(tree()).props["aria-label"]).toBe("Updated: Design notes · unc://docs/document/7");
    } finally {
      pointer.coarse = false;
    }
  });

  it("labels server-owned row status and shortens only canonical document refs", () => {
    expect(sidebarDocumentBadge("attached")).toEqual({
      letter: "A",
      word: "Attached",
      tone: "inactive",
    });
    expect(sidebarDocumentBadge("created")).toEqual({
      letter: "N",
      word: "Created",
      tone: "active",
    });
    expect(sidebarDocumentBadge("updated")).toEqual({
      letter: "M",
      word: "Updated",
      tone: "attention",
    });
    expect(shortSidebarDocumentRef("unc://docs/document/7")).toBe("#7");
    expect(shortSidebarDocumentRef("malformed-ref")).toBe("malformed-ref");
  });
});

/** Checks one section's fold: its rows go through `FoldedRows` under `testId`,
 *  which shows the first five, hides exactly the rest, and reveals and
 *  collapses the tail on toggle. `rowKeys` name the rows in order. */
function expectFoldedSection(tree: ReactNode, testId: string, rowKeys: string[]) {
  const fold = findElement(
    tree,
    (element) => element.type === FoldedRows && element.props["testId" as never] === testId,
  ) as ReactElement<{ testId: string; children: ReactNode }> | undefined;
  if (!fold) throw new Error(`fold ${testId} missing`);
  const render = sidebarHooks.mount();
  const draw = () => render(() => FoldedRows(fold.props));
  // `FoldedRows` returns a fragment of the caller's rows.
  const keysOf = (node: ReactNode) =>
    Children.toArray((node as ReactElement<{ children: ReactNode }>).props.children)
      .filter(isValidElement)
      .filter((element) => element.type !== SectionMoreRow)
      .map((element) => {
        // Rows are named by what they render: a document row by its test id,
        // an artifact row by its artifact.
        // A document row is a tooltip whose trigger renders the row itself.
        const documentRow = findElement([element], (el) =>
          Boolean(el.props["data-testid"]?.startsWith("sidebar-document-")),
        );
        const props = element.props as { artifact?: { id: string } };
        return (
          documentRow?.props["data-testid"]?.replace("sidebar-document-", "") ?? props.artifact?.id
        );
      });
  const moreOf = (node: ReactNode) =>
    findElement(node, (element) => element.type === SectionMoreRow);
  const collapsed = draw();
  expect(keysOf(collapsed)).toEqual(rowKeys.slice(0, 5));
  expect(moreOf(collapsed)?.props).toMatchObject({
    testId,
    noun: "more",
    hiddenCount: rowKeys.length - 5,
    open: false,
  });
  moreOf(collapsed)?.props.onToggle?.();
  const expanded = draw();
  expect(keysOf(expanded)).toEqual(rowKeys);
  expect(moreOf(expanded)?.props).toMatchObject({ hiddenCount: rowKeys.length - 5, open: true });
  moreOf(expanded)?.props.onToggle?.();
  expect(keysOf(draw())).toEqual(rowKeys.slice(0, 5));
}

describe("right sidebar folds", () => {
  const ids = Array.from({ length: 7 }, (_, i) => `a${String(i)}`);
  const artifacts = (type: SidebarArtifact["type"]): SidebarArtifact[] =>
    ids.map((id) => ({
      id,
      type,
      title: id,
      prNumber: null,
      prUrl: null,
      refData: {},
      seq: null,
      agentId: null,
      createdAt: new Date(0),
    }));
  const links = { onSelect: vi.fn(), onOpenViewer: vi.fn(), gitProvider: null, repoUrl: null };

  it("folds Screenshots past five rows", () => {
    const tree = SidebarFileArtifactsSection({
      title: "Screenshots",
      foldTestId: "sidebar-screenshots-more",
      artifacts: artifacts("screenshot"),
      ...links,
    });
    expectFoldedSection(tree, "sidebar-screenshots-more", ids);
  });

  it("folds Files past five rows", () => {
    const tree = SidebarFileArtifactsSection({
      title: "Files",
      foldTestId: "sidebar-files-more",
      artifacts: artifacts("file"),
      ...links,
    });
    expectFoldedSection(tree, "sidebar-files-more", ids);
    expect(
      SidebarFileArtifactsSection({ title: "Files", foldTestId: "x", artifacts: [], ...links }),
    ).toBeNull();
  });

  it("folds the Task section's subtask rows past five", () => {
    const tree = SidebarSubtaskArtifactRows({
      projectId: "p",
      artifacts: artifacts("task"),
      onSelect: vi.fn(),
      gitProvider: null,
      repoUrl: null,
    });
    expectFoldedSection(tree, "sidebar-subtasks-more", ids);
  });

  it("folds Documents past five rows", () => {
    drawer.value = null;
    const refs = ids.map((_, i) => `unc://docs/document/${String(i + 1)}`);
    const tree = section(
      refs.map((documentRef) =>
        item({ kind: "proposal_diff", proposalRef: `${documentRef}-p` }, { documentRef }),
      ),
    );
    expectFoldedSection(tree, "sidebar-documents-more", refs);
  });
});

describe("right sidebar task rows", () => {
  it("open the shared drawer for what the row points at", () => {
    expect(artifactDrawerTarget({ type: "task", refData: { child_task_id: "c-1" } })).toEqual({
      kind: "task",
      taskId: "c-1",
    });
    expect(
      artifactDrawerTarget({
        type: "task",
        refData: { child_admission_id: "a-1", target_task_id: "t-2", target_project_id: "p-2" },
      }),
    ).toEqual({ kind: "task", taskId: "t-2", projectId: "p-2" });
    // The handoff drawer reads the target live, so even an unavailable row opens it.
    for (const refData of [
      { handoff_id: "h-1", target_task_id: "t-3", target_project_id: "p-3" } as Record<
        string,
        string
      >,
      { handoff_id: "h-1" },
    ]) {
      expect(artifactDrawerTarget({ type: "task", refData })).toEqual({
        kind: "handoff",
        handoffId: "h-1",
      });
    }
  });

  it("open nothing for a linked child missing either projected id", () => {
    for (const refData of [
      { child_admission_id: "a-1" } as Record<string, string>,
      { target_task_id: "t-2" },
      { target_project_id: "p-2" },
    ]) {
      expect(artifactDrawerTarget({ type: "task", refData })).toBeNull();
    }
  });
});

describe("right sidebar memories", () => {
  const change: DirectMemoryChange = {
    source: "changelog",
    id: "changelog:one",
    changelogId: "one",
    seq: 7,
    op: "update",
    status: "applied",
    title: "Memory title",
    updatedAt: new Date(),
    before: { content: "Old content" },
    after: { content: "New content" },
  };
  const folded = { expanded: false, onToggleExpanded: () => undefined };
  const rowsOf = (tree: ReactNode) =>
    findAllElements(tree, (element) =>
      (element.props["data-testid"] ?? "").startsWith("sidebar-memory-"),
    ).map((element) => element.props["data-testid"]);
  it("folds memories, not writes, past the section head behind a disclosure", () => {
    drawer.value = null;
    // Newest first: seqs 1-7, with older writes to 2, 5 and 6 interleaved across the head.
    const changes = [1, 2, 3, 2, 4, 5, 2, 6, 5, 7, 6].map((seq, i) => ({
      ...change,
      id: `changelog:${String(i)}`,
      seq,
    }));
    const onToggleExpanded = vi.fn();
    const collapsed = SidebarMemoriesSection({
      projectId: "p",
      taskId: "t",
      changes,
      expanded: false,
      onToggleExpanded,
    });
    expect(rowsOf(collapsed)).toEqual(
      [1, 2, 3, 4, 5].map((seq) => `sidebar-memory-${String(seq)}`),
    );
    const more = findElement(collapsed, (element) => element.type === SectionMoreRow);
    expect(more?.props).toMatchObject({
      testId: "sidebar-memories-more",
      noun: "more",
      hiddenCount: 2,
      open: false,
    });
    more?.props.onToggle?.();
    expect(onToggleExpanded).toHaveBeenCalledOnce();
    const expanded = SidebarMemoriesSection({
      projectId: "p",
      taskId: "t",
      changes,
      expanded: true,
      onToggleExpanded,
    });
    expect(rowsOf(expanded)).toEqual(
      [1, 2, 3, 4, 5, 6, 7].map((seq) => `sidebar-memory-${String(seq)}`),
    );
    expect(
      findElement(expanded, (element) => element.type === SectionMoreRow)?.props.hiddenCount,
    ).toBe(2);
  });
  it("omits empty sections and sends the namespaced identity to the shared drawer", () => {
    expect(
      SidebarMemoriesSection({ projectId: "p", taskId: "t", changes: [], ...folded }),
    ).toBeNull();
    drawer.value = {
      openMemoryDiff: vi.fn(),
      openDocumentProposalDiff: vi.fn(),
      openDocumentRevisionDiff: vi.fn(),
    };
    const tree = SidebarMemoriesSection({
      projectId: "p",
      taskId: "t",
      changes: [change],
      ...folded,
    });
    const found = findElement(
      tree,
      (element) => element.props["data-testid"] === "sidebar-memory-7",
    );
    expect(found).toBeDefined();
    found?.props.onClick?.();
    expect(drawer.value.openMemoryDiff).toHaveBeenCalledWith({
      projectId: "p",
      taskId: "t",
      target: { kind: "memory_diff", seq: 7 },
    });
    expect(findElement(tree, (element) => element.type === "h4")).toBeUndefined();
  });
  it("shows one row per memory with its combined op, effective title and status", () => {
    drawer.value = null;
    const write = (
      id: string,
      overrides: Partial<TaskMemoryChangeSummary>,
    ): TaskMemoryChangeSummary => ({
      source: "changelog",
      id: `changelog:${id}`,
      seq: 7,
      op: "update",
      status: "applied",
      title: id,
      updatedAt: new Date(),
      ...overrides,
    });
    const tree = SidebarMemoriesSection({
      projectId: "p",
      taskId: "t",
      changes: [
        write("edit2", { seq: 21, title: "Analytics v3" }),
        write("abandoned", { seq: 22, title: "Abandoned title", status: "discarded" }),
        write("edit1", { seq: 21, title: "Analytics v2" }),
        write("accepted", { seq: 22, title: "Accepted title" }),
        write("create", { seq: 21, title: "Analytics", op: "create" }),
        write("dropped2", { seq: 23, title: "Dropped", status: "discarded" }),
        write("dropped1", { seq: 23, title: "Dropped", status: "discarded" }),
      ],
      ...folded,
    });
    const rows = findAllElements(tree, (element) => element.type === "button");
    expect(rows.map((row) => row.props["aria-label"])).toEqual([
      "#21 Analytics v3 (applied)",
      "#22 Accepted title (applied)",
      "#23 Dropped (discarded)",
    ]);
    const contents = findAllElements(tree, (element) => element.type === SidebarChangeRowContent);
    expect(
      contents.map((row) => {
        const props = row.props as Parameters<typeof SidebarChangeRowContent>[0];
        return [props.badge.letter, props.discarded];
      }),
    ).toEqual([
      ["N", false],
      ["M", false],
      ["M", true],
    ]);
  });
  it("disables memory rows without the shared provider", () => {
    drawer.value = null;
    const tree = SidebarMemoriesSection({
      projectId: "p",
      taskId: "t",
      changes: [change],
      ...folded,
    });
    expect(findElement(tree, (element) => element.type === "button")?.props.disabled).toBe(true);
  });
});

describe("right sidebar Channels section", () => {
  const issueUrl = "https://github.com/example/project/issues/14";
  const mrUrl = "https://gitlab.com/example/project/-/merge_requests/14";
  const channel = { privacy: "public", status: "active", attachedByUserId: null } as const;
  const rows: ChannelList["channels"] = [
    {
      ...channel,
      id: "issue",
      provider: "github",
      kind: "issue_comment",
      label: "example/project #14",
      url: issueUrl,
      manual: true,
    },
    {
      ...channel,
      id: "mr",
      provider: "gitlab",
      kind: "pr_comment",
      label: "example/project #14",
      url: mrUrl,
      manual: false,
    },
  ];

  beforeEach(() => {
    sidebarHooks.dispose();
    vi.clearAllMocks();
    channelRpc.data = { channels: [] };
    channelRpc.onDetach = undefined;
  });

  it("omits the section until a channel is attached", () => {
    channelRpc.data = undefined;
    const render = sidebarHooks.mount();
    expect(render(() => TaskChannelsSection({ taskId: "task-1" }))).toBeNull();
    channelRpc.data = { channels: [] };
    expect(render(() => TaskChannelsSection({ taskId: "task-1" }))).toBeNull();
    expect(channelRpc.query).toHaveBeenCalledWith({ taskId: "task-1" });
  });

  it("shows projected forge labels and links, and only manual rows can detach", () => {
    channelRpc.data = { channels: rows };
    const tree = sidebarHooks.mount()(() => TaskChannelsSection({ taskId: "task-1" }));
    const html = renderToStaticMarkup(tree);
    expect(html).toContain(">Channels</h3>");
    expect(html).toContain(`href="${issueUrl}" title="Issue · example/project #14"`);
    expect(html).toContain(`href="${mrUrl}" title="MR · example/project #14"`);
    expect(html).not.toContain(">manual</span>");
    // Kind for screen readers, then the `#N` id before the path.
    expect(html).toContain(
      '<span class="sr-only">Issue</span><span class="shrink-0 font-mono text-12 text-t3">#14</span><span class="min-w-0 flex-1 truncate text-t1">example/project</span>',
    );
    expect(findElement(tree, (el) => el.type === "form")).toBeUndefined();
    const buttons = findAllElements(tree, (el) => el.type === "button");
    expect(buttons.map((el) => el.props["aria-label"])).toEqual(["Detach example/project #14"]);
    buttons[0]?.props.onClick?.();
    expect(channelRpc.detach).toHaveBeenCalledExactlyOnceWith({
      taskId: "task-1",
      channelId: "issue",
    });
  });

  it("refreshes a raced detach and removes the manual control when the roster returns the adopted row", () => {
    channelRpc.data = { channels: rows };
    const render = sidebarHooks.mount();
    const section = () => render(() => TaskChannelsSection({ taskId: "task-1" }));
    const detachButton = (tree: ReactNode) =>
      findElement(tree, (el) => el.props["aria-label"] === "Detach example/project #14");
    expect(detachButton(section())).toBeDefined();
    channelRpc.onDetach?.onError(new Error("channel_not_manual"), {
      taskId: "task-1",
      channelId: "issue",
    });
    expect(channelRpc.invalidate).toHaveBeenCalledExactlyOnceWith({ taskId: "task-1" });
    // Another tab's detach won: settled, so no refusal outlives the row.
    channelRpc.onDetach?.onError(new Error("channel_closed"), {
      taskId: "task-1",
      channelId: "issue",
    });
    expect(channelRpc.invalidate).toHaveBeenCalledTimes(2);
    expect(findElement(section(), (el) => el.props.role === "alert")).toBeUndefined();
    channelRpc.data = {
      channels: rows.map((row) => ({ ...row, manual: false })),
    };
    expect(detachButton(section())).toBeUndefined();
    expect(renderToStaticMarkup(section())).not.toContain("Detach");
  });

  it("draws a channel without a web URL as a static row that still names its kind", () => {
    const slack = { ...channel, provider: "slack", url: null, manual: false };
    channelRpc.data = {
      channels: [
        { ...slack, id: "thread", kind: "thread", label: "#eng thread" },
        { ...slack, id: "channel", kind: "channel", label: "#eng" },
        { ...slack, id: "dm", kind: "dm", label: "Slack DM" },
        { ...slack, id: "unknown", kind: "huddle", label: "Destination" },
        {
          ...slack,
          id: "webhook",
          provider: "outgoing_webhook",
          kind: "http_webhook",
          label: "Deploy notifier #42",
        },
        {
          ...channel,
          id: "forge",
          provider: "github",
          kind: "issue_comment",
          url: null,
          manual: false,
          label: "Issue/api #13",
        },
      ],
    };
    const tree = sidebarHooks.mount()(() => TaskChannelsSection({ taskId: "task-1" }));
    const html = renderToStaticMarkup(tree);
    const row = (id: string) =>
      renderToStaticMarkup(
        findElement(tree, (el) => el.props["data-testid"] === `task-channel-${id}`),
      );
    const staticRow = (title: string) =>
      `<span class="sb-row cursor-default hover:bg-transparent" title="${title}">`;
    expect(html).not.toContain("<a ");
    expect(row("thread")).toContain(staticRow("Slack thread · #eng thread"));
    expect(row("thread")).toContain('<span class="sr-only">Slack thread</span>');
    expect(row("thread")).toContain("lucide-message-square-text");
    expect(row("channel")).toContain(staticRow("Slack channel · #eng"));
    // A name that already is the kind is not announced twice.
    expect(row("dm")).toContain(staticRow("Slack DM"));
    expect(row("dm")).not.toContain("sr-only");
    // An unrecognized Slack kind is named neutrally, never as a thread.
    expect(row("unknown")).toContain(staticRow("huddle · Destination"));
    expect(row("unknown")).not.toContain("thread");
    // A webhook name ending in `#42` is a name, not a forge item number.
    expect(row("webhook")).toContain(staticRow("Webhook · Deploy notifier #42"));
    expect(row("webhook")).toContain(
      '<span class="min-w-0 flex-1 truncate text-t1">Deploy notifier #42</span>',
    );
    expect(row("webhook")).not.toContain("font-mono");
    expect(row("webhook")).toContain("lucide-webhook");
    expect(row("forge")).toContain(staticRow("Issue · Issue/api #13"));
    expect(row("forge")).toContain(
      '<span class="sr-only">Issue</span><span class="shrink-0 font-mono text-12 text-t3">#13</span>',
    );
  });

  it("reports a refused detach on the initiating row and clears it on retry", () => {
    channelRpc.data = { channels: rows };
    const render = sidebarHooks.mount();
    const section = () => render(() => TaskChannelsSection({ taskId: "task-1" }));
    const retry = () =>
      findElement(
        section(),
        (el) => el.props["aria-label"] === "Detach example/project #14",
      )?.props.onClick?.();
    const issue = findElement(section(), (el) => el.props["data-testid"] === "task-channel-issue");
    issue?.props.ref?.({
      isConnected: true,
      closest: () => null,
      getClientRects: () => [{ width: 20 }],
    } as object as HTMLLIElement);
    retry();
    channelRpc.onDetach?.onError(new Error("Could not reach the forge"), {
      taskId: "task-1",
      channelId: "issue",
    });
    const tree = section();
    const row = findElement(tree, (el) => el.props["data-testid"] === "task-channel-issue");
    expect(findElement(row, (el) => el.props.role === "alert")?.props.children).toBe(
      "Could not reach the forge",
    );
    expect(findAllElements(tree, (el) => el.props.role === "alert")).toHaveLength(1);
    expect(toast.error).not.toHaveBeenCalled();
    retry();
    expect(findAllElements(section(), (el) => el.props.role === "alert")).toHaveLength(0);
  });

  it("reports a late detach failure once as a toast if the row disappeared", () => {
    channelRpc.data = { channels: rows };
    const render = sidebarHooks.mount();
    const section = () => render(() => TaskChannelsSection({ taskId: "task-1" }));
    findElement(
      section(),
      (el) => el.props["aria-label"] === "Detach example/project #14",
    )?.props.onClick?.();
    const failure = channelRpc.onDetach;
    channelRpc.data = { channels: rows.filter((row) => row.id !== "issue") };
    section();
    failure?.onError(new Error("Could not reach the forge"), {
      taskId: "task-1",
      channelId: "issue",
    });
    expect(findAllElements(section(), (el) => el.props.role === "alert")).toHaveLength(0);
    expect(toast.error).toHaveBeenCalledExactlyOnceWith("Could not reach the forge");
  });
});
