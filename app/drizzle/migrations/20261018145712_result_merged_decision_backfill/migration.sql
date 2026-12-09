-- Adds the `merged` UserResultDecision for every committed member merge
-- command that has `merge_requested` and lacks it. Ids sit above every
-- app-minted event id because browsers resume catch-up from the newest id in
-- their persisted journal. Lifecycle-cutover rows carry the maximum ULID
-- timestamp `7ZZZZZZZZZ`, which nothing can exceed, so the floor skips them.
INSERT INTO "events" ("id", "task_id", "agent_id", "event_type", "source", "payload", "dedupe_key", "created_at")
SELECT
  "stamp"."prefix" || upper(substr(md5('user-result-decision-backfill:' || "command"."id"), 1, 16)),
  "command"."task_id",
  NULL,
  'UserResultDecision',
  'user',
  jsonb_build_object(
    'type', 'UserResultDecision',
    'userId', "command"."actor_user_id",
    'commandId', "command"."command_id",
    'resultId', "command"."result_id",
    'attemptId', "command"."attempt_id",
    'decision', 'merged'
  ),
  'user-result-decision:' || "command"."command_id" || ':merged',
  "stamp"."at"
FROM "result_member_merge_commands" AS "command"
CROSS JOIN (
  SELECT
    (
      SELECT string_agg(
        substr('0123456789ABCDEFGHJKMNPQRSTVWXYZ', (("floor"."ms" >> (5 * (9 - "i"))) & 31)::integer + 1, 1),
        '' ORDER BY "i"
      )
      FROM generate_series(0, 9) AS "i"
    ) AS "prefix",
    to_timestamp("floor"."ms" / 1000.0) AS "at"
  FROM (
    SELECT greatest(
      floor(extract(epoch FROM transaction_timestamp()) * 1000)::bigint,
      coalesce((
        SELECT sum(
          (strpos('0123456789ABCDEFGHJKMNPQRSTVWXYZ', substr("newest"."id", "i" + 1, 1)) - 1)::bigint
            << (5 * (9 - "i"))
        )::bigint
        FROM (
          SELECT max("id") AS "id" FROM "events" WHERE "id" NOT LIKE '7ZZZZZZZZZ%'
        ) AS "newest", generate_series(0, 9) AS "i"
        WHERE "newest"."id" IS NOT NULL
      ), 0)
    ) + 1 AS "ms"
  ) AS "floor"
) AS "stamp"
WHERE "command"."state" = 'committed'
  AND EXISTS (
    SELECT 1
    FROM "events" AS "requested"
    WHERE "requested"."task_id" = "command"."task_id"
      AND "requested"."dedupe_key" = 'user-result-decision:' || "command"."command_id" || ':merge_requested'
  )
ON CONFLICT ("task_id", "dedupe_key") DO NOTHING;
