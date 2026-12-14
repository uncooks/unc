import type { ResolvedArtifact } from "@/components/artifact-renderer";
import type { JsonValue } from "@/lib/json-value";
import { safeExternalHttpsUrl } from "@/lib/safe-external-url";
import {
  ARTIFACT_TYPE_LABEL,
  NON_DELIVERABLE_ARTIFACT_TYPES,
  STORED_FILE_ARTIFACT_TYPES,
} from "@/lib/artifact-view";
import type { ResultTaskAttemptView, ResultTaskItemView } from "@/server/engine/results/task-view";

/**
 * How a Result item is presented, shared by the web Result card and the Slack
 * details panel embed. Pure: no React, no server I/O.
 */

/**
 * Where a Result item's row leads.
 *
 * A stored-file artifact reaches `ArtifactDialog`, which has a body for each
 * of those types: zoom/pan for a screenshot, a sandboxed iframe for a
 * snippet, rendered patches and Markdown, or a download for a plain file. A
 * commit opens the shared commit diff drawer; a child task opens that task.
 *
 * A code item's snapshot is frozen at submission, before the attempt's pull
 * request exists, so the designated pull request the attempt was published
 * as is the provider link whenever the snapshot carries none.
 */
export function resultItemOpenTarget(
  item: ResultTaskItemView,
  pullRequest: ResultItemPullRequest | null = null,
): {
  href: string | null;
  dialogArtifact: ResolvedArtifact | null;
  commitArtifact: { artifactId: string; taskId: string | null } | null;
  durableId: string;
} {
  const asObject = (value: JsonValue | undefined): Readonly<Record<string, JsonValue>> | null =>
    typeof value === "object" && value !== null && !Array.isArray(value) ? value : null;
  const metadata = item.displayMetadata;
  const artifactSnapshot = asObject(metadata.artifactSnapshot);
  const artifactType =
    artifactSnapshot && typeof artifactSnapshot.type === "string" ? artifactSnapshot.type : null;
  const artifactRef = asObject(artifactSnapshot?.refData);
  const providerUrl = safeExternalHttpsUrl(item.snapshot?.prUrl ?? pullRequest?.url);
  const artifactUrl =
    [artifactSnapshot?.prUrl, artifactRef?.url, artifactRef?.href]
      .map(safeExternalHttpsUrl)
      .find((value): value is string => value !== null) ?? null;
  // A commit has no stored file; it opens in the diff drawer every other
  // commit row uses. Only stored-file artifacts reach the dialog.
  const commitArtifact =
    item.artifactId && artifactType === "commit"
      ? {
          artifactId: item.artifactId,
          taskId: typeof artifactSnapshot?.taskId === "string" ? artifactSnapshot.taskId : null,
        }
      : null;
  const childTaskId =
    artifactType === "task" && typeof artifactRef?.child_task_id === "string"
      ? artifactRef.child_task_id
      : null;
  const storedFileType =
    artifactType === null
      ? "file"
      : ([...STORED_FILE_ARTIFACT_TYPES].find((type) => type === artifactType) ?? null);
  const dialogArtifact: ResolvedArtifact | null =
    item.artifactId && storedFileType
      ? {
          id: item.artifactId,
          type: storedFileType,
          title:
            typeof artifactSnapshot?.title === "string" && artifactSnapshot.title.length > 0
              ? artifactSnapshot.title
              : item.title,
          seq: typeof artifactSnapshot?.seq === "number" ? artifactSnapshot.seq : null,
        }
      : null;
  const href =
    dialogArtifact !== null || commitArtifact !== null
      ? null
      : item.type === "repository_snapshot" && providerUrl
        ? providerUrl
        : item.directTaskId
          ? `/api/go/task/${encodeURIComponent(item.directTaskId)}`
          : childTaskId
            ? `/api/go/task/${encodeURIComponent(childTaskId)}`
            : item.acceptedResultTaskId
              ? `/api/go/task/${encodeURIComponent(item.acceptedResultTaskId)}`
              : item.snapshot?.sourceTaskId
                ? `/api/go/task/${encodeURIComponent(item.snapshot.sourceTaskId)}`
                : artifactUrl;
  return {
    href,
    dialogArtifact,
    commitArtifact,
    durableId:
      item.artifactId ??
      item.acceptedResultId ??
      item.directTaskId ??
      item.actionReceiptId ??
      item.providerObservationId ??
      item.id,
  };
}

/** The pull request a code item is reviewed through. */
export interface ResultItemPullRequest {
  provider: string | null;
  number: number;
  url: string | null;
}

/** The snapshot's own pull request, else the one the attempt was published
 *  as — which names the primary code item's branch, so only that item. */
export function resultItemPullRequest(
  item: ResultTaskItemView,
  publication: ResultTaskAttemptView["publication"],
): ResultItemPullRequest | null {
  const snapshot = item.snapshot;
  if (snapshot?.prNumber) {
    return { provider: snapshot.provider, number: snapshot.prNumber, url: snapshot.prUrl };
  }
  const designation = publication.designation;
  if (
    designation &&
    item.role === "primary" &&
    item.type === "repository_snapshot" &&
    snapshot?.branch === designation.headBranch
  ) {
    return {
      provider: designation.provider,
      number: designation.pullRequestNumber,
      url: designation.pullRequestUrl,
    };
  }
  return null;
}

/** The row's word for what the item is. The registered type is the engine's
 *  vocabulary; these are the reader's. An artifact says which kind it is —
 *  "artifact" alone tells a reader nothing about a commit or a screenshot. */
export function itemTypeLabel(item: ResultTaskItemView): string {
  if (item.type === "repository_snapshot") return "code";
  if (item.type === "goal_child_snapshot") return "child code";
  if (item.type === "artifact") {
    const snapshot = item.displayMetadata.artifactSnapshot;
    const artifactType =
      typeof snapshot === "object" && snapshot !== null && !Array.isArray(snapshot)
        ? snapshot.type
        : null;
    const known = Object.entries(ARTIFACT_TYPE_LABEL).find(([type]) => type === artifactType);
    if (known) return known[1];
  }
  return item.type.replaceAll("_", " ");
}

/** Attempts frozen before a type became non-deliverable still carry it. */
export function isDeliverableResultItem(item: ResultTaskItemView): boolean {
  const snapshot = item.displayMetadata.artifactSnapshot;
  const type =
    typeof snapshot === "object" && snapshot !== null && !Array.isArray(snapshot)
      ? snapshot.type
      : null;
  return ![...NON_DELIVERABLE_ARTIFACT_TYPES].some((excluded) => excluded === type);
}
