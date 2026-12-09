"use client";

import { formatDistanceToNow } from "date-fns";
import type { DiffFile } from "@/lib/diff-snapshot";

export function displaySnapshotFile(file: DiffFile) {
  return {
    ...file,
    oldPath: file.oldPath ?? undefined,
    additions: file.additions ?? undefined,
    deletions: file.deletions ?? undefined,
    diff: file.diff ?? "",
  };
}
export type DisplaySnapshotFile = ReturnType<typeof displaySnapshotFile>;
export function snapshotContentUrl(snapshotId: string, path: string, side: "old" | "new") {
  return `/api/diff-snapshot/${encodeURIComponent(snapshotId)}/content?${new URLSearchParams({ path, side })}`;
}
export function snapshotPatchUrl(snapshotId: string) {
  return `/api/diff-snapshot/${encodeURIComponent(snapshotId)}/patch`;
}
export function SnapshotChip({ at }: { at: string | null }) {
  if (!at) return null;
  return (
    <span
      className="chip inactive"
      title={new Date(at).toLocaleString()}
      data-testid="diff-snapshot-time"
    >
      Snapshot · {formatDistanceToNow(new Date(at), { addSuffix: true })}
    </span>
  );
}
/** The commit was rebased and its replay has no snapshot yet: this is the pre-rebase diff. */
export function RebasedSnapshotChip({ capturedSha }: { capturedSha: string | null }) {
  if (!capturedSha) return null;
  return (
    <span
      className="chip inactive"
      title={`This commit was rebased; showing the diff captured at ${capturedSha} before the rebase`}
      data-testid="diff-snapshot-pre-rebase"
    >
      Pre-rebase · {capturedSha.slice(0, 7)}
    </span>
  );
}
export function SnapshotFileNotice({
  file,
  snapshotId,
}: {
  file: DisplaySnapshotFile;
  snapshotId: string;
}) {
  return (
    <>
      {file.truncated && (
        <p className="px-3 py-2 text-12 text-t3">
          Diff truncated —{" "}
          <a className="underline" href={snapshotPatchUrl(snapshotId)}>
            download patch
          </a>
        </p>
      )}
      {file.diffOmitted && <p className="px-3 py-2 text-12 text-t3">Diff too large for snapshot</p>}
      {file.oldOmitted && (
        <p className="px-3 py-2 text-12 text-t3">Old contents omitted from snapshot</p>
      )}
      {file.newOmitted && (
        <p className="px-3 py-2 text-12 text-t3">New contents omitted from snapshot</p>
      )}
    </>
  );
}
export function SnapshotImageCompare({
  file,
  snapshotId,
  onUnavailable,
}: {
  file: DisplaySnapshotFile;
  snapshotId: string;
  onUnavailable: () => void;
}) {
  return (
    <div className="grid grid-cols-2 gap-3 p-3" data-testid="diff-image-compare">
      {(["old", "new"] as const).map((side) => {
        const missing = side === "old" ? file.kind === "added" : file.kind === "deleted";
        if (missing) return null;
        const omitted = side === "old" ? file.oldOmitted : file.newOmitted;
        return (
          <figure key={side} className="min-w-0">
            <figcaption className="mb-2 text-12 text-t3">
              {side === "old" ? "Old" : "New"}
            </figcaption>
            {omitted ? (
              <p className="text-12 text-t3">Contents omitted from snapshot</p>
            ) : (
              <a
                href={snapshotContentUrl(snapshotId, file.path, side)}
                target="_blank"
                rel="noreferrer"
                title="Open full-size image"
              >
                {/* Magic-byte sniffing and sandbox CSP are enforced by the content route. */}
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={snapshotContentUrl(snapshotId, file.path, side)}
                  alt={`${side === "old" ? "Old" : "New"} ${file.path}`}
                  className="max-h-[60vh] w-full object-contain"
                  onError={onUnavailable}
                />
              </a>
            )}
          </figure>
        );
      })}
    </div>
  );
}

export function SnapshotEmpty({
  snapshotId,
  scope,
}: {
  snapshotId: string | null;
  scope: "commit" | "task" | "uncommitted";
}) {
  if (!snapshotId)
    return <>{scope === "commit" ? "Waiting for the commit snapshot…" : "No snapshot yet"}</>;
  return (
    <>
      {scope === "uncommitted"
        ? "The working tree is clean."
        : scope === "task"
          ? "No changes on this task’s branch yet."
          : "No files in this commit."}
    </>
  );
}
