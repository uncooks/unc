import { getColumns, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  agents,
  events,
  gitPushRequests,
  ownerNotificationIntents,
  pendingAgentInputs,
  pollGuardrailEpisodes,
  resultInputInvalidationIntents,
  runtimes,
  taskEffects,
  taskStates,
  tasks,
  userNotifications,
  validationRounds,
} from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { seedSubmittedResultV2 } from "../helpers/result-fixtures";
import { seedValidationRound } from "../helpers/validation-v2-schema";

describe("scheduler columns and nullable joins", () => {
  it.each([
    ["tasks", tasks],
    ["validationRounds", validationRounds],
    ["runtimes", runtimes],
    ["agents", agents],
    ["pollGuardrailEpisodes", pollGuardrailEpisodes],
    ["events", events],
    ["pendingAgentInputs", pendingAgentInputs],
    ["userNotifications", userNotifications],
    ["taskEffects", taskEffects],
    ["gitPushRequests", gitPushRequests],
    ["resultInputInvalidationIntents", resultInputInvalidationIntents],
    ["ownerNotificationIntents", ownerNotificationIntents],
  ] as const)("selects the non-null identity first for %s", (_name, table) => {
    expect(Object.keys(getColumns(table))[0]).toBe("id");
  });

  it("returns left-joined owners with null scheduler timestamps and claims", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, { taskStatus: "running" });
      const result = await seedSubmittedResultV2(db, scaffold.taskId);
      const round = await seedValidationRound(db, scaffold, {
        target: { targetKind: "result", ...result },
        passes: [],
      });
      await db
        .update(tasks)
        .set({ reviewNotifyDueAt: null, conditionCheckDueAt: null })
        .where(eq(tasks.id, scaffold.taskId));
      await db
        .update(agents)
        .set({ strandedRepairAt: null })
        .where(eq(agents.id, scaffold.coordinator.id));
      const [row] = await db
        .select({ task: tasks, agent: agents, event: events, round: validationRounds })
        .from(taskStates)
        .leftJoin(tasks, eq(tasks.id, taskStates.taskId))
        .leftJoin(agents, eq(agents.id, scaffold.coordinator.id))
        .leftJoin(events, eq(events.id, agents.lastLifecycleEventId))
        .leftJoin(validationRounds, eq(validationRounds.id, round.roundId))
        .where(eq(taskStates.taskId, scaffold.taskId));

      expect(row?.task).toMatchObject({
        id: scaffold.taskId,
        reviewNotifyDueAt: null,
        reviewNotifyClaimToken: null,
        conditionCheckDueAt: null,
      });
      expect(row?.agent).toMatchObject({
        id: scaffold.coordinator.id,
        strandedRepairAt: null,
        strandedRepairClaimToken: null,
      });
      expect(row?.event?.id).toBe(row?.agent?.lastLifecycleEventId);
      expect(row?.event).toMatchObject({
        followupRepairAt: null,
        followupRepairClaimToken: null,
      });
      expect(row?.round).toMatchObject({
        id: round.roundId,
        repairDueAt: null,
        repairClaimToken: null,
        repairClaimUntil: null,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
