import { and, desc, eq } from "drizzle-orm";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { GoalResultValidationHint } from "@/server/engine/messages/notices";
import { projects, validationRounds, validations } from "@/server/db/schema";
import { formatValidationRef } from "@/lib/unc-ref";

export async function loadGoalResultValidationHint(
  db: AppDbOrTx,
  input: { taskId: string; attemptId: string },
): Promise<GoalResultValidationHint> {
  const rounds = await db
    .select({ round: validationRounds, slug: projects.slug })
    .from(validationRounds)
    .innerJoin(projects, eq(projects.id, validationRounds.projectId))
    .where(
      and(
        eq(validationRounds.taskId, input.taskId),
        eq(validationRounds.attemptId, input.attemptId),
        eq(validationRounds.targetKind, "result"),
      ),
    )
    .orderBy(desc(validationRounds.openedAt), desc(validationRounds.id));
  const passes = await db
    .select()
    .from(validations)
    .where(and(eq(validations.taskId, input.taskId), eq(validations.attemptId, input.attemptId)));
  const selected = rounds.find((row) => row.round.status === "running") ?? rounds[0];
  const cancelled = rounds.find((row) => row.round.status === "cancelled");
  return {
    round: selected
      ? {
          id: selected.round.id,
          status: selected.round.status,
          requesters: [
            ...new Set(
              passes
                .filter((pass) => pass.roundId === selected.round.id)
                .map((pass) => pass.requesterKind ?? "unspecified"),
            ),
          ],
          passRefs: passes
            .filter((pass) => pass.roundId === selected.round.id)
            .map((pass) => formatValidationRef(selected.slug, pass.number)),
          reason: selected.round.settlementReason,
        }
      : null,
    lastCancelled: cancelled
      ? { id: cancelled.round.id, reason: cancelled.round.settlementReason }
      : null,
    hasSettledGoalieRound: rounds.some(
      (row) =>
        row.round.status === "settled" &&
        passes.some((pass) => pass.roundId === row.round.id && pass.requesterKind === "goalie"),
    ),
  };
}
