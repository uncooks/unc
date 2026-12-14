"use client";

import { useEffect, useRef, useState, type ComponentProps } from "react";
import { trpc } from "@/components/providers";
import { DiffPane } from "./diff-pane";
import { DiffSkeleton } from "./diff-skeleton";
import {
  displaySnapshotFile,
  SnapshotFileNotice,
  SnapshotImageCompare,
  type DisplaySnapshotFile,
} from "./snapshot-presentation";

/** Every follow-up is keyed by the immutable version currently on screen. */
export function SnapshotFileView({
  projectId,
  taskId,
  snapshotId,
  file,
  onExpired,
  paneProps,
}: {
  projectId: string;
  taskId: string;
  snapshotId: string;
  file: DisplaySnapshotFile;
  onExpired: () => void;
  paneProps?: Pick<
    ComponentProps<typeof DiffPane>,
    | "viewType"
    | "widgets"
    | "onLineClick"
    | "comments"
    | "activeCommentId"
    | "onCommentActivate"
    | "revealRequest"
    | "onRevealResult"
    | "scrollRoot"
  >;
}) {
  const [wantContent, setWantContent] = useState(false);
  const input = { projectId, taskId, snapshotId, path: file.path };
  const body = trpc.diff.getFileDiff.useQuery(input, {
    enabled: file.bodyDeferred,
    staleTime: Infinity,
    retry: false,
  });
  const content = trpc.diff.getSnapshotContent.useQuery(
    { ...input, side: "old" },
    {
      enabled: wantContent && !file.oldOmitted,
      staleTime: Infinity,
      retry: false,
    },
  );
  const expired =
    body.error?.data?.code === "NOT_FOUND" || content.error?.data?.code === "NOT_FOUND";
  useEffect(() => {
    if (expired) onExpired();
  }, [expired, onExpired]);
  const shown = file.bodyDeferred
    ? body.data?.file
      ? displaySnapshotFile(body.data.file)
      : null
    : file;
  const unavailableReveal = useRef<string | null>(null);
  useEffect(() => {
    const request = paneProps?.revealRequest;
    if (!request || unavailableReveal.current === request.key) return;
    if (
      (file.bodyDeferred && (body.isError || body.data?.file === null)) ||
      shown?.binary ||
      shown?.diffOmitted
    ) {
      unavailableReveal.current = request.key;
      paneProps.onRevealResult?.({ key: request.key, status: "unavailable" });
    }
  }, [paneProps, shown, file.bodyDeferred, body.isError, body.data]);
  return (
    <div>
      {!shown ? (
        body.isError || body.data ? (
          <div className="p-3 text-13 text-t3">
            Could not read this snapshot file.{" "}
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => {
                void body.refetch();
              }}
            >
              Retry
            </button>
          </div>
        ) : (
          <DiffSkeleton />
        )
      ) : (
        <>
          <SnapshotFileNotice file={shown} snapshotId={snapshotId} />
          {shown.binary && shown.mimeType?.startsWith("image/") ? (
            <SnapshotImageCompare file={shown} snapshotId={snapshotId} onUnavailable={onExpired} />
          ) : (
            !shown.diffOmitted && (
              <DiffPane
                {...paneProps}
                file={shown}
                viewType={paneProps?.viewType ?? "unified"}
                oldSource={shown.oldOmitted ? null : (content.data?.content ?? null)}
                onNeedOldSource={() => {
                  setWantContent(true);
                }}
                oldSourceState={
                  shown.oldOmitted || content.isError || content.data?.content === null
                    ? "unavailable"
                    : content.isFetching
                      ? "loading"
                      : "idle"
                }
              />
            )
          )}
        </>
      )}
    </div>
  );
}
