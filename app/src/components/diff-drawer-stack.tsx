"use client";

import { useCallback, useEffect, useState } from "react";
import { Download } from "lucide-react";

import { trpc } from "@/components/providers";
import { CopyableRef } from "@/components/copyable-ref";
import { Drawer } from "@/components/ui/drawer";
import { RefDrawerContent } from "@/components/ref-header/ref-drawer-content";
import { RefHeader, RefHeaderAction } from "@/components/ref-header/ref-header";
import { DiffSkeleton } from "@/components/diff-review/diff-skeleton";
import { CommitArtifactDrawerBody } from "@/components/commit-artifact-drawer-body";
import {
  DiffQualityChips,
  DiffReview,
  DiffScopeSwitcher,
  useDiffReviewDraft,
  useScopeDiff,
  type DiffScope,
  type DiffReviewDraft,
} from "@/components/diff-review/diff-review";
import {
  useDiffDrawerContext,
  type CommitDrawerEntry,
  type ScopeDrawerEntry,
} from "@/contexts/diff-drawer";
import { useIsNarrow } from "@/hooks/use-mobile";
import { parseCommitRefData } from "@/lib/commit-artifact";
import { snapshotPatchUrl, SnapshotEmpty } from "@/components/diff-review/snapshot-presentation";
import { useHistoricalBranchOpen } from "@/hooks/use-historical-branch-open";
import { branchUrlFor } from "@/lib/git-urls";

import { useCommandDraftStore } from "@/components/command-draft-provider";
import { useCommandOutbox } from "@/components/command-outbox-provider";
import { commandOverlay } from "@/lib/command-overlay";
import { useEventCallback } from "@/hooks/use-event-callback";
import { useTaskCommand } from "@/hooks/use-task-command";
import { isBlankMarkdown } from "@/lib/blank-markdown";

function useDiffReviewSettlement(
  draft: DiffReviewDraft,
  scopeKey: string | null,
  onClose: () => void,
) {
  const drafts = useCommandDraftStore();
  const outbox = useCommandOutbox();
  const { owner, sent, readComments, setComments, setEditing, uploadOwnership } = draft;
  const closeIfEmpty = useEventCallback((settledScope: string, hasRemaining: boolean) => {
    if (
      settledScope === scopeKey &&
      !hasRemaining &&
      isBlankMarkdown(drafts.trayNotes.readLive(owner, "feedback")) &&
      !drafts.trayNotes.isUploading(owner)
    )
      onClose();
  });
  useEffect(
    () =>
      commandOverlay.onSettled((entry, failure) => {
        const batch = sent.current.get(entry.commandId);
        if (!batch) return;
        sent.current.delete(entry.commandId);
        if (failure) return;
        const sentBodies = new Map(batch.comments.map(({ id, body }) => [id, body]));
        const shouldKeep = (comment: DiffReviewDraft["comments"][number]) =>
          comment.scopeKey !== batch.scopeKey || sentBodies.get(comment.id) !== comment.body;
        const remaining = readComments().filter(shouldKeep);
        drafts.settle(entry.commandId, batch.noteSnapshot);
        setComments((current) => current.filter(shouldKeep));
        setEditing((current) =>
          current && sentBodies.has(current.id) && !remaining.some(({ id }) => id === current.id)
            ? null
            : current,
        );
        closeIfEmpty(batch.scopeKey, remaining.length > 0);
      }),
    [sent, drafts, readComments, setComments, setEditing, closeIfEmpty],
  );
  useEffect(
    () =>
      outbox.onRefused((entry) => {
        const batch = sent.current.get(entry.commandId);
        if (!batch) return;
        sent.current.delete(entry.commandId);
        drafts.restore(batch.noteSnapshot);
      }),
    [outbox, drafts, sent],
  );
  useEffect(
    () => () => {
      drafts.discard(owner);
      sent.current.clear();
      queueMicrotask(() => void uploadOwnership?.discardAll());
    },
    [drafts, owner, sent, uploadOwnership],
  );
}

const drawerContentClass =
  "flex h-[100dvh] max-h-[100dvh] min-h-0 flex-col gap-0 rounded-none border-0 border-l border-[var(--line)] bg-[var(--content)] p-0 shadow-lg outline-none";

/**
 * Width for the expanded review surface.
 *
 * Through `style`, not a class. `DrawerContent`'s width comes from four
 * `data-[vaul-drawer-direction=right]:{,sm:,md:,lg:}max-w-*` defaults, and
 * tailwind-merge keys its conflict groups by MODIFIER SET — so an unprefixed
 * `max-w-*` in `className` silently loses to all three responsive variants
 * above `sm`. `style` is applied after the spread and wins outright.
 *
 * A split diff wants ~160 columns before it stops wrapping, and the tree eats
 * 18rem of that, so this is deliberately close to the full viewport.
 */
const REVIEW_MAX_WIDTH = "min(96vw, 1800px)";

/**
 * Renders the drawer body for each open diff on the stack — a commit artifact,
 * or a scope with no artifact behind it (the sidebar's Changes section pointing
 * at an agent's working tree).
 *
 * Mounted once at the app layout next to `MemoryLinkStack` and `UncLinkStack`.
 */
export function DiffDrawerStack() {
  const ctx = useDiffDrawerContext();
  if (!ctx || ctx.stack.length === 0) return null;
  return (
    <>
      {ctx.stack.map((entry, i) => {
        // Each entry closes ITSELF. Wiring every drawer's `onOpenChange` to
        // `closeTop` meant dismissing a lower one popped the top instead,
        // leaving the dismissed drawer on screen.
        const onClose = () => {
          ctx.closeAt(i);
        };
        const onExpandedChange = (expanded: boolean) => {
          ctx.updateAt(i, { expanded });
        };
        const onScopeChange = (scope: DiffScope) => {
          ctx.updateAt(i, { scope });
        };
        return entry.kind === "commit" ? (
          <CommitDrawerEntryRenderer
            key={`commit-${entry.artifactId}-${String(i)}`}
            entry={entry}
            onClose={onClose}
            onExpandedChange={onExpandedChange}
            onScopeChange={onScopeChange}
          />
        ) : (
          <ScopeDrawerEntryRenderer
            key={`scope-${String(i)}`}
            entry={entry}
            onClose={onClose}
            onExpandedChange={onExpandedChange}
            onScopeChange={onScopeChange}
          />
        );
      })}
    </>
  );
}

/** Null when the project is repo-less — nothing to link to. */
type RepoLinks = { repoUrl: string; gitProvider: "github" | "gitlab" } | null;

function useRepoLinks(projectId: string): RepoLinks {
  const { data: project } = trpc.project.get.useQuery({ id: projectId });
  // A repo-less project has neither a URL nor a provider — no host to link to,
  // so the identity renders as plain text.
  return project?.repoUrl && project.gitProvider
    ? { repoUrl: project.repoUrl, gitProvider: project.gitProvider }
    : null;
}

function DownloadPatchAction({ snapshotId }: { snapshotId: string | null | undefined }) {
  return snapshotId ? (
    <RefHeaderAction
      label="Download patch"
      icon={<Download className="size-3.5" aria-hidden="true" />}
      href={snapshotPatchUrl(snapshotId)}
      download
      data-testid="diff-drawer-download-patch"
    />
  ) : null;
}

/**
 * A commit artifact: a manifest of what it touched, expanding into the review
 * surface. The artifact list carries commit identity while the narrow changed
 * files query loads the diff manifest only for the open drawer.
 */
function CommitDrawerEntryRenderer({
  entry,
  onClose,
  onExpandedChange,
  onScopeChange,
}: {
  entry: CommitDrawerEntry;
  onClose: () => void;
  onExpandedChange: (expanded: boolean) => void;
  onScopeChange: (scope: DiffScope) => void;
}) {
  const [peekedPath, setPeekedPath] = useState<string | null>(null);
  // Remote retirement need not change the task card version. A cached slice
  // can display and copy refs, but only a current drawer read can offer Open.
  const artifactSlice = trpc.task.artifactSlice.useQuery(
    {
      projectId: entry.projectId,
      taskId: entry.taskId,
    },
    { refetchOnMount: "always" },
  );
  const eligible =
    artifactSlice.isSuccess &&
    artifactSlice.isFetchedAfterMount &&
    artifactSlice.data.commitCandidates.includes(entry.artifactId);
  const artifactSummary = artifactSlice.data?.artifacts.find(
    (candidate) => candidate.id === entry.artifactId,
  );
  const artifact = artifactSummary;
  const identity = artifact ? parseCommitRefData(artifact.refData) : null;
  const commitSnapshot = useScopeDiff({
    projectId: entry.projectId,
    taskId: entry.taskId,
    scope: "commit",
    ...(identity ? { sha: identity.sha } : {}),
  });
  const isLoading = artifactSlice.isLoading;

  const isNarrow = useIsNarrow();

  // The comment draft lives HERE, not inside `DiffReview`.
  //
  // Collapsing the drawer swaps the review surface for the manifest, which
  // unmounts `DiffReview` — and with it, every half-written comment. This
  // component stays mounted across both modes, so the draft does too. Same
  // The drawer keeps the draft lifetime and confirms sends even while its
  // review body is collapsed. Its note and uploads use the same owner key.
  const draft = useDiffReviewDraft(entry.taskId);

  const commit = identity ? { ...identity, changedFiles: commitSnapshot.data?.files ?? [] } : null;
  const scopeKey = `${entry.scope}:${commit?.sha ?? ""}`;
  // Keep the command evidence reader mounted when the expanded review closes.
  const command = useTaskCommand(
    entry.projectId,
    entry.taskId,
    "result",
    `diff:${entry.taskId}:${scopeKey}`,
  );
  useDiffReviewSettlement(draft, entry.expanded && commit ? scopeKey : null, onClose);

  // Hoisted out of `DiffReview` so the header can name what is on screen —
  // the range, the branch, any quality warning — on the same line as the
  // commit it belongs to. The collapsed view reads the commit snapshot.
  const diff = useScopeDiff({
    projectId: entry.projectId,
    taskId: entry.taskId,
    scope: entry.scope,
    ...(commit ? { sha: commit.sha } : {}),
  });

  const { refetch: refetchCommitSnapshot } = commitSnapshot;
  const refetchCommit = useCallback(() => {
    void refetchCommitSnapshot();
  }, [refetchCommitSnapshot]);

  // Collapsed, the drawer is showing the commit itself whatever scope the
  // switcher was left on.
  const shownScope: DiffScope = entry.expanded ? entry.scope : "commit";
  // Scope `task` is the COORDINATOR's branch, and this commit's is whichever
  // agent made it — a worker's, for a worker's commit. Naming that over a
  // coordinator diff would be wrong in the header and in the patch filename.
  const shownBranch =
    shownScope === "task" ? (diff.data?.headLabel ?? commit?.branch ?? "") : (commit?.branch ?? "");

  return (
    <Drawer
      direction="right"
      shouldScaleBackground={false}
      open
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
    >
      <RefDrawerContent
        className={drawerContentClass}
        expanded={entry.expanded}
        onExpandedChange={(expanded) => {
          if (expanded && peekedPath) onScopeChange("commit");
          onExpandedChange(expanded);
        }}
        // Full-screen on a phone: a split diff wants ~160 columns, and there is
        // no width left to give a tree beside it.
        style={entry.expanded ? { maxWidth: isNarrow ? "100vw" : REVIEW_MAX_WIDTH } : undefined}
      >
        {isLoading ? (
          <>
            <RefHeader
              surface="drawer"
              kind="commit"
              kindLabel="Commit"
              refValue={null}
              description="Loading commit…"
            />
            <DiffSkeleton />
          </>
        ) : !artifact || !commit ? (
          <RefHeader
            surface="drawer"
            kind="commit"
            kindLabel="Commit"
            refValue={null}
            description="Commit not found. This commit artifact is no longer available or is malformed."
          />
        ) : (
          <>
            <RefHeader
              surface="drawer"
              kind="commit"
              kindLabel="Commit"
              title={commit.message}
              refValue={null}
              facts={
                <>
                  <ShaRef
                    sha={commit.sha}
                    entry={entry}
                    remoteId={eligible ? artifactSlice.data.remoteId : null}
                    withdrawn={commit.rewriteRetired === true}
                  />
                  <ScopeFacts
                    scope={shownScope}
                    branch={shownBranch}
                    baseLabel={diff.data?.baseLabel ?? null}
                    links={null}
                    withdrawn={commit.rewriteRetired === true}
                  />
                  <DiffQualityChips diff={entry.expanded ? diff : commitSnapshot} />
                </>
              }
              viewControls={
                entry.expanded ? (
                  <DiffScopeSwitcher
                    scope={entry.scope}
                    available={diff.data?.scopes}
                    onScopeChange={onScopeChange}
                  />
                ) : undefined
              }
              actions={
                <DownloadPatchAction
                  snapshotId={(entry.expanded ? diff : commitSnapshot).data?.snapshotId}
                />
              }
            />

            {entry.expanded ? (
              <DiffReview
                projectId={entry.projectId}
                taskId={entry.taskId}
                scope={entry.scope}
                initialPath={peekedPath ?? undefined}
                sha={commit.sha}
                diff={diff}
                draft={draft}
                command={command}
              />
            ) : commitSnapshot.isPending ? (
              <DiffSkeleton />
            ) : commitSnapshot.isError ? (
              <div className="p-3 text-13 text-t3">
                Could not read this snapshot: {commitSnapshot.error.message}{" "}
                <button type="button" className="btn btn-ghost" onClick={refetchCommit}>
                  Retry
                </button>
              </div>
            ) : !commitSnapshot.data?.snapshotId ? (
              <p className="p-3 text-13 text-t3">
                <SnapshotEmpty scope="commit" snapshotId={null} />
              </p>
            ) : (
              <CommitArtifactDrawerBody
                commit={commit}
                projectId={entry.projectId}
                taskId={entry.taskId}
                snapshotId={commitSnapshot.data.snapshotId}
                peeked={peekedPath}
                onPeekChange={setPeekedPath}
                onExpired={refetchCommit}
              />
            )}
          </>
        )}
      </RefDrawerContent>
    </Drawer>
  );
}

/** What the drawer calls a scope with no commit behind it. */
function scopeTitle(scope: DiffScope): string {
  if (scope === "uncommitted") return "Uncommitted changes";
  if (scope === "task") return "Task changes";
  return "Commit";
}

/**
 * A scope with no artifact: the sidebar's Changes section, pointing at one
 * agent's working tree.
 *
 * Always the review surface — there is no manifest to collapse to, so the
 * drawer's expand toggle only trades width.
 */
function ScopeDrawerEntryRenderer({
  entry,
  onClose,
  onExpandedChange,
  onScopeChange,
}: {
  entry: ScopeDrawerEntry;
  onClose: () => void;
  onExpandedChange: (expanded: boolean) => void;
  onScopeChange: (scope: DiffScope) => void;
}) {
  const links = useRepoLinks(entry.projectId);
  const isNarrow = useIsNarrow();
  // Outlives a scope change. See `CommitDrawerEntryRenderer`.
  const draft = useDiffReviewDraft(entry.taskId);
  const scopeKey = `${entry.scope}:`;
  const command = useTaskCommand(
    entry.projectId,
    entry.taskId,
    "result",
    `diff:${entry.taskId}:${scopeKey}`,
  );
  useDiffReviewSettlement(draft, scopeKey, onClose);

  // The agent identity belongs to `uncommitted` and to nothing else: scope
  // `task` diffs the COORDINATOR's branch, so carrying a worker id into it
  // would read one worktree while naming another's revs. Dropped here as well
  // as in the router, so the query key changes with the scope.
  const agent = entry.scope === "uncommitted" && entry.agentId !== undefined ? entry.agentId : null;

  const diff = useScopeDiff({
    projectId: entry.projectId,
    taskId: entry.taskId,
    scope: entry.scope,
    ...(agent !== null ? { agentId: agent } : {}),
  });

  // `entry.branch` belongs to the agent this drawer was opened for. Scope
  // `task` diffs the coordinator's branch instead, so it takes its name from
  // the response rather than from the agent that asked.
  const shownBranch =
    entry.scope === "task" ? (diff.data?.headLabel ?? entry.branch ?? "") : (entry.branch ?? "");

  return (
    <Drawer
      direction="right"
      shouldScaleBackground={false}
      open
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
    >
      <RefDrawerContent
        className={drawerContentClass}
        expanded={entry.expanded}
        onExpandedChange={onExpandedChange}
        style={entry.expanded ? { maxWidth: isNarrow ? "100vw" : REVIEW_MAX_WIDTH } : undefined}
      >
        <RefHeader
          surface="drawer"
          kind="branch"
          kindLabel="Changes"
          title={scopeTitle(entry.scope)}
          refValue={null}
          facts={
            <>
              <ScopeFacts
                scope={entry.scope}
                branch={shownBranch}
                baseLabel={diff.data?.baseLabel ?? null}
                links={links}
              />
              <DiffQualityChips diff={diff} />
            </>
          }
          viewControls={
            <DiffScopeSwitcher
              scope={entry.scope}
              available={diff.data?.scopes}
              onScopeChange={onScopeChange}
            />
          }
          actions={<DownloadPatchAction snapshotId={diff.data?.snapshotId} />}
        />

        <DiffReview
          projectId={entry.projectId}
          taskId={entry.taskId}
          scope={entry.scope}
          {...(agent !== null ? { agentId: agent } : {})}
          {...(entry.path ? { initialPath: entry.path } : {})}
          diff={diff}
          draft={draft}
          command={command}
        />
      </RefDrawerContent>
    </Drawer>
  );
}

/**
 * What the drawer is showing, said the way a person would say it. A commit
 * drawer puts its sha first; this follows it.
 *
 * One shape per scope, because the three are not variations on a comparison —
 * they are three different things to look at:
 *
 * - `commit` — the branch it landed on. Nothing else: a commit is always
 *   against its parent, so saying so adds a word and no information.
 * - `uncommitted` — work sitting on top of a branch. HEAD is implied by the
 *   word "uncommitted".
 * - `task` — a range, written as one: `main … unc/…/coordinator`. The ellipsis
 *   does the work "vs" was doing badly.
 */
function ScopeFacts({
  scope,
  branch,
  baseLabel,
  links,

  withdrawn = false,
}: {
  scope: DiffScope;
  branch: string;
  baseLabel: string | null;
  links: RepoLinks;
  /** The branch no longer carries this commit, so its sha links nowhere. */
  withdrawn?: boolean;
}) {
  // A scope drawer opened for an agent with no branch yet has nothing to name.
  const branchRef = branch ? <BranchRef branch={branch} links={links} /> : null;

  if (scope === "uncommitted") {
    return (
      <>
        <span>{branchRef ? "uncommitted on" : "uncommitted"}</span>
        {branchRef}
      </>
    );
  }
  if (scope === "task") {
    return (
      <>
        {baseLabel ? <BranchRef branch={baseLabel} links={links} /> : <span>base</span>}
        <span aria-hidden>…</span>
        {branchRef ?? <span>this task</span>}
      </>
    );
  }
  return (
    <>
      {branchRef}
      {withdrawn ? (
        <span className="shrink-0" data-testid="commit-drawer-withdrawn">
          no longer on the branch
        </span>
      ) : null}
    </>
  );
}

/**
 * The short sha on screen; the full one is what gets copied. No `·` before
 * what follows: on a phone the line wraps there, and the dot would dangle.
 */
function ShaRef({
  sha,
  entry,
  remoteId,
  withdrawn,
}: {
  sha: string;
  entry: CommitDrawerEntry;
  remoteId: string | null | undefined;
  withdrawn: boolean;
}) {
  const { projectId, taskId, artifactId } = entry;
  const { open, pending } = useHistoricalBranchOpen(
    remoteId && !withdrawn && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(sha)
      ? { projectId, taskId, remoteId, artifactId, sha }
      : null,
    projectId,
  );
  return (
    <CopyableRef
      value={sha}
      display={sha.slice(0, 7)}
      action={open ? { open, pending, testId: "commit-drawer-sha-link" } : undefined}
      textProps={{ "data-testid": "commit-drawer-sha-text" }}
      copyLabel="Copy commit sha"
      className={withdrawn ? "shrink-0 line-through" : "shrink-0"}
    />
  );
}

/**
 * `shrink-0 max-w-full`, not `min-w-0` alone.
 *
 * The ref line is a wrapping flex row, and a shrinkable ref in it competes with
 * its siblings for the line: on a phone `main … unc/some-slug-574/coordinator`
 * crushed both sides to nothing and left a row of two link glyphs and an
 * ellipsis. Refusing to shrink makes an over-long ref take a LINE of its own
 * instead, where `max-w-full` caps it at the drawer's width and the truncation
 * finally costs only the head of one long branch name. The ref's `title`
 * carries the whole thing for anyone who needs the rest.
 */
function BranchRef({ branch, links }: { branch: string; links: RepoLinks }) {
  return (
    <CopyableRef
      value={branch}
      href={links ? branchUrlFor(links.gitProvider, links.repoUrl, branch) : undefined}
      linkProps={{ title: branch, "data-testid": "commit-drawer-branch-link" }}
      textProps={{ title: branch, "data-testid": "commit-drawer-branch" }}
      copyLabel="Copy branch name"
      className="max-w-full shrink-0"
    />
  );
}
