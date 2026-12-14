import { and, desc, eq, inArray, isNotNull } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { resultMemberMergeCommands, resultReviews } from "@/server/db/schema";

type Reader = Pick<AppDb, "select">;

/**
 * The member who accepted one Result attempt, or null when no person did.
 *
 * A direct accept, override or member completion records its actor on the
 * review. Accept and merge does not: its acceptance is a `provider_merge`
 * review written by reconciliation, and the member is on the
 * `result_member_merge_commands` row reconciliation bound to that review (same
 * attempt, same publication, still `reconciling` or `committed`). A merge done
 * directly on the provider has no member.
 */
export async function loadResultAcceptor(db: Reader, attemptId: string): Promise<string | null> {
  const [direct] = await db
    .select({ actorUserId: resultReviews.actorUserId })
    .from(resultReviews)
    .where(
      and(
        eq(resultReviews.attemptId, attemptId),
        inArray(resultReviews.decision, ["accept", "member_override", "member_completion"]),
        eq(resultReviews.state, "committed"),
        isNotNull(resultReviews.actorUserId),
      ),
    )
    .orderBy(desc(resultReviews.createdAt), desc(resultReviews.id))
    .limit(1);
  if (direct?.actorUserId) return direct.actorUserId;

  const [merged] = await db
    .select({ actorUserId: resultMemberMergeCommands.actorUserId })
    .from(resultReviews)
    .innerJoin(
      resultMemberMergeCommands,
      and(
        eq(resultMemberMergeCommands.attemptId, resultReviews.attemptId),
        eq(resultMemberMergeCommands.resultPublicationId, resultReviews.resultPublicationId),
        inArray(resultMemberMergeCommands.state, ["reconciling", "committed"]),
      ),
    )
    .where(
      and(
        eq(resultReviews.attemptId, attemptId),
        eq(resultReviews.decision, "provider_merge"),
        eq(resultReviews.state, "committed"),
      ),
    )
    .orderBy(desc(resultReviews.createdAt), desc(resultReviews.id))
    .limit(1);
  return merged?.actorUserId ?? null;
}
