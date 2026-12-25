import type { inferRouterOutputs } from "@trpc/server";
import { getRepoBlobUrl } from "@/lib/repo-blob-url";
import type { AppRouter } from "@/server/trpc/router";

/**
 * The task's repository pair in a project with remotes: which remote the task
 * works on and the branch it starts from. `task.repositorySetup` reports the
 * saved pair and the remotes a setup task may choose; a file tree read scoped
 * to a pair answers with the pair it resolved, so a late response for another
 * pair is recognisable and dropped.
 */
export type RepositorySetup = inferRouterOutputs<AppRouter>["task"]["repositorySetup"];
export type RepositoryRemote = RepositorySetup["remotes"][number];

export interface RepositoryPair {
  remoteId: string;
  baseBranch: string;
}

/** What the user typed: a remote and a branch, blank meaning its default. */
export interface RepositoryPairDraft {
  remoteId: string;
  branch: string;
}

export const REPOSITORY_UNAVAILABLE = "Task repository or base branch is unavailable.";
export const REPOSITORY_NOT_READY = "This repository is not ready. Check its integrations.";
export const REPOSITORY_CHANGED = "Repository selection changed; reload and retry.";
export const REPOSITORY_UNVERIFIED = "Repository setup could not be verified";

/** The tRPC code of a failed read or write, when it carries one. */
export function repositoryErrorCode(error: object | null | undefined): string | undefined {
  if (!error || !("data" in error)) return undefined;
  const { data } = error;
  return typeof data === "object" &&
    data !== null &&
    "code" in data &&
    typeof data.code === "string"
    ? data.code
    : undefined;
}

/**
 * Answers a scoped read would only get again: a refusal, a pair or revision
 * the server no longer has. Retrying them asks the provider for nothing new.
 */
const SETTLED_READ_CODES = new Set([
  "BAD_REQUEST",
  "UNAUTHORIZED",
  "FORBIDDEN",
  "NOT_FOUND",
  "PRECONDITION_FAILED",
  "CONFLICT",
]);

/** The retry policy of scoped repository reads: transient failures only, three times. */
export function retryRepositoryRead(failures: number, error: object): boolean {
  const code = repositoryErrorCode(error);
  return failures < 3 && (code === undefined || !SETTLED_READ_CODES.has(code));
}

export function samePair(a: RepositoryPair | null, b: RepositoryPair | null): boolean {
  if (a === null || b === null) return a === b;
  return a.remoteId === b.remoteId && a.baseBranch === b.baseBranch;
}

export function savedRepositoryPair(setup: RepositorySetup): RepositoryPair | null {
  return setup.remoteId !== null && setup.baseBranch !== null
    ? { remoteId: setup.remoteId, baseBranch: setup.baseBranch }
    : null;
}

export function repositoryRemote(
  setup: RepositorySetup,
  remoteId: string | null,
): RepositoryRemote | undefined {
  return remoteId === null ? undefined : setup.remotes.find((remote) => remote.id === remoteId);
}

/** The remote a fresh Code task selects. */
export function defaultRepositoryRemote(setup: RepositorySetup): RepositoryRemote | undefined {
  return setup.remotes.find((remote) => remote.isDefault) ?? setup.remotes[0];
}

/** The pair the server writes when Other becomes Code: the default remote at its default. */
export function defaultRepositoryPair(setup: RepositorySetup): RepositoryPair | null {
  const remote = defaultRepositoryRemote(setup);
  return remote ? { remoteId: remote.id, baseBranch: remote.defaultBranch } : null;
}

/**
 * The pair a draft names. A blank or whitespace branch is the selected
 * remote's default; any other branch is trimmed, slashes kept. Null when the
 * remote is not one the task may choose.
 */
export function resolveRepositoryPair(
  setup: RepositorySetup,
  draft: RepositoryPairDraft,
): RepositoryPair | null {
  const remote = repositoryRemote(setup, draft.remoteId);
  if (!remote) return null;
  const branch = draft.branch.trim();
  return { remoteId: remote.id, baseBranch: branch || remote.defaultBranch };
}

/**
 * How the Base branch row presents the pair:
 * - `none`: no remotes and no saved pin, the layout of a project without Git;
 * - `single`: one remote, chosen implicitly, so only the branch is shown;
 * - `multi`: a remote picker, also for a saved pin that left the options
 *   while another remote remains, so the user can recover explicitly;
 * - `unavailable`: a saved pin with no remote left to choose.
 */
export type RepositoryRowLayout = "none" | "single" | "multi" | "unavailable";

export function repositoryRowLayout(setup: RepositorySetup): RepositoryRowLayout {
  if (setup.remotes.length === 0) return setup.remoteId === null ? "none" : "unavailable";
  if (setup.remotes.length > 1) return "multi";
  if (setup.remoteId !== null && !repositoryRemote(setup, setup.remoteId)) return "multi";
  return "single";
}

export type RepositoryAccessProblem = "unavailable" | "not_ready";

/** Why the selected remote cannot be read or started from, if it cannot. */
export function repositoryAccessProblem(
  setup: RepositorySetup,
  remoteId: string | null,
): RepositoryAccessProblem | null {
  const remote = repositoryRemote(setup, remoteId);
  if (!remote) return "unavailable";
  return remote.ready ? null : "not_ready";
}

export function repositoryAccessMessage(problem: RepositoryAccessProblem): string {
  return problem === "unavailable" ? REPOSITORY_UNAVAILABLE : REPOSITORY_NOT_READY;
}

/**
 * The scope of a file tree read for `pair`. The saved pair is read as saved;
 * any other pair is read as a Code draft of it, which the server resolves the
 * same way the save would.
 */
export function repositoryReadScope(taskId: string, setup: RepositorySetup, pair: RepositoryPair) {
  const base = { taskId, expectedCardChangeSeq: setup.cardChangeSeq, remoteId: pair.remoteId };
  if (samePair(pair, savedRepositoryPair(setup))) return base;
  return {
    ...base,
    draft: { deliverable: "code" as const, remoteId: pair.remoteId, baseBranch: pair.baseBranch },
  };
}

export type RepositoryReadScope = ReturnType<typeof repositoryReadScope>;

/** The line for a base branch the goal's first start will create if it is missing. */
export function grantLineMessage(setup: RepositorySetup): string | null {
  const grant = setup.baseProvision;
  if (!grant) return null;
  return `If missing, it will be created from ${grant.sourceRef} when the goal starts.`;
}

/**
 * Why Other cannot become Code: the default remote the server selects for an
 * unpinned task is not ready. A pinned task follows its own pair, which Go
 * gates on.
 */
export function codeUnavailableReason(setup: RepositorySetup): string | null {
  if (setup.remoteId !== null) return null;
  const remote = setup.remotes.find(({ isDefault }) => isDefault);
  if (!remote) return REPOSITORY_UNAVAILABLE;
  if (remote.ready) return null;
  return `Code needs ${remote.name}: ${remote.problem ?? REPOSITORY_NOT_READY}`;
}

/** The file tree `#` searches: one pair, read through its scope. */
export interface RepositoryFileSource {
  scope: RepositoryReadScope;
  pair: RepositoryPair;
}

/** Where path-only file references open, or `inert` while they cannot open. */
export type RepositoryFileLinks =
  | { webUrl: string; ref: string; isCurrent?: () => boolean }
  | "inert";

/** Whether a scoped read answered for exactly `pair`. */
export function repositoryResponseMatches(
  response: object | undefined,
  pair: RepositoryPair,
): boolean {
  return (
    response !== undefined &&
    "remoteId" in response &&
    "baseBranch" in response &&
    response.remoteId === pair.remoteId &&
    response.baseBranch === pair.baseBranch
  );
}

/**
 * Errors that say the viewer cannot read the pair: a provider refusal, an
 * unauthorized or forbidden viewer, a repository or branch that is gone.
 * Anything else (a timeout, a stale card revision, an unexpected failure)
 * says nothing about access.
 */
const REFUSAL_READ_CODES = new Set([
  "BAD_REQUEST",
  "UNAUTHORIZED",
  "FORBIDDEN",
  "NOT_FOUND",
  "PRECONDITION_FAILED",
]);

/** What one scoped read says about access to its pair, or nothing. */
export type RepositoryReadOutcome = "grant" | "refusal" | null;

/** What a failed scoped read says about access. */
export function repositoryErrorOutcome(error: object): RepositoryReadOutcome {
  const code = repositoryErrorCode(error);
  return code !== undefined && REFUSAL_READ_CODES.has(code) ? "refusal" : null;
}

/** What a successful scoped read says: access, when it answered for `pair`. */
export function repositoryDataOutcome(
  data: object | undefined,
  pair: RepositoryPair,
): RepositoryReadOutcome {
  return repositoryResponseMatches(data, pair) ? "grant" : null;
}

/**
 * Where a path-only file reference opens: the selected remote's browser
 * address at the pair's branch, through the provider-aware blob builder.
 * Null unless the pair is confirmed, the remote is ready and has an address,
 * and the base lives on the forge: a goal child's base exists only on the
 * goal's runtime.
 */
export function repositoryFileLinkTarget(input: {
  setup: RepositorySetup;
  pair: RepositoryPair | null;
  confirmed: boolean;
}): { webUrl: string; ref: string } | null {
  const { setup, pair } = input;
  if (!input.confirmed || setup.local || pair === null) return null;
  const remote = repositoryRemote(setup, pair.remoteId);
  if (!remote?.ready || !remote.webUrl) return null;
  return { webUrl: remote.webUrl, ref: pair.baseBranch };
}

export function repositoryFileUrl(
  target: Exclude<RepositoryFileLinks, "inert">,
  path: string,
): string | null {
  if (target.isCurrent && !target.isCurrent()) return null;
  return getRepoBlobUrl({ repoUrl: target.webUrl, ref: target.ref, path });
}

/** The branch creation a goal can consent to: `branch` on its remote, from `sourceRef`. */
export interface GoalBaseProvisionCandidate {
  remoteId: string;
  branch: string;
  sourceRef: string;
}

/**
 * What a standalone goal in setup may consent to: creating its saved base
 * branch from the remote's default, if the start finds it missing. The remote
 * must be ready, and the setup must carry no consent yet.
 */
export function goalBaseProvisionCandidate(
  setup: RepositorySetup,
): GoalBaseProvisionCandidate | null {
  const pair = savedRepositoryPair(setup);
  if (setup.identity.kind !== "goal" || setup.fixed || setup.local) return null;
  if (pair === null || setup.baseProvision !== null) return null;
  const remote = repositoryRemote(setup, pair.remoteId);
  if (!remote?.ready || remote.defaultBranch === pair.baseBranch) return null;
  return { remoteId: pair.remoteId, branch: pair.baseBranch, sourceRef: remote.defaultBranch };
}
