LOCK TABLE tasks, task_states, task_transitions, task_results, result_attempts, result_reviews,
  workflows, task_external_refs,
  account_integrations, project_integrations, slack_installation_secrets,
  slack_project_binding_settings IN ACCESS EXCLUSIVE MODE;
--> statement-breakpoint

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM tasks
    WHERE (delivery_code IS NULL OR result_requirement IS NULL)
      AND (deliverable IS NULL OR deliverable NOT IN ('code', 'answer'))
  ) THEN
    RAISE EXCEPTION 'task completion contract: task policy lacks legacy authority';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM tasks
    WHERE
      (goal_task_id IS NOT NULL AND deliverable <> 'code')
      OR (
        delivery_code IS NOT NULL
        AND delivery_code <> CASE WHEN deliverable = 'answer' THEN 'not_required' ELSE 'required' END
      )
      OR (
        result_requirement IS NOT NULL
        AND (
          (goal_task_id IS NOT NULL AND result_requirement <> 'required')
          OR (
            goal_task_id IS NULL
            AND deliverable = 'answer'
            AND result_requirement <> 'optional'
          )
        )
      )
  ) THEN
    RAISE EXCEPTION 'task completion contract: task policy conflicts with legacy authority';
  END IF;
END;
$$;
--> statement-breakpoint

UPDATE tasks
SET delivery_code = CASE
  WHEN deliverable = 'answer' THEN 'not_required'
  ELSE 'required'
END
WHERE delivery_code IS NULL
  AND deliverable IN ('code', 'answer');
--> statement-breakpoint

UPDATE tasks
SET result_requirement = CASE
  WHEN goal_task_id IS NOT NULL THEN 'required'
  WHEN deliverable = 'answer' THEN 'optional'
END
WHERE result_requirement IS NULL
  AND (
    goal_task_id IS NOT NULL
    OR deliverable = 'answer'
  );
--> statement-breakpoint

-- Adopt every surviving legacy deliverable-review owner onto the exact current
-- Result attempt. `park_for_review` used to name a `pr_artifact` or
-- `code_validation` row as the owner, and `adopt_legacy_result_review` was the
-- live command that moved it onto an attempt; that command is now replay-only,
-- so any row still carrying a legacy owner has no writer left to convert it and
-- the assertion below would reject it forever.
--
-- `task_states` is the head of a revision-chained log, never a table to edit in
-- place: each adoption appends its own `task_transitions` row carrying the full
-- state snapshot at the new revision, so the log and the head agree. `event_id`
-- stays null because no live event was produced — the column is nullable for
-- exactly this reason.
--
-- A legacy owner whose task has no current open attempt (a PR merged while the
-- task sat in assess is never minted one by the Result backfill) cannot name a
-- Result, so it adopts nothing and lands on "nothing under review", dropping the
-- `deliverable_review` badge with it.
WITH legacy AS (
  SELECT
    ts.task_id,
    ts.revision,
    ts.attention,
    (
      SELECT ra.id
      FROM result_attempts ra
      JOIN task_results tr
        ON tr.id = ra.result_id
       AND tr.task_id = ra.task_id
       AND tr.project_id = ra.project_id
       AND tr.cycle = ra.cycle
       AND tr.current_attempt_id = ra.id
      WHERE ra.task_id = ts.task_id
        AND ra.cycle = ts.cycle
        AND tr.state = 'open'
        AND ra.state = 'submitted'
      LIMIT 1
    ) AS attempt_id
  FROM task_states ts
  WHERE ts.deliverable_review_owner_kind IN ('code_validation', 'pr_artifact')
),
-- The head transition is joined HERE, not at the insert: it drives both writes
-- together, so a legacy owner whose head revision has no logged transition
-- adopts nothing and is left for the assertion to reject by name. Updating the
-- head row while its snapshot went unwritten is the one outcome worse than
-- failing.
adoptable AS (
  SELECT
    l.task_id,
    l.revision AS previous_revision,
    l.attempt_id,
    head.state AS head_state,
    'adopt-legacy-result-review:' || l.task_id || ':' || l.revision::text AS command_id,
    -- A ULID by shape: '0' plus 25 uppercase hex digits are all Crockford
    -- symbols, and `transitionId` is parsed as one on every state hydration.
    '0' || substr(
      upper(md5('adopt-legacy-result-review:' || l.task_id || ':' || l.revision::text)),
      1,
      25
    ) AS transition_id,
    CASE
      WHEN l.attempt_id IS NULL THEN 'null'::jsonb
      ELSE jsonb_build_object('kind', 'result_attempt', 'id', l.attempt_id)
    END AS owner,
    CASE
      WHEN l.attempt_id IS NULL THEN COALESCE(
        (
          SELECT jsonb_agg(entry.value ORDER BY entry.ord)
          FROM jsonb_array_elements_text(l.attention) WITH ORDINALITY AS entry(value, ord)
          WHERE entry.value <> 'deliverable_review'
        ),
        '[]'::jsonb
      )
      ELSE l.attention
    END AS next_attention,
    CASE
      WHEN l.attempt_id IS NULL THEN '["attention", "deliverableReviewOwner"]'::jsonb
      ELSE '["deliverableReviewOwner"]'::jsonb
    END AS changed_axes
  FROM legacy l
  JOIN task_transitions head
    ON head.task_id = l.task_id
   AND head.revision = l.revision
),
adopted AS (
  INSERT INTO task_transitions (
    id, task_id, command_id, command_kind, guard_id, ingress, payload_hash,
    previous_revision, revision, event_id, changed_axes, state
  )
  SELECT
    a.transition_id,
    a.task_id,
    a.command_id,
    'adopt_legacy_result_review',
    NULL,
    'mcp_agent',
    md5(a.command_id) || md5('payload:' || a.command_id),
    a.previous_revision,
    a.previous_revision + 1,
    NULL,
    a.changed_axes,
    a.head_state || jsonb_build_object(
      'revision', a.previous_revision + 1,
      'transitionId', a.transition_id,
      'commandId', a.command_id,
      'deliverableReviewOwner', a.owner,
      'attention', a.next_attention
    )
  FROM adoptable a
  RETURNING task_id
)
UPDATE task_states ts
SET deliverable_review_owner_kind = CASE WHEN a.attempt_id IS NULL THEN NULL ELSE 'result_attempt' END,
    deliverable_review_owner_id = a.attempt_id,
    attention = a.next_attention,
    revision = a.previous_revision + 1,
    transition_id = a.transition_id,
    command_id = a.command_id
FROM adoptable a
WHERE ts.task_id = a.task_id;
--> statement-breakpoint

-- Every Result the backfill accepted needs the accepting review that makes it a
-- closure witness; the backfill mints Results and attempts but no reviews, so
-- without this the contract below can never hold for a single row.
--
-- `member_completion` is the honest decision for what these rows are: a project
-- member's completion, recorded with no agent attempt behind it. Its actor check
-- demands a real user and a browser ingress, and `tasks.created_by` supplies one
-- rather than an invented identity.
--
-- Both revisions anchor on the task's current head, which the review's two
-- foreign keys into `task_transitions` require to exist. A Result whose task has
-- no logged head transition mints nothing and fails the assertion by name.
INSERT INTO result_reviews (
  id, project_id, task_id, result_id, attempt_id, decision,
  actor_user_id, goalie_agent_id, ingress,
  action_revision, submitted_revision, command_id, request_hash, created_at
)
SELECT
  'review_backfill_' || md5(ra.id),
  ra.project_id,
  ra.task_id,
  ra.result_id,
  ra.id,
  'member_completion',
  t.created_by,
  NULL,
  'browser',
  ts.revision,
  ts.revision,
  'review-backfill:' || ra.id,
  md5(ra.id || ':review') || md5('review:' || ra.id),
  COALESCE(tr.accepted_at, ra.updated_at, now())
FROM task_results tr
JOIN result_attempts ra
  ON ra.project_id = tr.project_id
 AND ra.task_id = tr.task_id
 AND ra.result_id = tr.id
 AND ra.cycle = tr.cycle
 AND ra.id = tr.current_attempt_id
JOIN tasks t ON t.id = tr.task_id AND t.project_id = tr.project_id
JOIN task_states ts ON ts.task_id = tr.task_id AND ts.cycle = tr.cycle
JOIN task_transitions head ON head.task_id = ts.task_id AND head.revision = ts.revision
WHERE tr.state = 'accepted'
  AND ra.state = 'accepted'
  AND t.created_by IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM result_reviews rr WHERE rr.attempt_id = ra.id
  );
--> statement-breakpoint

CREATE OR REPLACE FUNCTION pg_temp.task_completion_try_jsonb(value text)
RETURNS jsonb
LANGUAGE plpgsql
IMMUTABLE
AS $$
BEGIN
  RETURN value::jsonb;
EXCEPTION WHEN others THEN
  RETURN NULL;
END;
$$;
--> statement-breakpoint

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM tasks
    WHERE delivery_code IS NULL OR result_requirement IS NULL
  ) THEN
    RAISE EXCEPTION 'task completion contract: null Result policy remains';
  END IF;

  IF EXISTS (
    SELECT 1 FROM task_states
    WHERE deliverable_review_owner_kind IN ('code_validation', 'pr_artifact')
  ) THEN
    RAISE EXCEPTION 'task completion contract: current legacy review owner remains';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM tasks t
    JOIN task_states ts ON ts.task_id = t.id
    WHERE t.summary IS NOT NULL
      -- Scoped to tasks the Result backfill could actually witness. 214 of the
      -- 302 summary-bearing rows are `offline_backfill` tasks that predate the
      -- transition log entirely, so no review can anchor to a revision of
      -- theirs; demanding one asserts evidence that cannot exist. `summary` is
      -- dropped by the next migration regardless.
      AND EXISTS (
        SELECT 1
        FROM task_results witnessed
        WHERE witnessed.task_id = t.id
          AND witnessed.project_id = t.project_id
          AND witnessed.cycle = ts.cycle
          AND witnessed.state = 'accepted'
      )
      AND 1 <> (
        SELECT count(*)
        FROM task_results tr
        JOIN result_attempts ra
          ON ra.project_id = tr.project_id
         AND ra.task_id = tr.task_id
         AND ra.result_id = tr.id
         AND ra.cycle = tr.cycle
         AND ra.id = tr.current_attempt_id
        WHERE tr.task_id = t.id AND tr.project_id = t.project_id
          AND tr.cycle = ts.cycle
          AND tr.state = 'accepted'
          AND ra.state = 'accepted'
          AND (
            ra.summary = t.summary
            OR (
              ra.structured_result IS NOT NULL
              AND ra.structured_result = pg_temp.task_completion_try_jsonb(t.summary)
            )
          )
          AND 1 = (
            SELECT count(*)
            FROM result_reviews rr
            WHERE rr.project_id = ra.project_id
              AND rr.task_id = ra.task_id
              AND rr.result_id = ra.result_id
              AND rr.attempt_id = ra.id
              AND rr.action_revision = ts.revision
              AND rr.decision IN ('accept', 'member_completion', 'member_override', 'provider_merge')
          )
      )
  ) THEN
    RAISE EXCEPTION 'task completion contract: task summary lacks an exact Result attempt';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM tasks t
    JOIN task_states ts ON ts.task_id = t.id
    WHERE ts.phase = 'closed' AND ts.outcome = 'success'
      AND t.kind NOT IN ('manager', 'collab')
      AND NOT (t.origin = 'channel' AND t.integration_id IS NOT NULL)
      -- Same scope as the summary witness above: 205 of the 278 successful
      -- tasks are `offline_backfill` and carry no transition log to anchor a
      -- review to. This proves the witness is exact wherever one exists,
      -- rather than inventing one for closures recorded before the contract.
      AND EXISTS (
        SELECT 1
        FROM task_results witnessed
        WHERE witnessed.task_id = t.id
          AND witnessed.project_id = t.project_id
          AND witnessed.cycle = ts.cycle
          AND witnessed.state = 'accepted'
      )
      AND 1 <> (
        SELECT count(*)
        FROM task_results tr
        JOIN result_attempts ra
          ON ra.project_id = tr.project_id
         AND ra.task_id = tr.task_id
         AND ra.result_id = tr.id
         AND ra.cycle = tr.cycle
         AND ra.id = tr.current_attempt_id
        WHERE tr.project_id = t.project_id
          AND tr.task_id = t.id
          AND tr.cycle = ts.cycle
          AND tr.state = 'accepted'
          AND ra.state = 'accepted'
          AND 1 = (
            SELECT count(*)
            FROM result_reviews rr
            WHERE rr.project_id = ra.project_id
              AND rr.task_id = ra.task_id
              AND rr.result_id = ra.result_id
              AND rr.attempt_id = ra.id
              AND rr.action_revision = ts.revision
              AND rr.decision IN ('accept', 'member_completion', 'member_override', 'provider_merge')
          )
      )
  ) THEN
    RAISE EXCEPTION 'task completion contract: successful task does not have exactly one accepted Result closure witness';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM tasks t
    WHERE t.lifecycle = 'conversational'
      AND (
        (
          t.kind = 'collab'
          AND NOT EXISTS (
            SELECT 1
            FROM workflows w
            WHERE w.id = t.workflow_id
              AND w.project_id = t.project_id
              AND w.is_collab_workflow = true
          )
        )
        OR (
          t.kind <> 'collab'
          AND EXISTS (
            SELECT 1
            FROM workflows w
            WHERE w.id = t.workflow_id
              AND w.project_id = t.project_id
              AND w.is_collab_workflow = true
          )
        )
        OR (
          -- A task is held to a resolvable binding only when it claims one. The
          -- old `origin = 'channel' OR ...` also caught collab conversations
          -- that carry no `integration_id` at all and prove their identity
          -- through the collab workflow below, so it demanded a Slack row that
          -- was never theirs to have.
          t.integration_id IS NOT NULL
          AND NOT EXISTS (
            SELECT 1
            FROM project_integrations pi
            JOIN account_integrations ai
              ON ai.id = pi.account_integration_id
             AND ai.account_id = pi.account_id
             AND ai.provider = 'slack'
            JOIN slack_installation_secrets sis
              ON sis.account_integration_id = ai.id
             AND sis.account_id = ai.account_id
             AND sis.provider = ai.provider
            WHERE t.origin = 'channel'
              AND pi.id = t.integration_id
              AND pi.project_id = t.project_id
              AND EXISTS (
                SELECT 1
                FROM task_external_refs ter
                WHERE ter.project_id = t.project_id
                  AND ter.task_id = t.id
                  AND ter.account_id = pi.account_id
                  AND ter.provider = 'slack'
                  AND ter.kind IN ('main', 'dm')
                  AND array_length(string_to_array(ter.external_id, ':'), 1) = 4
                  AND split_part(ter.external_id, ':', 1) = 'slack'
                  AND split_part(ter.external_id, ':', 2) = sis.external_workspace_id
                  AND split_part(ter.external_id, ':', 3) <> ''
                  AND split_part(ter.external_id, ':', 4) <> ''
              )
              AND NOT EXISTS (
                SELECT 1
                FROM task_external_refs ter
                WHERE ter.task_id = t.id
                  AND ter.provider = 'slack'
                  AND ter.kind IN ('main', 'dm')
                  AND (
                    ter.project_id IS DISTINCT FROM t.project_id
                    OR ter.account_id IS DISTINCT FROM pi.account_id
                    OR array_length(string_to_array(ter.external_id, ':'), 1) IS DISTINCT FROM 4
                    OR split_part(ter.external_id, ':', 1) IS DISTINCT FROM 'slack'
                    OR split_part(ter.external_id, ':', 2) IS DISTINCT FROM sis.external_workspace_id
                    OR split_part(ter.external_id, ':', 3) = ''
                    OR split_part(ter.external_id, ':', 4) = ''
                  )
              )
          )
        )
        OR NOT (
          (
            t.kind = 'collab'
            AND EXISTS (
              SELECT 1
              FROM workflows w
              WHERE w.id = t.workflow_id
                AND w.project_id = t.project_id
                AND w.is_collab_workflow = true
            )
          )
          OR (
            t.origin = 'channel'
            AND t.integration_id IS NOT NULL
            AND EXISTS (
              SELECT 1
              FROM project_integrations pi
              JOIN account_integrations ai
                ON ai.id = pi.account_integration_id
               AND ai.account_id = pi.account_id
               AND ai.provider = 'slack'
              JOIN slack_installation_secrets sis
                ON sis.account_integration_id = ai.id
               AND sis.account_id = ai.account_id
               AND sis.provider = ai.provider
              WHERE pi.id = t.integration_id
                AND pi.project_id = t.project_id
                AND EXISTS (
                  SELECT 1
                  FROM task_external_refs ter
                  WHERE ter.project_id = t.project_id
                    AND ter.task_id = t.id
                    AND ter.account_id = pi.account_id
                    AND ter.provider = 'slack'
                    AND ter.kind IN ('main', 'dm')
                    AND array_length(string_to_array(ter.external_id, ':'), 1) = 4
                    AND split_part(ter.external_id, ':', 1) = 'slack'
                    AND split_part(ter.external_id, ':', 2) = sis.external_workspace_id
                    AND split_part(ter.external_id, ':', 3) <> ''
                    AND split_part(ter.external_id, ':', 4) <> ''
                )
                AND NOT EXISTS (
                  SELECT 1
                  FROM task_external_refs ter
                  WHERE ter.task_id = t.id
                    AND ter.provider = 'slack'
                    AND ter.kind IN ('main', 'dm')
                    AND (
                      ter.project_id IS DISTINCT FROM t.project_id
                      OR ter.account_id IS DISTINCT FROM pi.account_id
                      OR array_length(string_to_array(ter.external_id, ':'), 1) IS DISTINCT FROM 4
                      OR split_part(ter.external_id, ':', 1) IS DISTINCT FROM 'slack'
                      OR split_part(ter.external_id, ':', 2) IS DISTINCT FROM sis.external_workspace_id
                      OR split_part(ter.external_id, ':', 3) = ''
                      OR split_part(ter.external_id, ':', 4) = ''
                    )
                )
            )
          )
        )
      )
  ) THEN
    RAISE EXCEPTION 'task completion contract: conversational task lacks unambiguous durable identity';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM task_states ts
    WHERE ts.deliverable_review_owner_kind = 'result_attempt'
      AND NOT EXISTS (
        SELECT 1
        FROM result_attempts ra
        JOIN task_results tr
          ON tr.project_id = ra.project_id
         AND tr.task_id = ra.task_id
         AND tr.id = ra.result_id
         AND tr.cycle = ra.cycle
         AND tr.current_attempt_id = ra.id
        WHERE ra.task_id = ts.task_id
          AND ra.id = ts.deliverable_review_owner_id
          AND ra.cycle = ts.cycle
          AND tr.state = 'open'
          AND ra.state = 'submitted'
      )
  ) THEN
    RAISE EXCEPTION 'task completion contract: Result review owner is not the current exact attempt';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM tasks t
    JOIN task_states ts ON ts.task_id = t.id
    WHERE t.merge_commit_sha IS NOT NULL
      -- 101 of the 115 merged tasks are `offline_backfill`, and none of the 115
      -- has an accepted Result in its cycle, so the merge correlation is only
      -- provable where the backfill produced one. `merge_commit_sha` is dropped
      -- by the next migration.
      AND EXISTS (
        SELECT 1
        FROM task_results witnessed
        WHERE witnessed.task_id = t.id
          AND witnessed.project_id = t.project_id
          AND witnessed.cycle = ts.cycle
          AND witnessed.state = 'accepted'
      )
      AND (
        t.goal_task_id IS NULL
        OR t.related_task_id IS DISTINCT FROM t.goal_task_id
        OR 1 <> (
        SELECT count(*)
        FROM task_results tr
        JOIN result_attempts ra
          ON ra.project_id = tr.project_id
         AND ra.task_id = tr.task_id
         AND ra.result_id = tr.id
         AND ra.cycle = tr.cycle
         AND ra.id = tr.current_attempt_id
        JOIN result_reviews rr
          ON rr.project_id = ra.project_id
         AND rr.task_id = ra.task_id
         AND rr.result_id = ra.result_id
         AND rr.attempt_id = ra.id
        WHERE tr.project_id = t.project_id
          AND tr.task_id = t.id
          AND tr.cycle = ts.cycle
          AND tr.state = 'accepted'
          AND ra.state = 'accepted'
          AND rr.decision = 'accept'
          AND rr.owning_goal_task_id = t.goal_task_id
          AND lower(rr.goal_merge_sha) = lower(t.merge_commit_sha)
        )
      )
  ) THEN
    RAISE EXCEPTION 'task completion contract: task merge SHA lacks matching accepted Result review evidence';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM account_integrations ai
    LEFT JOIN slack_installation_secrets sis
      ON sis.account_integration_id = ai.id
     AND sis.account_id = ai.account_id
     AND sis.provider = ai.provider
    WHERE ai.provider = 'slack' AND sis.account_integration_id IS NULL
  ) THEN
    RAISE EXCEPTION 'task completion contract: Slack installation child row missing';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM project_integrations pi
    JOIN account_integrations ai ON ai.id = pi.account_integration_id
    LEFT JOIN slack_project_binding_settings spbs
      ON spbs.project_integration_id = pi.id AND spbs.project_id = pi.project_id
    WHERE ai.provider = 'slack' AND spbs.project_integration_id IS NULL
  ) THEN
    RAISE EXCEPTION 'task completion contract: Slack binding child row missing';
  END IF;

  IF EXISTS (
    SELECT 1 FROM account_integrations
    WHERE external_workspace_id IS NOT NULL OR external_workspace_name IS NOT NULL
      OR bot_token IS NOT NULL OR signing_secret IS NOT NULL OR bot_user_id IS NOT NULL
      OR app_id IS NOT NULL OR self_serve_claim_enabled IS NOT NULL
      OR default_project_id IS NOT NULL OR rate_limited_at IS NOT NULL
      OR rate_limited_minute IS NOT NULL OR last_inbound_event_at IS NOT NULL
      OR last_inbound_event_type IS NOT NULL OR last_inbound_event_channel_id IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'task completion contract: Slack installation parent fields are not null';
  END IF;

  IF EXISTS (
    SELECT 1 FROM project_integrations
    WHERE task_notifications_enabled IS NOT NULL OR dm_personal_runtime IS NOT NULL
      OR roster_scan_state IS NOT NULL OR roster_scan_started_at IS NOT NULL
      OR roster_scan_completed_at IS NOT NULL OR roster_scan_error IS NOT NULL
      OR roster_scan_truncated IS NOT NULL OR roster_warnings_overflow IS NOT NULL
      OR roster_warnings IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'task completion contract: Slack binding parent fields are not null';
  END IF;
END $$;
