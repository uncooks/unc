"use client";

import { useMemo } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";

import { ScrollArea } from "@/components/ui/scroll-area";
import { SnapshotFileView } from "@/components/diff-review/snapshot-file-view";
import type { DisplaySnapshotFile } from "@/components/diff-review/snapshot-presentation";
import {
  DiffStat,
  kindChipClass,
  kindLetter,
  maxChangedLines,
} from "@/components/diff-review/file-meta";
import { baseOf, dirOf } from "@/components/diff-review/diff-review";
import { cn } from "@/lib/utils";
import { commitDiffStat, type parseCommitRefData } from "@/lib/commit-artifact";
import type { DiffFileKind } from "@/lib/diff-tokenize";

export type CommitRefData = Omit<
  NonNullable<ReturnType<typeof parseCommitRefData>>,
  "changedFiles"
> & {
  changedFiles: DisplaySnapshotFile[];
};

/**
 * The compact commit drawer: a MANIFEST of what changed, with an optional
 * inline peek at one file.
 *
 * The commit's own identity (sha, branch, message) belongs to the drawer
 * header, not here — it is the same in both of the drawer's two modes.
 *
 * Only the peeked file is parsed. The stack parsed every file on open whether
 * or not it was collapsed.
 */
export function CommitArtifactDrawerBody({
  commit,
  projectId,
  taskId,
  snapshotId,
  peeked,
  onPeekChange,
  onExpired,
}: {
  commit: CommitRefData;
  projectId: string;
  taskId: string;
  snapshotId: string;
  peeked: string | null;
  onPeekChange: (path: string | null) => void;
  onExpired: () => void;
}) {
  const files = useMemo(() => commit.changedFiles, [commit.changedFiles]);
  const stat = useMemo(() => commitDiffStat(files), [files]);
  const maxTotal = useMemo(
    () => maxChangedLines(files.map((f) => ({ ...f, kind: f.kind }))),
    [files],
  );

  return (
    <ScrollArea className="min-h-0 flex-1 px-2 pb-4">
      {/* Roll up the persisted commit snapshot manifest. */}
      <div className="px-2 pb-1 font-mono text-12 text-t3">
        {stat.files} {stat.files === 1 ? "file" : "files"} ·{" "}
        <span className="text-tone-active">+{stat.additions}</span>{" "}
        <span className="text-tone-error">−{stat.deletions}</span>
      </div>

      {files.length === 0 ? (
        <p className="px-2 py-3 text-13 text-t3">No files recorded for this commit.</p>
      ) : (
        <div className="flex flex-col gap-px">
          {files.map((f) => {
            const kind: DiffFileKind = f.kind;
            const key = `${f.oldPath ?? ""}:${f.path}`;
            const isPeeked = peeked === f.path;
            return (
              <div key={key}>
                <button
                  type="button"
                  onClick={() => {
                    onPeekChange(isPeeked ? null : f.path);
                  }}
                  data-testid={`commit-file-${f.path}`}
                  className={cn(
                    "flex min-h-8 w-full items-center gap-1.5 rounded-6 px-2 text-left transition-colors",
                    isPeeked ? "bg-sel" : "hover:bg-bubble",
                  )}
                >
                  {isPeeked ? (
                    <ChevronDown className="size-3 shrink-0 text-t3" />
                  ) : (
                    <ChevronRight className="size-3 shrink-0 text-t3" />
                  )}
                  <span className={cn("chip min", kindChipClass(kind))} title={kind}>
                    {kindLetter(kind)}
                  </span>
                  <span className="min-w-0 flex-1 truncate font-mono text-12">
                    {f.oldPath ? (
                      <>
                        <span className="text-t3">{f.oldPath}</span>
                        <span className="mx-1.5 text-t3">→</span>
                      </>
                    ) : null}
                    {/* Directory recedes, filename carries — twenty paths in
                        one weight is why nothing scans. */}
                    <span className="text-t3">{dirOf(f.path)}</span>
                    <span className="text-t1">{baseOf(f.path)}</span>
                  </span>
                  <DiffStat file={{ ...f, kind }} maxTotal={maxTotal} />
                </button>
                {isPeeked && (
                  <div className="px-2 py-2">
                    {/* No file header: the row above IS the header, and
                        printing the path twice with two different treatments
                        was the loudest thing in the panel. */}
                    <SnapshotFileView
                      key={`${snapshotId}:${f.path}`}
                      projectId={projectId}
                      taskId={taskId}
                      snapshotId={snapshotId}
                      file={f}
                      onExpired={onExpired}
                    />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </ScrollArea>
  );
}
