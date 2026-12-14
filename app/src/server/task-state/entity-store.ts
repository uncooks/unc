import type {
  TaskEntityInternalRecomputeFields,
  TaskEntityRecomputeFields,
} from "@/server/task-state/entity-dependencies";
import type { TaskEntityAgentPartSnapshot } from "@/server/task-state/entity-agent-part";

export interface TaskEntitySnapshot {
  entity: Readonly<TaskEntityRecomputeFields>;
  internal: Readonly<TaskEntityInternalRecomputeFields>;
  /** The frame-patched `task.agentSlice` parts at `entity.version`, once read. */
  agentPart?: TaskEntityAgentPartSnapshot;
}

export interface TaskEntityStore {
  get(taskId: string): TaskEntitySnapshot | null;
  install(snapshot: TaskEntitySnapshot): boolean;
  evict(taskId: string): void;
}

/** Process-local presentation cache. Database owners remain authoritative. */
export class InMemoryTaskEntityStore implements TaskEntityStore {
  readonly #entries = new Map<string, TaskEntitySnapshot>();

  get(taskId: string): TaskEntitySnapshot | null {
    return this.#entries.get(taskId) ?? null;
  }

  install(snapshot: TaskEntitySnapshot): boolean {
    const version = snapshot.entity.version;
    if (version === null) return false;
    const resident = this.#entries.get(snapshot.entity.id);
    if (
      resident !== undefined &&
      resident.entity.version !== null &&
      resident.entity.version >= version
    ) {
      return false;
    }
    this.#entries.set(snapshot.entity.id, snapshot);
    return true;
  }

  evict(taskId: string): void {
    this.#entries.delete(taskId);
  }

  clear(): void {
    this.#entries.clear();
  }
}
