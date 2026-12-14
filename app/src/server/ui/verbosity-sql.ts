import { SYSTEM_INPUT_CLASS } from "@/lib/system-input-kinds";
import { and, inArray, notInArray, or, sql, type SQL } from "drizzle-orm";
import { events } from "@/server/db/schema";
import {
  CONCISE_KEPT_MCP_TOOLS,
  UNCOVER_TRANSCRIPT_TOOLS,
  VERBOSE_ONLY_EVENT_TYPES,
  type ChatVerbosity,
} from "@/lib/transcript-verbosity";

/**
 * The verbosity filter as a SQL predicate, built from the same constants
 * `isVisibleAtVerbosity` reads. Never hand-write a second copy of the rule
 * here — `tests/server/verbosity-sql-parity.test.ts` asserts the two agree row
 * for row, and it can only do that while both derive from one source.
 *
 * Both modes exclude unknown SystemInput kinds before pagination.
 *
 * Neither JSON path is indexed, which is fine: every caller is already driven
 * by `(task_id, id)`, so this is a recheck over an already-narrow row set, not
 * a scan.
 */
export function verbosityWhere(verbosity: ChatVerbosity): SQL | undefined {
  const knownInput = or(
    sql`${events.eventType} <> 'SystemInput'`,
    inArray(sql`${events.payload}->>'kind'`, Object.keys(SYSTEM_INPUT_CLASS)),
  );
  if (verbosity === "verbose") return knownInput;

  const keptTools = [...CONCISE_KEPT_MCP_TOOLS];

  return and(
    notInArray(events.eventType, [...VERBOSE_ONLY_EVENT_TYPES]),
    // Concise shows only active participant-to-participant inputs.
    or(
      sql`${events.eventType} <> 'SystemInput'`,
      inArray(
        sql`${events.payload}->>'kind'`,
        Object.entries(SYSTEM_INPUT_CLASS)
          .filter(([, classification]) => classification === "comms")
          .map(([kind]) => kind),
      ),
    ),
    // Uncover calls need typed metadata; other concise tools use the allowlist.
    or(
      sql`${events.eventType} <> 'McpToolCall'`,
      and(
        sql`${events.payload}->>'tool' IS NOT NULL`,
        or(
          inArray(sql`${events.payload}->>'tool'`, keptTools),
          and(
            inArray(sql`${events.payload}->>'tool'`, UNCOVER_TRANSCRIPT_TOOLS),
            sql`jsonb_typeof(${events.payload}->'uncover') = 'object'`,
          ),
        ),
      ),
    ),
  );
}
