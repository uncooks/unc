import type { inferRouterInputs, inferRouterOutputs } from "@trpc/server";
import type { TrpcUtils } from "@/components/providers";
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

/**
 * How a remote write ended. `uncertain` may sit on a committed write whose
 * acknowledgement was lost: the reads are already refetched, and the caller
 * decides from them, never by sending the write again.
 */
export type RemoteWriteResult =
  | { kind: "done" }
  /** Nothing was written. `error` is the refusal as received, for callers that classify it. */
  | { kind: "refused"; code: string; message: string; error: Error }
  | { kind: "uncertain" };

export const UNCONFIRMED_REMOTE_CHANGE =
  "Couldn't confirm the change. Current settings are shown — check before trying again.";

/** The reads a remote write can change, refetched where observed and marked stale elsewhere. */
export async function refreshRemoteReads(utils: TrpcUtils, owner: RemoteOwner): Promise<void> {
  await Promise.all([
    utils.projectRemotes.get.invalidate({ accountId: owner.accountId, projectId: owner.projectId }),
    utils.projectRemotes.list.invalidate({ accountId: owner.accountId }),
    utils.project.get.invalidate({ id: owner.projectId }),
  ]);
}

/** Another read of the remotes kept disagreeing with a direct read, so neither was published. */
export class RemotesReadConflictError extends Error {
  constructor() {
    super("The remotes changed while they were being read. Check again.");
  }
}

/**
 * Reads the remotes view straight from the server and publishes it. Rejects
 * when the read fails, so a caller never mistakes the cached view for an answer.
 *
 * `observing` tells whether an observer's read of the same view is out. Such a
 * read, or one that answered while this one was out, may be newer: its answer
 * is awaited, an equal view settles the read, and a different one is checked
 * once more with a read sent after it. A second disagreement publishes nothing
 * and rejects with `RemotesReadConflictError`.
 */
export async function readRemotes(
  utils: TrpcUtils,
  owner: RemoteOwner,
  observing: () => boolean,
): Promise<ProjectRemotesView> {
  const key = { accountId: owner.accountId, projectId: owner.projectId };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const before = utils.projectRemotes.get.getData(key);
    const view = await utils.client.projectRemotes.get.query(key);
    // Joins the observer's read still out; a failed one leaves the cache as it was.
    if (observing())
      await utils.projectRemotes.get.fetch(key, { staleTime: 0 }).catch(() => undefined);
    const observed = utils.projectRemotes.get.getData(key);
    if (observed === before) {
      utils.projectRemotes.get.setData(key, view);
      return view;
    }
    if (observed?.version === view.version) return view;
  }
  throw new RemotesReadConflictError();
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
async function settle(
  utils: TrpcUtils,
  owner: RemoteOwner,
  write: () => Promise<object>,
  library: boolean,
  ownsRead?: OwnsRead,
): Promise<RemoteWriteResult> {
  let result: RemoteWriteResult;
  try {
    await write();
    result = { kind: "done" };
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
          utils.projectRemotes.list.invalidate({ accountId: owner.accountId }),
          utils.project.get.invalidate({ id: owner.projectId }),
        ])
      : refreshRemoteReads(utils, owner),
    library ? utils.playbook.listForProject.invalidate({ projectId: owner.projectId }) : null,
  ]);
  // The caller left while the other reads settled, so its own read will not run.
  if (owned && !ownsRead(result))
    await utils.projectRemotes.get.invalidate({
      accountId: owner.accountId,
      projectId: owner.projectId,
    });
  return result;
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
