import { QueryClient, QueryObserver, environmentManager } from "@tanstack/react-query";
import {
  clearDiffCommentScope,
  orderDiffComments,
  useScopeDiff,
  type DiffComment,
} from "@/components/diff-review/diff-review";
import type { DiffPaneProps } from "@/components/diff-review/diff-pane";
import type { ScopeDiff } from "@/lib/diff-snapshot";
import { CommitArtifactDrawerBody } from "@/components/commit-artifact-drawer-body";
import {
  SnapshotChip,
  SnapshotEmpty,
  SnapshotFileNotice,
  SnapshotImageCompare,
  displaySnapshotFile,
  snapshotPatchUrl,
} from "@/components/diff-review/snapshot-presentation";
import { SnapshotFileView } from "@/components/diff-review/snapshot-file-view";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DiffLineCounts } from "@/components/diff-review/file-meta";
import { describe, expect, it, vi } from "vitest";
import {
  FileTree,
  buildTree,
  fileCommentCount,
  filterDiffFiles,
} from "@/components/diff-review/file-tree";
import { layoutRail } from "@/components/comments/anchor-geometry";
import { parseDiffFiles } from "@/lib/diff-tokenize";
import { type DiffFileLike } from "@/components/diff-review/file-meta";

describe("diff-file-tree", () => {
  /**
   * File-tree construction for the review surface.
   *
   * The collapse rule carries the weight here: paths in this repo nest five or
   * six levels before anything branches, so an uncollapsed tree is mostly spacer
   * rows with one child each.
   */

  function file(path: string, extra: Partial<DiffFileLike> = {}): DiffFileLike {
    return { path, kind: "modified", additions: 1, deletions: 0, ...extra };
  }

  /** Flatten to `depth:name` lines, which is what the rows actually render. */
  function outline(nodes: ReturnType<typeof buildTree>, depth = 0): string[] {
    return nodes.flatMap((n) =>
      n.kind === "dir"
        ? [`${" ".repeat(depth)}${n.name}/`, ...outline(n.children, depth + 1)]
        : [`${" ".repeat(depth)}${n.name}`],
    );
  }

  it("filters paths and rename origins without changing source order", () => {
    const files = [file("app/New.ts", { oldPath: "legacy/Old.ts" }), file("docs/guide.md")];
    expect(filterDiffFiles(files, " APP/NEW ")).toEqual([files[0]]);
    expect(filterDiffFiles(files, "OLD.ts")).toEqual([files[0]]);
    expect(filterDiffFiles(files, "missing")).toEqual([]);
    expect(filterDiffFiles(files, "")).toBe(files);
  });

  it("renders only known nonzero textual line counts", () => {
    const render = (extra: Partial<DiffFileLike>) =>
      renderToStaticMarkup(createElement(DiffLineCounts, { file: file("a.ts", extra) }));
    expect(render({ additions: 12, deletions: 3 })).toContain("+12");
    expect(render({ additions: 12, deletions: 3 })).toContain("−3");
    expect(render({ additions: undefined })).toBe("");
    expect(render({ binary: true })).toBe("");
    expect(render({ additions: 0, deletions: 0 })).toBe("");
  });

  it("combines side-path counts for renames without doubling identical paths", () => {
    const counts = new Map([
      ["legacy/Old.ts", 2],
      ["app/New.ts", 3],
    ]);
    expect(fileCommentCount(file("app/New.ts", { oldPath: "legacy/Old.ts" }), counts)).toBe(5);
    expect(fileCommentCount(file("app/New.ts", { oldPath: "app/New.ts" }), counts)).toBe(3);
    expect(fileCommentCount(file("missing.ts"), counts)).toBe(0);
    const html = renderToStaticMarkup(
      createElement(FileTree, {
        files: [file("app/New.ts", { oldPath: "legacy/Old.ts" })],
        commentCounts: counts,
        selected: "app/New.ts",
        onSelect: vi.fn(),
      }),
    );
    expect(html).toContain('data-comment-count="5"');
    expect(html).not.toContain("dot attention");
    expect(html).toContain('data-testid="diff-file-tree-viewport"');
  });

  it("docks file anchors, counting offscreen files rather than their comment totals", () => {
    const files = [file("above.ts"), file("visible.ts"), file("below.ts")];
    const counts = new Map([
      ["above.ts", 9],
      ["visible.ts", 3],
      ["below.ts", 5],
    ]);
    const anchors = files.map((entry, i) => ({
      id: entry.path,
      top: i * 100,
      bottom: i * 100 + 32,
      face: String(fileCommentCount(entry, counts)),
    }));
    const layout = layoutRail({ anchors, viewport: { top: 60, bottom: 200 } });
    expect(layout.above).toEqual(["above.ts"]);
    expect(layout.below).toEqual(["below.ts"]);
    expect(layout.pins.map((pin) => pin.id)).toEqual(["visible.ts"]);
    expect(layout.above.length + layout.below.length).toBe(2);
  });

  it("orders navigator comments across files and lines and clears only the active scope", () => {
    const draft = (
      id: string,
      path: string,
      line: number,
      scopeKey = "commit:one",
    ): DiffComment => ({
      id,
      file: path,
      line,
      side: "new",
      scopeKey,
      changeKey: `N${String(line)}`,
      body: id,
    });
    const comments = [
      draft("second", "b.ts", 9),
      draft("other scope", "a.ts", 1, "task:"),
      draft("later", "renamed.ts", 3),
      draft("earlier", "renamed.ts", 2),
      draft("legacy", "missing.ts", 1),
    ];
    expect(
      orderDiffComments(
        comments.filter((comment) => comment.scopeKey === "commit:one"),
        [file("renamed.ts", { oldPath: "origin.ts" }), file("b.ts")],
      ).map((comment) => comment.id),
    ).toEqual(["earlier", "later", "second", "legacy"]);
    expect(clearDiffCommentScope(comments, "commit:one").map((comment) => comment.id)).toEqual([
      "other scope",
    ]);
  });

  describe("buildTree", () => {
    it("collapses a single-child directory chain into one row", () => {
      const tree = buildTree([file("app/src/server/mcp/register-tools.ts")]);
      expect(outline(tree)).toEqual(["app/src/server/mcp/", " register-tools.ts"]);
    });

    it("stops collapsing where the tree actually branches", () => {
      const tree = buildTree([file("app/src/server/a.ts"), file("app/src/lib/b.ts")]);
      expect(outline(tree)).toEqual(["app/src/", " lib/", "  b.ts", " server/", "  a.ts"]);
    });

    it("sorts directories before files, each alphabetically", () => {
      const tree = buildTree([file("z.ts"), file("a.ts"), file("pkg/inner.ts")]);
      expect(outline(tree)).toEqual(["pkg/", " inner.ts", "a.ts", "z.ts"]);
    });

    it("keeps a root-level file at the top level", () => {
      const tree = buildTree([file("README.md")]);
      expect(outline(tree)).toEqual(["README.md"]);
    });

    it("carries each file's own entry through, renames included", () => {
      const tree = buildTree([file("pkg/bbb.txt", { kind: "renamed", oldPath: "pkg/aaa.txt" })]);
      const [dir] = tree;
      expect(dir?.kind).toBe("dir");
      if (dir?.kind !== "dir") return;
      const [leaf] = dir.children;
      expect(leaf?.kind).toBe("file");
      if (leaf?.kind !== "file") return;
      expect(leaf.file.oldPath).toBe("pkg/aaa.txt");
      expect(leaf.file.kind).toBe("renamed");
    });
  });
});

// Snapshot presentation is shared by the full review and collapsed commit peek.
describe("snapshot review", () => {
  const snapshotId = "01SNAPSHOT";
  const file = displaySnapshotFile({
    path: "img/a + b.svg",
    oldPath: null,
    kind: "modified",
    binary: false,
    additions: null,
    deletions: null,
    size: 12,
    mimeType: null,
    diff: "@@ -1 +1 @@\n-a\n+b\n",
    bodyDeferred: false,
    truncated: false,
    diffOmitted: false,
    oldOmitted: false,
    newOmitted: false,
  });
  const at = "2026-11-03T00:00:00Z";
  it("labels every served version with relative and absolute snapshot time", () => {
    const html = renderToStaticMarkup(createElement(SnapshotChip, { at }));
    expect(html).toContain("Snapshot ·");
    expect(html).toContain('title="');
    expect(renderToStaticMarkup(createElement(SnapshotChip, { at: null }))).toBe("");
  });
  it("links complete patches and explains independent omissions", () => {
    const html = renderToStaticMarkup(
      createElement(SnapshotFileNotice, {
        snapshotId,
        file: { ...file, truncated: true, oldOmitted: true },
      }),
    );
    expect(html).toContain(`href="${snapshotPatchUrl(snapshotId)}"`);
    expect(html).toContain("Diff truncated");
    expect(html).toContain("Old contents omitted");
    expect(html).not.toContain("New contents omitted");
    expect(
      renderToStaticMarkup(
        createElement(SnapshotFileNotice, {
          snapshotId,
          file: { ...file, diffOmitted: true },
        }),
      ),
    ).toContain("Diff too large for snapshot");
  });
  it("renders old/new image members with encoded paths and one-sided adds/deletes", () => {
    const render = (extra: Partial<typeof file>) =>
      renderToStaticMarkup(
        createElement(SnapshotImageCompare, {
          file: { ...file, ...extra },
          snapshotId,
          onUnavailable: vi.fn(),
        }),
      );
    const both = render({});
    expect(both.match(/<img /g)).toHaveLength(2);
    expect(both).toContain("path=img%2Fa+%2B+b.svg");
    expect(both).toContain("side=old");
    expect(both).toContain("side=new");
    expect(render({ kind: "added" }).match(/<img /g)).toHaveLength(1);
    expect(render({ kind: "deleted" }).match(/<img /g)).toHaveLength(1);
    expect(render({ oldOmitted: true }).match(/<img /g)).toHaveLength(1);
  });
  it("pins deferred reads to the displayed snapshot and refetches an expired scope", () => {
    queryState.file = {
      data: undefined,
      error: { data: { code: "NOT_FOUND" } },
      isError: true,
      refetch: vi.fn(),
    };
    queryState.effects = [];
    const onExpired = vi.fn();
    renderToStaticMarkup(
      createElement(SnapshotFileView, {
        projectId: "p",
        taskId: "t",
        snapshotId,
        file: { ...file, bodyDeferred: true },
        onExpired,
      }),
    );
    expect(queryState.fileInput).toEqual({
      projectId: "p",
      taskId: "t",
      snapshotId,
      path: file.path,
    });
    expect(queryState.fileOptions).toMatchObject({
      enabled: true,
      staleTime: Infinity,
      retry: false,
    });
    for (const effect of queryState.effects) effect();
    expect(onExpired).toHaveBeenCalledOnce();
    queryState.file = { data: { file: null }, refetch: vi.fn() };
  });
  it("forwards comment and field-keyed reveal contracts without coupling them to a path", () => {
    const revealRequest = { key: "body:attempt-1", side: "new" as const, line: 70 };
    const onRevealResult = vi.fn();
    const onCommentActivate = vi.fn();
    const comments = [
      {
        id: "one",
        side: "new" as const,
        line: 70,
        face: "1",
        body: "Change this",
        onSave: vi.fn(),
        onRemove: vi.fn(),
      },
    ];
    renderToStaticMarkup(
      createElement(SnapshotFileView, {
        projectId: "p",
        taskId: "t",
        snapshotId,
        file,
        onExpired: vi.fn(),
        paneProps: {
          viewType: "split",
          comments,
          activeCommentId: "one",
          onCommentActivate,
          revealRequest,
          onRevealResult,
        },
      }),
    );
    expect(queryState.paneProps).toMatchObject({
      comments,
      activeCommentId: "one",
      onCommentActivate,
      revealRequest,
      onRevealResult,
    });
  });
  it("settles reveal requests when a deferred body or retained diff is unavailable", () => {
    queryState.file = { data: { file: null }, refetch: vi.fn() };
    queryState.effects = [];
    const onRevealResult = vi.fn();
    renderToStaticMarkup(
      createElement(SnapshotFileView, {
        projectId: "p",
        taskId: "t",
        snapshotId,
        file: { ...file, bodyDeferred: true },
        onExpired: vi.fn(),
        paneProps: {
          viewType: "split",
          revealRequest: { key: "gone", side: "new", line: 10 },
          onRevealResult,
        },
      }),
    );
    for (const effect of queryState.effects) effect();
    expect(onRevealResult).toHaveBeenCalledExactlyOnceWith({ key: "gone", status: "unavailable" });
    queryState.file = { data: { file: null }, refetch: vi.fn() };
  });
  it("keeps a retained diff visible when old contents are omitted", () => {
    const html = renderToStaticMarkup(
      createElement(SnapshotFileView, {
        projectId: "p",
        taskId: "t",
        snapshotId,
        file: { ...file, oldOmitted: true, newOmitted: true },
        onExpired: vi.fn(),
      }),
    );
    expect(html).toContain("retained diff");
    expect(html).not.toContain("diff-snapshot-time");
    expect(html).toContain('data-old-state="unavailable"');
    expect(queryState.contentInput).toMatchObject({ snapshotId, path: file.path, side: "old" });
    expect(queryState.contentOptions).toMatchObject({ enabled: false });
  });
});

const queryState = vi.hoisted(() => ({
  file: {} as Record<string, object | boolean | undefined>,
  paneProps: null as DiffPaneProps | null,
  fileInput: {},
  fileOptions: {},
  contentInput: {},
  contentOptions: {},
  effects: [] as (() => void)[],
  scope: undefined as ScopeDiff | undefined,
  scopeOptions: {} as {
    enabled?: boolean;
    refetchInterval?: number | false | ((query: { state: { data?: ScopeDiff } }) => number | false);
  },
}));
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useEffect: (effect: () => void) => {
      queryState.effects.push(effect);
    },
  };
});
vi.mock("@/components/providers", () => ({
  trpc: {
    diff: {
      getScopeDiff: {
        useQuery: (_input: object, options: typeof queryState.scopeOptions) => {
          queryState.scopeOptions = options;
          return { data: queryState.scope };
        },
      },
      getFileDiff: {
        useQuery: (input: object, options: object) => {
          queryState.fileInput = input;
          queryState.fileOptions = options;
          return queryState.file;
        },
      },
      getSnapshotContent: {
        useQuery: (input: object, options: object) => {
          queryState.contentInput = input;
          queryState.contentOptions = options;
          return {};
        },
      },
    },
  },
}));
vi.mock("@/components/diff-review/diff-pane", () => ({
  DiffPane: (props: DiffPaneProps) => {
    queryState.paneProps = props;
    return createElement("div", { "data-old-state": props.oldSourceState }, "retained diff");
  },
}));

vi.mock("@/components/ui/scroll-area", () => ({
  ScrollArea: ({ children }: { children: import("react").ReactNode }) =>
    createElement("div", null, children),
}));

it("distinguishes a missing snapshot from an empty captured scope", () => {
  expect(
    renderToStaticMarkup(createElement(SnapshotEmpty, { snapshotId: null, scope: "task" })),
  ).toBe("No snapshot yet");
  expect(
    renderToStaticMarkup(
      createElement(SnapshotEmpty, { snapshotId: "snapshot", scope: "uncommitted" }),
    ),
  ).toBe("The working tree is clean.");
});
it("builds the collapsed commit manifest from snapshot files", () => {
  const file = displaySnapshotFile({
    path: "snapshot-only.ts",
    oldPath: null,
    kind: "added",
    binary: false,
    additions: 8,
    deletions: 0,
    size: 8,
    mimeType: null,
    diff: "",
    bodyDeferred: true,
    truncated: false,
    diffOmitted: false,
    oldOmitted: false,
    newOmitted: false,
  });
  const html = renderToStaticMarkup(
    createElement(CommitArtifactDrawerBody, {
      commit: { sha: "a".repeat(40), branch: "branch", message: "Commit", changedFiles: [file] },
      projectId: "p",
      taskId: "t",
      snapshotId: "snapshot",
      peeked: null,
      onPeekChange: vi.fn(),
      onExpired: vi.fn(),
    }),
  );
  expect(html).toContain("snapshot-only.ts");
  expect(html).toContain("+8");
  expect(html).not.toContain("No files recorded");
});

describe("commit snapshot publication polling", () => {
  function ReviewProbe() {
    const diff = useScopeDiff({
      projectId: "p",
      taskId: "t",
      scope: "commit",
      sha: "a".repeat(40),
    });
    if (!diff.data?.snapshotId)
      return createElement(SnapshotEmpty, { scope: "commit", snapshotId: null });
    return createElement("div", null, diff.data.files.map((file) => file.diff).join(""));
  }

  const missing: ScopeDiff = {
    snapshotId: null,
    snapshotAt: null,
    contentHash: null,
    baseLabel: null,
    headLabel: null,
    base: null,
    head: null,
    uncommittedIncluded: false,
    capturedSha: null,
    scopes: [],
    files: [],
  };
  const published: ScopeDiff = {
    ...missing,
    snapshotId: "published",
    files: [
      {
        path: "ready.ts",
        oldPath: null,
        kind: "added",
        binary: false,
        additions: 1,
        deletions: 0,
        size: 5,
        mimeType: null,
        diff: "@@ -0,0 +1 @@\n+ready\n",
        bodyDeferred: false,
        truncated: false,
        diffOmitted: false,
        oldOmitted: false,
        newOmitted: false,
      },
    ],
  };

  async function observe(
    initial: ScopeDiff,
    run: (fetch: ReturnType<typeof vi.fn>, render: () => string) => Promise<void>,
  ) {
    vi.useFakeTimers();
    environmentManager.setIsServer(() => false);
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    queryState.scope = initial;
    const render = () => renderToStaticMarkup(createElement(ReviewProbe));
    render();
    const fetch = vi.fn(() => Promise.resolve(published));
    const observer = new QueryObserver(client, {
      queryKey: ["commit-snapshot"],
      queryFn: fetch,
      initialData: initial,
      staleTime: Infinity,
      refetchInterval: queryState.scopeOptions.refetchInterval,
    });
    const unsubscribe = observer.subscribe((result) => {
      queryState.scope = result.data;
    });
    try {
      await run(fetch, render);
    } finally {
      unsubscribe();
      client.clear();
      environmentManager.setIsServer(() => true);
      vi.useRealTimers();
    }
  }

  it("refetches a missing snapshot after five seconds and renders the published diff", async () => {
    await observe(missing, async (fetch, render) => {
      expect(render()).toBe("Waiting for the commit snapshot…");
      await vi.advanceTimersByTimeAsync(4_999);
      expect(fetch).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(fetch).toHaveBeenCalledOnce();
      expect(render()).toContain("+ready");
      await vi.advanceTimersByTimeAsync(20_000);
      expect(fetch).toHaveBeenCalledOnce();
    });
  });

  it("keeps polling a pre-rebase fallback until the replay's own snapshot lands", async () => {
    const fallback: ScopeDiff = {
      ...published,
      snapshotId: "pre-rebase",
      capturedSha: "c".repeat(40),
    };
    await observe(fallback, async (fetch, render) => {
      expect(render()).toContain("+ready");
      await vi.advanceTimersByTimeAsync(5_000);
      expect(fetch).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(fetch).toHaveBeenCalledOnce();
    });
  });

  it("does not poll an already published immutable commit snapshot", async () => {
    await observe(published, async (fetch, render) => {
      expect(render()).toContain("+ready");
      await vi.advanceTimersByTimeAsync(20_000);
      expect(fetch).not.toHaveBeenCalled();
    });
  });
});

describe("diff line reveal primitives", () => {
  const patch = "@@ -30,2 +30,3 @@\n context30\n-old31\n+new31\n+new32\n";
  const hunks = parseDiffFiles([{ path: "example.ts", diff: patch }])[0]?.file?.hunks ?? [];
  const source = Array.from({ length: 100 }, (_, i) => `line ${String(i + 1)}`).join("\n");
  const actualPane = () =>
    vi.importActual<typeof import("@/components/diff-review/diff-pane")>(
      "@/components/diff-review/diff-pane",
    );

  it("finds visible new-side changes without fetching source", async () => {
    const { resolveDiffReveal } = await actualPane();
    expect(resolveDiffReveal(hunks, { side: "new", line: 30 }, null)).toEqual({
      status: "visible",
    });
    expect(resolveDiffReveal(hunks, { side: "new", line: 32 }, null)).toEqual({
      status: "visible",
    });
  });
  it("anchors line comments to the new side only", async () => {
    const { newLineLocation } = await actualPane();
    const changes = hunks[0]?.changes ?? [];
    const context = changes.find((candidate) => candidate.type === "normal");
    const insert = changes.find((candidate) => candidate.type === "insert");
    const deleted = changes.find((candidate) => candidate.type === "delete");
    if (!context || !insert || !deleted) throw new Error("Expected context, insert and delete");
    expect(newLineLocation({ ...context, oldLineNumber: 30, newLineNumber: 35 })).toEqual({
      side: "new",
      line: 35,
    });
    expect(newLineLocation({ ...insert, lineNumber: 41 })).toEqual({ side: "new", line: 41 });
    expect(newLineLocation(deleted)).toBeNull();
  });
  it("waits for old source, then expands context mapped from new lines onto it", async () => {
    const { resolveDiffReveal } = await actualPane();
    expect(resolveDiffReveal(hunks, { side: "new", line: 80 }, null)).toEqual({
      status: "needs-source",
    });
    expect(resolveDiffReveal(hunks, { side: "new", line: 80 }, source)).toEqual({
      status: "expand",
      start: 79,
      end: 80,
    });
    expect(resolveDiffReveal(hunks, { side: "new", line: 10 }, source)).toEqual({
      status: "expand",
      start: 10,
      end: 11,
    });
  });
  it("rejects unavailable, invalid, and out-of-bounds targets", async () => {
    const { resolveDiffReveal } = await actualPane();
    expect(resolveDiffReveal([], { side: "new", line: 1 }, source)).toEqual({
      status: "unavailable",
    });
    expect(resolveDiffReveal(hunks, { side: "new", line: 102 }, source)).toEqual({
      status: "unavailable",
    });
    expect(resolveDiffReveal(hunks, { side: "new", line: 0 }, source)).toEqual({
      status: "unavailable",
    });
    expect(resolveDiffReveal(hunks, { side: "new", line: 1.5 }, source)).toEqual({
      status: "unavailable",
    });
  });
  it("renders real gutter side markers and the same borderless comment card without line labels", async () => {
    const { DiffPane } = await actualPane();
    const html = renderToStaticMarkup(
      createElement(DiffPane, {
        file: {
          path: "example.ts",
          diff: patch,
          kind: "modified",
          binary: false,
          truncated: false,
        },
        oldSource: null,
        viewType: "split",
        onNeedOldSource: vi.fn(),
        activeCommentId: "a",
        comments: [
          {
            id: "a",
            side: "new",
            line: 32,
            face: "1",
            body: "Change this",
            onSave: vi.fn(),
            onRemove: vi.fn(),
          },
        ],
      }),
    );
    expect(html).toContain('data-diff-side="old"');
    expect(html).toContain('data-diff-line="32"');
    expect(html).toContain('data-testid="comment-card"');
    expect(html).toContain('placeholder="What should change?"');
    expect(html).not.toContain("[+32]");
    expect(html).not.toContain("comment-label");
  });
  it("keeps empty textual patches safe even with available source", async () => {
    const { DiffPane } = await actualPane();
    expect(
      renderToStaticMarkup(
        createElement(DiffPane, {
          file: { path: "empty.ts", diff: "", kind: "modified", binary: false, truncated: false },
          oldSource: source,
          viewType: "unified",
          onNeedOldSource: vi.fn(),
        }),
      ),
    ).toContain("No textual changes");
  });
});
