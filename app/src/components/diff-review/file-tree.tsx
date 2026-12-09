"use client";

import { useEffect, useMemo, useState } from "react";
import { AnchorRail } from "@/components/comments/anchor-rail";
import { clientRectToContentRect } from "@/components/comments/use-text-comment-anchors";
import type { RailAnchor } from "@/components/comments/types";
import { ChevronDown, ChevronRight, FileWarning } from "lucide-react";

import { cn } from "@/lib/utils";
import {
  DiffStat,
  kindChipClass,
  kindLetter,
  maxChangedLines,
  type DiffFileLike,
} from "@/components/diff-review/file-meta";

interface TreeDir {
  kind: "dir";
  name: string;
  path: string;
  children: TreeNode[];
}
interface TreeFile {
  kind: "file";
  name: string;
  path: string;
  file: DiffFileLike;
}
type TreeNode = TreeDir | TreeFile;

/**
 * Build a directory tree from flat paths, then collapse every chain of
 * single-child directories into one row (`app/src/server/mcp`). Without that
 * the tree is mostly spacer rows — paths in this repo nest five or six levels
 * before anything interesting branches.
 */
export function buildTree(files: readonly DiffFileLike[]): TreeNode[] {
  const root: TreeDir = { kind: "dir", name: "", path: "", children: [] };

  for (const file of files) {
    const segments = file.path.split("/");
    let cursor = root;
    for (let i = 0; i < segments.length - 1; i++) {
      const name = segments[i] ?? "";
      const dirPath = segments.slice(0, i + 1).join("/");
      let next = cursor.children.find((c): c is TreeDir => c.kind === "dir" && c.name === name);
      if (!next) {
        next = { kind: "dir", name, path: dirPath, children: [] };
        cursor.children.push(next);
      }
      cursor = next;
    }
    cursor.children.push({
      kind: "file",
      name: segments[segments.length - 1] ?? file.path,
      path: file.path,
      file,
    });
  }

  const collapse = (dir: TreeDir): TreeDir => {
    let current = dir;
    while (
      current.children.length === 1 &&
      current.children[0]?.kind === "dir" &&
      current.name !== ""
    ) {
      const only = current.children[0];
      current = { ...only, name: `${current.name}/${only.name}` };
    }
    return {
      ...current,
      children: current.children.map((c) => (c.kind === "dir" ? collapse(c) : c)),
    };
  };

  const sort = (nodes: TreeNode[]): TreeNode[] =>
    [...nodes]
      .sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
        return a.name.localeCompare(b.name);
      })
      .map((n) => (n.kind === "dir" ? { ...n, children: sort(n.children) } : n));

  return sort(collapse(root).children);
}

export function filterDiffFiles<T extends DiffFileLike>(
  files: readonly T[],
  query: string,
): readonly T[] {
  const needle = query.trim().toLowerCase();
  return needle
    ? files.filter(
        (file) =>
          file.path.toLowerCase().includes(needle) || file.oldPath?.toLowerCase().includes(needle),
      )
    : files;
}

/** Counts both sides of a rename once; identical old/new names share one bucket. */
export function fileCommentCount(file: DiffFileLike, counts: ReadonlyMap<string, number>): number {
  return (
    (counts.get(file.path) ?? 0) +
    (file.oldPath && file.oldPath !== file.path ? (counts.get(file.oldPath) ?? 0) : 0)
  );
}

export function FileTree({
  files,
  commentCounts = EMPTY_COUNTS,
  selected,
  onSelect,
  query = "",
}: {
  query?: string;
  files: readonly DiffFileLike[];
  /** Counts keyed by the path on the side where each comment is anchored. */
  commentCounts?: ReadonlyMap<string, number>;
  selected: string | null;
  onSelect: (path: string) => void;
}) {
  const tree = useMemo(() => buildTree(filterDiffFiles(files, query)), [files, query]);
  const maxTotal = useMemo(() => maxChangedLines(files), [files]);
  const [scrollRoot, setScrollRoot] = useState<HTMLDivElement | null>(null);
  const [rows, setRows] = useState<HTMLDivElement | null>(null);
  const [anchors, setAnchors] = useState<RailAnchor[]>([]);
  useEffect(() => {
    if (!scrollRoot || !rows) return;
    let frame: number | null = null;
    const measure = () => {
      frame = null;
      const next: RailAnchor[] = [];
      for (const row of rows.querySelectorAll<HTMLElement>("[data-diff-file-path]")) {
        const id = row.dataset.diffFilePath;
        const file = files.find((candidate) => candidate.path === id);
        if (!id || !file) continue;
        const count = fileCommentCount(file, commentCounts);
        if (count <= 0) continue;
        const rect = clientRectToContentRect(row.getBoundingClientRect(), scrollRoot);
        const middle = (rect.top + rect.bottom) / 2;
        next.push({
          id,
          top: middle - TREE_PIN_SIZE / 2,
          bottom: middle + TREE_PIN_SIZE / 2,
          face: String(count),
          label: `${file.path}: ${String(count)} comments`,
        });
      }
      setAnchors((previous) =>
        JSON.stringify(previous) === JSON.stringify(next) ? previous : next,
      );
    };
    const schedule = () => {
      frame ??= requestAnimationFrame(measure);
    };
    schedule();
    const resize = new ResizeObserver(schedule);
    resize.observe(rows);
    resize.observe(scrollRoot);
    const mutation = new MutationObserver(schedule);
    mutation.observe(rows, { childList: true, subtree: true });
    return () => {
      resize.disconnect();
      mutation.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [scrollRoot, rows, files, commentCounts]);
  return (
    <div className="relative h-full min-h-0" data-testid="diff-file-tree">
      <div
        ref={setScrollRoot}
        className="h-full overflow-y-auto"
        data-testid="diff-file-tree-viewport"
      >
        <div ref={setRows} className="flex flex-col gap-px py-1">
          {tree.length === 0 && query.trim() && (
            <p role="status" className="px-2 py-4 text-13 text-t3">
              No matching files.
            </p>
          )}
          {tree.map((node) => (
            <TreeRow
              key={node.path}
              node={node}
              depth={0}
              forceOpen={query.trim().length > 0}
              maxTotal={maxTotal}
              commentCounts={commentCounts}
              selected={selected}
              onSelect={onSelect}
            />
          ))}
        </div>
      </div>
      <AnchorRail
        anchors={anchors}
        scrollRoot={scrollRoot}
        lane="left"
        label="Files with comments"
        // The row itself states the selection; an outlined pin reads larger
        // than the diff's comment badges.
        activeId={null}
        pinSize={TREE_PIN_SIZE}
        style={{ left: TREE_RAIL_INSET }}
        onActivate={(id) => {
          const row = [
            ...(rows?.querySelectorAll<HTMLElement>("[data-diff-file-path]") ?? []),
          ].find((element) => element.dataset.diffFilePath === id);
          row?.scrollIntoView({
            block: "nearest",
            behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
              ? "instant"
              : "smooth",
          });
          onSelect(id);
        }}
      />
    </div>
  );
}

const EMPTY_COUNTS: ReadonlyMap<string, number> = new Map();

/** Per-level indent of the file tree; the skeleton nests with the same step. */
export const TREE_INDENT_STEP = 12;
/** Comment pin box: an 18px dot, the diff gutter badges' height. */
const TREE_PIN_SIZE = 20;
/** The pin lane's offset from the tree's left edge. */
const TREE_RAIL_INSET = 2;
/** Root-row inset: just clears the comment-pin lane. */
export const TREE_INSET = TREE_RAIL_INSET + TREE_PIN_SIZE + 2;

function TreeRow({
  node,
  depth,
  forceOpen = false,
  maxTotal,
  commentCounts,
  selected,
  onSelect,
}: {
  node: TreeNode;
  depth: number;
  forceOpen?: boolean;
  maxTotal: number;
  commentCounts: ReadonlyMap<string, number>;
  selected: string | null;
  onSelect: (path: string) => void;
}) {
  const [open, setOpen] = useState(true);
  // Folders and files share one leading geometry — inset, 16px slot (chevron
  // or status chip), 8px gap, label — so a file's name lines up with its
  // sibling folder's name instead of reading as that folder's child. The
  // inset clears the comment-pin lane on the left edge.
  const indent = { paddingLeft: `${String(depth * TREE_INDENT_STEP + TREE_INSET)}px` };

  if (node.kind === "file") {
    const isSelected = selected === node.path;
    const count = fileCommentCount(node.file, commentCounts);
    return (
      <button
        type="button"
        onClick={() => {
          onSelect(node.path);
        }}
        style={indent}
        // Which file the pane is showing, stated rather than left to be read
        // off a background colour.
        aria-current={isSelected ? "true" : undefined}
        data-testid={`diff-file-${node.path}`}
        data-diff-file-path={node.path}
        data-comment-count={count || undefined}
        className={cn(
          // 32px so the target clears a finger on touch; `.itm`'s 36 is the
          // app-wide row and too tall for a list this dense.
          // A filename is a VALUE, so it stays t1 whether or not its row is
          // selected — a tree of t2 filenames reads as a disabled list, and the
          // tier ladder puts values at t1 and metadata below them.
          "flex min-h-8 w-full items-center gap-2 rounded-6 pr-2 text-left text-13 text-t1 transition-colors",
          // Selection is the CONTENT surface, not `--sel`: the tree sits on
          // `--tint` (243) and `--sel` (240) is three levels off it, which
          // reads as no selection at all. Lifting the row to `--content` (255)
          // instead makes it a cutout of the pane beside it — the same
          // carve-out move the sidebar tabs make, and twelve levels of step.
          isSelected ? "bg-content" : "hover:bg-bubble",
        )}
      >
        <span className={cn("chip min", kindChipClass(node.file.kind))} title={node.file.kind}>
          {kindLetter(node.file.kind)}
        </span>
        {/* Mono one step below the row's sans, so the two sit optically level. */}
        <span className="min-w-0 flex-1 truncate font-mono text-12">{node.name}</span>
        {node.file.bodyUnavailable && (
          // The provider listed the file but withheld its body (size limits,
          // non-diffable). Not binary — a native tooltip says so without a
          // chip vocabulary of its own.
          <span
            className="flex shrink-0 text-t3"
            title="Diff not available from provider — file too large or not diffable"
          >
            <FileWarning className="size-3" aria-label="Diff not available from provider" />
          </span>
        )}
        <DiffStat file={node.file} maxTotal={maxTotal} showCounts={false} />
      </button>
    );
  }

  return (
    <>
      <button
        type="button"
        onClick={() => {
          setOpen((o) => !o);
        }}
        style={indent}
        // The directory chain is structure, not content — t2, one tier under
        // the filenames it groups, and never t3, which is where descriptions
        // live.
        className="flex min-h-7 w-full items-center gap-2 rounded-6 pr-2 text-left text-12 text-t2 transition-colors hover:bg-bubble"
        title={node.name}
      >
        {/* Same footprint as the file rows' `.chip.min`, and never shrinks, so
            a truncating name cannot pull this label off the sibling column. */}
        <span className="flex size-4 shrink-0 items-center justify-center">
          {open || forceOpen ? (
            <ChevronDown className="size-3" />
          ) : (
            <ChevronRight className="size-3" />
          )}
        </span>
        <span className="min-w-0 truncate font-mono">{node.name}</span>
      </button>
      {open || forceOpen
        ? node.children.map((child) => (
            <TreeRow
              key={child.path}
              node={child}
              depth={depth + 1}
              forceOpen={forceOpen}
              maxTotal={maxTotal}
              commentCounts={commentCounts}
              selected={selected}
              onSelect={onSelect}
            />
          ))
        : null}
    </>
  );
}
