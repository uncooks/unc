import { and, eq, isNull, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { agents, events } from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";

/**
 * Worker get-before-write evidence. Shaped so a plain `Set<string>` satisfies
 * it: direct tool-registration tests keep passing one, production passes
 * {@link agentMemoryReadLedger}.
 */
export interface MemoryReadLedger {
  add(memoryId: string): void;
  has(memoryId: string, db: AppDb): boolean | Promise<boolean>;
}

/**
 * Replica-safe read ledger. `cache` is this process's positive cache of row
 * ids the agent read; a miss falls back to the agent's journaled `get_memory`
 * `McpToolCall` events, which carry the exact row id (`readMemoryId`). Matching
 * the row id rather than the seq keeps a stage promotion (new id, same seq)
 * requiring a fresh read.
 */
export function agentMemoryReadLedger(agentId: number, cache: Set<string>): MemoryReadLedger {
  return {
    add: (memoryId) => cache.add(memoryId),
    async has(memoryId, db) {
      if (cache.has(memoryId)) return true;
      const [hit] = await db
        .select({ id: events.id })
        .from(events)
        .where(
          and(
            eq(events.agentId, agentId),
            eq(events.eventType, "McpToolCall"),
            sql`${events.payload}->>'tool' = 'get_memory'`,
            sql`${events.payload}->>'readMemoryId' = ${memoryId}`,
          ),
        )
        .limit(1);
      if (!hit) return false;
      cache.add(memoryId);
      return true;
    },
  };
}

/** One-time first-`save_memory` reflection gate. */
export interface SaveReflectionGate {
  /** Cache hit only: the agent is known to have passed, so no claim is needed. */
  passed(agentId: number): boolean;
  /** True exactly once per agent: this call must return the reflection prompt. */
  claim(agentId: number, db: AppDb): Promise<boolean>;
}

/**
 * Replica-safe reflection gate. `cache` holds agent ids known to have passed;
 * otherwise `agents.memory_save_reflected_at` is claimed atomically, so only
 * the first committed claim prompts. The cache is filled only from committed
 * state (another call's claim), never from this call's own uncommitted one.
 */
export function agentSaveReflectionGate(cache: Set<number>): SaveReflectionGate {
  return {
    passed: (agentId) => cache.has(agentId),
    async claim(agentId, db) {
      if (cache.has(agentId)) return false;
      // memory_save_reflected_at maps to no task-entity dependency source
      // (AGENT_COLUMN_SOURCES), so the claim has nothing to publish.
      // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary
      const claimed = await db
        .update(agents)
        .set({ memorySaveReflectedAt: dbNow() })
        .where(and(eq(agents.id, agentId), isNull(agents.memorySaveReflectedAt)))
        .returning({ id: agents.id });
      if (claimed.length > 0) return true;
      cache.add(agentId);
      return false;
    },
  };
}
