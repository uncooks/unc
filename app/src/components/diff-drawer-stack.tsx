"use client";

import { useCallback, useState } from "react";
import { Download, ExternalLink } from "lucide-react";

import { trpc } from "@/components/providers";
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
} from "@/components/ui/drawer";
import { DiffSkeleton } from "@/components/diff-review/diff-skeleton";
import { CommitArtifactDrawerBody } from "@/components/commit-artifact-drawer-body";
import {
  DiffQualityChips,
  DiffReview,
  DiffScopeSwitcher,
  useDiffReviewDraft,
  useScopeDiff,
  type DiffScope,
} from "@/components/diff-review/diff-review";
import {
  useDiffDrawerContext,
  type CommitDrawerEntry,
  type ScopeDrawerEntry,
} from "@/contexts/diff-drawer";
import { useIsNarrow } from "@/hooks/use-mobile";
import { parseCommitRefData } from "@/lib/commit-artifact";
import { snapshotPatchUrl, SnapshotEmpty } from "@/components/diff-review/snapshot-presentation";
import { branchUrlFor, commitUrlFor } from "@/lib/git-urls";
import { cn } from "@/lib/utils";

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

function DownloadPatchButton({ snapshotId }: { snapshotId: string | null | undefined }) {
  return snapshotId ? (
    <a
      href={snapshotPatchUrl(snapshotId)}
      className="iconbtn size-7"
      aria-label="Download patch"
      title="Download patch"
      data-testid="diff-drawer-download-patch"
    >
      <Download className="size-4" />
    </a>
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
  const artifactSlice = trpc.task.artifactSlice.useQuery({
    projectId: entry.projectId,
    taskId: entry.taskId,
  });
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
  const links = useRepoLinks(entry.projectId);
  const isNarrow = useIsNarrow();

  // The comment draft lives HERE, not inside `DiffReview`.
  //
  // Collapsing the drawer swaps the review surface for the manifest, which
  // unmounts `DiffReview` — and with it, every half-written comment. This
  // component stays mounted across both modes, so the draft does too. Same
  // reason `PlanApprovalView` lifts its own draft to the chat panel.
  // The upload gate, the feedback text, the last Send's command identity and
  // the draft's upload ownership live here too: a file still uploading when
  // Collapse or a scope tab unmounts its field lands in the draft later, and
  // Send waits for it after the review comes back. See `DiffReviewDraft`.
  const draft = useDiffReviewDraft(entry.taskId);

  const commit = identity ? { ...identity, changedFiles: commitSnapshot.data?.files ?? [] } : null;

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
      <DrawerContent
        className={drawerContentClass}
        expanded={entry.expanded}
        onExpandedChange={(expanded) => {
          if (expanded && peekedPath) onScopeChange("commit");
          onExpandedChange(expanded);
        }}
        // The one expand control, labelled so it reads as the way into the
        // review rather than as a corner glyph.
        expandLabel={entry.expanded ? "Collapse" : "Review"}
        // The scope switcher rides with it: both change WHAT the drawer is
        // showing, so they belong in one cluster rather than on separate rows.
        expandControls={
          commit ? (
            <>
              {entry.expanded && (
                <DiffScopeSwitcher
                  scope={entry.scope}
                  available={diff.data?.scopes}
                  onScopeChange={onScopeChange}
                />
              )}
              <DownloadPatchButton
                snapshotId={(entry.expanded ? diff : commitSnapshot).data?.snapshotId}
              />
            </>
          ) : undefined
        }
        // Full-screen on a phone: a split diff wants ~160 columns, and there is
        // no width left to give a tree beside it.
        style={entry.expanded ? { maxWidth: isNarrow ? "100vw" : REVIEW_MAX_WIDTH } : undefined}
      >
        {isLoading ? (
          <>
            <DrawerHeader>
              <DrawerTitle>Loading commit…</DrawerTitle>
              <DrawerDescription />
            </DrawerHeader>
            <DiffSkeleton />
          </>
        ) : !artifact || !commit ? (
          <DrawerHeader>
            <DrawerTitle>Commit not found</DrawerTitle>
            <DrawerDescription>
              This commit artifact is no longer available or is malformed.
            </DrawerDescription>
          </DrawerHeader>
        ) : (
          <>
            {/* Right padding reserves the overlaid control cluster's width:
                download plus `Review` when collapsed, download plus the scope
                switcher plus `Collapse` when expanded. The title truncates into
                it rather than sliding underneath.

                Only where the cluster is actually overlaid. Below `@2xl` it is
                a row of its own (see `DrawerContent`), and reserving 24rem of a
                390px drawer for chrome that is not there left the title and
                both branch refs at zero width — a header of two link glyphs and
                an ellipsis. */}
            <DrawerHeader
              className={cn(
                "gap-1.5",
                entry.expanded ? "@2xl/drawer:pr-[24rem]" : "@2xl/drawer:pr-40",
              )}
            >
              <DrawerTitle className="min-w-0 truncate text-14 font-medium text-t1">
                {commit.message}
              </DrawerTitle>
              <DrawerDescription asChild>
                <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 font-mono text-12 text-t3">
                  <ScopeSubtitle
                    scope={shownScope}
                    sha={commit.sha}
                    branch={shownBranch}
                    baseLabel={diff.data?.baseLabel ?? null}
                    links={links}
                    linkBranches={false}
                    withdrawn={commit.rewriteRetired === true}
                  />
                  <DiffQualityChips diff={entry.expanded ? diff : commitSnapshot} />
                </div>
              </DrawerDescription>
            </DrawerHeader>

            {entry.expanded ? (
              <DiffReview
                projectId={entry.projectId}
                taskId={entry.taskId}
                scope={entry.scope}
                initialPath={peekedPath ?? undefined}
                sha={commit.sha}
                diff={diff}
                draft={draft}
                onSubmitted={onClose}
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
      </DrawerContent>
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
      <DrawerContent
        className={drawerContentClass}
        expanded={entry.expanded}
        onExpandedChange={onExpandedChange}
        expandControls={
          <>
            <DiffScopeSwitcher
              scope={entry.scope}
              available={diff.data?.scopes}
              onScopeChange={onScopeChange}
            />
            <DownloadPatchButton snapshotId={diff.data?.snapshotId} />
          </>
        }
        style={entry.expanded ? { maxWidth: isNarrow ? "100vw" : REVIEW_MAX_WIDTH } : undefined}
      >
        <DrawerHeader
          className={cn("gap-1.5", entry.expanded ? "@2xl/drawer:pr-[24rem]" : "@2xl/drawer:pr-40")}
        >
          <DrawerTitle className="min-w-0 truncate text-14 font-medium text-t1">
            {scopeTitle(entry.scope)}
          </DrawerTitle>
          <DrawerDescription asChild>
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 font-mono text-12 text-t3">
              <ScopeSubtitle
                scope={entry.scope}
                sha={null}
                branch={shownBranch}
                baseLabel={diff.data?.baseLabel ?? null}
                links={links}
              />
              <DiffQualityChips diff={diff} />
            </div>
          </DrawerDescription>
        </DrawerHeader>

        <DiffReview
          projectId={entry.projectId}
          taskId={entry.taskId}
          scope={entry.scope}
          {...(agent !== null ? { agentId: agent } : {})}
          {...(entry.path ? { initialPath: entry.path } : {})}
          diff={diff}
          draft={draft}
          onSubmitted={onClose}
        />
      </DrawerContent>
    </Drawer>
  );
}

/**
 * What the drawer is showing, in one line, said the way a person would say it.
 *
 * One shape per scope, because the three are not variations on a comparison —
 * they are three different things to look at:
 *
 * - `commit` — the sha and the branch it landed on. Nothing else: a commit is
 *   always against its parent, so saying so adds a word and no information.
 * - `uncommitted` — work sitting on top of a branch. HEAD is implied by the
 *   word "uncommitted".
 * - `task` — a range, written as one: `main … unc/…/coordinator`. The ellipsis
 *   does the work "vs" was doing badly.
 */
function ScopeSubtitle({
  scope,
  sha,
  branch,
  baseLabel,
  links,
  linkBranches = true,
  withdrawn = false,
}: {
  scope: DiffScope;
  /** Null for a scope with no commit behind it. */
  sha: string | null;
  branch: string;
  baseLabel: string | null;
  links: RepoLinks;
  /**
   * False for a commit: its branch and base are history, and the project's
   * current repository may no longer be the one they were pushed to, so they
   * read as text rather than link to whatever that repository holds today.
   */
  linkBranches?: boolean;
  /** The branch no longer carries this commit, so its sha links nowhere. */
  withdrawn?: boolean;
}) {
  const branchLinks = linkBranches ? links : null;
  // A scope drawer opened for an agent with no branch yet has nothing to name.
  const branchRef = branch ? <BranchRef branch={branch} links={branchLinks} /> : null;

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
        {baseLabel ? <BranchRef branch={baseLabel} links={branchLinks} /> : <span>base</span>}
        <span aria-hidden>…</span>
        {branchRef ?? <span>this task</span>}
      </>
    );
  }
  return (
    <>
      {sha ? <ShaRef sha={sha} links={links} withdrawn={withdrawn} /> : null}
      <span aria-hidden>·</span>
      {branchRef}
      {withdrawn ? (
        <span className="shrink-0 text-t3" data-testid="commit-drawer-withdrawn">
          no longer on the branch
        </span>
      ) : null}
    </>
  );
}

function ShaRef({
  sha,
  links,
  withdrawn = false,
}: {
  sha: string;
  links: RepoLinks;
  withdrawn?: boolean;
}) {
  const short = sha.slice(0, 7);
  // A rewritten branch dropped this commit. The provider would answer 404, so
  // the sha is shown as plain text rather than as a link that goes nowhere.
  if (!links || withdrawn)
    return <span className={withdrawn ? "line-through" : undefined}>{short}</span>;
  return (
    <a
      href={commitUrlFor(links.gitProvider, links.repoUrl, sha)}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex shrink-0 items-center gap-1 transition-colors hover:text-t1"
      data-testid="commit-drawer-sha-link"
    >
      {short}
      <ExternalLink className="size-3" />
    </a>
  );
}

/**
 * `shrink-0 max-w-full`, not `min-w-0` alone.
 *
 * The subtitle is a wrapping flex row, and a shrinkable ref in it competes with
 * its siblings for the line: on a phone `main … unc/some-slug-574/coordinator`
 * crushed both sides to nothing and left a row of two link glyphs and an
 * ellipsis. Refusing to shrink makes an over-long ref take a LINE of its own
 * instead, where `max-w-full` caps it at the drawer's width and the truncation
 * finally costs only the head of one long branch name. `title` carries the
 * whole thing for anyone who needs the rest.
 */
function BranchRef({ branch, links }: { branch: string; links: RepoLinks }) {
  if (!links)
    return (
      <span
        className="max-w-full shrink-0 truncate"
        title={branch}
        data-testid="commit-drawer-branch"
      >
        {branch}
      </span>
    );
  return (
    <a
      href={branchUrlFor(links.gitProvider, links.repoUrl, branch)}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex max-w-full shrink-0 items-center gap-1 transition-colors hover:text-t1"
      title={branch}
      data-testid="commit-drawer-branch-link"
    >
      <span className="truncate">{branch}</span>
      <ExternalLink className="size-3 shrink-0" />
    </a>
  );
}
