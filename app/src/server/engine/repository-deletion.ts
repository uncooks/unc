import type { AppDb } from "@/server/db/client";
import {
  adoptRepositoryHooks,
  claimRepositoryWork,
  driveLinkedCleanup,
  repositoryWorkSettled,
  hasStagedMutation,
} from "./deletion-work";
import {
  claimReplies,
  readReply,
  settleReplies,
  pendingReplies,
} from "../integrations/forge/deletion-replies";
import { createRemoteDeletion, prefix, type RemoteDeletionOwner } from "./remote-deletion";

interface Work {
  linked: Awaited<ReturnType<typeof claimRepositoryWork>>;
  replies: Awaited<ReturnType<typeof claimReplies>>;
}
type Proof = Awaited<ReturnType<typeof readReply>>[];
export function repositoryDeletionOwner(db: AppDb): RemoteDeletionOwner<Work, Proof> {
  return {
    pending: hasStagedMutation,
    adopt: adoptRepositoryHooks,
    async claim(tx, claim) {
      const linked = await claimRepositoryWork(tx, claim);
      return { linked, replies: await claimReplies(tx, claim) };
    },
    async reconcile(claim, { linked, replies }) {
      await driveLinkedCleanup(db, linked, (tx) => prefix(tx, claim), claim);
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
