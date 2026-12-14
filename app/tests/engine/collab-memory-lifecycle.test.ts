import { childStatusEffects, scaffoldCollabChildAdmission } from "../helpers/fixtures";
import { submitConversationResult } from "../helpers/result-fixtures";
import { mcpAcceptCollabChild } from "@/server/engine/collab-child-tools";
import { mcpAskUser } from "@/server/engine/todo-create";
import { mcpAnswerQuestion } from "@/server/engine/todos";
import { dispatchGoalAnswerPropagation } from "@/server/engine/goal-answer-propagation";
import { flushBackgroundWork } from "@/server/engine/background";
import { formatResultAttemptRef } from "@/lib/unc-ref";
import { todos, pendingAgentInputs } from "@/server/db/schema";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { resultAttempts, taskResults, documents } from "@/server/db/schema";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { memories, memoryKinds, memoryStages, taskEffects, tasks } from "@/server/db/schema";
import { resolveMemoryWriteDestination } from "@/server/engine/memory/stage-context";
import { findEffectiveMemory, writeStagedMemory } from "@/server/engine/memory/stage-store";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { buildMcpSession, scaffoldTask } from "../helpers/fixtures";

describe("collaboration memory staging", () => {
  it.each(["running", "failed"] as const)(
    "keeps %s collaboration knowledge in task heads",
    async (status) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const task = await scaffoldTask(db, { taskStatus: status });
        await db.update(tasks).set({ kind: "collab" }).where(eq(tasks.id, task.taskId));
        await db.insert(memoryKinds).values({
          id: ulid(),
          projectId: task.projectId,
          name: "entity",
          description: "Durable entities",
        });
        const session = buildMcpSession(task, "coordinator", { taskKind: "collab" });
        const written = await writeStagedMemory(
          db,
          session,
          await resolveMemoryWriteDestination(db, session),
          "save_memory",
          {
            kind: "entity",
            description: "Collaboration knowledge",
            content: "Durable background knowledge from a conversation.",
          },
          2,
          new Set(),
        );
        expect(await db.select().from(memories)).toEqual([]);
        expect((await db.select().from(memoryStages))[0]).toMatchObject({
          ownerTaskId: task.taskId,
          status: "pending",
        });
        expect(await findEffectiveMemory(db, task.projectId, written.id, [], 2)).toBeUndefined();
        expect(
          (await findEffectiveMemory(db, task.projectId, written.id, [task.taskId], 2))
            ?.description,
        ).toBe("Collaboration knowledge");
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
  it("arms direct publication for a successful collaboration and refuses an unowned regular success", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldTask(db, { withWorker: false });
      const kindId = ulid();
      await db
        .insert(memoryKinds)
        .values({ id: kindId, projectId: f.projectId, name: "entity", description: "Entities" });
      await db.insert(memoryStages).values({
        id: ulid(),
        projectId: f.projectId,
        ownerTaskId: f.taskId,
        cycle: 1,
        seq: 1,
        op: "create",
        baseKind: "none",
        description: "Knowledge",
        content: "Proposed knowledge",
        kindId,
      });
      await expect(
        claimTaskCloseTransition(db, f.taskId, {
          status: "completed",
          cause: "user",
          commandId: "unowned-memory-close",
          ingress: "browser",
        }),
      ).rejects.toThrow(/settled staged memories/);
      await db.update(tasks).set({ kind: "collab" }).where(eq(tasks.id, f.taskId));
      await claimTaskCloseTransition(db, f.taskId, {
        status: "completed",
        cause: "user",
        commandId: "collab-memory-close",
        ingress: "browser",
      });
      expect(
        await db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, f.taskId),
              eq(taskEffects.effectKind, "memory_stage_publish_direct"),
            ),
          ),
      ).toHaveLength(1);
      expect((await db.select().from(memoryStages))[0]?.status).toBe("pending");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

it("F2 answers an Other child question, accepts its Result, and publishes only into the child project", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const f = await scaffoldCollabChildAdmission(db);
    await mcpAskUser(
      db,
      buildMcpSession(f.child, "coordinator", { contentParentTaskId: f.parent.taskId }),
      { user: "testuser", questions: [{ content: "Which publication destination?" }] },
    );
    const [mirror] = await db.select().from(todos).where(eq(todos.taskId, f.parent.taskId));
    expect(mirror).toMatchObject({ childAdmissionId: f.admission.id, completed: false });
    if (!mirror) throw new Error("child question mirror missing");
    await mcpAnswerQuestion(db, f.session, {
      id: mirror.seq,
      answer: "Publish to the child project",
    });
    await flushBackgroundWork();
    await dispatchGoalAnswerPropagation(db, f.parent.taskId, mirror.id);
    expect(
      (
        await db
          .select()
          .from(todos)
          .where(eq(todos.id, mirror.linkedTodoId ?? ""))
      )[0],
    ).toMatchObject({ completed: true, resolution: "Publish to the child project" });
    expect(
      (await db.select().from(pendingAgentInputs)).some(
        (row) => row.taskId === f.child.taskId && row.kind === "question_answered",
      ),
    ).toBe(true);
    const kindId = ulid();
    await db.insert(memoryKinds).values({
      id: kindId,
      projectId: f.child.projectId,
      name: "entity",
      description: "Child entities",
    });
    const childSession = buildMcpSession(f.child, "coordinator", {
      contentParentTaskId: f.parent.taskId,
      taskDeliveryCode: "not_required",
    });
    await writeStagedMemory(
      db,
      childSession,
      await resolveMemoryWriteDestination(db, childSession),
      "save_memory",
      {
        kind: "entity",
        description: "Child knowledge",
        content: "A durable fact discovered in the child project.",
      },
      2,
      new Set(),
    );
    const submitted = await submitConversationResult(db, f.child, "f2-collab-child");
    expect(
      (await db.select().from(resultAttempts).where(eq(resultAttempts.id, submitted.attemptId)))[0]
        ?.state,
    ).toBe("submitted");
    expect(await db.select().from(memories)).toEqual([]);
    expect((await db.select().from(memoryStages))[0]).toMatchObject({
      ownerTaskId: f.child.taskId,
      projectId: f.child.projectId,
      status: "pending",
    });
    expect(
      await db.select().from(memoryStages).where(eq(memoryStages.ownerTaskId, f.parent.taskId)),
    ).toEqual([]);
    const [attempt] = await db
      .select()
      .from(resultAttempts)
      .where(eq(resultAttempts.id, submitted.attemptId));
    const [result] = await db
      .select()
      .from(taskResults)
      .where(eq(taskResults.id, submitted.resultId));
    if (!attempt || !result) throw new Error("child Result missing");
    await mcpAcceptCollabChild(
      db,
      f.session,
      {
        ref: formatResultAttemptRef(f.child.projectSlug, result.number, attempt.attemptNumber),
      },
      { commandId: "f2-parent-accept" },
    );
    const [effect] = await db
      .select()
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.taskId, f.child.taskId),
          eq(taskEffects.effectKind, "result_document_apply"),
        ),
      );
    if (!effect) throw new Error("memory application missing");
    expect(effect.payload).toMatchObject({ acceptance: { parentAcceptance: f.parentAcceptance } });
    await expect(runEffectSweep(db, { effectIds: [effect.id] })).resolves.toMatchObject({
      completed: 1,
    });
    const notices = (await childStatusEffects(db, f.child.taskId)).filter(
      ({ discriminator }) => discriminator === effect.id,
    );
    expect(notices).toHaveLength(1);
    const [notice] = notices;
    if (!notice) throw new Error("collab acceptance outcome effect missing");
    expect(notice).toMatchObject({
      status: "acceptance_confirmed",
      parentTaskId: f.parentAcceptance.parentTaskId,
    });
    await runEffectSweep(db, { effectIds: [notice.effect.id] });
    const inputs = await db
      .select()
      .from(pendingAgentInputs)
      .where(
        and(
          eq(pendingAgentInputs.kind, "child_status_notice"),
          eq(pendingAgentInputs.refId, notice.refId),
        ),
      );
    expect(inputs).toMatchObject([
      {
        taskId: f.parent.taskId,
        sourceChildTaskId: f.child.taskId,
        targetAgentId: f.parent.coordinator.id,
      },
    ]);
    expect(inputs[0]?.payload).toMatch(
      /^Your acceptance of unc:\/\/\S+ \(child unc:\/\/\S+\) is confirmed\. No action needed\./,
    );
    expect(
      (await db.select().from(taskResults).where(eq(taskResults.id, submitted.resultId)))[0]?.state,
    ).toBe("accepted");
    expect((await db.select().from(memories)).map((row) => row.projectId)).toEqual([
      f.child.projectId,
    ]);
    expect(
      await db.select().from(documents).where(eq(documents.projectId, f.parent.projectId)),
    ).toEqual([]);
    expect(
      (await db.select().from(documents).where(eq(documents.projectId, f.child.projectId))).some(
        (row) => row.state === "live",
      ),
    ).toBe(true);
  } finally {
    await flushBackgroundWork();
    await destroyTestDatabase(pglite);
  }
});
