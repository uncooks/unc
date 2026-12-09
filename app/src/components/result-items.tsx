"use client";

import { useState } from "react";
import { useTranscriptDisclosure, useRetainTranscriptRow } from "@/contexts/transcript-row-state";
import { useRevealTarget } from "@/hooks/use-reveal-target";
import type { ResultTaskAttemptView, ResultTaskItemView } from "@/server/engine/results/task-view";
import { ArtifactDialog } from "@/components/artifact-renderer";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  ResultItemList,
  ResultItemRow,
  type ResultItemRowAction,
} from "@/components/result-item-list";
import { useUncLink } from "@/contexts/unc-link";
import { useDocumentDiffDrawer } from "@/contexts/document-diff-drawer";
import {
  isDeliverableResultItem,
  itemTypeLabel,
  resultItemOpenTarget,
  resultItemPullRequest,
  type ResultItemPullRequest,
} from "@/lib/result-item-presentation";
import { useDiffDrawerContext } from "@/contexts/diff-drawer";
import { ResultItemLineBody } from "@/components/result-item-line-body";
import type { PrStatus } from "@/lib/pr-status";

export function resultDocumentProposalRef(item: ResultTaskItemView): string | null {
  if (item.type !== "document_proposal" || item.source === "source unavailable") return null;
  return item.documentProposalRef;
}

/** The frozen (base, revision) diff of a native `document_revision` item, or null. */
export function resultDocumentRevisionDiff(
  item: ResultTaskItemView,
): { documentRef: string; fromRef: string | null; toRef: string } | null {
  if (
    item.type !== "document_revision" ||
    item.source === "source unavailable" ||
    item.documentRef === null ||
    item.documentRevisionRef === null
  ) {
    return null;
  }
  return {
    documentRef: item.documentRef,
    fromRef: item.baseDocumentRevisionRef,
    toRef: item.documentRevisionRef,
  };
}

/**
 * One submitted item, as a line in the validation report's row vocabulary.
 *
 * The row is the trigger — it opens the item's proposal diff, revision diff
 * against its frozen base, provider revision, artifact, provider URL, or failing those its metadata. An item
 * whose exact source is gone is text, not a dead control.
 */
function ResultItemLine({
  item,
  pullRequest,
  prStatus,
  projectId,
  taskId,
  resultAttemptRef,
  focused,
  nested = false,
}: {
  item: ResultTaskItemView;
  pullRequest: ResultItemPullRequest | null;
  /** The pull request's live CI or merge state, when the host has it. */
  prStatus?: PrStatus;
  projectId: string;
  taskId: string;
  resultAttemptRef: string;
  /** Matched on the item's OWN `ref`, which the view already carries. */
  focused?: boolean;
  /** Under the supporting disclosure: the text starts where the disclosure's
   *  count does, on the row's own padding so the hover fill keeps the full
   *  width. */
  nested?: boolean;
}) {
  const uncLink = useUncLink();
  const documentDiff = useDocumentDiffDrawer();
  const [metadataOpen, setMetadataOpen] = useState(false);
  const rowRef = useRevealTarget(focused ? item.ref : null);
  const snapshot = item.snapshot;
  const documentId = item.documentId;
  const documentRevisionId = item.documentRevisionId;
  const linkedRevision =
    documentId && documentRevisionId
      ? { documentId, revisionId: documentRevisionId, label: "Open submitted revision" }
      : item.providerRevision
        ? {
            documentId: item.providerRevision.documentId,
            revisionId: item.providerRevision.documentRevisionId,
            label: "Open submitted provider revision",
          }
        : null;
  const diffDrawer = useDiffDrawerContext();
  const { href, dialogArtifact, commitArtifact, durableId } = resultItemOpenTarget(
    item,
    pullRequest,
  );
  const [artifactOpen, setArtifactOpen] = useState(false);
  useRetainTranscriptRow(artifactOpen || metadataOpen);
  const proposalRef = resultDocumentProposalRef(item);
  const revisionDiff = resultDocumentRevisionDiff(item);
  const sourceUnavailable = item.source === "source unavailable";
  const openEvidence = !sourceUnavailable && item.type !== "document_proposal";
  const open = sourceUnavailable
    ? null
    : proposalRef
      ? documentDiff === null
        ? null
        : () => {
            documentDiff.openDocumentProposalDiff({
              projectId,
              taskId,
              proposalRef,
              resultAttemptRef,
            });
          }
      : revisionDiff && documentDiff
        ? () => {
            documentDiff.openDocumentRevisionDiff({
              projectId,
              taskId,
              ...revisionDiff,
              resultAttemptRef,
            });
          }
        : linkedRevision
          ? () => {
              uncLink?.open(
                {
                  kind: "document",
                  documentId: linkedRevision.documentId,
                  revisionId: linkedRevision.revisionId,
                },
                { projectId, actingTaskId: taskId },
              );
            }
          : openEvidence && dialogArtifact
            ? () => {
                setArtifactOpen(true);
              }
            : openEvidence && commitArtifact && diffDrawer
              ? () => {
                  diffDrawer.openCommit({
                    projectId,
                    taskId: commitArtifact.taskId ?? taskId,
                    artifactId: commitArtifact.artifactId,
                  });
                }
              : openEvidence && href
                ? null
                : openEvidence
                  ? () => {
                      setMetadataOpen(true);
                    }
                  : null;
  const linkHref = open === null && openEvidence ? href : null;
  const action: ResultItemRowAction =
    linkHref !== null
      ? { kind: "link", href: linkHref, newTab: !linkHref.startsWith("/") }
      : open !== null
        ? { kind: "button", onClick: open }
        : { kind: "inert" };
  const body = (
    <ResultItemLineBody
      title={item.title}
      typeLabel={itemTypeLabel(item)}
      code={
        snapshot
          ? {
              branch: snapshot.branch,
              headSha: snapshot.headSha,
              pullRequest: pullRequest
                ? { provider: pullRequest.provider, number: pullRequest.number }
                : null,
            }
          : null
      }
      prStatus={prStatus}
      sourceUnavailable={sourceUnavailable}
      publishStatus={item.publishStatus}
    />
  );

  return (
    <>
      <ResultItemRow
        action={action}
        nested={nested}
        focused={focused}
        rowRef={rowRef}
        testId={`result-item-${item.type}`}
      >
        {body}
      </ResultItemRow>
      {item.canvasUrl && item.publishStatus === "published" ? (
        <a
          href={item.canvasUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="ml-2 text-12 text-link underline"
          data-testid="result-item-open-canvas"
          onClick={(event) => {
            event.stopPropagation();
          }}
        >
          Open Canvas
        </a>
      ) : null}
      {dialogArtifact ? (
        <ArtifactDialog
          artifact={dialogArtifact}
          open={artifactOpen}
          onOpenChange={setArtifactOpen}
        />
      ) : null}
      <Dialog open={metadataOpen} onOpenChange={setMetadataOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{item.title}</DialogTitle>
          </DialogHeader>
          <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-2 text-12">
            <dt className="text-t3">Type</dt>
            <dd className="break-words text-t1">{itemTypeLabel(item)}</dd>
            <dt className="text-t3">Durable ID</dt>
            <dd className="break-all font-mono text-t1">{durableId}</dd>
            <dt className="text-t3">Metadata</dt>
            <dd className="max-h-56 overflow-auto whitespace-pre-wrap break-all font-mono text-11 text-t1">
              {JSON.stringify(item.displayMetadata, null, 2)}
            </dd>
          </dl>
        </DialogContent>
      </Dialog>
    </>
  );
}

/**
 * What an attempt submitted, in both surfaces that show a Result: primary
 * items bare, the rest behind the sidebar's "N supporting" disclosure.
 */
export function ResultItems({
  attempt,
  projectId,
  taskId,
  focusItemRef,
  prStatus,
}: {
  attempt: ResultTaskAttemptView;
  projectId: string;
  taskId: string;
  /** What a `resultItem` ref named: opens the tail when the item is in it. */
  focusItemRef?: string | null;
  /** The live status of a pull request by number; absent where the host reads no artifacts. */
  prStatus?: (pullRequestNumber: number) => PrStatus | undefined;
}) {
  const items = attempt.items.filter(isDeliverableResultItem);
  const focusIsInTail = items.some((item) => item.role !== "primary" && item.ref === focusItemRef);
  const [tailOpen, setTailOpen] = useTranscriptDisclosure(`result-tail:${attempt.id}`);
  // A ref into the tail reveals it once; the reader's toggle owns it after.
  const [settledFocusRef, setSettledFocusRef] = useState<string | null>(null);
  const revealing = focusIsInTail && settledFocusRef !== focusItemRef;
  const open = tailOpen || revealing;
  const pullRequestOf = (item: ResultTaskItemView) =>
    resultItemPullRequest(item, attempt.publication);
  return (
    <ResultItemList
      items={items}
      tailOpen={open}
      onToggleTail={() => {
        if (revealing) setSettledFocusRef(focusItemRef ?? null);
        setTailOpen(!open);
      }}
      renderLine={(item, { nested }) => {
        const pullRequest = pullRequestOf(item);
        return (
          <ResultItemLine
            item={item}
            pullRequest={pullRequest}
            prStatus={pullRequest ? prStatus?.(pullRequest.number) : undefined}
            projectId={projectId}
            taskId={taskId}
            resultAttemptRef={attempt.ref}
            focused={item.ref === focusItemRef}
            nested={nested}
          />
        );
      }}
    />
  );
}
