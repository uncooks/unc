-- The runtime refuses an input for `unknown agent: <its agent>` before enqueueing
-- it, so that exact refusal proves non-delivery even when the row records it as
-- dispatch_outcome_unresolved. Record it as the refusal proof the lost-command
-- settler kills on.
UPDATE "task_effects"
SET "ambiguity_detail" = jsonb_set("ambiguity_detail", '{kind}', '"runtime_input_unknown_agent"'),
  "last_error" = 'runtime rejected input: unknown agent',
  "updated_at" = now()
WHERE "effect_kind" = 'runtime_input'
  AND "state" = 'ambiguous'
  AND "attempt_state" = 'dispatched'
  AND "ambiguity_detail"->>'kind' = 'dispatch_outcome_unresolved'
  AND "last_error" = 'unknown agent: ' || "agent_id";
--> statement-breakpoint
-- A successful or cancelled close drops the task's input queue, so an input
-- whose delivery is still unknown there is owed to nobody. A failed close keeps
-- it for the retry reopen.
UPDATE "task_effects" e
SET "state" = 'dead',
  "lease_token" = NULL,
  "lease_expires_at" = NULL,
  "last_error" = CASE
    WHEN e."ambiguity_detail"->>'kind' = 'runtime_input_unknown_agent'
      THEN 'runtime rejected input: unknown agent'
    ELSE 'task closed before the input delivery was resolved'
  END,
  "updated_at" = now()
FROM "task_states" s
WHERE s."task_id" = e."task_id"
  AND s."phase" = 'closed'
  AND s."outcome" IN ('success', 'abandoned')
  AND e."effect_kind" = 'runtime_input'
  AND e."state" = 'ambiguous';
