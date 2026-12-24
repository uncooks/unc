import type { AppDb } from "@/server/db/client";
import {
  adoptRepositoryHooks,
  claimRepositoryWork,
  repositoryWorkSettled,
  hasStagedMutation,
} from "./deletion-work";
import {
  claimReplies,
  readReply,
  settleReplies,
  pendingReplies,
} from "../integrations/forge/deletion-replies";
import { createRemoteDeletion, type RemoteDeletionOwner } from "./remote-deletion";

interface Work {
  replies: Awaited<ReturnType<typeof claimReplies>>;
}
type Proof = Awaited<ReturnType<typeof readReply>>[];
export function repositoryDeletionOwner(db: AppDb): RemoteDeletionOwner<Work, Proof> {
  return {
    pending: hasStagedMutation,
    adopt: adoptRepositoryHooks,
    async claim(tx, claim) {
      await claimRepositoryWork(tx, claim);
      return { replies: await claimReplies(tx, claim) };
    },
    reconcile(claim, { replies }) {
      return Promise.all(replies.map((row) => readReply(db, claim, row)));
    },
    async settle(tx, claim, { replies }, proofs) {
      await settleReplies(tx, claim, replies, proofs);
      return { kind: "settled" };
    },
    async settled(tx, claim) {
      return !(await pendingReplies(tx, claim.target)) && (await repositoryWorkSettled(tx, claim));
    },
  };
}
export function createRepositoryDeletion(db: AppDb) {
  return createRemoteDeletion(db, repositoryDeletionOwner(db));
}
