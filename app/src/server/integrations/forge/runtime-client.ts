import type { AppDb } from "@/server/db/client";
import { prepareForgeRuntimeProvider } from "@/server/git/provider";
import type { ForgeOperationOptions, ForgeRuntimeProvider } from "@/server/git/provider-types";
import type { ForgeFrozenAuthority } from "./contracts";

export type ForgeClientFactory = (
  db: AppDb,
  frozen: ForgeFrozenAuthority,
  options?: ForgeOperationOptions & { projectId?: string },
) => ForgeRuntimeProvider | Promise<ForgeRuntimeProvider>;
export const defaultForgeClientFactory: ForgeClientFactory = prepareForgeRuntimeProvider;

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
