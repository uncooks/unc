import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { seedSubmittedResult } from "./result-fixtures";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { ulid } from "ulid";
import { agents, memories, memoryKinds, memoryStages } from "@/server/db/schema";
import { resolveMemoryWriteDestination } from "@/server/engine/memory/stage-context";
import { writeStagedMemory } from "@/server/engine/memory/stage-store";
import type {
  MemoryWriteOperation,
  StagedMemoryWriteInput,
} from "@/server/engine/memory/stage-store";
import { buildMcpSession, scaffoldTask, updateTaskPolicy, type ScaffoldResult } from "./fixtures";
import type { PostgresSession } from "./postgres";

export interface MemoryStageFixture {
  scaffold: ScaffoldResult;
  kindId: string;
  kindName: string;
}
export async function seedMemoryStageFixture(seed: PostgresSession): Promise<MemoryStageFixture> {
  const scaffold = await scaffoldTask(seed.db, { withWorker: false });
  const kindId = ulid();
  const kindName = "entity";
  await seed.db.insert(memoryKinds).values({
    id: kindId,
    projectId: scaffold.projectId,
    name: kindName,
    description: "Concurrency knowledge",
  });
  return { scaffold, kindId, kindName };
}
export function memoryTrpcContext(actor: PostgresSession, fixture: MemoryStageFixture) {
  const s = fixture.scaffold;
  const now = new Date();
  return {
    db: actor.db,
    session: {
      session: {
        id: ulid(),
        userId: s.userId,
        expiresAt: new Date(now.getTime() + 86400000),
        token: "test",
        createdAt: now,
        updatedAt: now,
        activeOrganizationId: s.accountId,
      },
      user: {
        id: s.userId,
        name: s.userId,
        email: `${s.userId}@example.com`,
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      },
    },
  };
}
export async function stagedWrite(
  actor: PostgresSession,
  fixture: MemoryStageFixture,
  operation: MemoryWriteOperation,
  input: StagedMemoryWriteInput,
  sessionOptions: Parameters<typeof buildMcpSession>[2] = {},
) {
  const session = buildMcpSession(fixture.scaffold, "coordinator", sessionOptions);
  return writeStagedMemory(
    actor.db,
    session,
    await resolveMemoryWriteDestination(actor.db, session),
    operation,
    input,
    2,
    new Set(),
  );
}
export async function seedSharedMemory(
  seed: PostgresSession,
  fixture: MemoryStageFixture,
  seq: number,
  content = "First fact\nMiddle fact\nLast fact",
) {
  const [row] = await seed.db
    .insert(memories)
    .values({
      id: ulid(),
      projectId: fixture.scaffold.projectId,
      seq,
      kindId: fixture.kindId,
      description: `Knowledge ${String(seq)}`,
      content,
    })
    .returning();
  if (!row) throw new Error("Memory fixture missing");
  return row;
}
export async function seedMemoryHeads(
  seed: PostgresSession,
  fixture: MemoryStageFixture,
  rows: {
    seq: number;
    content: string;
    base?: typeof memories.$inferSelect;
    op?: "create" | "update" | "delete";
  }[],
) {
  return seed.db
    .insert(memoryStages)
    .values(
      rows.map((r) => ({
        id: ulid(),
        projectId: fixture.scaffold.projectId,
        ownerTaskId: fixture.scaffold.taskId,
        cycle: 1,
        seq: r.seq,
        memoryId: r.base?.id,
        op: r.op ?? (r.base ? "update" : "create"),
        baseKind: r.base ? ("shared" as const) : ("none" as const),
        baseVersion: r.base?.version,
        baseContent: r.base?.content,
        baseDescription: r.base?.description,
        baseKindId: r.base?.kindId,
        baseVisibility: r.base?.visibility,
        description: r.base?.description ?? `Knowledge ${String(r.seq)}`,
        content: r.content,
        kindId: fixture.kindId,
      })),
    )
    .returning();
}

export async function siblingMemoryStageFixture(
  seed: PostgresSession,
  fixture: MemoryStageFixture,
  number = 2,
): Promise<MemoryStageFixture> {
  const s = fixture.scaffold;
  const id = ulid();
  await createTaskWithLifecycle(seed.db, {
    task: withTaskExecutionPolicy({
      id,
      projectId: s.projectId,
      number,
      slug: `memory-sibling-${String(number)}`,
      title: "Sibling memory writer",
      content: "",
      kind: "regular",
      deliveryCode: "required",
      resultRequirement: "required",
      workflowId: s.workflowId,
      createdBy: s.userId,
    }),
    commandId: `sibling-${id}`,
    ingress: "browser",
    receipt: { scope: "project", scopeId: s.projectId },
  });
  const [agent] = await seed.db
    .insert(agents)
    .values({
      taskId: id,
      roleId: s.coordinatorRoleId,
      wireName: "coordinator",
      worktreePath: `/tmp/${id}`,
      branchName: `stage-${id}`,
      state: "working",
      agentConfig: { type: "claude", model: "sonnet" },
    })
    .returning({ id: agents.id, wireName: agents.wireName });
  if (!agent) throw new Error("Sibling coordinator missing");
  return {
    ...fixture,
    scaffold: { ...s, taskId: id, taskNumber: number, coordinator: agent, worker: undefined },
  };
}

/** Memory-only Result: no provider fixture or repository settlement is involved. */
export async function seedMemoryResult(seed: PostgresSession, fixture: MemoryStageFixture) {
  await updateTaskPolicy(seed.db, fixture.scaffold.taskId, {
    deliveryCode: "not_required",
    validationEffort: "off",
  });
  const result = await seedSubmittedResult(
    seed.db,
    fixture.scaffold.taskId,
    "Publish task knowledge",
  );
  return {
    ...result,
    acceptance: {
      taskId: fixture.scaffold.taskId,
      ...result,
      actor: { kind: "user" as const, id: fixture.scaffold.userId },
      decision: "accept" as const,
      commandId: `accept-memory-${ulid()}`,
    },
  };
}
