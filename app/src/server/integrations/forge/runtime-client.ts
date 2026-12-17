import type { AppDb } from "@/server/db/client";
import { prepareForgeRuntimeProvider } from "@/server/git/provider";
import { createRemoteProvider, createRemoteReplyProvider } from "@/server/git/remote-credentials";
import { CoverageChangedError } from "@/server/git/coverage-changed-error";
import { RoutingRefusal } from "../routing/settlement-errors";
import type { ForgeOperationOptions, ForgeRuntimeProvider } from "@/server/git/provider-types";
import type { ForgeRoutingAuthority } from "./contracts";
import type { ForgeRoutingClientFactory } from "./client";
import { forgeRemoteRef, revalidateForgeRemoteAuthority } from "./remote-authority";

export type ForgeClientFactory = (
  db: AppDb,
  frozen: ForgeRoutingAuthority,
  options?: ForgeOperationOptions & { projectId?: string },
) => ForgeRuntimeProvider | Promise<ForgeRuntimeProvider>;
export const defaultForgeClientFactory: ForgeClientFactory = async (db, frozen, options) => {
  if (!("mode" in frozen)) return prepareForgeRuntimeProvider(db, frozen, options);
  if (!options?.dispatchLease || options.projectId !== frozen.anchor.projectId)
    throw new CoverageChangedError();
  return createRemoteReplyProvider(db, frozen.anchor, options);
};

/** Explicit inbound adapter. Unsupported remote reads never borrow scalar credentials. */
export const createForgeRoutingRuntimeClient: ForgeRoutingClientFactory = async (
  db,
  frozen,
  options,
) => {
  if (!("mode" in frozen)) return prepareForgeRuntimeProvider(db, frozen, options);
  try {
    const ref = forgeRemoteRef(frozen);
    if (
      (options?.projectId !== undefined && options.projectId !== ref.projectId) ||
      !(await revalidateForgeRemoteAuthority(db, frozen, { activation: "epoch" }))
    )
      throw new CoverageChangedError();
    const remote = await createRemoteProvider(db, ref, frozen.anchor, {
      ...options,
      branchIndependent: true,
    });
    const bound = async <T>(run: () => Promise<T>): Promise<T> => {
      try {
        if (!(await revalidateForgeRemoteAuthority(db, frozen, { activation: "epoch" })))
          throw new CoverageChangedError();
        const result = await run();
        if (!(await revalidateForgeRemoteAuthority(db, frozen, { activation: "epoch" })))
          throw new CoverageChangedError();
        return result;
      } catch (error) {
        if (error instanceof CoverageChangedError) throw new RoutingRefusal("connection_changed");
        throw error;
      }
    };
    return {
      getCommentTarget: (input) => bound(() => remote.getCommentTarget(input)),
      getPullRequestTarget: (input) => bound(() => remote.getPullRequestTarget(input)),
      listOpenPullRequestsByHead: (input) => bound(() => remote.listOpenPullRequestsByHead(input)),
      getCollaboratorPermission: (input) =>
        bound(() => {
          if (input.expectedRepositoryId !== frozen.repository.id)
            throw new RoutingRefusal("repository_identity_mismatch");
          return remote.getCollaboratorPermission(input);
        }),
      getMemberAccessLevel: (input) =>
        bound(() => {
          if (input.expectedRepositoryId !== frozen.repository.id)
            throw new RoutingRefusal("repository_identity_mismatch");
          return remote.getMemberAccessLevel(input);
        }),
      resolveTagCommit: () => Promise.reject(new RoutingRefusal("tag_commit_unverified")),
    };
  } catch (error) {
    if (error instanceof CoverageChangedError) throw new RoutingRefusal("connection_changed");
    throw error;
  }
};

/** A local refusal cannot claim contact; the witness fires at the client call boundary. */
export function withForgeContactWitness(
  client: ForgeRuntimeProvider,
  contacted: () => void,
): ForgeRuntimeProvider {
  return {
    listForgeItems: (input, options) => {
      contacted();
      return client.listForgeItems(input, options);
    },
    readForgeItem: (input, options) => {
      contacted();
      return client.readForgeItem(input, options);
    },
    readConversation: (input, options) => {
      contacted();
      return options === undefined
        ? client.readConversation(input)
        : client.readConversation(input, options);
    },
    getPostingIdentity: (input, options) => {
      contacted();
      return options === undefined
        ? client.getPostingIdentity(input)
        : client.getPostingIdentity(input, options);
    },
    getCommentTarget: (input, options) => {
      contacted();
      return options === undefined
        ? client.getCommentTarget(input)
        : client.getCommentTarget(input, options);
    },
    postComment: (input, options) => {
      contacted();
      return options === undefined ? client.postComment(input) : client.postComment(input, options);
    },
    updateComment: (input, options) => {
      contacted();
      return options === undefined
        ? client.updateComment(input)
        : client.updateComment(input, options);
    },
    deleteComment: (input, options) => {
      contacted();
      return options === undefined
        ? client.deleteComment(input)
        : client.deleteComment(input, options);
    },
    addReaction: (input, options) => {
      contacted();
      return options === undefined ? client.addReaction(input) : client.addReaction(input, options);
    },
    removeReaction: (input, options) => {
      contacted();
      return options === undefined
        ? client.removeReaction(input)
        : client.removeReaction(input, options);
    },
    findCommentByMarker: (input, options) => {
      contacted();
      return options === undefined
        ? client.findCommentByMarker(input)
        : client.findCommentByMarker(input, options);
    },
    getPullRequestTarget: (input, options) => {
      contacted();
      return options === undefined
        ? client.getPullRequestTarget(input)
        : client.getPullRequestTarget(input, options);
    },
    resolveTagCommit: (input, options) => {
      contacted();
      return options === undefined
        ? client.resolveTagCommit(input)
        : client.resolveTagCommit(input, options);
    },
    listOpenPullRequestsByHead: (input, options) => {
      contacted();
      return options === undefined
        ? client.listOpenPullRequestsByHead(input)
        : client.listOpenPullRequestsByHead(input, options);
    },
  };
}
