import { and, asc, eq, isNull, like, ne, not, notInArray } from "drizzle-orm";
import { managerKindSql } from "@/lib/manager-task";
import { RESERVED_DOCUMENT_KINDS } from "@/lib/document-markdown";
import type { AppDb } from "@/server/db/client";
import type { AgentConfig } from "@/server/db/json-types";
import {
  documentKinds,
  memories,
  memoryKinds,
  projects,
  roles,
  tasks,
  workflows,
} from "@/server/db/schema";
import { taskVisibleToUserSql } from "@/server/db/task-visibility";
import { UNC_KIND_NAME } from "@/server/engine/prompts/unc";
import { ONBOARDING_COMMAND_PREFIX } from "./manager-task-creation";

/** What the project page's "Getting started" steps are, done or not, from project data. */
export interface ManagerSetupSteps {
  /**
   * A memory kind besides `unc` and a document kind besides the reserved ones;
   * with memory off, the document kind alone.
   */
  kinds: boolean;
  /** A memory outside the `unc` kind. */
  memories: boolean;
  /** A workflow besides the protected Manager workflow. */
  workflows: boolean;
  /** A task that is not a Manager task. */
  tasks: boolean;
}

export interface ManagerHome {
  /** The caller's onboarding Manager tasks in any phase, in step order. */
  onboardingTaskIds: string[];
  steps: ManagerSetupSteps;
  /** `projects.memoryEnabled`: off drops the memory setup steps. */
  memoryEnabled: boolean;
  /** The adapter/model a new Manager task's coordinator defaults to. */
  coordinatorAgent: AgentConfig | null;
}

async function exists(query: {
  limit: (n: number) => PromiseLike<{ id: string }[]>;
}): Promise<boolean> {
  return (await query.limit(1)).length > 0;
}

export async function loadManagerHome(
  db: AppDb,
  input: { projectId: string; userId: string },
): Promise<ManagerHome> {
  const { projectId } = input;
  const [onboarding, memoryKind, documentKind, memory, workflow, task, manager, project] =
    await Promise.all([
      db
        .select({ id: tasks.id })
        .from(tasks)
        .where(
          and(
            eq(tasks.projectId, projectId),
            managerKindSql(tasks.kind),
            eq(tasks.creationCommandScope, "project"),
            eq(tasks.creationCommandScopeId, projectId),
            like(tasks.creationCommandId, `${ONBOARDING_COMMAND_PREFIX}%`),
            taskVisibleToUserSql(input.userId),
          ),
        )
        .orderBy(asc(tasks.number)),
      exists(
        db
          .select({ id: memoryKinds.id })
          .from(memoryKinds)
          .where(and(eq(memoryKinds.projectId, projectId), ne(memoryKinds.name, UNC_KIND_NAME))),
      ),
      exists(
        db
          .select({ id: documentKinds.id })
          .from(documentKinds)
          .where(
            and(
              eq(documentKinds.projectId, projectId),
              notInArray(
                documentKinds.name,
                RESERVED_DOCUMENT_KINDS.map((kind) => kind.name),
              ),
            ),
          ),
      ),
      exists(
        db
          .select({ id: memories.id })
          .from(memories)
          .innerJoin(memoryKinds, eq(memoryKinds.id, memories.kindId))
          .where(
            and(
              eq(memories.projectId, projectId),
              ne(memoryKinds.name, UNC_KIND_NAME),
              isNull(memories.migratedToRuleAt),
            ),
          ),
      ),
      exists(
        db
          .select({ id: workflows.id })
          .from(workflows)
          .where(
            and(
              eq(workflows.projectId, projectId),
              eq(workflows.isManagerWorkflow, false),
              isNull(workflows.deletedAt),
            ),
          ),
      ),
      exists(
        db
          .select({ id: tasks.id })
          .from(tasks)
          .where(and(eq(tasks.projectId, projectId), not(managerKindSql(tasks.kind)))),
      ),
      db
        .select({
          coordinatorRoleId: workflows.coordinatorRoleId,
          agentOverrides: workflows.agentOverrides,
          roleAgent: roles.agent,
        })
        .from(workflows)
        .innerJoin(roles, eq(roles.id, workflows.coordinatorRoleId))
        .where(
          and(
            eq(workflows.projectId, projectId),
            eq(workflows.isManagerWorkflow, true),
            isNull(workflows.deletedAt),
          ),
        )
        .limit(1)
        .then((rows) => rows[0] ?? null),
      db
        .select({ memoryEnabled: projects.memoryEnabled })
        .from(projects)
        .where(eq(projects.id, projectId))
        .limit(1)
        .then((rows) => rows[0] ?? null),
    ]);
  const memoryEnabled = project?.memoryEnabled ?? true;
  return {
    onboardingTaskIds: onboarding.map((row) => row.id),
    steps: {
      kinds: (memoryKind || !memoryEnabled) && documentKind,
      memories: memory,
      workflows: workflow,
      tasks: task,
    },
    memoryEnabled,
    coordinatorAgent: manager
      ? (manager.agentOverrides?.[manager.coordinatorRoleId] ?? manager.roleAgent)
      : null,
  };
}
