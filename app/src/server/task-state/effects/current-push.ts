import { sql, type SQL } from "drizzle-orm";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { taskEffects } from "@/server/db/schema";
import { eq } from "drizzle-orm";

/**
 * The first 130 SHA256 bits in the runtime's canonical Crockford encoding.
 * OFFSET 0 keeps the digest's seed subqueries in one plan for both byte reads.
 */
export function derivedWireCommandIdSql(seed: SQL): SQL<string> {
  return sql<string>`(SELECT string_agg(substr('0123456789ABCDEFGHJKMNPQRSTVWXYZ',
    1 + (((get_byte(digest, (n * 5) / 8) * 256 + get_byte(digest, (n * 5) / 8 + 1))
      >> (11 - ((n * 5) % 8))) & CASE WHEN n = 0 THEN 7 ELSE 31 END), 1), '' ORDER BY n)
    FROM (SELECT sha256(convert_to(${seed}, 'UTF8')) AS digest OFFSET 0) command_digest,
      generate_series(0, 25) AS command_bits(n))`;
}

export function goalPushIdSql(effectId: SQL, sequence: SQL): SQL<string> {
  return derivedWireCommandIdSql(sql`'goal-push:' || ${effectId} || ':' || (${sequence})::text`);
}

/** OFFSET 0 shares the root identity between the chain lookup and its fallback. */
export function effectivePushIdSql(id: SQL): SQL<string> {
  return sql<string>`(SELECT coalesce((WITH RECURSIVE push_chain AS (
    SELECT p.id, 0 AS depth FROM git_push_requests p WHERE p.id = wanted_push.id
    UNION ALL SELECT child.id, parent.depth + 1 FROM push_chain parent
      CROSS JOIN LATERAL (SELECT id FROM git_push_requests child
        WHERE child.credential_reissue_of = parent.id LIMIT 1) child
  ) SELECT id FROM push_chain ORDER BY depth DESC LIMIT 1), wanted_push.id)
    FROM (SELECT ${id} AS id OFFSET 0) wanted_push)`;
}

/** Publication's first push identity before following credential reissues. */
export function currentPushSeedSql(kind?: "result_publish" | "goal_reached_publish"): SQL {
  const result = sql`CASE WHEN task_effects.result_publish_push_sequence = 0
      THEN task_effects.payload->>'runtimeCommandId'
      ELSE ${derivedWireCommandIdSql(sql`'result-publish-push:' || (task_effects.payload->>'runtimeCommandId') || ':' || task_effects.result_publish_push_sequence::text`)} END`;
  if (kind === "result_publish") return result;
  const goal = goalPushIdSql(
    sql`task_effects.id`,
    sql`(SELECT count(*)::int FROM git_push_requests failed_push
    WHERE failed_push.owner_effect_id = task_effects.id AND failed_push.state = 'failed'
      AND NOT (coalesce(failed_push.credential_fence ? 'checkout',false) AND failed_push.failure_cause IS NOT DISTINCT FROM 'runtime_no_report')
      AND (SELECT 1 FROM git_push_requests child WHERE child.credential_reissue_of = failed_push.id LIMIT 1) IS NULL)`,
  );
  return kind === "goal_reached_publish"
    ? goal
    : sql`CASE WHEN task_effects.effect_kind = 'result_publish' THEN ${result} ELSE ${goal} END`;
}

/** Routing and execution read the same next required push, including rejected retries. */
export function currentPushIdSql(kind?: "result_publish" | "goal_reached_publish"): SQL<string> {
  return effectivePushIdSql(currentPushSeedSql(kind));
}

export async function loadCurrentPushId(
  db: AppDbOrTx,
  effectId: string,
  kind: "result_publish" | "goal_reached_publish",
): Promise<string> {
  const [row] = await db
    .select({ id: currentPushIdSql(kind) })
    .from(taskEffects)
    .where(eq(taskEffects.id, effectId))
    .limit(1);
  if (!row) throw new Error("Push effect owner is missing");
  return row.id;
}
