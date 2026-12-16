import { CancelledError, type Query, type QueryClient } from "@tanstack/react-query";
import type { inferRouterInputs, inferRouterOutputs } from "@trpc/server";
import { getQueryKey } from "@trpc/react-query";
import { trpc, type TrpcUtils } from "@/components/providers";
import { type ObservedReads, readAuthoritative } from "@/lib/authoritative-read";
import { trpcErrorCode, writeOutcome } from "@/lib/write-outcome";
import type { AppRouter } from "@/server/trpc/router";

type Outputs = inferRouterOutputs<AppRouter>["projectRemotes"];
type Inputs = inferRouterInputs<AppRouter>["projectRemotes"];
export type ProjectRemotesView = Outputs["get"];
export type ProjectRemote = ProjectRemotesView["remotes"][number];

export interface RemoteOwner {
  accountId: string;
  projectId: string;
}
export type RemoteTarget = Inputs["remove"];
export type Retirement = Outputs["removalPreflight"]["retirement"];

/**
 * How a remote write ended. `uncertain` may sit on a committed write whose
 * acknowledgement was lost: the reads are already refetched, and the caller
 * decides from them, never by sending the write again.
 */
export type RemoteWriteResult =
  | { kind: "done"; retirement?: Retirement }
  /** Nothing was written. `error` is the refusal as received, for callers that classify it. */
  | { kind: "refused"; code: string; message: string; error: Error }
  | { kind: "uncertain" };

export const UNCONFIRMED_REMOTE_CHANGE =
  "Couldn't confirm the change. Current settings are shown — check before trying again.";

/** Invalidation alone joins a cold read, whose old default could then look fresh.
 * Cancel synchronously before starting the replacement, even without cached data. */
export function refreshProjectDefault(utils: TrpcUtils, projectId: string) {
  const key = { id: projectId };
  return Promise.all([utils.project.get.cancel(key), utils.project.get.invalidate(key)]);
}

/** Destination reads can be cancelled by a signal or a local write. A cold
 * cancellation rejects, but a warm one can resolve with the reverted row.
 * Only consume the settled cache after invalidation has cleared, never that
 * return value. Without an observer the caller starts the replacement. */
export async function readCurrentProject(utils: TrpcUtils, client: QueryClient, id: string) {
  const key = getQueryKey(trpc.project.get, { id }, "query");
  for (;;) {
    const before = client.getQueryState(key)?.dataUpdateCount ?? 0;
    try {
      await utils.project.get.fetch({ id }, { staleTime: 0 });
    } catch (error) {
      if (!(error instanceof CancelledError) || !error.revert) throw error;
    }
    const state = client.getQueryState<inferRouterOutputs<AppRouter>["project"]["get"]>(key);
    if (!state) throw new Error("Project is no longer available");
    if (state.fetchStatus !== "idle") continue;
    if (state.status === "error") throw state.error ?? new Error("Project read failed");
    if (state.isInvalidated || state.dataUpdateCount === before) continue;
    if (!state.data) throw new Error("Project is no longer available");
    return state.data;
  }
}

/** An initial workflow list can be cancelled when membership changes. */
export async function readWorkflowList(utils: TrpcUtils, projectId: string, staleTime?: number) {
  for (;;) {
    try {
      return await utils.workflow.list.fetch(
        { projectId },
        staleTime === undefined ? undefined : { staleTime },
      );
    } catch (error) {
      if (!(error instanceof CancelledError) || !error.revert) throw error;
    }
  }
}

/** Read both halves of a move decision at one cache boundary. A workflow
 * refresh can finish (or start) while the repository is being checked. If
 * we have to wait for it, recheck the project too before choosing a product. */
export async function readMoveDestination(
  utils: TrpcUtils,
  client: QueryClient,
  projectId: string,
) {
  const workflowsKey = getQueryKey(trpc.workflow.list, { projectId }, "query");
  const projectKey = getQueryKey(trpc.project.get, { id: projectId }, "query");
  for (;;) {
    await readWorkflowList(utils, projectId, 0);
    await readCurrentProject(utils, client, projectId);
    const workflows =
      client.getQueryState<inferRouterOutputs<AppRouter>["workflow"]["list"]>(workflowsKey);
    const project =
      client.getQueryState<inferRouterOutputs<AppRouter>["project"]["get"]>(projectKey);
    if (!workflows || !project) throw new Error("Destination is no longer available");
    if (workflows.fetchStatus !== "idle" || project.fetchStatus !== "idle") continue;
    if (workflows.status === "error" || project.status === "error")
      throw workflows.error ?? project.error ?? new Error("Could not check the destination");
    if (workflows.isInvalidated || project.isInvalidated) continue;
    if (!workflows.data || !project.data) throw new Error("Destination is no longer available");
    return { workflows: workflows.data, destinationProject: project.data };
  }
}

/** TanStack replaces warm refetches automatically but joins initial reads.
 * Cancel a matching cold request before invalidation can join its old answer. */
export const replaceColdRead = {
  predicate(query: Pick<Query, "state" | "cancel">) {
    if (query.state.data === undefined && query.state.fetchStatus !== "idle")
      void query.cancel({ revert: true });
    return true;
  },
};

export function refreshEligibility(utils: TrpcUtils, projectId: string) {
  return Promise.all([
    utils.workflow.childConfigs.invalidate({ projectId }, replaceColdRead),
    utils.playbook.listForProject.invalidate({ projectId }, replaceColdRead),
  ]);
}

/** Partial query keys match every branch but exclude task/remote-pinned checks. */
export async function refreshDefaultChecks(utils: TrpcUtils, projectId: string) {
  const key = { projectId, scope: undefined };
  await Promise.all([
    utils.project.checkBranchExists.invalidate(key, replaceColdRead),
    utils.projectRemotes.coverage.invalidate({ projectId }, replaceColdRead),
  ]);
}

/** The reads a remote write can change, refetched where observed and marked stale elsewhere. */
export async function refreshRemoteReads(utils: TrpcUtils, owner: RemoteOwner): Promise<void> {
  await Promise.all([
    utils.projectRemotes.get.invalidate(
      { accountId: owner.accountId, projectId: owner.projectId },
      replaceColdRead,
    ),
    utils.projectRemotes.list.invalidate({ accountId: owner.accountId }, replaceColdRead),
    refreshProjectDefault(utils, owner.projectId),
  ]);
}

/**
 * Reads the remotes view straight from the server and publishes it, settled
 * against this page's own reads of the view (see `readAuthoritative`).
 */
export function readRemotes(
  utils: TrpcUtils,
  owner: RemoteOwner,
  observed: Pick<ObservedReads<ProjectRemotesView>, "queryClient" | "queryKey">,
): Promise<ProjectRemotesView> {
  const key = { accountId: owner.accountId, projectId: owner.projectId };
  return readAuthoritative({
    ...observed,
    read: () => utils.client.projectRemotes.get.query(key),
    join: () => utils.projectRemotes.get.fetch(key, { staleTime: 0 }),
    publish: (view) => {
      utils.projectRemotes.get.setData(key, view);
    },
    same: (a, b) => a.version === b.version,
  });
}

/**
 * `ownsRead`: the caller reads the remotes view itself after this result (a
 * form still open to reconcile or recover), so settlement leaves it out and
 * only the other reads are refreshed. It is asked again once those settle: a
 * caller that no longer claims the read gets the remotes view refreshed here.
 */
type OwnsRead = (result: RemoteWriteResult) => boolean;

/**
 * Sends one write and settles it. A plain async function over the utils
 * captured at dispatch, so settlement still runs when the form that sent it
 * has unmounted (the user switched tabs before the response).
 *
 * `library`: repository presence decides which workflows the project library
 * offers, so attaching or removing a repository marks it stale on every
 * settlement, without waiting for a signal or a mounted observer.
 */
async function settle<T extends object>(
  utils: TrpcUtils,
  owner: RemoteOwner,
  write: () => Promise<T>,
  library: boolean,
  ownsRead?: OwnsRead,
  retirement?: (answer: T) => Retirement,
): Promise<RemoteWriteResult> {
  let result: RemoteWriteResult;
  try {
    const answer = await write();
    result = retirement ? { kind: "done", retirement: retirement(answer) } : { kind: "done" };
  } catch (error) {
    // A missing procedure means the served contract changed: re-resolve it.
    if (trpcErrorCode(error) === "NOT_FOUND") void utils.remoteCutover.surfaces.invalidate();
    const outcome = writeOutcome(error);
    result =
      outcome.kind === "refused"
        ? { ...outcome, error: error instanceof Error ? error : new Error(outcome.message) }
        : { kind: "uncertain" };
  }
  const owned = ownsRead?.(result) === true;
  await Promise.all([
    owned
      ? Promise.all([
          utils.projectRemotes.list.invalidate({ accountId: owner.accountId }, replaceColdRead),
          refreshProjectDefault(utils, owner.projectId),
        ])
      : refreshRemoteReads(utils, owner),
    utils.project.list.invalidate(undefined, replaceColdRead),
    utils.project.listForAccount.invalidate({ accountId: owner.accountId }, replaceColdRead),
    refreshDefaultChecks(utils, owner.projectId),
    library ? refreshEligibility(utils, owner.projectId) : null,
  ]);
  // The caller left while the other reads settled, so its own read will not run.
  if (owned && !ownsRead(result))
    await utils.projectRemotes.get.invalidate(
      {
        accountId: owner.accountId,
        projectId: owner.projectId,
      },
      replaceColdRead,
    );
  return result;
}

export function reverifyRemote(utils: TrpcUtils, input: Inputs["reverify"]) {
  return settle(utils, input, () => utils.client.projectRemotes.reverify.mutate(input), false);
}

export function addRemote(
  utils: TrpcUtils,
  input: Inputs["add"],
  ownsRead?: OwnsRead,
): Promise<RemoteWriteResult> {
  return settle(utils, input, () => utils.client.projectRemotes.add.mutate(input), true, ownsRead);
}

export function removeRemote(
  utils: TrpcUtils,
  target: RemoteTarget,
  ownsRead?: OwnsRead,
): Promise<RemoteWriteResult> {
  return settle(
    utils,
    target,
    () => utils.client.projectRemotes.remove.mutate(target),
    true,
    ownsRead,
    (answer) => answer.retirement,
  );
}

export function setDefaultRemote(
  utils: TrpcUtils,
  target: RemoteTarget,
): Promise<RemoteWriteResult> {
  return settle(utils, target, () => utils.client.projectRemotes.setDefault.mutate(target), false);
}

export function updateRemoteBranch(
  utils: TrpcUtils,
  input: Inputs["updateBranch"],
): Promise<RemoteWriteResult> {
  return settle(utils, input, () => utils.client.projectRemotes.updateBranch.mutate(input), false);
}
