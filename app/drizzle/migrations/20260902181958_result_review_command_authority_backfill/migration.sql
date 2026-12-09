WITH normalized AS (
  SELECT
    review."id" AS "review_id",
    review."project_id",
    CASE
      WHEN review."owning_goal_task_id" IS NOT NULL AND review."goalie_agent_id" IS NOT NULL
        THEN 'goal_actor'
      ELSE 'task_actor'
    END AS "authority_kind",
    CASE
      WHEN review."owning_goal_task_id" IS NOT NULL AND review."goalie_agent_id" IS NOT NULL
        THEN review."owning_goal_task_id"
      ELSE review."task_id"
    END AS "authority_task_id",
    CASE
      WHEN review."decision" = 'provider_merge' THEN 'provider'
      WHEN review."actor_user_id" IS NOT NULL THEN 'user:' || review."actor_user_id"
      WHEN review."goalie_agent_id" IS NOT NULL THEN 'agent:' || review."goalie_agent_id"::text
      ELSE 'system:' || review."ingress"
    END AS "actor_key",
    review."command_id",
    review."task_id" AS "target_task_id",
    review."result_id",
    review."attempt_id",
    review."decision" AS "action",
    NULLIF(action_transition."state" ->> 'cycle', '')::integer AS "expected_cycle",
    COALESCE(action_transition."previous_revision", review."action_revision") AS "expected_revision",
    review."goal_merge_sha" AS "merge_sha",
    review."accepted_head_sha",
    review."request_hash" AS "payload_hash",
    review."created_at",
    CASE
      WHEN review."owning_goal_task_id" IS NOT NULL AND review."goalie_agent_id" IS NOT NULL
        THEN jsonb_build_array('goal_actor', review."command_id")::text
      ELSE jsonb_build_array(
        'task_actor',
        review."task_id",
        CASE
          WHEN review."decision" = 'provider_merge' THEN 'provider'
          WHEN review."actor_user_id" IS NOT NULL THEN 'user:' || review."actor_user_id"
          WHEN review."goalie_agent_id" IS NOT NULL THEN 'agent:' || review."goalie_agent_id"::text
          ELSE 'system:' || review."ingress"
        END,
        review."command_id"
      )::text
    END AS "authority_group"
  FROM "result_reviews" AS review
  JOIN "task_transitions" AS action_transition
    ON action_transition."task_id" = review."task_id"
   AND action_transition."revision" = review."action_revision"
), grouped AS (
  SELECT
    "authority_group",
    min("authority_kind") AS "authority_kind",
    min("command_id") AS "command_id",
    count(*)::integer AS "review_count",
    min("project_id") AS "min_project_id",
    max("project_id") AS "max_project_id",
    min("authority_task_id") AS "min_authority_task_id",
    max("authority_task_id") AS "max_authority_task_id",
    min("actor_key") AS "min_actor_key",
    max("actor_key") AS "max_actor_key",
    min("created_at") AS "first_created_at",
    max("created_at") AS "last_created_at",
    (array_agg("review_id" ORDER BY "review_id"))[1] AS "first_review_id",
    string_agg("review_id" || ':' || "payload_hash", ',' ORDER BY "review_id") AS "members"
  FROM normalized
  GROUP BY "authority_group"
), receipts AS (
  SELECT
    'review-command:' || normalized."review_id" AS "id",
    normalized."project_id",
    normalized."authority_kind",
    'committed' AS "state",
    normalized."authority_task_id",
    normalized."actor_key",
    normalized."command_id",
    normalized."target_task_id",
    normalized."result_id",
    normalized."attempt_id",
    normalized."action",
    normalized."expected_cycle",
    normalized."expected_revision",
    normalized."merge_sha",
    normalized."accepted_head_sha",
    normalized."payload_hash",
    NULL::integer AS "conflict_count",
    NULL::text AS "conflict_fingerprint",
    normalized."review_id",
    normalized."created_at",
    normalized."created_at" AS "committed_at"
  FROM grouped
  JOIN normalized ON normalized."review_id" = grouped."first_review_id"
  WHERE grouped."review_count" = 1

  UNION ALL

  SELECT
    'review-command-conflict:' || md5(grouped."authority_group") AS "id",
    CASE
      WHEN grouped."authority_kind" = 'task_actor'
        OR grouped."min_project_id" = grouped."max_project_id"
        THEN grouped."min_project_id"
      ELSE NULL
    END AS "project_id",
    grouped."authority_kind",
    'conflicted' AS "state",
    CASE
      WHEN grouped."authority_kind" = 'task_actor'
        OR grouped."min_authority_task_id" = grouped."max_authority_task_id"
        THEN grouped."min_authority_task_id"
      ELSE NULL
    END AS "authority_task_id",
    CASE
      WHEN grouped."authority_kind" = 'task_actor'
        OR grouped."min_actor_key" = grouped."max_actor_key"
        THEN grouped."min_actor_key"
      ELSE NULL
    END AS "actor_key",
    grouped."command_id",
    NULL::text AS "target_task_id",
    NULL::text AS "result_id",
    NULL::text AS "attempt_id",
    NULL::text AS "action",
    NULL::integer AS "expected_cycle",
    NULL::integer AS "expected_revision",
    NULL::text AS "merge_sha",
    NULL::text AS "accepted_head_sha",
    NULL::text AS "payload_hash",
    grouped."review_count" AS "conflict_count",
    md5('a:' || grouped."members") || md5('b:' || grouped."members") AS "conflict_fingerprint",
    NULL::text AS "review_id",
    grouped."first_created_at" AS "created_at",
    grouped."last_created_at" AS "committed_at"
  FROM grouped
  WHERE grouped."review_count" > 1
)
INSERT INTO "result_review_command_receipts" (
  "id",
  "project_id",
  "authority_kind",
  "state",
  "authority_task_id",
  "actor_key",
  "command_id",
  "target_task_id",
  "result_id",
  "attempt_id",
  "action",
  "expected_cycle",
  "expected_revision",
  "merge_sha",
  "accepted_head_sha",
  "payload_hash",
  "conflict_count",
  "conflict_fingerprint",
  "review_id",
  "created_at",
  "committed_at"
)
SELECT * FROM receipts;
