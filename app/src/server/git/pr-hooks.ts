import {
  lockPinnedPublication,
  operationForCall,
  pinnedReviewClaim,
  type PinnedFence,
} from "@/server/engine/results/pinned-publication-fence";
import { pinnedAction } from "@/server/engine/results/pinned-request";
import "./repository-failure-hooks";
import { gitReviewRequests } from "@/server/db/schema";
import { RuntimeIoInTransactionError } from "@/server/db/transaction-scope";
import type { AppDb } from "@/server/db/client";
import { findLinkedForgeActor } from "./linked-user";

/** Optional and independent of core publication. */
export async function onPinnedRequestReady(
  db: AppDb,
  f: PinnedFence,
  operationId: string,
  number: number,
) {
  try {
    const link = await db.transaction(async (tx) => {
      const live = await lockPinnedPublication(tx, f);
      if (!live.actor || !live.review) return null;
      const op = await operationForCall(tx, f.anchor, f.owner, operationId);
      const claim = pinnedReviewClaim(live, f.owner, op, number);
      if (!claim) return null;
      const actor = await findLinkedForgeActor(
        tx,
        {
          id: f.owner.projectId,
          accountId: f.anchor.accountId,
          repoUrl: f.anchor.repoUrl,
          gitProvider: f.repository.provider,
        },
        { userId: live.actor },
      );
      if (
        !actor ||
        actor.id !== claim.linkId ||
        actor.accountId !== live.review.accountId ||
        actor.providerId !== live.review.providerId
      )
        return null;
      const inserted = await tx
        .insert(gitReviewRequests)
        .values(claim)
        .onConflictDoNothing()
        .returning();
      return inserted.length ? actor : null;
    });
    if (link)
      await pinnedAction(
        db,
        f,
        { operationId, number, reviewLinkId: link.id },
        "request_reviewers",
        (p) => p.requestReviewers({ number, userId: link.accountId, login: link.login }),
      );
  } catch (error) {
    if (error instanceof RuntimeIoInTransactionError) throw error;
    console.warn("[git-review] pinned review skipped", { taskId: f.owner.taskId, number });
  }
}
