import type { AppDb } from "@/server/db/client";
import type { EntityRefJson, MemorySearchResultHit } from "@/server/db/json-types";
import { memoryCalls } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";

/** Memory MCP tools whose calls `memory_calls` records and the memory analytics count. */
export const MEMORY_TOOL_NAMES = [
  "memory_search",
  "get_memory",
  "save_memory",
  "update_memory",
  "patch_memory",
  "delete_memory",
  "memory_changelog",
] as const;

const memoryToolNames: ReadonlySet<string> = new Set(MEMORY_TOOL_NAMES);

export interface MemoryCallInput {
  tool: string;
  entityRef?: EntityRefJson;
  /** Rank-ordered seqs of a search page. */
  resultSeqs?: readonly number[];
  /** The page with each hit's project, present whenever a search read beyond the host. */
  resultHits?: readonly MemorySearchResultHit[];
  /** Projects whose memories the call read, as the handler reported them. */
  memoryProjectIds: readonly string[];
}

export interface MemoryCallRow {
  projectId: string;
  tool: string;
  memorySeq: number | null;
  resultSeqs: number[] | null;
}

/**
 * The `memory_calls` rows of one journaled tool call, attributed to the
 * project(s) whose memories it read; empty for a call that is not a memory
 * call. A search writes one row per searched project carrying that project's
 * page seqs in rank order (`[]` when the page holds none of them).
 */
export function memoryCallRows(call: MemoryCallInput): MemoryCallRow[] {
  const memoryRef = call.entityRef?.kind === "memory" ? call.entityRef : undefined;
  if (!memoryToolNames.has(call.tool) && memoryRef === undefined) return [];
  const projectIds = [...new Set(call.memoryProjectIds)];
  if (call.tool === "memory_search") {
    const { resultHits, resultSeqs } = call;
    return projectIds.map((projectId) => ({
      projectId,
      tool: call.tool,
      memorySeq: null,
      resultSeqs: resultHits
        ? resultHits.filter((hit) => hit.projectId === projectId).map((hit) => hit.seq)
        : resultSeqs
          ? [...resultSeqs]
          : null,
    }));
  }
  const projectId = projectIds[0];
  if (projectId === undefined) return [];
  return [
    {
      projectId,
      tool: call.tool,
      memorySeq: memoryRef?.memoryId ?? null,
      resultSeqs: call.resultSeqs ? [...call.resultSeqs] : null,
    },
  ];
}

/** Record `rows` for the McpToolCall event `event` in the caller's transaction. */
export async function recordMemoryCalls(
  db: AppDb | Tx,
  event: { id: string; taskId: string; agentId: number | null; createdAt: Date },
  rows: readonly MemoryCallRow[],
): Promise<void> {
  if (rows.length === 0) return;
  await db
    .insert(memoryCalls)
    .values(
      rows.map((row) => ({
        eventId: event.id,
        projectId: row.projectId,
        taskId: event.taskId,
        agentId: event.agentId,
        tool: row.tool,
        memorySeq: row.memorySeq,
        resultSeqs: row.resultSeqs,
        createdAt: event.createdAt,
      })),
    )
    .onConflictDoNothing();
}
