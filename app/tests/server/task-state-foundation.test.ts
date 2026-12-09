import { randomUUID } from "node:crypto";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import {
  createTaskWithLifecycle,
  recoverTaskCreateClaim,
  CreateClaimPayloadConflictError,
  type CreateTaskWithLifecycleInput,
} from "@/server/task-state/create";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { tasks } from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";

describe("declarative task-state foundation", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];

  beforeAll(async () => {
    ({ db, pglite } = await createTestDatabase());
  });

  afterAll(async () => {
    await destroyTestDatabase(pglite);
  });

  it.each(["provider", "task", "project"] as const)(
    "recovers immutable historical %s receipts before inserting another task",
    async (scope) => {
      const f = await scaffoldTask(db, { withWorker: false, taskStatus: "created" });
      const loopId = "77777777-7777-4777-8777-777777777777";
      const input: CreateTaskWithLifecycleInput = {
        task: withTaskExecutionPolicy({
          id: randomUUID(),
          projectId: f.projectId,
          workflowId: f.workflowId,
          number: 2,
          slug: "historical-receipt",
          title: "Original title",
          content: "Original content",
          createdBy: f.userId,
          loopRevisionId: null,
          deliveryCode: "required",
          resultRequirement: "required",
        }),
        commandId: "fixed-historical-command",
        ingress: "integration",
        receipt: { scope, scopeId: scope === "provider" ? `loop:${loopId}` : "fixed-scope" },
      };
      const id = await createTaskWithLifecycle(db, input);
      // Literal historical request shape: property spelling is part of its hash.
      const { executionPolicy, id: allocationId, number, loopRevisionId, ...semantic } = input.task;
      void executionPolicy;
      void allocationId;
      void number;
      const historicalHash = hashTaskStatePayload({
        kind: "create_task",
        ingress: input.ingress,
        task: { ...semantic, templateRevisionId: loopRevisionId },
      });
      await db
        .update(tasks)
        .set({
          creationCommandScopeId: scope === "provider" ? `template:${loopId}` : "fixed-scope",
          creationRequestHash: historicalHash,
          title: "Edited after creation",
          content: "Mutable current content",
        })
        .where(eq(tasks.id, id));
      const replay: CreateTaskWithLifecycleInput = {
        ...input,
        task: { ...input.task, id: randomUUID(), number: 3 },
      };
      const before = await db
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.projectId, f.projectId));
      expect(await recoverTaskCreateClaim(db, replay)).toBe(id);
      expect(await createTaskWithLifecycle(db, replay)).toBe(id);
      expect(
        await db.select({ id: tasks.id }).from(tasks).where(eq(tasks.projectId, f.projectId)),
      ).toEqual(before);
      const [stored] = await db.select().from(tasks).where(eq(tasks.id, id));
      expect(stored).toMatchObject({
        creationCommandScopeId: scope === "provider" ? `template:${loopId}` : "fixed-scope",
        creationRequestHash: historicalHash,
        title: "Edited after creation",
        content: "Mutable current content",
      });
      await expect(
        createTaskWithLifecycle(db, {
          ...replay,
          task: { ...replay.task, title: "Conflicting request" },
        }),
      ).rejects.toBeInstanceOf(CreateClaimPayloadConflictError);
      expect(
        await db.select({ id: tasks.id }).from(tasks).where(eq(tasks.projectId, f.projectId)),
      ).toEqual(before);
    },
  );

  it("recovers a receipt committed under a legacy caller hash and keeps omitted fields out of replay identity", async () => {
    const f = await scaffoldTask(db, { withWorker: false, taskStatus: "created" });
    const task = (title: string, validationEffort: "medium" | "full", number: number) =>
      withTaskExecutionPolicy({
        id: randomUUID(),
        projectId: f.projectId,
        workflowId: f.workflowId,
        number,
        slug: title.toLowerCase(),
        title,
        content: "Content",
        createdBy: f.userId,
        loopRevisionId: null,
        deliveryCode: "required",
        resultRequirement: "required",
        validationEffort,
      });
    const receipt = { scope: "task" as const, scopeId: "legacy-scope" };
    const legacy = await createTaskWithLifecycle(db, {
      task: task("Legacy", "medium", 2),
      commandId: "legacy-command",
      ingress: "mcp_agent",
      receipt,
      receiptPayloadHash: "a".repeat(64),
    });
    const recover = (hashes: readonly string[]) =>
      recoverTaskCreateClaim(db, {
        task: task("Legacy", "medium", 3),
        commandId: "legacy-command",
        ingress: "mcp_agent",
        receipt,
        receiptPayloadHash: "b".repeat(64),
        legacyReceiptPayloadHashes: hashes,
      });
    await expect(recover(["a".repeat(64)])).resolves.toBe(legacy);
    await expect(recover([])).rejects.toBeInstanceOf(CreateClaimPayloadConflictError);

    const preferred = await createTaskWithLifecycle(db, {
      task: task("Preferred", "medium", 4),
      commandId: "preferred-command",
      ingress: "mcp_agent",
      receipt,
      replayOmittedFields: ["validationEffort"],
    });
    // A retry after the creator's preference changed replays the same task.
    await expect(
      createTaskWithLifecycle(db, {
        task: task("Preferred", "full", 5),
        commandId: "preferred-command",
        ingress: "mcp_agent",
        receipt,
        replayOmittedFields: ["validationEffort"],
      }),
    ).resolves.toBe(preferred);
  });
});
