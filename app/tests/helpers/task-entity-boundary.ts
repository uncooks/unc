import { deepStrictEqual } from "node:assert";
import type { PGlite } from "@electric-sql/pglite";
import {
  TASK_ENTITY_AGENT_PARTS,
  TASK_ENTITY_FIELDS,
  TASK_ENTITY_INTERNAL_FIELDS,
} from "@/server/task-state/entity-dependencies";
import { nextTaskEntityAgentPart } from "@/server/task-state/entity-agent-part";
import {
  TaskEntityMutationBoundary,
  type TaskEntityMutationBoundaryDependencies,
  type TaskEntityMutationCommit,
} from "@/server/task-state/entity-mutation";
import { recomputeTaskEntityFields } from "@/server/task-state/entity-recompute";
import {
  InMemoryTaskEntityStore,
  type TaskEntitySnapshot,
  type TaskEntityStore,
} from "@/server/task-state/entity-store";
import type { TestDb } from "./db";

class TrackedTaskEntityStore implements TaskEntityStore {
  readonly taskIds = new Set<string>();

  constructor(readonly inner: InMemoryTaskEntityStore) {}

  get(taskId: string): TaskEntitySnapshot | null {
    return this.inner.get(taskId);
  }

  install(snapshot: TaskEntitySnapshot): boolean {
    const installed = this.inner.install(snapshot);
    if (installed) this.taskIds.add(snapshot.entity.id);
    return installed;
  }

  evict(taskId: string): void {
    this.inner.evict(taskId);
    this.taskIds.delete(taskId);
  }

  clear(): void {
    this.inner.clear();
    this.taskIds.clear();
  }
}

type Audit = () => Promise<void>;
const teardownAudits = new WeakMap<PGlite, Set<Audit>>();

function registerTeardownAudit(pglite: PGlite, audit: Audit): void {
  const registered = teardownAudits.get(pglite) ?? new Set<Audit>();
  registered.add(audit);
  teardownAudits.set(pglite, registered);
}

export async function auditTaskEntityStoresForDatabase(pglite: PGlite): Promise<void> {
  for (const audit of teardownAudits.get(pglite) ?? []) await audit();
}

export function clearTaskEntityStoreAuditsForDatabase(pglite: PGlite): void {
  teardownAudits.delete(pglite);
}

/** A fresh image of the resident, agent parts included when the resident holds them. */
async function rehydrate(
  db: TestDb,
  taskId: string,
  withAgentPart: boolean,
): Promise<TaskEntitySnapshot | null> {
  const result = await db.transaction((tx) =>
    recomputeTaskEntityFields(tx, taskId, {
      entityFields: TASK_ENTITY_FIELDS,
      internalFields: TASK_ENTITY_INTERNAL_FIELDS,
    }),
  );
  if (result === null) return null;
  const entity = result.entity as TaskEntitySnapshot["entity"];
  const internal = result.internal as TaskEntitySnapshot["internal"];
  if (!withAgentPart) return { entity, internal };
  const { agentPart } = await db.transaction((tx) =>
    nextTaskEntityAgentPart(tx, taskId, entity.kind, undefined, TASK_ENTITY_AGENT_PARTS),
  );
  return { entity, internal, agentPart };
}

class ObservedTaskEntityMutationBoundary extends TaskEntityMutationBoundary {
  constructor(
    dependencies: TaskEntityMutationBoundaryDependencies,
    private readonly auditIds: (taskIds: Iterable<string>) => Promise<void>,
  ) {
    super(dependencies);
  }

  override async settle<T>(
    transaction: Promise<TaskEntityMutationCommit<T>>,
    taskIds: Iterable<string>,
  ): Promise<T> {
    let installed: string[] = [];
    const value = await super.settle(
      transaction.then((committed) => {
        installed = committed.installs.map((install) => install.snapshot.entity.id);
        return committed;
      }),
      taskIds,
    );
    // A task with no install (a stale resident the mutation left untouched)
    // keeps its resident for the next touching mutation to refill.
    await this.auditIds(installed);
    return value;
  }

  override async settleFill(
    transaction: Promise<TaskEntitySnapshot | null>,
    taskId: string,
  ): Promise<TaskEntitySnapshot | null> {
    const snapshot = await super.settleFill(transaction, taskId);
    await this.auditIds([taskId]);
    return snapshot;
  }
}

/**
 * Test boundary that checks the installed post-image after each successful settle.
 * Its tracked store also participates in destroyTestDatabase's last-chance audit.
 */
export function createObservedTaskEntityBoundary(
  db: TestDb,
  pglite: PGlite,
  dependencies: Omit<TaskEntityMutationBoundaryDependencies, "store"> & {
    store?: InMemoryTaskEntityStore;
  },
): {
  boundary: TaskEntityMutationBoundary;
  store: InMemoryTaskEntityStore;
  audit: Audit;
} {
  const store = dependencies.store ?? new InMemoryTaskEntityStore();
  const tracked = new TrackedTaskEntityStore(store);
  const auditIds = async (taskIds: Iterable<string>) => {
    for (const taskId of new Set(taskIds)) {
      const resident = tracked.get(taskId);
      deepStrictEqual(
        resident,
        await rehydrate(db, taskId, resident?.agentPart !== undefined),
        `resident task entity diverged after mutation for ${taskId}`,
      );
    }
  };
  const audit = () => auditIds(tracked.taskIds);
  const boundary = new ObservedTaskEntityMutationBoundary(
    { ...dependencies, db, store: tracked },
    auditIds,
  );
  registerTeardownAudit(pglite, audit);
  return { boundary, store, audit };
}
