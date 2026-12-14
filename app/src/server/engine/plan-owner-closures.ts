import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { todos } from "@/server/db/schema";
import type { TaskState } from "@/lib/task-state/state";
import type { Tx } from "@/server/task-state/tx";
import type { TaskOwnerMutation } from "@/server/task-state/owner-mutations";
import type { ExactTodoClosure } from "@/server/engine/validation-rounds";

type OwnerClosurePatch = Partial<Pick<TaskState, "attention" | "pendingUserQuestionIds">>;

export async function buildPendingUserQuestionClosure(
  db: AppDb | Tx,
  taskId: string,
  state: TaskState,
  resolution: string,
  completedAt: Date,
): Promise<{
  patch: OwnerClosurePatch;
  mutations: TaskOwnerMutation[];
  todoClosures: ExactTodoClosure[];
}> {
  const rows = await db
    .select({
      id: todos.id,
      kind: todos.kind,
      targetType: todos.targetType,
      completed: todos.completed,
      resolution: todos.resolution,
      completedAt: todos.completedAt,
    })
    .from(todos)
    .where(
      and(
        eq(todos.taskId, taskId),
        eq(todos.kind, "question"),
        eq(todos.targetType, "user"),
        eq(todos.completed, false),
      ),
    );
  if (rows.length === 0) return { patch: {}, mutations: [], todoClosures: [] };
  const todoClosures = rows.map((row): ExactTodoClosure => ({
    todoId: row.id,
    expectedResolution: row.resolution,
    expectedCompletedAt: row.completedAt,
    resolution,
    completedAt,
  }));
  const mutations = todoClosures.map((closure): TaskOwnerMutation => ({
    ownerKind: "todo",
    ownerId: closure.todoId,
    expected: {
      completed: false,
      resolution: closure.expectedResolution,
      completedAt: closure.expectedCompletedAt,
    },
    changes: {
      completed: true,
      resolution: closure.resolution,
      completedAt: closure.completedAt,
    },
  }));
  return {
    patch: {
      attention: state.attention.filter((item) => item !== "user_question"),
      pendingUserQuestionIds: [],
    },
    mutations,
    todoClosures,
  };
}
