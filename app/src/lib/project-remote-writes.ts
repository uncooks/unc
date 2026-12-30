import { type Query, type QueryClient, type QueryKey } from "@tanstack/react-query";
import type { inferRouterInputs, inferRouterOutputs } from "@trpc/server";
import { getQueryKey } from "@trpc/react-query";
import { trpc, type TrpcUtils } from "@/components/providers";
import { type ObservedReads, readAuthoritative } from "@/lib/authoritative-read";
import { writeOutcome } from "@/lib/write-outcome";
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
export type VerifiedRemote = Outputs["verify"];
/** What the write answered, for the callers that show it. */
interface RemoteWriteAnswer {
  retirement?: Retirement;
  verified?: VerifiedRemote;
}

/**
 * How a remote write ended. `uncertain` may sit on a committed write whose
 * acknowledgement was lost: the reads are already refetched, and the caller
 * decides from them, never by sending the write again.
 */
export type RemoteWriteResult =
  | ({ kind: "done" } & RemoteWriteAnswer)
  /** Nothing was written. `error` is the refusal as received, for callers that classify it. */
  | { kind: "refused"; code: string; message: string; error: Error }
  | { kind: "uncertain" };

export const UNCONFIRMED_REMOTE_CHANGE =
  "Couldn't confirm the change. Current settings are shown — check before trying again.";

// A cancelled warm retry restores its previous error. A failed replacement
// also leaves isInvalidated set, so distinguish the two by their error counts.
const retiredErrors = new WeakMap<object, number>();
const retireDestination = {
  predicate(query: Pick<Query, "state">) {
    retiredErrors.set(query, query.state.errorUpdateCount);
    return true;
  },
};

// Cancel before invalidating: an inactive fetch can otherwise complete and
// clear invalidation, and a cold observer can join the superseded request.
export function refreshProjectDefault(utils: TrpcUtils, projectId: string) {
  const key = { id: projectId };
  return Promise.all([
    utils.project.get.cancel(key),
    utils.project.get.invalidate(key, retireDestination),
  ]);
}

export function refreshWorkflowList(utils: TrpcUtils, projectId: string) {
  const key = { projectId };
  return Promise.all([
    utils.workflow.list.cancel(key),
    utils.workflow.list.invalidate(key, retireDestination),
  ]);
}

function currentData<T>(
  client: QueryClient,
  queryKey: QueryKey,
  before?: { dataUpdateCount: number; errorUpdateCount: number },
) {
  const query = client.getQueryCache().find<T>({ queryKey });
  if (!query) throw new Error("Destination is no longer available");
  const { state } = query;
  if (state.fetchStatus !== "idle") return;
  if (state.status === "error") {
    if (
      state.errorUpdateCount <=
      Math.max(retiredErrors.get(query) ?? 0, before?.errorUpdateCount ?? 0)
    )
      return;
    throw state.error ?? new Error("Destination read failed");
  }
  if (state.isInvalidated || state.dataUpdateCount <= (before?.dataUpdateCount ?? 0)) return;
  if (!state.data) throw new Error("Destination is no longer available");
  return state.data;
}

async function readFresh<T>(client: QueryClient, key: QueryKey, fetch: () => Promise<T>) {
  for (;;) {
    const before = client.getQueryState(key);
    // Either settlement can belong to a superseded request. Read the current
    // error or data from the cache; without an observer we start the replacement.
    await fetch().catch(() => undefined);
    const data = currentData<T>(client, key, before);
    if (data !== undefined) return data;
  }
}

export function readCurrentProject(utils: TrpcUtils, client: QueryClient, id: string) {
  return readFresh(client, getQueryKey(trpc.project.get, { id }, "query"), () =>
    utils.project.get.fetch({ id }, { staleTime: 0 }),
  );
}

export function readWorkflowList(utils: TrpcUtils, client: QueryClient, projectId: string) {
  return readFresh(client, getQueryKey(trpc.workflow.list, { projectId }, "query"), () =>
    utils.workflow.list.fetch({ projectId }, { staleTime: 0 }),
  );
}

interface MoveDestination {
  workflows: inferRouterOutputs<AppRouter>["workflow"]["list"];
  destinationProject: inferRouterOutputs<AppRouter>["project"]["get"];
}

/** Either answer can change while waiting for its peer. Check both again
 * and dispatch in the same turn, with no promise boundary after the check. */
export async function readMoveDestination<T>(
  utils: TrpcUtils,
  client: QueryClient,
  projectId: string,
  decide: (destination: MoveDestination) => T,
) {
  const workflowsKey = getQueryKey(trpc.workflow.list, { projectId }, "query");
  const projectKey = getQueryKey(trpc.project.get, { id: projectId }, "query");
  for (;;) {
    await readWorkflowList(utils, client, projectId);
    await readCurrentProject(utils, client, projectId);
    const workflows = currentData<MoveDestination["workflows"]>(client, workflowsKey);
    const destinationProject = currentData<MoveDestination["destinationProject"]>(
      client,
      projectKey,
    );
    if (workflows && destinationProject) return decide({ workflows, destinationProject });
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

// Dialog preflights are direct reads, not cache observers. Signal each open
// retirement even when a previous invalidation still has a remotes read out.
const retirements = new Set<{
  client: QueryClient;
  projectId: string;
  refresh: () => Promise<void>;
}>();

export function watchRetirement(
  client: QueryClient,
  projectId: string,
  refresh: () => Promise<void>,
) {
  const entry = { client, projectId, refresh };
  retirements.add(entry);
  return () => {
    retirements.delete(entry);
  };
}

export async function refreshRetirements(client: QueryClient, projectId?: string) {
  await Promise.all(
    [...retirements]
      .filter((r) => r.client === client && (projectId === undefined || r.projectId === projectId))
      .map((r) => r.refresh()),
  );
}

/** The partial query key matches the checks of every branch. */
export async function refreshBranchChecks(utils: TrpcUtils, projectId: string) {
  await Promise.all([
    utils.project.checkBranchExists.invalidate(
      { projectId },
      {
        predicate(query) {
          // Other disables the Code check. Without an active observer even
          // a warm request can outlive invalidation and clear the stale mark.
          if (query.state.fetchStatus !== "idle") void query.cancel({ revert: true });
          return true;
        },
      },
    ),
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
  details?: (answer: T) => RemoteWriteAnswer,
): Promise<RemoteWriteResult> {
  let result: RemoteWriteResult;
  try {
    const answer = await write();
    result = { kind: "done", ...details?.(answer) };
  } catch (error) {
    // A missing procedure means the served contract changed: re-resolve it.
    const outcome = writeOutcome(error);
    result =
      outcome.kind === "refused"
        ? { ...outcome, error: error instanceof Error ? error : new Error(outcome.message) }
        : { kind: "uncertain" };
  }
  const owned = ownsRead?.(result) === true;
  await Promise.all([
    refreshBranchChecks(utils, owner.projectId),
    owned
      ? Promise.all([
          utils.projectRemotes.list.invalidate({ accountId: owner.accountId }, replaceColdRead),
          refreshProjectDefault(utils, owner.projectId),
        ])
      : refreshRemoteReads(utils, owner),
    utils.project.list.invalidate(undefined, replaceColdRead),
    utils.project.listForAccount.invalidate({ accountId: owner.accountId }, replaceColdRead),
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

/** `answer` is set once the refresh ran, even when it stopped before its last branch. */
export async function refreshRemoteBranchRules(
  utils: TrpcUtils,
  input: Inputs["refreshBranchRules"],
): Promise<{ result: RemoteWriteResult; answer: Outputs["refreshBranchRules"] | null }> {
  let answer: Outputs["refreshBranchRules"] | null = null;
  const result = await settle(
    utils,
    input,
    async () => (answer = await utils.client.projectRemotes.refreshBranchRules.mutate(input)),
    false,
  );
  return { result, answer };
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
    ({ retirement }) => ({ retirement }),
  );
}

export function verifyRemote(utils: TrpcUtils, target: RemoteTarget): Promise<RemoteWriteResult> {
  return settle(
    utils,
    target,
    () => utils.client.projectRemotes.verify.mutate(target),
    true,
    undefined,
    (verified) => ({ verified }),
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
